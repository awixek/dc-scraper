#!/usr/bin/env python3
"""
Public Discord Server Directory Collector (Termux & GitHub Actions friendly).

Reads public listings from Discord's official sitemap index
(https://discord.com/servers/servers-sitemap-index.xml), extracts metadata
from each public directory page, deduplicates, handles HTTP 429 rate limits,
saves progress incrementally, and supports resuming interrupted runs.

Usage:
    pip install requests
    python collect_discord_servers.py --target 3500 --output discord_servers.json
"""

from __future__ import annotations

import argparse
import html
import json
import os
import re
import sys
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from typing import Any

import requests

SITEMAP_INDEX_URL = "https://discord.com/servers/servers-sitemap-index.xml"
HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36"
    ),
    "Accept-Language": "en-US,en;q=0.9",
}


def fetch_with_retry(
    session: requests.Session,
    url: str,
    timeout: int = 20,
    max_retries: int = 4,
) -> requests.Response | None:
    """GET a URL with automatic HTTP 429 Retry-After and transient backoff."""
    for attempt in range(max_retries):
        try:
            resp = session.get(url, headers=HEADERS, timeout=timeout)
            if resp.status_code == 429:
                retry_after = float(resp.headers.get("Retry-After", 5))
                wait = max(retry_after, 2.0) + (attempt * 1.5)
                print(f"[429] Rate limited. Sleeping {wait:.1f}s -> {url}")
                time.sleep(wait)
                continue
            if resp.status_code in (500, 502, 503, 504):
                wait = 2.0 ** (attempt + 1)
                print(f"[{resp.status_code}] Server error. Sleeping {wait:.1f}s")
                time.sleep(wait)
                continue
            if resp.status_code == 200:
                return resp
            return None
        except requests.RequestException as exc:
            wait = 2.0 ** attempt
            print(f"[NET] {exc} — retrying in {wait:.1f}s")
            time.sleep(wait)
    return None


def parse_xml_locs(xml_text: str) -> list[str]:
    """Extract all <loc> URLs from a sitemap XML document."""
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return re.findall(r"<loc>\s*(https?://[^<\s]+)\s*</loc>", xml_text)

    locs: list[str] = []
    for elem in root.iter():
        if elem.tag.endswith("loc") and elem.text:
            locs.append(elem.text.strip())
    return locs


def collect_server_urls(session: requests.Session, needed: int) -> list[str]:
    """Collect public discord.com/servers/<slug>-<id> URLs from the sitemap index."""
    print(f"Fetching sitemap index: {SITEMAP_INDEX_URL}")
    index_resp = fetch_with_retry(session, SITEMAP_INDEX_URL)
    if not index_resp:
        print("Error: Could not fetch Discord sitemap index.", file=sys.stderr)
        return []

    child_sitemaps = [
        u for u in parse_xml_locs(index_resp.text) if u.endswith(".xml")
    ]
    print(f"Found {len(child_sitemaps)} child sitemaps.")

    server_urls: list[str] = []
    seen: set[str] = set()

    for sm_url in child_sitemaps:
        if len(server_urls) >= needed:
            break
        resp = fetch_with_retry(session, sm_url)
        if not resp:
            continue
        for loc in parse_xml_locs(resp.text):
            if "/servers/" in loc and re.search(r"-\d{15,22}/?$", loc):
                clean = loc.rstrip("/")
                if clean not in seen:
                    seen.add(clean)
                    server_urls.append(clean)
                    if len(server_urls) >= needed:
                        break
        print(f"Collected {len(server_urls)}/{needed} candidate URLs...")
        time.sleep(0.4)

    return server_urls


def find_nested_guild_dict(obj: Any) -> dict[str, Any] | None:
    """Recursively locate a dict that looks like a Discord guild discovery object."""
    if isinstance(obj, dict):
        if "name" in obj and (
            "approximate_member_count" in obj
            or "approximateMemberCount" in obj
            or "memberCount" in obj
        ):
            return obj
        for val in obj.values():
            found = find_nested_guild_dict(val)
            if found:
                return found
    elif isinstance(obj, list):
        for item in obj:
            found = find_nested_guild_dict(item)
            if found:
                return found
    return None


def extract_meta_content(page_html: str, prop_name: str) -> str:
    patterns = [
        rf'<meta[^>]+property=["\']{re.escape(prop_name)}["\'][^>]+content=["\']([^"\']*)["\']',
        rf'<meta[^>]+name=["\']{re.escape(prop_name)}["\'][^>]+content=["\']([^"\']*)["\']',
        rf'<meta[^>]+content=["\']([^"\']*)["\'][^>]+property=["\']{re.escape(prop_name)}["\']',
    ]
    for pat in patterns:
        m = re.search(pat, page_html, re.IGNORECASE)
        if m:
            return html.unescape(m.group(1)).strip()
    return ""


