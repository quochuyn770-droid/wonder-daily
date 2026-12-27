"""Shared utilities for Wonder Daily article discovery, filtering, scoring, and storage."""

from __future__ import annotations

import hashlib
import html
import json
import os
import re
import time
from datetime import date, datetime, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit

import requests
from bs4 import BeautifulSoup

ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT_DIR / "data"
SOURCES_PATH = DATA_DIR / "sources.json"
ARTICLES_PATH = DATA_DIR / "articles.json"
DISCOVERED_FEEDS_PATH = DATA_DIR / "discovered_feeds.json"
VOCAB_PREVIEW_JS_PATH = ROOT_DIR / "vocab-preview.js"

DEFAULT_TIMEOUT = 10
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)
DEFAULT_HEADERS = {
    "User-Agent": USER_AGENT,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
}

MAX_TOTAL_ARTICLES = 3200
MAX_PER_SOURCE = 120
ERA_ORDER = ("recent", "mid", "classic")

BLOCKED_KEYWORDS = (
    "newsletter",
    "subscribe",
    "we're hiring",
    "were hiring",
    "gift guide",
    "breaking",
    "live updates",
    "sale",
    "coupon",
    "shop",
    "events",
    "podcast roundup",
    "obituary",
)

BLOCKED_PATTERNS = tuple(
    re.compile(r"(?<![a-z0-9])" + re.escape(kw) + r"(?![a-z0-9])", re.IGNORECASE)
    for kw in BLOCKED_KEYWORDS
)

CURIOSITY_WORD_PATTERNS = tuple(
    re.compile(r"(?<![a-z0-9])" + re.escape(term) + r"(?![a-z0-9])", re.IGNORECASE)
    for term in (
        "why",
        "how",
        "what if",
        "secret",
        "hidden",
        "strange",
        "mystery",
        "history of",
    )
)

YMD_RE = re.compile(r"\b((?:19|20)\d{2})-(\d{2})-(\d{2})\b")
URL_DATE_RE = re.compile(r"/(19\d{2}|20\d{2})/(0[1-9]|1[0-2])(?:/(0[1-9]|[12]\d|3[01]))?(?:/|$)")
TRACKING_IMAGE_HINTS = ("feedburner", "doubleclick", "pixel", "spacer", "1x1", "statcounter", "gravatar")
VOCAB_WORD_RE = re.compile(r"\b[A-Za-z]{4,26}\b")
VOCAB_LEVEL_PRIORITY = {"C2": 4, "C1": 3, "B2": 2}
VOCAB_IRREGULAR_LEMMAS = {
    "analyses": "analysis",
    "arisen": "emerge",
    "arose": "emerge",
    "criteria": "criterion",
    "diagnoses": "diagnosis",
    "fungi": "fungus",
    "hypotheses": "hypothesis",
    "indices": "index",
    "nuclei": "nucleus",
    "overcame": "overcome",
    "overridden": "override",
    "overrode": "override",
    "oversaw": "oversee",
    "overseen": "oversee",
    "phenomena": "phenomenon",
    "stimuli": "stimulus",
    "theses": "thesis",
    "undertook": "undertake",
    "undertaken": "undertake",
    "upheld": "uphold",
    "withheld": "withhold",
    "withstood": "withstand",
    "wrought": "forge",
}

_SESSION: requests.Session | None = None
_VOCAB_LEXICON: tuple[dict[str, str], list[tuple[str, str, re.Pattern[str]]]] | None = None


