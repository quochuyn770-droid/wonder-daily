"""Daily RSS/Atom article fetcher for Wonder Daily."""

from __future__ import annotations

import argparse
import sys
import time
from typing import Any
from urllib.parse import urljoin

import feedparser
from bs4 import BeautifulSoup

from common import (
    build_article,
    discover_source,
    load_discovered_cache,
    load_sources,
    merge_and_save,
    safe_get_bytes,
    save_discovered_cache,
)


def _extract_entry_image(entry: Any, raw_html: str) -> str:
    """Extract best image URL from a feedparser entry."""
    # 1. media:content
    for media in entry.get("media_content") or []:
        url = str(media.get("url") or "").strip()
        mtype = str(media.get("type") or "").lower()
        medium = str(media.get("medium") or "").lower()
        if url and (medium == "image" or mtype.startswith("image/") or not mtype):
            return url

    # 2. media:thumbnail
    for thumb in entry.get("media_thumbnail") or []:
        url = str(thumb.get("url") or "").strip()
        if url:
            return url

    # 3. enclosures / image links
    for enc in entry.get("enclosures") or []:
        url = str(enc.get("href") or enc.get("url") or "").strip()
        etype = str(enc.get("type") or "").lower()
        if url and (etype.startswith("image/") or url.lower().endswith((".jpg", ".jpeg", ".png", ".webp"))):
            return url

    for link in entry.get("links") or []:
        url = str(link.get("href") or "").strip()
        ltype = str(link.get("type") or "").lower()
        if url and ltype.startswith("image/"):
            return url

    # 4. First <img> in entry HTML summary/content
    if raw_html and "<img" in raw_html.lower():
        try:
            soup = BeautifulSoup(raw_html, "html.parser")
            for img in soup.find_all("img"):
                src = str(img.get("src") or img.get("data-src") or "").strip()
                if src.startswith(("http://", "https://", "//")):
                    return src
        except Exception:
            pass

    return ""


def _extract_entry_url(entry: Any, feed_url: str) -> str:
    raw = str(entry.get("link") or "").strip()
    if not raw:
        for link in entry.get("links") or []:
            if link.get("rel") in (None, "", "alternate") and link.get("href"):
                raw = str(link["href"]).strip()
                break
    return urljoin(feed_url, raw) if raw else ""


def _extract_entry_raw_summary(entry: Any) -> str:
    summary = entry.get("summary") or entry.get("description") or ""
    if not summary:
        content_list = entry.get("content") or []
        if content_list and isinstance(content_list[0], dict):
            summary = content_list[0].get("value") or ""
    return str(summary)


def _extract_entry_body(entry: Any) -> str:
    content_list = entry.get("content") or []
    if content_list and isinstance(content_list[0], dict):
        return str(content_list[0].get("value") or "")
    return ""


def _extract_entry_published(entry: Any) -> Any:
    return (
        entry.get("published_parsed")
        or entry.get("updated_parsed")
        or entry.get("published")
        or entry.get("updated")
        or ""
    )


def fetch_source_daily(source: dict[str, Any], feeds: list[str]) -> list[dict[str, Any]]:
    """Fetch and parse RSS/Atom feeds for one source."""
    collected: list[dict[str, Any]] = []
    seen_ids: set[str] = set()

    for feed_url in feeds:
        raw_bytes = safe_get_bytes(feed_url)
        if not raw_bytes:
            continue
        try:
            parsed = feedparser.parse(raw_bytes)
        except Exception:
            continue

        for entry in parsed.entries or []:
            title = str(entry.get("title") or "").strip()
            url = _extract_entry_url(entry, feed_url)
            raw_summary = _extract_entry_raw_summary(entry)
            raw_body = _extract_entry_body(entry)
            image = _extract_entry_image(entry, raw_summary or raw_body)
            published = _extract_entry_published(entry)

            article = build_article(
                source=source,
                title=title,
                url=url,
                summary=raw_summary,
                image=image,
                published_at=published,
                body_text=raw_body,
            )
            if article and article["id"] not in seen_ids:
                seen_ids.add(article["id"])
                collected.append(article)

        time.sleep(0.2)

    return collected


def main() -> None:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    parser = argparse.ArgumentParser(description="Fetch daily RSS/Atom articles for Wonder Daily.")
    parser.add_argument("--limit", type=int, default=0, help="Max number of sources to process (0 = all).")
    args = parser.parse_args()

    sources = load_sources(limit=args.limit)
    cache = load_discovered_cache()
    cache_dirty = False
    new_items: list[dict[str, Any]] = []
    sources_with_items = 0

    for source in sources:
        info, changed = discover_source(source, cache, want_feeds=True, want_sitemaps=True)
        if changed:
            cache_dirty = True
        feeds = info.get("feeds") or []
        if not feeds:
            continue
        items = fetch_source_daily(source, feeds)
        if items:
            sources_with_items += 1
            new_items.extend(items)

    if cache_dirty:
        save_discovered_cache(cache)

    stats = merge_and_save(new_items)
    by_era = stats["by_era"]
    print(
        f"[fetch_daily] sources={len(sources)} active={sources_with_items} "
        f"fetched={len(new_items)} added={stats['added']} total={stats['total']} "
        f"(recent={by_era['recent']}, mid={by_era['mid']}, classic={by_era['classic']})"
    )


if __name__ == "__main__":
    main()
