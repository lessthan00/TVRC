#!/usr/bin/env python3
"""Standalone, compliant Douyin profile & video resolver for TVRC-web.

Completely decoupled from any external project or database:
- Reads the user's OWN pre-authenticated Playwright cookies ONLY from:
  1. File path passed via --cookie-file or TVRC_DOUYIN_COOKIE_FILE
  2. TVRC-web/data/douyin_cookie.json (created via POST /api/douyin/cookie, chmod 0600)
  3. Optional env var TVRC_DOUYIN_COOKIE
- NEVER logs/prints any cookie value, NEVER automates login, NEVER solves CAPTCHAs or bypasses verification.
- Emits a single JSON object to stdout.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

DEFAULT_COOKIE_JSON = Path(__file__).resolve().parents[1] / "data" / "douyin_cookie.json"
DEFAULT_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

_AUTH_GATE_URL_RE = re.compile(r"(verify|captcha|passport/web/login|challenge)", re.IGNORECASE)
_AUTH_CODES = {8, 2154, 10000, 10001}


def _detect_auth_gate_url(url: str) -> Optional[str]:
    u = str(url or "")
    if _AUTH_GATE_URL_RE.search(u):
        return f"URL 包含验证跳转 ({u[:80]})"
    return None


def _detect_auth_gate_json(payload: Any) -> Optional[str]:
    if not isinstance(payload, dict):
        return None
    sc = payload.get("status_code")
    if isinstance(sc, int) and sc in _AUTH_CODES:
        return f"status_code={sc} ({payload.get('status_msg') or '需要登录或安全验证'})"
    if payload.get("verify_check") or payload.get("captcha"):
        return "接口返回 verify_check/captcha 拦截"
    msg = str(payload.get("status_msg") or "")
    if any(k in msg for k in ("验证", "登录", "风控", "captcha", "verify")):
        return msg[:80]
    return None


def _parse_cookie_text(raw: str) -> List[Dict[str, Any]]:
    text = (raw or "").lstrip("\ufeff").strip()
    if not text:
        return []
    if text.startswith("{") or text.startswith("["):
        try:
            loaded = json.loads(text)
            items = loaded.get("cookies", []) if isinstance(loaded, dict) else loaded
            if isinstance(items, list):
                out = []
                for e in items:
                    if not isinstance(e, dict) or not e.get("name"):
                        continue
                    c: Dict[str, Any] = {
                        "name": str(e["name"]).strip(),
                        "value": str(e.get("value") or ""),
                        "path": str(e.get("path") or "/").strip() or "/",
                        "secure": bool(e.get("secure", True)),
                        "httpOnly": bool(e.get("httpOnly", False)),
                        "sameSite": e.get("sameSite") if e.get("sameSite") in ("Strict", "Lax", "None") else "Lax",
                    }
                    if c["name"].startswith("__Host-"):
                        c["url"] = "https://www.douyin.com/"
                        c["secure"] = True
                    else:
                        c["domain"] = str(e.get("domain") or ".douyin.com").strip() or ".douyin.com"
                    exp = e.get("expires")
                    if isinstance(exp, (int, float)) and exp > 0:
                        c["expires"] = float(exp)
                    out.append(c)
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
        by_name[k] = {"name": k, "value": v, "domain": ".douyin.com", "path": "/", "secure": True, "sameSite": "Lax"}
    return list(by_name.values())


def _load_cookies(cookie_file_arg: str = "") -> List[Dict[str, Any]]:
    candidates: List[Path] = []
    if cookie_file_arg:
        candidates.append(Path(cookie_file_arg))
    env_file = (os.environ.get("TVRC_DOUYIN_COOKIE_FILE") or "").strip()
    if env_file:
        candidates.append(Path(env_file))
    candidates.append(DEFAULT_COOKIE_JSON)

    for fp in candidates:
        if fp.is_file():
            try:
                content = fp.read_text(encoding="utf-8", errors="ignore").strip()
                cookies = _parse_cookie_text(content)
                if cookies:
                    return cookies
            except Exception:
                continue

    env_raw = (os.environ.get("TVRC_DOUYIN_COOKIE") or "").strip()
    if env_raw:
        return _parse_cookie_text(env_raw)
    return []


def _extract_video_item(raw: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    if not isinstance(raw, dict):
        return None
    aweme_id = str(raw.get("aweme_id") or "").strip()
    if not re.match(r"^\d{10,25}$", aweme_id):
        return None
    video = raw.get("video") or {}
    if not isinstance(video, dict):
        return None
    duration_ms = int(video.get("duration") or 0)
    play_addr = video.get("play_addr") or {}
    url_list = [u for u in (play_addr.get("url_list") or []) if isinstance(u, str) and u.startswith("http")]
    video_urls = [u for u in url_list if any(h in u for h in ("douyinvod.com", "zjcdn.com", "bytecdn", "amemv.com"))]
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


def _run_profile(url: str, max_items: int, cookie_file: str) -> None:
    cookies = _load_cookies(cookie_file)
    if not cookies:
        _emit({"ok": False, "error": "尚未上传抖音 Cookie，请在「设置 → 高级与调试 → 抖音 Cookie」上传 cookie.txt"}, 2)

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
                g = _detect_auth_gate_json(d)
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
            ug = _detect_auth_gate_url(page.url)
            if ug:
                auth_error = f"抖音跳转到验证页面：{ug}"
            idle = 0
            for _ in range(40):
                if auth_error or len(seen) >= max_items or not has_more_latest:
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
        _emit({"ok": False, "error": f"{auth_error}（请重新上传最新抖音 Cookie，不自动绕过验证）"}, 3)
    if post_responses == 0 or len(seen) == 0:
        _emit({"ok": False, "error": "未能从抖音主页获取到公开视频（可能 Cookie 已过期或触发登录验证）"}, 3)

    items = list(seen.values())[:max_items]
    _emit({"ok": True, "title": author_name or "抖音博主", "items": items, "totalFetched": len(items), "hasMore": has_more_latest})


def _run_video(url: str, aweme_id: str, cookie_file: str) -> None:
    cookies = _load_cookies(cookie_file)
    if not cookies:
        _emit({"ok": False, "error": "尚未上传抖音 Cookie，请在「设置 → 高级与调试 → 抖音 Cookie」上传 cookie.txt"}, 2)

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
                g = _detect_auth_gate_json(d)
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
            ug = _detect_auth_gate_url(page.url)
            if ug:
                auth_error = f"抖音跳转到验证页面：{ug}"
        finally:
            browser.close()

    if auth_error:
        _emit({"ok": False, "error": f"{auth_error}（请重新上传最新抖音 Cookie，不自动绕过验证）"}, 3)
    if not found:
        _emit({"ok": False, "error": "未能解析到该抖音视频播放直链（可能已删除、非视频作品或 Cookie 失效）"}, 3)
    _emit({"ok": True, "item": found})


def main() -> None:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)
    p_prof = sub.add_parser("profile")
    p_prof.add_argument("url")
    p_prof.add_argument("--max", type=int, default=200)
    p_prof.add_argument("--cookie-file", default="")
    p_vid = sub.add_parser("video")
    p_vid.add_argument("target")
    p_vid.add_argument("--cookie-file", default="")
    args = parser.parse_args()

    if args.cmd == "profile":
        _run_profile(args.url, max(1, min(args.max, 500)), args.cookie_file)
    elif args.cmd == "video":
        m = re.search(r"(\d{10,25})", args.target)
        _run_video(args.target, m.group(1) if m else "", args.cookie_file)


if __name__ == "__main__":
    main()