def _load_vocab_lexicon() -> tuple[dict[str, str], list[tuple[str, str, re.Pattern[str]]]]:
    """Load curated IELTS/AWL lexicon from vocab-preview.js as single source of truth."""
    global _VOCAB_LEXICON
    if _VOCAB_LEXICON is not None:
        return _VOCAB_LEXICON

    words: dict[str, str] = {}
    phrases: list[tuple[str, str, re.Pattern[str]]] = []

    if VOCAB_PREVIEW_JS_PATH.exists():
        try:
            src = VOCAB_PREVIEW_JS_PATH.read_text(encoding="utf-8")

            def parse_block(start_marker: str, end_marker: str) -> dict[str, str]:
                s_idx = src.find(start_marker)
                e_idx = src.find(end_marker)
                if s_idx == -1 or e_idx == -1 or e_idx <= s_idx:
                    return {}
                chunk = src[s_idx + len(start_marker):e_idx]
                b_start = chunk.find("{")
                b_end = chunk.rfind("}")
                if b_start == -1 or b_end == -1:
                    return {}
                raw_obj = json.loads(chunk[b_start:b_end + 1])
                if not isinstance(raw_obj, dict):
                    return {}
                return {str(k).lower(): str(v).split("|", 1)[0] for k, v in raw_obj.items()}

            words = parse_block("/*__VOCAB_WORDS_START__*/", "/*__VOCAB_WORDS_END__*/")
            raw_phrases = parse_block("/*__VOCAB_PHRASES_START__*/", "/*__VOCAB_PHRASES_END__*/")
            for phrase in sorted(raw_phrases.keys(), key=len, reverse=True):
                pat = r"[\s-]+".join(re.escape(part) for part in re.split(r"[\s-]+", phrase) if part)
                phrases.append((phrase, raw_phrases[phrase], re.compile(rf"\b{pat}\b", re.IGNORECASE)))
        except Exception:
            words = {}
            phrases = []

    _VOCAB_LEXICON = (words, phrases)
    return _VOCAB_LEXICON


def _lookup_curated_lemma(raw_lower: str, words: dict[str, str]) -> tuple[str, str] | None:
    if raw_lower in words:
        return raw_lower, words[raw_lower]
    irr = VOCAB_IRREGULAR_LEMMAS.get(raw_lower)
    if irr and irr in words:
        return irr, words[irr]

    cands: list[str] = []
    if raw_lower.endswith("ies") and len(raw_lower) > 5:
        cands.append(raw_lower[:-3] + "y")
    if raw_lower.endswith("es") and len(raw_lower) > 4:
        cands.append(raw_lower[:-2])
        cands.append(raw_lower[:-1])
    if raw_lower.endswith("s") and not raw_lower.endswith("ss") and len(raw_lower) > 4:
        cands.append(raw_lower[:-1])

    if raw_lower.endswith("ied") and len(raw_lower) > 5:
        cands.append(raw_lower[:-3] + "y")
    if raw_lower.endswith("ed") and len(raw_lower) > 4:
        stem = raw_lower[:-2]
        cands.append(stem)
        cands.append(raw_lower[:-1])
        if len(stem) >= 3 and stem[-1] == stem[-2]:
            cands.append(stem[:-1])

    if raw_lower.endswith("ing") and len(raw_lower) > 5:
        stem = raw_lower[:-3]
        cands.append(stem)
        cands.append(stem + "e")
        if len(stem) >= 3 and stem[-1] == stem[-2]:
            cands.append(stem[:-1])
        if raw_lower.endswith("ying"):
            cands.append(raw_lower[:-4] + "ie")

    if raw_lower.endswith("ily") and len(raw_lower) > 5:
        cands.append(raw_lower[:-3] + "y")
    if raw_lower.endswith("ally") and len(raw_lower) > 6:
        cands.append(raw_lower[:-2])
        cands.append(raw_lower[:-4] + "ic")
    if raw_lower.endswith("ly") and len(raw_lower) > 5:
        cands.append(raw_lower[:-2])
        cands.append(raw_lower[:-2] + "e")
        if raw_lower.endswith("bly"):
            cands.append(raw_lower[:-1] + "e")

    if raw_lower.endswith("ier") and len(raw_lower) > 5:
        cands.append(raw_lower[:-3] + "y")
    if raw_lower.endswith("iest") and len(raw_lower) > 6:
        cands.append(raw_lower[:-4] + "y")
    if raw_lower.endswith("er") and len(raw_lower) > 5:
        cands.append(raw_lower[:-2])
        cands.append(raw_lower[:-1])
    if raw_lower.endswith("est") and len(raw_lower) > 6:
        cands.append(raw_lower[:-3])
        cands.append(raw_lower[:-2])

    if "is" in raw_lower:
        us = re.sub(r"is(e|ed|es|ing|ation)$", r"iz\1", raw_lower)
        if us != raw_lower:
            cands.append(us)
    if raw_lower.endswith("our") and len(raw_lower) > 5:
        cands.append(raw_lower[:-3] + "or")

    for c in cands:
        if c in words:
            return c, words[c]
    for c in cands:
        if c.endswith("ise"):
            z = c[:-3] + "ize"
            if z in words:
                return z, words[z]
    return None


