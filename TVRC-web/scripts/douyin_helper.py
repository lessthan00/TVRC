#!/usr/bin/env python3
"""Compliant Douyin profile & video resolver for TVRC-web.

- Reads the user's OWN pre-authenticated cookie from:
  1. Env var TVRC_DOUYIN_COOKIE
  2. File path in TVRC_DOUYIN_COOKIE_FILE (or TVRC-web/data/douyin_cookie.txt)
  3. Read-only lookup of settings.douyin_cookie in /home/wsy/douyin-lead-platform/data/platform.db
- NEVER logs/prints any cookie value, NEVER automates login, NEVER solves CAPTCHAs or bypasses verification.
- Emits a single JSON object to stdout.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

LEAD_BACKEND = Path("/home/wsy/douyin-lead-platform/backend")
LEAD_DB = Path("/home/wsy/douyin-lead-platform/data/platform.db")
DEFAULT_COOKIE_FILE = Path(__file__).resolve().parents[1] / "data" / "douyin_cookie.txt"
DEFAULT_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


def _import_lead_helpers():
    if LEAD_BACKEND.is_dir() and str(LEAD_BACKEND) not in sys.path:
        sys.path.insert(0, str(LEAD_BACKEND))
    try:
        from app.collectors.playwright_collector import (
            detect_auth_gate_in_json,
            detect_auth_gate_in_url,
            parse_cookie_string,
            validate_cookie_format,
        )
        return parse_cookie_string, validate_cookie_format, detect_auth_gate_in_json, detect_auth_gate_in_url
    except Exception:
        return None, None, None, None


def _basic_parse_cookies(raw: str) -> List[Dict[str, Any]]:
    text = (raw or "").strip()
    if not text:
        return []
    if text.startswith("[") or text.startswith("{"):
        try:
            loaded = json.loads(text)
            items = loaded.get("cookies", []) if isinstance(loaded, dict) else loaded
            if isinstance(items, list):
                out = []
                for e in items:
                    if isinstance(e, dict) and e.get("name"):
                        out.append({
                            "name": str(e["name"]).strip(),
                            "value": str(e.get("value") or ""),
                            "domain": str(e.get("domain") or ".douyin.com"),
                            "path": str(e.get("path") or "/"),
                            "secure": bool(e.get("secure", True)),
                            "httpOnly": bool(e.get("httpOnly", False)),
                        })
                if out:
                    return out
        except Exception:
            pass
    if text.lower().startswith("cookie:"):
        text = text[7:].strip()
    by_name: Dict[str, Dict[str, Any]] = {}
    for part in text.replace("\n", "; ").split(";"):
        chunk = part.strip()
        if "=" not in chunk:
            continue
        k, v = chunk.split("=", 1)
        k, v = k.strip(), v.strip()
        if not k or not re.match(r"^[A-Za-z0-9_.-]+$", k):
            continue
        by_name[k] = {"name": k, "value": v, "domain": ".douyin.com", "path": "/", "secure": True}
    return list(by_name.values())


def _load_cookie_raw() -> Optional[str]:
    env_val = (os.environ.get("TVRC_DOUYIN_COOKIE") or "").strip()
    if env_val:
        return env_val
    file_env = (os.environ.get("TVRC_DOUYIN_COOKIE_FILE") or "").strip()
    candidates = [Path(file_env)] if file_env else []
    candidates.append(DEFAULT_COOKIE_FILE)
    for fp in candidates:
        if fp.is_file():
            try:
                content = fp.read_text(encoding="utf-8", errors="ignore").strip()
                if content:
                    return content
            except Exception:
                pass
    if LEAD_DB.is_file():
        try:
            conn = sqlite3.connect(f"file:{LEAD_DB}?mode=ro", uri=True)
            row = conn.execute("SELECT value FROM settings WHERE key='douyin_cookie'").fetchone()
            conn.close()
            if row and row[0] and str(row[0]).strip():
                return str(row[0]).strip()
        except Exception:
            pass
    return None


def _extract_video_item(raw: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    if not isinstance(raw, dict):
        return None
    aweme_id = str(raw.get("aweme_id") or "").strip()
    if not re.match(r"^\d{6,25}$", aweme_id):
        return None
    video = raw.get("video") or {}
    if not isinstance(video, dict):
        return None
    duration_ms = int(video.get("duration") or 0)
    play_addr = video.get("play_addr") or {}
    url_list = [u for u in (play_addr.get("url_list") or []) if isinstance(u, str) and u.startswith("http")]
    # Skip image-only notes (no duration or only static audio/music host)
    video_urls = [u for u in url_list if "douyinvod.com" in u or "zjcdn.com" in u or "bytecdn" in u or "amemv.com" in u]
    if duration_ms <= 0 or not video_urls:
        return None
    cover_list = (video.get("cover") or {}).get("url_list") or (video.get("origin_cover") or {}).get("url_list") or []
    cover = next((c for c in cover_list if isinstance(c, str) and c.startswith("http")), "")
    if cover.startswith("http://"):
        cover = "https://" + cover[7:]
    author = raw.get("author") or {}
    desc = str(raw.get("desc") or "").replace("\r", " ").replace("\n", " ").strip()
    title = desc[:120] if desc else f"抖音视频 {aweme_id}"
    return {
        "awemeId": aweme_id,
        "title": title,
        "author": str(author.get("nickname") or "").strip(),
        "durationMs": duration_ms,
        "cover": cover,
        "playUrl": video_urls[0],
        "playUrls": video_urls[:3],
        "sourceUrl": f"https://www.douyin.com/video/{aweme_id}",
    }


def _emit(payload: Dict[str, Any], code: int = 0) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False))
    sys.stdout.flush()
    sys.exit(code)


def _run_profile(url: str, max_items: int) -> None:
    raw_cookie = _load_cookie_raw()
    if not raw_cookie:
        _emit({"ok": False, "error": "未找到可用的抖音登录 Cookie（请在本地 douyin-lead-platform 登录或配置 TVRC_DOUYIN_COOKIE_FILE）"}, 2)

    parse_fn, _, gate_json_fn, gate_url_fn = _import_lead_helpers()
    cookies = parse_fn(raw_cookie) if parse_fn else _basic_parse_cookies(raw_cookie)
    if not cookies:
        _emit({"ok": False, "error": "抖音 Cookie 格式无法解析"}, 2)

    from playwright.sync_api import sync_playwright

    seen: Dict[str, Dict[str, Any]] = {}
    author_name = ""
    auth_error = None
    post_responses = 0
    has_more_latest = True

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        ctx = browser.new_context(
            viewport={"width": 1366, "height": 900},
            locale="zh-CN",
            timezone_id="Asia/Shanghai",
            user_agent=DEFAULT_UA,
        )
        ctx.add_cookies(cookies)
        page = ctx.new_page()

        def on_resp(resp):
            nonlocal author_name, auth_error, post_responses, has_more_latest
            if "/aweme/v1/web/aweme/post/" not in resp.url:
                return
            post_responses += 1
            try:
                body = resp.text()
                if not body:
                    return
                d = json.loads(body)
                if gate_json_fn:
                    g = gate_json_fn(d)
                    if g:
                        auth_error = f"抖音返回验证拦截：{g}"
                        return
                al = d.get("aweme_list") or []
                has_more_latest = bool(d.get("has_more", 0))
                for raw in al:
                    it = _extract_video_item(raw)
                    if not it:
                        continue
                    if not author_name and it.get("author"):
                        author_name = it["author"]
                    if it["awemeId"] not in seen:
                        seen[it["awemeId"]] = it
            except Exception:
                pass

        page.on("response", on_resp)
        try:
            page.goto(url, wait_until="domcontentloaded", timeout=25000)
            page.wait_for_timeout(4500)
            if gate_url_fn:
                ug = gate_url_fn(page.url)
                if ug:
                    auth_error = f"抖音跳转到验证页面：{ug}"
            idle = 0
            for _ in range(40):
                if auth_error or len(seen) >= max_items:
                    break
                if not has_more_latest:
                    break
                before = len(seen)
                try:
                    page.evaluate("window.scrollBy(0, Math.floor(window.innerHeight * 0.9))")
                except Exception:
                    break
                page.wait_for_timeout(1600)
                if len(seen) == before:
                    idle += 1
                    if idle >= 3:
                        break
                else:
                    idle = 0
            if not author_name:
                t = (page.title() or "").replace(" - 抖音", "").replace("的抖音", "").strip()
                if t:
                    author_name = t
        finally:
            browser.close()

    if auth_error:
        _emit({"ok": False, "error": f"{auth_error}（请人工更新抖音 Cookie，不自动绕过验证）"}, 3)
    if post_responses == 0 or len(seen) == 0:
        _emit({"ok": False, "error": "未能从抖音主页获取到公开视频（可能 Cookie 已过期或触发登录验证）"}, 3)

    items = list(seen.values())[:max_items]
    _emit({"ok": True, "title": author_name or "抖音博主", "items": items, "totalFetched": len(items), "hasMore": has_more_latest})


def _run_video(url: str, aweme_id: str) -> None:
    raw_cookie = _load_cookie_raw()
    if not raw_cookie:
        _emit({"ok": False, "error": "未找到可用的抖音登录 Cookie"}, 2)

    parse_fn, _, gate_json_fn, gate_url_fn = _import_lead_helpers()
    cookies = parse_fn(raw_cookie) if parse_fn else _basic_parse_cookies(raw_cookie)
    if not cookies:
        _emit({"ok": False, "error": "抖音 Cookie 格式无法解析"}, 2)

    from playwright.sync_api import sync_playwright

    target_url = f"https://www.douyin.com/video/{aweme_id}" if aweme_id else url
    found = None
    auth_error = None

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        ctx = browser.new_context(
            viewport={"width": 1366, "height": 900},
            locale="zh-CN",
            timezone_id="Asia/Shanghai",
            user_agent=DEFAULT_UA,
        )
        ctx.add_cookies(cookies)
        page = ctx.new_page()

        def on_resp(resp):
            nonlocal found, auth_error
            if found or "/aweme/v1/web/aweme/detail/" not in resp.url:
                return
            try:
                body = resp.text()
                if not body:
                    return
                d = json.loads(body)
                if gate_json_fn:
                    g = gate_json_fn(d)
                    if g:
                        auth_error = f"抖音返回验证拦截：{g}"
                        return
                detail = d.get("aweme_detail")
                if isinstance(detail, dict):
                    it = _extract_video_item(detail)
                    if it:
                        found = it
            except Exception:
                pass

        page.on("response", on_resp)
        try:
            page.goto(target_url, wait_until="domcontentloaded", timeout=25000)
            for _ in range(16):
                if found or auth_error:
                    break
                page.wait_for_timeout(500)
            if gate_url_fn:
                ug = gate_url_fn(page.url)
                if ug:
                    auth_error = f"抖音跳转到验证页面：{ug}"
        finally:
            browser.close()

    if auth_error:
        _emit({"ok": False, "error": f"{auth_error}（请人工更新抖音 Cookie，不自动绕过验证）"}, 3)
    if not found:
        _emit({"ok": False, "error": "未能解析到该抖音视频播放直链（可能已删除、非视频作品或 Cookie 失效）"}, 3)
    _emit({"ok": True, "item": found})


def main() -> None:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)
    p_prof = sub.add_parser("profile")
    p_prof.add_argument("url")
    p_prof.add_argument("--max", type=int, default=200)
    p_vid = sub.add_parser("video")
    p_vid.add_argument("target")
    args = parser.parse_args()

    if args.cmd == "profile":
        _run_profile(args.url, max(1, min(args.max, 500)))
    elif args.cmd == "video":
        m = re.search(r"(\d{6,25})", args.target)
        _run_video(args.target, m.group(1) if m else "")


if __name__ == "__main__":
    main()
