"""Archive seeder: excavates multi-year articles via XML Sitemaps or WP REST API."""

from __future__ import annotations

import argparse
import gzip
import random
import re
import sys
import time
import xml.etree.ElementTree as ET
from typing import Any
from urllib.parse import urljoin, urlsplit

from bs4 import BeautifulSoup

from common import (
    build_article,
    discover_source,
    is_url_allowed,
    load_discovered_cache,
    load_existing_articles,
    load_sources,
    make_article_id,
    merge_and_save,
    normalize_url,
    parse_date_to_ymd,
    safe_get,
    safe_get_bytes,
    safe_get_text,
    save_discovered_cache,
)

HEAD_MAX_BYTES = 65536
REQUEST_DELAY_SEC = 0.4
MAX_CHILD_SITEMAPS = 6
YEAR_RE = re.compile(r"\b(19\d{2}|20\d{2})\b")
JSONLD_DATE_RE = re.compile(r'"datePublished"\s*:\s*"([^"]+)"', re.IGNORECASE)
NON_ARTICLE_SITEMAP_HINTS = (
    "tag-sitemap",
    "category-sitemap",
    "author-sitemap",
    "page-sitemap",
    "video-sitemap",
    "image-sitemap",
    "post_tag",
    "contributor",
    "taxonomy",
    "product",
    "shop",
)