def extract_article_vocab(
    title: str,
    raw_summary: str = "",
    body_text: str = "",
    source_name: str = "",
    max_count: int = 5,
) -> list[str]:
    """Extract up to max_count verified IELTS/AWL/C1-C2 terms from full article text."""
    words, phrases = _load_vocab_lexicon()
    if not words and not phrases:
        return []

    head_text = f"{title}. {clean_html(raw_summary, max_len=240)}"
    full_text = f"{title}. {clean_html(raw_summary, max_len=3500)} {clean_html(body_text, max_len=4500)}"
    source_tokens = set(re.findall(r"[a-z]{3,}", (source_name or "").lower()))

    scored: dict[str, tuple[float, bool]] = {}
    phrase_parts: set[str] = set()

    for phrase, level, pat in phrases:
        if not pat.search(full_text):
            continue
        in_head = bool(pat.search(head_text))
        score = 92.0 + VOCAB_LEVEL_PRIORITY.get(level, 2) * 12.0 + (8.0 if in_head else 0.0)
        scored[phrase] = (score, True)
        for part in re.split(r"[\s-]+", phrase):
            phrase_parts.add(part)

    for raw in VOCAB_WORD_RE.findall(full_text):
        if raw.isupper():
            continue
        lower = raw.lower()
        if lower in source_tokens:
            continue
        found = _lookup_curated_lemma(lower, words)
        if not found:
            continue
        lemma, level = found
        if lemma in source_tokens or lemma in phrase_parts or lower in phrase_parts:
            continue
        in_head = bool(re.search(rf"\b{re.escape(raw)}\b", head_text, re.IGNORECASE))
        score = 84.0 + VOCAB_LEVEL_PRIORITY.get(level, 2) * 12.0 + (8.0 if in_head else 0.0) + min(len(lemma), 14) * 0.4
        prev = scored.get(lemma)
        if prev is None or score > prev[0]:
            scored[lemma] = (score, False)

    ranked = sorted(scored.items(), key=lambda kv: (kv[1][0], len(kv[0])), reverse=True)
    picked: list[str] = []
    phrase_count = 0
    for term, (_, is_phrase) in ranked:
        if len(picked) >= max_count:
            break
        if is_phrase and phrase_count >= 2 and len(ranked) > max_count:
            continue
        if is_phrase:
            phrase_count += 1
        picked.append(term)
    return picked


def get_session() -> requests.Session:
    global _SESSION
    if _SESSION is None:
        session = requests.Session()
        session.headers.update(DEFAULT_HEADERS)
        _SESSION = session
    return _SESSION


def safe_get(
    url: str,
    timeout: int = DEFAULT_TIMEOUT,
    stream: bool = False,
    headers: dict[str, str] | None = None,
) -> requests.Response | None:
    """Perform an HTTP GET with timeout & browser UA; silently return None on any error/4xx/5xx."""
    if not url or not url.startswith(("http://", "https://")):
        return None
    try:
        resp = get_session().get(
            url,
            timeout=timeout,
            stream=stream,
            headers=headers,
            allow_redirects=True,
        )
        if resp.status_code >= 400:
            resp.close()
            return None
        return resp
    except Exception:
        return None


def safe_get_bytes(
    url: str,
    timeout: int = DEFAULT_TIMEOUT,
    max_bytes: int | None = None,
) -> bytes | None:
    """Fetch response bytes safely, optionally capped to max_bytes using stream=True."""
    stream = max_bytes is not None
    resp = safe_get(url, timeout=timeout, stream=stream)
    if resp is None:
        return None
    try:
        if max_bytes is None:
            return resp.content
        chunks: list[bytes] = []
        total = 0
        for chunk in resp.iter_content(chunk_size=8192):
            if not chunk:
                continue
            remaining = max_bytes - total
            if remaining <= 0:
                break
            chunks.append(chunk[:remaining])
            total += min(len(chunk), remaining)
            if total >= max_bytes:
                break
        return b"".join(chunks)
    except Exception:
        return None
    finally:
        try:
            resp.close()
        except Exception:
            pass


