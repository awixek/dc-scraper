#!/usr/bin/env python3
"""
Enrich Discord server JSON with live member_count & online_count using
Discord's public invite endpoint:
    GET https://discord.com/api/v10/invites/{code}?with_counts=true

Works on both GitHub Actions and Termux. Supports checkpoint saving and resuming.

Usage:
    pip install requests
    python enrich_counts.py --input discord_servers_cleaned.json --output discord_servers_final.json
"""

from __future__ import annotations

import argparse
import json
import os
import re
import time
from datetime import datetime, timezone
from typing import Any

import requests

INVITE_API = "https://discord.com/api/v10/invites/{code}?with_counts=true"
HEADERS = {
    "User-Agent": "DiscordServerDirectoryEnricher/1.0",
    "Accept": "application/json",
}
INVITE_RE = re.compile(
    r"(?:discord\.gg|discord\.com/invite)/([A-Za-z0-9-]+)", re.IGNORECASE
)


def extract_invite_code(url: str) -> str:
    if not url:
        return ""
    m = INVITE_RE.search(url)
    return m.group(1) if m else ""


def fetch_invite_info(
    session: requests.Session, code: str, max_retries: int = 5
) -> tuple[str, dict[str, Any] | None]:
    """Return (status, payload) where status is 'valid', 'expired', or 'error'."""
    url = INVITE_API.format(code=code)
    for attempt in range(max_retries):
        try:
            resp = session.get(url, headers=HEADERS, timeout=15)
            if resp.status_code == 200:
                return "valid", resp.json()
            if resp.status_code == 404:
                return "expired", None
            if resp.status_code == 429:
                try:
                    retry_after = float(resp.json().get("retry_after", 5))
                except (ValueError, TypeError):
                    retry_after = float(resp.headers.get("Retry-After", 5))
                wait = max(retry_after, 1.5) + (attempt * 1.0)
                print(f"[429] Rate limit hit. Waiting {wait:.1f}s...")
                time.sleep(wait)
                continue
            if resp.status_code in (500, 502, 503, 504):
                time.sleep(2.0 ** attempt)
                continue
            return "error", None
        except requests.RequestException as exc:
            print(f"[NET] {code}: {exc}")
            time.sleep(2.0 ** attempt)
    return "error", None


def save_json(path: str, rows: list[dict[str, Any]]) -> None:
    tmp = f"{path}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(rows, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Populate live member_count and online_count from Discord invite links."
    )
    parser.add_argument(
        "--input",
        default="discord_servers_cleaned.json",
        help="Input cleaned JSON file path.",
    )
    parser.add_argument(
        "--output",
        default="discord_servers_final.json",
        help="Output enriched JSON file path.",
    )
    parser.add_argument(
        "--delay",
        type=float,
        default=0.35,
        help="Delay in seconds between requests (default: 0.35).",
    )
    parser.add_argument(
        "--save-every",
        type=int,
        default=50,
        help="Save progress every N servers (default: 50).",
    )
    parser.add_argument(
        "--only-valid",
        action="store_true",
        help="Drop expired/unverified rows from the final output file.",
    )
    args = parser.parse_args()

    source_path = args.output if os.path.exists(args.output) else args.input
    with open(source_path, "r", encoding="utf-8") as f:
        rows: list[dict[str, Any]] = json.load(f)

    total = len(rows)
    if source_path == args.output:
        already_done = sum(1 for r in rows if r.get("invite_status") in ("valid", "expired", "no_invite"))
        print(f"Resuming from {args.output} ({already_done}/{total} already checked).")
    else:
        print(f"Loaded {total} servers from {args.input}.")

    stats = {"valid": 0, "expired": 0, "no_invite": 0, "error": 0, "skipped": 0}
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")

    with requests.Session() as session:
        checked_since_save = 0
        for idx, row in enumerate(rows, start=1):
            if row.get("invite_status") in ("valid", "expired", "no_invite"):
                stats["skipped"] += 1
                continue

            code = extract_invite_code(row.get("invite_link", ""))
            if not code:
                row["invite_status"] = "no_invite"
                stats["no_invite"] += 1
                continue

            status, payload = fetch_invite_info(session, code)
            row["invite_status"] = status
            row["verified_at"] = today
            stats[status] += 1

            if status == "valid" and payload:
                row["member_count"] = payload.get("approximate_member_count")
                row["online_count"] = payload.get("approximate_presence_count")
                guild = payload.get("guild") or {}
                if not row.get("name") and guild.get("name"):
                    row["name"] = guild["name"].strip()
                if not row.get("description") and guild.get("description"):
                    row["description"] = guild["description"].strip()
                if guild.get("id") and not row.get("id"):
                    row["id"] = str(guild["id"])

            checked_since_save += 1
            if idx % 25 == 0 or idx == total:
                print(
                    f"[{idx}/{total}] valid={stats['valid']} expired={stats['expired']} "
                    f"no_invite={stats['no_invite']} err={stats['error']} "
                    f"last={row.get('name')} ({row.get('member_count')})"
                )

            if checked_since_save >= args.save_every:
                save_json(args.output, rows)
                checked_since_save = 0

            time.sleep(args.delay)

    if args.only_valid:
        valid_rows = [r for r in rows if r.get("invite_status") == "valid"]
        save_json(args.output, valid_rows)
        print(f"\nDone! Saved {len(valid_rows)} valid servers (--only-valid) to {args.output}")
    else:
        save_json(args.output, rows)
        print(f"\nDone! Saved {len(rows)} servers to {args.output}")

    print("Summary:", stats)


if __name__ == "__main__":
    main()