def parse_server_page(page_html: str, directory_url: str) -> dict[str, Any] | None:
    """Extract clean server metadata from a public discord.com/servers page."""
    name = ""
    description = ""
    category = ""
    member_count: int | None = None
    online_count: int | None = None
    invite_link = ""

    # 1. Try __NEXT_DATA__ JSON payload (richest source when present)
    next_match = re.search(
        r'<script[^>]+id=["\']__NEXT_DATA__["\'][^>]*>(.*?)</script>',
        page_html,
        re.DOTALL | re.IGNORECASE,
    )
    if next_match:
        try:
            data = json.loads(next_match.group(1))
            guild = find_nested_guild_dict(data)
            if guild:
                name = str(guild.get("name") or "").strip()
                description = str(
                    guild.get("description") or guild.get("about") or ""
                ).strip()
                member_count = (
                    guild.get("approximate_member_count")
                    or guild.get("approximateMemberCount")
                    or guild.get("memberCount")
                )
                online_count = (
                    guild.get("approximate_presence_count")
                    or guild.get("approximatePresenceCount")
                    or guild.get("onlineCount")
                )
                primary_cat = guild.get("primary_category") or {}
                if isinstance(primary_cat, dict) and primary_cat.get("name"):
                    category = str(primary_cat["name"]).strip()
                elif isinstance(guild.get("categories"), list) and guild["categories"]:
                    first_cat = guild["categories"][0]
                    if isinstance(first_cat, dict):
                        category = str(first_cat.get("name") or "").strip()
                    else:
                        category = str(first_cat).strip()

                vanity = guild.get("vanity_url_code") or guild.get("vanityUrlCode")
                if vanity:
                    invite_link = f"https://discord.gg/{vanity}"
                elif guild.get("invite_code"):
                    invite_link = f"https://discord.gg/{guild['invite_code']}"
        except json.JSONDecodeError:
            pass

    # 2. Fallback to OpenGraph / meta tags & regex hints
    if not name:
        og_title = extract_meta_content(page_html, "og:title")
        name = re.sub(r"\s*\|\s*Discord.*$", "", og_title, flags=re.IGNORECASE).strip()
    if not description:
        description = extract_meta_content(page_html, "og:description") or extract_meta_content(
            page_html, "description"
        )
    if not invite_link:
        inv_match = re.search(
            r"https://discord\.(?:gg|com/invite)/([A-Za-z0-9-]+)", page_html
        )
        if inv_match:
            invite_link = inv_match.group(0)
        else:
            vanity_m = re.search(r'"vanity_url_code"\s*:\s*"([^"]+)"', page_html)
            if vanity_m:
                invite_link = f"https://discord.gg/{vanity_m.group(1)}"

    if member_count is None:
        m = re.search(r'"approximate_member_count"\s*:\s*(\d+)', page_html)
        if m:
            member_count = int(m.group(1))
    if online_count is None:
        m = re.search(r'"approximate_presence_count"\s*:\s*(\d+)', page_html)
        if m:
            online_count = int(m.group(1))
    if not category:
        m = re.search(
            r'"primary_category"\s*:\s*\{[^}]*"name"\s*:\s*"([^"]+)"', page_html
        )
        if m:
            category = m.group(1).strip()

    if not name:
        return None

    server_id_match = re.search(r"-(\d{15,22})$", directory_url)
    server_id = server_id_match.group(1) if server_id_match else ""

    return {
        "id": server_id,
        "name": name,
        "category": category or "Uncategorized",
        "member_count": int(member_count) if member_count is not None else None,
        "online_count": int(online_count) if online_count is not None else None,
        "description": description,
        "invite_link": invite_link or directory_url,
        "directory_url": directory_url,
        "verified_at": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
    }


def load_existing(output_path: str) -> list[dict[str, Any]]:
    if not os.path.exists(output_path):
        return []
    try:
        with open(output_path, "r", encoding="utf-8") as f:
            data = json.load(f)
            return data if isinstance(data, list) else []
    except (OSError, json.JSONDecodeError):
        return []


def save_json(output_path: str, rows: list[dict[str, Any]]) -> None:
    tmp_path = f"{output_path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(rows, f, ensure_ascii=False, indent=2)
    os.replace(tmp_path, output_path)


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Collect public Discord servers into a clean JSON file."
    )
    parser.add_argument(
        "--target",
        type=int,
        default=3500,
        help="Target number of unique public servers (default: 3500).",
    )
    parser.add_argument(
        "--delay",
        type=float,
        default=0.8,
        help="Delay in seconds between page requests (default: 0.8).",
    )
    parser.add_argument(
        "--output",
        type=str,
        default="discord_servers.json",
        help="Output JSON file path (default: discord_servers.json).",
    )
    parser.add_argument(
        "--save-every",
        type=int,
        default=50,
        help="Checkpoint save interval (default: every 50 servers).",
    )
    args = parser.parse_args()

    results = load_existing(args.output)
    seen_urls = {r.get("directory_url", "") for r in results}
    if results:
        print(f"Resuming from {len(results)} already-saved servers in {args.output}")

    if len(results) >= args.target:
        print(f"Target already reached ({len(results)}/{args.target}). Nothing to do.")
        return

    with requests.Session() as session:
        # Fetch extra candidate URLs in case some pages fail or are removed
        candidate_needed = int((args.target - len(results)) * 1.25) + len(seen_urls)
        urls = collect_server_urls(session, needed=candidate_needed)
        if not urls:
            print("No URLs collected. Check network/access and retry.", file=sys.stderr)
            sys.exit(1)

        pending = [u for u in urls if u not in seen_urls]
        print(f"Scanning {len(pending)} new server pages (target: {args.target})...")

        for idx, url in enumerate(pending, start=1):
            if len(results) >= args.target:
                break

            resp = fetch_with_retry(session, url)
            if resp:
                entry = parse_server_page(resp.text, url)
                if entry:
                    results.append(entry)
                    seen_urls.add(url)
                    if len(results) % 10 == 0 or len(results) == args.target:
                        print(
                            f"[{len(results)}/{args.target}] {entry['name']} "
                            f"({entry['category']}, members={entry['member_count']})"
                        )
                    if len(results) % args.save_every == 0:
                        save_json(args.output, results)

            if idx < len(pending):
                time.sleep(args.delay)

    save_json(args.output, results)
    print(f"\nDone! Saved {len(results)} servers to {args.output}")


if __name__ == "__main__":
    main()