def safe_get_text(
    url: str,
    timeout: int = DEFAULT_TIMEOUT,
    max_bytes: int | None = None,
) -> str | None:
    """Fetch response text safely, optionally capped to max_bytes using stream=True."""
    raw = safe_get_bytes(url, timeout=timeout, max_bytes=max_bytes)
    if raw is None:
        return None
    try:
        return raw.decode("utf-8", errors="ignore")
    except Exception:
        return None


def normalize_url(url: str) -> str:
    """Strip utm_*, fbclid, fragment #, and trailing / from a URL."""
    if not url or not isinstance(url, str):
        return ""
    raw = url.strip()
    if not raw:
        return ""
    try:
        parts = urlsplit(raw)
    except Exception:
        return ""
    scheme = parts.scheme.lower()
    netloc = parts.netloc.lower()
    if scheme not in ("http", "https") or not netloc:
        return ""

    # Clean path: collapse duplicate slashes and strip trailing slash
    path = re.sub(r"/{2,}", "/", parts.path or "").rstrip("/")

    # Strip utm_* and fbclid query parameters
    kept_params = []
    for k, v in parse_qsl(parts.query, keep_blank_values=False):
        kl = k.lower()
        if kl.startswith("utm_") or kl == "fbclid":
            continue
        kept_params.append((k, v))
    query = urlencode(kept_params, doseq=True)

    return urlunsplit((scheme, netloc, path, query, ""))


def make_article_id(url: str) -> str:
    """Generate deterministic 10-char SHA1 id from normalized URL."""
    norm = normalize_url(url) or url.strip()
    return hashlib.sha1(norm.encode("utf-8")).hexdigest()[:10]


def clean_html(raw: str | None, max_len: int = 240) -> str:
    """Strip HTML tags, normalize whitespace, and truncate cleanly to max_len."""
    if not raw or not isinstance(raw, str):
        return ""
    text = raw
    if "<" in text and ">" in text:
        try:
            soup = BeautifulSoup(text, "html.parser")
            for tag in soup(["script", "style", "noscript"]):
                tag.decompose()
            text = soup.get_text(" ", strip=True)
        except Exception:
            text = re.sub(r"<[^>]+>", " ", text)
    text = html.unescape(text)
    text = re.sub(r"\s+", " ", text).strip()
    if max_len > 0 and len(text) > max_len:
        cutoff = max(1, max_len - 3)
        truncated = text[:cutoff]
        if " " in truncated:
            head = truncated.rsplit(" ", 1)[0]
            if len(head) >= cutoff // 2:
                truncated = head
        text = truncated.rstrip(" ,;:-") + "..."
    return text


def _valid_date(year: int, month: int, day: int) -> str:
    max_year = datetime.now(timezone.utc).year + 1
    if year < 1990 or year > max_year:
        return ""
    try:
        return date(year, month, day).isoformat()
    except ValueError:
        return ""


def parse_date_to_ymd(value: Any) -> str:
    """Parse struct_time, datetime, date, ISO, or RFC-2822 string into YYYY-MM-DD."""
    if not value:
        return ""
    if isinstance(value, time.struct_time):
        return _valid_date(value.tm_year, value.tm_mon, value.tm_mday)
    if isinstance(value, datetime):
        return _valid_date(value.year, value.month, value.day)
    if isinstance(value, date):
        return _valid_date(value.year, value.month, value.day)
    if not isinstance(value, str):
        return ""

    s = value.strip()
    if not s:
        return ""

    # Fast YYYY-MM-DD match (covers ISO-8601 dates and datetimes)
    m = YMD_RE.search(s)
    if m:
        ymd = _valid_date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        if ymd:
            return ymd

    # RFC 2822 / HTTP date format
    try:
        dt = parsedate_to_datetime(s)
        if dt is not None:
            return _valid_date(dt.year, dt.month, dt.day)
    except Exception:
        pass

    return ""