def _strip_ns(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower() if "}" in tag else tag.lower()


def _extract_year_hint(text: str) -> str:
    m = YEAR_RE.search(text or "")
    return m.group(1) if m else "unknown"


def _fetch_xml_root(sitemap_url: str) -> ET.Element | None:
    """Download and parse an XML (or .xml.gz) sitemap using xml.etree.ElementTree."""
    raw = safe_get_bytes(sitemap_url, max_bytes=4 * 1024 * 1024)
    if not raw:
        return None
    if sitemap_url.lower().endswith(".gz") or raw[:2] == b"\x1f\x8b":
        try:
            raw = gzip.decompress(raw)
        except Exception:
            return None
    try:
        return ET.fromstring(raw)
    except Exception:
        return None


def _stratified_sample_by_year(items: list[tuple[str, str]], k: int) -> list[tuple[str, str]]:
    """Randomly pick up to k (url, lastmod) items spread across different years."""
    if len(items) <= k:
        shuffled = list(items)
        random.shuffle(shuffled)
        return shuffled

    by_year: dict[str, list[tuple[str, str]]] = {}
    for loc, lastmod in items:
        yr = _extract_year_hint(lastmod)
        if yr == "unknown":
            yr = _extract_year_hint(loc)
        by_year.setdefault(yr, []).append((loc, lastmod))

    for bucket in by_year.values():
        random.shuffle(bucket)

    years = list(by_year.keys())
    random.shuffle(years)

    selected: list[tuple[str, str]] = []
    idx = 0
    while len(selected) < k and years:
        yr = years[idx % len(years)]
        bucket = by_year[yr]
        if bucket:
            selected.append(bucket.pop())
            idx += 1
        else:
            years.remove(yr)
    return selected


def _collect_urls_from_sitemap(
    sitemap_url: str,
    source: dict[str, Any],
    existing_ids: set[str],
    depth: int = 0,
) -> list[tuple[str, str]]:
    """Extract candidate (url, lastmod) pairs from a sitemap or sitemapindex."""
    if depth > 2:
        return []
    root = _fetch_xml_root(sitemap_url)
    if root is None:
        return []

    root_tag = _strip_ns(root.tag)
    results: list[tuple[str, str]] = []

    if root_tag == "sitemapindex":
        children: list[tuple[str, str]] = []
        for child in root:
            if _strip_ns(child.tag) != "sitemap":
                continue
            loc = ""
            lastmod = ""
            for elem in child:
                t = _strip_ns(elem.tag)
                if t == "loc" and elem.text:
                    loc = elem.text.strip()
                elif t == "lastmod" and elem.text:
                    lastmod = elem.text.strip()
            if loc:
                children.append((loc, lastmod))

        if not children:
            return []

        # Prefer post/article/year sitemaps over tag/author/category sitemaps
        filtered = [
            pair for pair in children
            if not any(h in pair[0].lower() for h in NON_ARTICLE_SITEMAP_HINTS)
        ]
        pool = filtered if filtered else children
        chosen = _stratified_sample_by_year(pool, MAX_CHILD_SITEMAPS)

        for child_url, _ in chosen:
            time.sleep(REQUEST_DELAY_SEC)
            results.extend(_collect_urls_from_sitemap(child_url, source, existing_ids, depth + 1))
        return results

    if root_tag == "urlset":
        for child in root:
            if _strip_ns(child.tag) != "url":
                continue
            loc = ""
            lastmod = ""
            for elem in child:
                t = _strip_ns(elem.tag)
                if t == "loc" and elem.text:
                    loc = elem.text.strip()
                elif t == "lastmod" and elem.text:
                    lastmod = elem.text.strip()
            if not loc:
                continue
            norm = normalize_url(loc)
            if not norm or make_article_id(norm) in existing_ids:
                continue
            if not is_url_allowed(norm, source):
                continue
            results.append((norm, lastmod))

    return results


def _meta_content(soup: BeautifulSoup, attr: str, names: tuple[str, ...]) -> str:
    for name in names:
        tag = soup.find("meta", attrs={attr: re.compile(f"^{re.escape(name)}$", re.IGNORECASE)})
        if tag and tag.get("content"):
            val = str(tag["content"]).strip()
            if val:
                return val
    return ""


def _fetch_article_metadata(url: str, source: dict[str, Any], lastmod: str = "") -> dict[str, Any] | None:
    """Download only first 64KB (stream=True) and extract OpenGraph/article metadata."""
    html_head = safe_get_text(url, max_bytes=HEAD_MAX_BYTES)
    time.sleep(REQUEST_DELAY_SEC)
    if not html_head:
        return None

    try:
        soup = BeautifulSoup(html_head, "html.parser")
    except Exception:
        return None

    title = (
        _meta_content(soup, "property", ("og:title",))
        or _meta_content(soup, "name", ("twitter:title", "title"))
        or (soup.title.get_text(" ", strip=True) if soup.title else "")
    )
    summary = (
        _meta_content(soup, "property", ("og:description",))
        or _meta_content(soup, "name", ("description", "twitter:description"))
    )
    image = (
        _meta_content(soup, "property", ("og:image", "og:image:secure_url"))
        or _meta_content(soup, "name", ("twitter:image", "twitter:image:src"))
    )
    if image:
        image = urljoin(url, image)

    published_raw = (
        _meta_content(soup, "property", ("article:published_time", "og:published_time"))
        or _meta_content(soup, "name", ("pubdate", "publish-date", "date", "dc.date.issued", "article:published_time"))
    )
    if not published_raw:
        time_tag = soup.find("time", attrs={"datetime": True})
        if time_tag:
            published_raw = str(time_tag.get("datetime") or "").strip()
    if not published_raw:
        m = JSONLD_DATE_RE.search(html_head)
        if m:
            published_raw = m.group(1)

    pub_ymd = parse_date_to_ymd(published_raw) or parse_date_to_ymd(lastmod)
    body_paragraphs = " ".join(
        p.get_text(" ", strip=True)
        for p in soup.find_all("p")[:15]
        if p.get_text(" ", strip=True)
    )
    return build_article(
        source=source,
        title=title,
        url=url,
        summary=summary,
        image=image,
        published_at=pub_ymd,
        body_text=body_paragraphs,
    )


def _extract_wp_post_image(post: dict[str, Any]) -> str:
    jetpack = str(post.get("jetpack_featured_media_url") or "").strip()
    if jetpack.startswith(("http://", "https://")):
        return jetpack
    yoast = post.get("yoast_head_json")
    if isinstance(yoast, dict):
        og_imgs = yoast.get("og_image")
        if isinstance(og_imgs, list) and og_imgs and isinstance(og_imgs[0], dict):
            url = str(og_imgs[0].get("url") or "").strip()
            if url.startswith(("http://", "https://")):
                return url
    content_html = str((post.get("content") or {}).get("rendered") or "")
    if "<img" in content_html.lower():
        try:
            soup = BeautifulSoup(content_html, "html.parser")
            img = soup.find("img")
            if img:
                src = str(img.get("src") or img.get("data-src") or "").strip()
                if src.startswith(("http://", "https://", "//")):
                    return src
        except Exception:
            pass
    return ""


def _seed_via_wp_api(
    source: dict[str, Any],
    existing_ids: set[str],
    needed: int,
) -> list[dict[str, Any]]:
    """Fallback archive seeder via WordPress REST API (/wp-json/wp/v2/posts)."""
    if needed <= 0:
        return []
    parts = urlsplit(source["home_url"])
    origin = f"{parts.scheme}://{parts.netloc}"
    base_api = f"{origin}/wp-json/wp/v2/posts"

    resp = safe_get(f"{base_api}?per_page=10&page=1")
    time.sleep(REQUEST_DELAY_SEC)
    if resp is None:
        return []

    try:
        total_pages = int(resp.headers.get("X-WP-TotalPages", "1"))
        first_batch = resp.json()
    except Exception:
        return []
    finally:
        resp.close()

    if not isinstance(first_batch, list) or not first_batch:
        return []

    collected: list[dict[str, Any]] = []
    seen_ids = set(existing_ids)

    def ingest_posts(posts: list[Any]) -> None:
        for post in posts:
            if len(collected) >= needed or not isinstance(post, dict):
                return
            url = str(post.get("link") or "").strip()
            norm = normalize_url(url)
            if not norm or make_article_id(norm) in seen_ids:
                continue
            title = str((post.get("title") or {}).get("rendered") or "")
            excerpt = str((post.get("excerpt") or {}).get("rendered") or "")
            content_rendered = str((post.get("content") or {}).get("rendered") or "")
            if not excerpt:
                excerpt = content_rendered
            image = _extract_wp_post_image(post)
            published = post.get("date_gmt") or post.get("date") or ""
            article = build_article(
                source=source,
                title=title,
                url=norm,
                summary=excerpt,
                image=image,
                published_at=published,
                body_text=content_rendered,
            )
            if article and article["id"] not in seen_ids:
                seen_ids.add(article["id"])
                collected.append(article)

    # Sample older/mid pages first so we excavate multi-year content
    if total_pages > 1:
        max_page = min(total_pages, 200)
        candidate_pages = list(range(2, max_page + 1))
        random.shuffle(candidate_pages)
        # Spread choices across early, middle, and deep archive pages
        pick_pages = sorted(candidate_pages[:3], reverse=True)
        for page_num in pick_pages:
            if len(collected) >= needed:
                break
            page_resp = safe_get(f"{base_api}?per_page=10&page={page_num}")
            time.sleep(REQUEST_DELAY_SEC)
            if page_resp is None:
                continue
            try:
                posts = page_resp.json()
            except Exception:
                posts = None
            finally:
                page_resp.close()
            if isinstance(posts, list):
                ingest_posts(posts)

    if len(collected) < needed:
        ingest_posts(first_batch)

    return collected


def seed_source(
    source: dict[str, Any],
    sitemaps: list[str],
    existing_ids: set[str],
    per_source: int,
) -> list[dict[str, Any]]:
    """Excavate up to per_source archive articles for a single source."""
    collected: list[dict[str, Any]] = []
    seen_ids = set(existing_ids)

    # 1. Try XML Sitemaps first
    candidates: list[tuple[str, str]] = []
    seen_urls: set[str] = set()
    for sm_url in sitemaps[:3]:
        for loc, lastmod in _collect_urls_from_sitemap(sm_url, source, seen_ids):
            if loc not in seen_urls:
                seen_urls.add(loc)
                candidates.append((loc, lastmod))
        if len(candidates) >= per_source * 6:
            break

    if candidates:
        sampled = _stratified_sample_by_year(candidates, per_source * 2)
        for url, lastmod in sampled:
            if len(collected) >= per_source:
                break
            article = _fetch_article_metadata(url, source, lastmod=lastmod)
            if article and article["id"] not in seen_ids:
                seen_ids.add(article["id"])
                collected.append(article)

    # 2. Fallback to WordPress REST API if still short
    if len(collected) < per_source:
        wp_items = _seed_via_wp_api(source, seen_ids, needed=per_source - len(collected))
        for item in wp_items:
            if item["id"] not in seen_ids:
                seen_ids.add(item["id"])
                collected.append(item)

    return collected


def main() -> None:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    parser = argparse.ArgumentParser(description="Seed multi-year archive articles for Wonder Daily.")
    parser.add_argument("--limit", type=int, default=0, help="Max number of sources to process (0 = all).")
    parser.add_argument("--per-source", type=int, default=18, help="Target archive articles per source (default: 18).")
    args = parser.parse_args()

    sources = load_sources(limit=args.limit)
    cache = load_discovered_cache()
    existing_ids = {str(a.get("id")) for a in load_existing_articles() if a.get("id")}
    cache_dirty = False
    new_items: list[dict[str, Any]] = []
    sources_with_items = 0

    for source in sources:
        info, changed = discover_source(source, cache, want_feeds=False, want_sitemaps=True)
        if changed:
            cache_dirty = True
        sitemaps = info.get("sitemaps") or []
        items = seed_source(source, sitemaps, existing_ids, per_source=max(1, args.per_source))
        if items:
            sources_with_items += 1
            new_items.extend(items)
            for item in items:
                existing_ids.add(item["id"])

    if cache_dirty:
        save_discovered_cache(cache)

    stats = merge_and_save(new_items)
    by_era = stats["by_era"]
    print(
        f"[seed_archive] sources={len(sources)} active={sources_with_items} "
        f"seeded={len(new_items)} added={stats['added']} total={stats['total']} "
        f"(recent={by_era['recent']}, mid={by_era['mid']}, classic={by_era['classic']})"
    )


if __name__ == "__main__":
    main()