def extract_date_from_url(url: str) -> str:
    """Attempt to extract YYYY-MM-DD (or YYYY-MM-01) from URL path if present."""
    if not url:
        return ""
    try:
        path = urlsplit(url).path
    except Exception:
        return ""
    m = URL_DATE_RE.search(path)
    if not m:
        return ""
    year = int(m.group(1))
    month = int(m.group(2))
    day = int(m.group(3)) if m.group(3) else 1
    return _valid_date(year, month, day)


def classify_era(published_at: str | None, today: date | None = None) -> str:
    """Classify article age into recent (<=180d), mid (181d-3y), or classic (>3y / unknown)."""
    ymd = parse_date_to_ymd(published_at)
    if not ymd:
        return "classic"
    try:
        pub_date = date.fromisoformat(ymd)
    except ValueError:
        return "classic"
    ref_day = today or datetime.now(timezone.utc).date()
    age_days = (ref_day - pub_date).days
    if age_days <= 180:
        return "recent"
    if age_days <= 365 * 3:
        return "mid"
    return "classic"


def is_url_allowed(url: str, source: dict[str, Any]) -> bool:
    """Check source path_allow rules, non-home URL, and blocked URL keywords."""
    norm = normalize_url(url)
    if not norm:
        return False

    home_norm = normalize_url(source.get("home_url", ""))
    if home_norm and norm == home_norm:
        return False

    parts = urlsplit(norm)
    path_lower = parts.path.lower()
    if path_lower.endswith((".jpg", ".jpeg", ".png", ".gif", ".webp", ".svg", ".pdf", ".xml", ".mp3", ".mp4")):
        return False

    path_allow = source.get("path_allow") or []
    if path_allow:
        if not any(p.lower() in path_lower for p in path_allow):
            return False

    # Check blocked keywords in URL (normalize hyphens/underscores/slashes so multi-word phrases match)
    url_text = re.sub(r"[-_/]+", " ", norm.lower())
    for pat in BLOCKED_PATTERNS:
        if pat.search(norm) or pat.search(url_text):
            return False

    return True


def is_evergreen(title: str, url: str, source: dict[str, Any]) -> bool:
    """Return True if article passes evergreen keyword filter and source path_allow."""
    if not title or len(title.strip()) < 8:
        return False
    if not is_url_allowed(url, source):
        return False

    title_norm = title.replace("\u2019", "'").replace("\u2018", "'")
    for pat in BLOCKED_PATTERNS:
        if pat.search(title_norm):
            return False
    return True


def compute_wonder_score(
    title: str,
    summary: str = "",
    image: str = "",
    era: str = "recent",
) -> int:
    """Score article wonder/curiosity quality from 0 to 100."""
    score = 55

    curiosity_bonus = 0
    if "?" in title:
        curiosity_bonus += 8
    for pat in CURIOSITY_WORD_PATTERNS:
        if pat.search(title):
            curiosity_bonus += 8
    score += min(curiosity_bonus, 28)

    summary_len = len(summary.strip())
    if summary_len >= 80:
        score += 12
        if summary_len >= 140:
            score += 3
    elif summary_len < 20:
        score -= 5

    title_len = len(title.strip())
    if 25 <= title_len <= 115:
        score += 5
    elif title_len < 15:
        score -= 5

    if image and image.startswith(("http://", "https://")):
        score += 3

    if era == "classic":
        score += 3
    elif era == "mid":
        score += 2

    return max(0, min(100, int(score)))


def build_article(
    source: dict[str, Any],
    title: str,
    url: str,
    summary: str = "",
    image: str = "",
    published_at: Any = "",
    body_text: str = "",
) -> dict[str, Any] | None:
    """Normalize, filter, score, and package an article matching sample_articles.json schema."""
    norm_url = normalize_url(url)
    clean_title = clean_html(title, max_len=200)
    if not is_evergreen(clean_title, norm_url, source):
        return None

    clean_summary = clean_html(summary, max_len=240)
    clean_image = ""
    if image and isinstance(image, str):
        img = image.strip()
        if img.startswith("//"):
            img = "https:" + img
        elif img.startswith("/"):
            img = urljoin(norm_url, img)
        img_lower = img.lower()
        if img.startswith(("http://", "https://")) and not any(h in img_lower for h in TRACKING_IMAGE_HINTS):
            clean_image = img

    pub_ymd = parse_date_to_ymd(published_at) or extract_date_from_url(norm_url)
    era = classify_era(pub_ymd)
    score = compute_wonder_score(clean_title, clean_summary, image=clean_image, era=era)
    vocab_terms = extract_article_vocab(
        clean_title,
        raw_summary=summary,
        body_text=body_text,
        source_name=str(source.get("name") or ""),
        max_count=5,
    )

    article: dict[str, Any] = {
        "id": make_article_id(norm_url),
        "title": clean_title,
        "url": norm_url,
        "summary": clean_summary,
        "image": clean_image,
        "source_id": source["id"],
        "source_name": source["name"],
        "vibe": source["vibe"],
        "level": source["level"],
        "free": bool(source.get("free", True)),
        "published_at": pub_ymd,
        "era": era,
        "wonder_score": score,
    }
    if vocab_terms:
        article["vocab"] = vocab_terms
    return article


def load_sources(limit: int = 0) -> list[dict[str, Any]]:
    """Load sources from data/sources.json, optionally sliced by limit."""
    with SOURCES_PATH.open("r", encoding="utf-8") as f:
        sources = json.load(f)
    if limit and limit > 0:
        return sources[:limit]
    return sources


def load_discovered_cache() -> dict[str, Any]:
    """Load cached RSS/Atom and Sitemap URLs from data/discovered_feeds.json."""
    if not DISCOVERED_FEEDS_PATH.exists():
        return {}
    try:
        with DISCOVERED_FEEDS_PATH.open("r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_discovered_cache(cache: dict[str, Any]) -> None:
    """Persist discovered feed/sitemap cache cleanly to data/discovered_feeds.json."""
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    tmp_path = DISCOVERED_FEEDS_PATH.with_suffix(".json.tmp")
    with tmp_path.open("w", encoding="utf-8") as f:
        json.dump(cache, f, ensure_ascii=False, indent=2, sort_keys=True)
        f.write("\n")
    os.replace(tmp_path, DISCOVERED_FEEDS_PATH)


def _site_origin(url: str) -> str:
    parts = urlsplit(url)
    return f"{parts.scheme}://{parts.netloc}"


def _looks_like_feed(text: str | None) -> bool:
    if not text:
        return False
    head = text[:1500].lower()
    return any(marker in head for marker in ("<rss", "<feed", "<rdf:rdf", "<channel>"))


def _looks_like_sitemap(text: str | None) -> bool:
    if not text:
        return False
    head = text[:1500].lower()
    return "<urlset" in head or "<sitemapindex" in head


def _discover_feeds_for_source(home_url: str) -> tuple[list[str], bool]:
    """Discover RSS/Atom links from HTML <link rel='alternate'> with lightweight fallbacks."""
    feeds: list[str] = []
    seen: set[str] = set()

    def add_feed(href: str) -> None:
        full = urljoin(home_url, href.strip())
        if not full.startswith(("http://", "https://")):
            return
        if "comment" in full.lower():
            return
        key = full.rstrip("/")
        if key not in seen:
            seen.add(key)
            feeds.append(full)

    html_text = safe_get_text(home_url, max_bytes=262144)
    if html_text:
        try:
            soup = BeautifulSoup(html_text, "html.parser")
            for link in soup.find_all("link"):
                rel_val = link.get("rel") or []
                if isinstance(rel_val, str):
                    rels = [rel_val.lower()]
                else:
                    rels = [str(r).lower() for r in rel_val]
                if "alternate" not in rels:
                    continue
                ltype = str(link.get("type") or "").lower()
                if "application/rss+xml" not in ltype and "application/atom+xml" not in ltype:
                    continue
                title = str(link.get("title") or "").lower()
                href = str(link.get("href") or "").strip()
                if not href or "comment" in title or "comment" in href.lower():
                    continue
                add_feed(href)
        except Exception:
            pass

    if not feeds:
        origin = _site_origin(home_url)
        candidates = [f"{origin}/feed", f"{origin}/rss.xml", f"{origin}/atom.xml"]
        for cand in candidates:
            body = safe_get_text(cand, max_bytes=8192)
            if _looks_like_feed(body):
                add_feed(cand)
                break

    reachable = html_text is not None or bool(feeds)
    return feeds[:3], reachable


def _discover_sitemaps_for_source(home_url: str) -> tuple[list[str], bool]:
    """Discover sitemap URLs from /robots.txt (Sitemap:) or fallback /sitemap.xml."""
    origin = _site_origin(home_url)
    sitemaps: list[str] = []
    seen: set[str] = set()

    def add_sitemap(loc: str) -> None:
        full = urljoin(origin, loc.strip())
        if full.startswith(("http://", "https://")) and full not in seen:
            seen.add(full)
            sitemaps.append(full)

    robots = safe_get_text(f"{origin}/robots.txt", max_bytes=65536)
    if robots:
        for line in robots.splitlines():
            line_clean = line.strip()
            if line_clean.lower().startswith("sitemap:"):
                loc = line_clean.split(":", 1)[1].strip()
                if loc:
                    add_sitemap(loc)

    if not sitemaps:
        for path in ("/sitemap.xml", "/sitemap_index.xml"):
            cand = f"{origin}{path}"
            body = safe_get_text(cand, max_bytes=8192)
            if _looks_like_sitemap(body):
                add_sitemap(cand)
                break

    reachable = robots is not None or bool(sitemaps)
    return sitemaps, reachable


def discover_source(
    source: dict[str, Any],
    cache: dict[str, Any],
    want_feeds: bool = True,
    want_sitemaps: bool = True,
) -> tuple[dict[str, Any], bool]:
    """Return cached or freshly discovered feeds & sitemaps for a source, plus changed flag."""
    sid = source["id"]
    home_url = source["home_url"]
    entry = dict(cache.get(sid) or {})
    entry["home_url"] = home_url
    changed = False

    if want_feeds and not entry.get("feed_checked"):
        feeds, ok = _discover_feeds_for_source(home_url)
        if ok:
            entry["feeds"] = feeds
            entry["feed_checked"] = True
            changed = True

    if want_sitemaps and not entry.get("sitemap_checked"):
        sitemaps, ok = _discover_sitemaps_for_source(home_url)
        if ok:
            entry["sitemaps"] = sitemaps
            entry["sitemap_checked"] = True
            changed = True

    if changed:
        entry["discovered_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        cache[sid] = entry

    return entry, changed


def load_existing_articles() -> list[dict[str, Any]]:
    """Load existing articles list from data/articles.json if present."""
    if not ARTICLES_PATH.exists():
        return []
    try:
        with ARTICLES_PATH.open("r", encoding="utf-8") as f:
            data = json.load(f)
        articles = data.get("articles", []) if isinstance(data, dict) else []
        return articles if isinstance(articles, list) else []
    except Exception:
        return []


def _merge_article_pair(old: dict[str, Any], new: dict[str, Any]) -> dict[str, Any]:
    """Merge duplicate articles with the same id, keeping the richest fields."""
    merged = dict(old)
    for key in ("title", "url", "source_id", "source_name", "vibe", "level", "free"):
        if new.get(key) not in (None, ""):
            merged[key] = new[key]

    if len(str(new.get("summary") or "")) > len(str(merged.get("summary") or "")):
        merged["summary"] = new["summary"]
    if not merged.get("image") and new.get("image"):
        merged["image"] = new["image"]
    if not merged.get("published_at") and new.get("published_at"):
        merged["published_at"] = new["published_at"]
    new_vocab = new.get("vocab")
    old_vocab = merged.get("vocab")
    if isinstance(new_vocab, list) and len(new_vocab) > (len(old_vocab) if isinstance(old_vocab, list) else 0):
        merged["vocab"] = new_vocab

    era = classify_era(merged.get("published_at", ""))
    merged["era"] = era
    merged["wonder_score"] = max(
        int(old.get("wonder_score") or 0),
        int(new.get("wonder_score") or 0),
        compute_wonder_score(
            str(merged.get("title") or ""),
            str(merged.get("summary") or ""),
            image=str(merged.get("image") or ""),
            era=era,
        ),
    )
    return merged


def _balance_buckets(buckets: dict[str, list[dict[str, Any]]], limit: int) -> list[dict[str, Any]]:
    """Select up to `limit` items balanced across era buckets via water-filling."""
    for items in buckets.values():
        items.sort(
            key=lambda a: (int(a.get("wonder_score") or 0), str(a.get("published_at") or "")),
            reverse=True,
        )

    taken: dict[str, int] = {k: 0 for k in ERA_ORDER}
    remaining = limit

    while remaining > 0:
        active = [k for k in ERA_ORDER if taken[k] < len(buckets[k])]
        if not active:
            break
        share, extra = divmod(remaining, len(active))
        progressed = False
        for idx, k in enumerate(active):
            want = share + (1 if idx < extra else 0)
            if want <= 0:
                continue
            avail = len(buckets[k]) - taken[k]
            take = min(avail, want)
            if take > 0:
                taken[k] += take
                remaining -= take
                progressed = True
        if not progressed:
            break

    result: list[dict[str, Any]] = []
    for k in ERA_ORDER:
        result.extend(buckets[k][: taken[k]])
    return result


def merge_and_save(new_items: list[dict[str, Any]]) -> dict[str, Any]:
    """
    Merge new_items into data/articles.json:
    - Deduplicate by id
    - Cap each source_id at 120 articles (balanced across eras)
    - Cap total at 3,200 articles balanced across recent / mid / classic
    - Save compact JSON (one compact object per line)
    """
    existing = load_existing_articles()
    by_id: dict[str, dict[str, Any]] = {}

    for item in existing:
        aid = item.get("id")
        if not aid:
            continue
        refreshed = dict(item)
        refreshed["era"] = classify_era(refreshed.get("published_at", ""))
        by_id[aid] = refreshed

    before_count = len(by_id)
    for item in new_items:
        aid = item.get("id")
        if not aid:
            continue
        if aid in by_id:
            by_id[aid] = _merge_article_pair(by_id[aid], item)
        else:
            refreshed = dict(item)
            refreshed["era"] = classify_era(refreshed.get("published_at", ""))
            by_id[aid] = refreshed

    added_count = max(0, len(by_id) - before_count)

    # Cap per source_id at MAX_PER_SOURCE (preserving era balance within each source)
    by_source: dict[str, dict[str, list[dict[str, Any]]]] = {}
    for item in by_id.values():
        sid = str(item.get("source_id") or "unknown")
        era = item.get("era") if item.get("era") in ERA_ORDER else "classic"
        if sid not in by_source:
            by_source[sid] = {k: [] for k in ERA_ORDER}
        by_source[sid][era].append(item)

    capped_by_era: dict[str, list[dict[str, Any]]] = {k: [] for k in ERA_ORDER}
    for era_buckets in by_source.values():
        kept_source = _balance_buckets(era_buckets, MAX_PER_SOURCE)
        for item in kept_source:
            era = item.get("era") if item.get("era") in ERA_ORDER else "classic"
            capped_by_era[era].append(item)

    # Cap global total at MAX_TOTAL_ARTICLES balanced across the 3 eras
    final_articles = _balance_buckets(capped_by_era, MAX_TOTAL_ARTICLES)
    final_articles.sort(
        key=lambda a: (int(a.get("wonder_score") or 0), str(a.get("published_at") or "")),
        reverse=True,
    )

    era_counts = {k: 0 for k in ERA_ORDER}
    for item in final_articles:
        era = item.get("era") if item.get("era") in ERA_ORDER else "classic"
        era_counts[era] += 1

    updated_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    tmp_path = ARTICLES_PATH.with_suffix(".json.tmp")
    with tmp_path.open("w", encoding="utf-8") as f:
        f.write("{\n")
        f.write(f'"updated_at":{json.dumps(updated_at)},\n')
        f.write(f'"total":{len(final_articles)},\n')
        f.write('"articles":[\n')
        for idx, article in enumerate(final_articles):
            line = json.dumps(article, ensure_ascii=False, separators=(",", ":"))
            comma = "," if idx < len(final_articles) - 1 else ""
            f.write(f"{line}{comma}\n")
        f.write("]\n}\n")
    os.replace(tmp_path, ARTICLES_PATH)

    return {
        "updated_at": updated_at,
        "total": len(final_articles),
        "added": added_count,
        "by_era": era_counts,
    }
