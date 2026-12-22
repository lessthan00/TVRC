#!/usr/bin/env python3
"""
Strict Playwright E2E test suite for TVRC-web (Desktop 1280x800 + Mobile 390x844).
Always spawns an isolated temporary TVRC_DATA_DIR with mocked upstream Bilibili APIs;
never touches TVRC-web/data/state.json or any real TV.
"""
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

WEB_DIR = Path(__file__).resolve().parent.parent
NODE_BIN = "/home/wsy/.local/bin/node"
LOADER_URL = f"file://{WEB_DIR / 'test' / 'fixtures' / 'mock_fetch_loader.mjs'}"


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_health(url: str, timeout: float = 10.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{url}/api/health", timeout=2) as r:
                if r.status == 200:
                    return
        except Exception:
            pass
        time.sleep(0.1)
    raise RuntimeError(f"Server failed to start at {url}")


def start_isolated_server(relay_port: int, control_port: int, state_overrides: dict | None = None):
    data_dir = tempfile.mkdtemp(prefix="tvrc-e2e-")
    now_ms = int(time.time() * 1000)
    state = {
        "config": {
            "schemaVersion": 1,
            "source": "live",
            "rooms": [],
            "list_mid": None,
            "list_id": None,
            "pick_count": 5,
            "switch_seconds": 1800,
            "status_seconds": 15,
            "port": relay_port,
            "tv": "",
            "tv_list": [],
            "public_host": "",
            "mpv_pkg": "is.xyz.mpv",
            "mpv_activity": "is.xyz.mpv/.MPVActivity",
            "wizard_completed": True,
            "idle_timeout_minutes": 0,
            "live_qn": 250,
            "control_mode": "adb",
            "idle_content_id": "",
            "idle_random_favorite": False,
            "auto_resume": True,
            "repeat_playlist": False,
        },
        "auth": {"enabled": False, "pinSalt": "", "pinHash": ""},
        "library": [
            {
                "id": "live-21452505",
                "kind": "LIVE",
                "title": "直播测试间 A",
                "subtitle": "房间号 21452505",
                "roomId": 21452505,
                "sourceUrl": "https://live.bilibili.com/21452505",
                "addedAt": now_ms - 5000,
                "favorite": True,
            },
            {
                "id": "video-BV1multi",
                "kind": "SERIES",
                "title": "多P合集测试",
                "subtitle": "UP · 共 2 P",
                "bvid": "BV1multi",
                "cid": 101,
                "bvids": ["BV1multi", "BV1multi"],
                "durationMs": 300000,
                "episodes": [
                    {
                        "id": "BV1multi:101",
                        "kind": "VIDEO",
                        "title": "P1 第一集",
                        "subtitle": "120s",
                        "bvid": "BV1multi",
                        "cid": 101,
                        "durationMs": 120000,
                        "sourceUrl": "https://www.bilibili.com/video/BV1multi?p=1",
                    },
                    {
                        "id": "BV1multi:102",
                        "kind": "VIDEO",
                        "title": "P2 第二集",
                        "subtitle": "180s",
                        "bvid": "BV1multi",
                        "cid": 102,
                        "durationMs": 180000,
                        "sourceUrl": "https://www.bilibili.com/video/BV1multi?p=2",
                    },
                ],
                "sourceUrl": "https://www.bilibili.com/video/BV1multi",
                "addedAt": now_ms - 4000,
                "favorite": False,
            },
        ],
        "schedules": [],
        "monitors": [
            {
                "roomId": 21452505,
                "title": "监控测试间",
                "enabled": True,
                "priority": 0,
                "allowOverride": False,
                "autoWake": True,
                "lastLive": False,
                "lastChangeAt": 0,
                "lastCheckedAt": 0,
                "online": 0,
            }
        ],
        "records": [],
        "traces": [],
        "tvLocalMedia": [],
        "resumeMap": {
            "BV1multi:101": {
                "positionMs": 45000,
                "durationMs": 120000,
                "updatedAt": now_ms,
                "title": "多P合集测试 · P1 第一集",
            }
        },
        "savedPlayback": {
            "queue": [],
            "index": 0,
            "repeat": False,
            "trigger": "manual",
            "userStopped": False,
            "active": False,
            "updatedAt": 0,
        },
    }
    if state_overrides:
        for k, v in state_overrides.items():
            if isinstance(v, dict) and isinstance(state.get(k), dict):
                state[k].update(v)
            else:
                state[k] = v

    (Path(data_dir) / "state.json").write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
    env = os.environ.copy()
    env.update(
        {
            "TVRC_HOST": "127.0.0.1",
            "TVRC_PORT": str(control_port),
            "TVRC_DATA_DIR": data_dir,
        }
    )
    proc = subprocess.Popen(
        [NODE_BIN, "--import", LOADER_URL, str(WEB_DIR / "server.mjs")],
        cwd=str(WEB_DIR),
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )
    base_url = f"http://127.0.0.1:{control_port}"
    try:
        wait_health(base_url)
    except Exception:
        proc.kill()
        stderr = proc.stderr.read().decode("utf-8", errors="replace")
        shutil.rmtree(data_dir, ignore_errors=True)
        raise RuntimeError(f"Isolated server failed:\n{stderr}")
    return proc, base_url, data_dir


def check_static_contracts() -> None:
    html = (WEB_DIR / "public" / "index.html").read_text(encoding="utf-8")
    js = (WEB_DIR / "public" / "app.js").read_text(encoding="utf-8")
    ids = re.findall(r'\bid="([^"]+)"', html)
    dups = sorted({i for i in ids if ids.count(i) > 1})
    assert not dups, f"Duplicate DOM IDs in index.html: {dups}"
    id_set = set(ids)
    js_refs = sorted(set(re.findall(r"\$\(\s*'#([A-Za-z0-9_-]+)'\s*\)", js)))
    missing = [r for r in js_refs if r not in id_set]
    assert not missing, f"JS references missing DOM IDs: {missing}"


def mock_scan_route(route):
    route.fulfill(
        status=200,
        content_type="application/json",
        body=json.dumps(
            {
                "ok": True,
                "subnet": "192.168.10.0/24",
                "selfIp": "192.168.10.10",
                "scannedPorts": [5555, 5556],
                "elapsedMs": 420,
                "found": [
                    {
                        "ip": "192.168.10.139",
                        "port": 5555,
                        "address": "192.168.10.139:5555",
                        "name": "客厅小米电视",
                        "vendor": "Xiaomi",
                        "mac": "FC:64:BA:00:00:01",
                        "hints": ["小米电视"],
                        "source": "TCP 5555",
                        "isDefaultPort": True,
                        "reachable": True,
                        "latencyMs": 12,
                        "category": "adb",
                    }
                ],
                "mediaDevices": [
                    {
                        "ip": "192.168.10.140",
                        "name": "卧室投屏盒子",
                        "vendor": "Sony",
                        "hints": ["Google Cast"],
                        "reachable": True,
                        "latencyMs": 20,
                        "category": "media",
                    }
                ],
                "otherDevices": [
                    {
                        "ip": "192.168.10.1",
                        "name": "主路由",
                        "isGateway": True,
                        "hints": ["网关"],
                        "reachable": True,
                        "latencyMs": 2,
                        "category": "other",
                    }
                ],
                "unreachableDevices": [
                    {
                        "ip": "192.168.10.200",
                        "name": "离线旧电视",
                        "mac": "AA:BB:CC:11:22:33",
                        "reachable": False,
                        "category": "unreachable",
                        "unreachableReason": "探测超时",
                    }
                ],
            }
        ),
    )


def assert_no_horizontal_overflow(page, label: str):
    overflow = page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
    assert overflow <= 1, f"{label}: horizontal overflow detected ({overflow}px)"


def run_e2e() -> None:
    check_static_contracts()
    relay_port = free_port()
    control_port = free_port()
    proc, base_url, data_dir = start_isolated_server(relay_port, control_port)
    page_errors: list[str] = []
    console_errors: list[str] = []

    try:
        # Verify PWA assets respond 200
        for asset in ("/manifest.json", "/sw.js", "/icon.svg"):
            with urllib.request.urlopen(f"{base_url}{asset}", timeout=5) as r:
                assert r.status == 200, f"PWA asset {asset} failed: {r.status}"

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)

            # ---- Desktop 1280x800 ----
            ctx = browser.new_context(viewport={"width": 1280, "height": 800})
            page = ctx.new_page()
            page.on("pageerror", lambda e: page_errors.append(f"desktop pageerror: {e}"))
            page.on(
                "console",
                lambda msg: console_errors.append(f"desktop console.error: {msg.text}")
                if msg.type == "error"
                and "status of 401" not in msg.text
                and "status of 400" not in msg.text
                else None,
            )
            page.route("**/api/tv/scan", mock_scan_route)

            page.goto(base_url, wait_until="networkidle")
            page.wait_for_selector("#deviceModal:not(.hidden)", timeout=5000)
            page.wait_for_selector("#tvScanList .discover-row", timeout=5000)

            # Unconfigured TV auto-opened Settings & scanned; manual drawer collapsed by default
            assert page.locator("#manualTvDrawer").get_attribute("open") is None
            assert page.locator("#tvDiscoverToolbar .chip").count() == 5
            assert "不可达 / 离线地址" in page.locator("#tvScanList").inner_text()

            # Filter chips & keyword filter
            page.locator('#tvFilterChips [data-tv-filter="unreachable"]').click()
            assert "离线旧电视" in page.locator("#tvScanList").inner_text()
            assert "客厅小米电视" not in page.locator("#tvScanList").inner_text()

            page.locator('#tvFilterChips [data-tv-filter="all"]').click()
            page.locator("#tvFilterQuery").fill("卧室")
            assert "卧室投屏盒子" in page.locator("#tvScanList").inner_text()
            assert "客厅小米电视" not in page.locator("#tvScanList").inner_text()
            page.locator("#tvFilterQuery").fill("")
            assert_no_horizontal_overflow(page, "desktop-settings-modal")

            # Close settings modal
            page.locator("#btnCloseDeviceModal").click()
            page.wait_for_selector("#deviceModal.hidden", state="attached")

            # Library: multi-P expand/collapse directory, filter, search, import error detail, fav toggle
            page.locator('#libraryGrid [data-action="expand"]').click()
            assert "P1 第一集" in page.locator("#libraryGrid").inner_text()
            assert "收起目录" in page.locator('#libraryGrid [data-action="expand"]').inner_text()
            # Clicking episode P2 queues full collection starting at index 1
            page.locator('#libraryGrid [data-action="play-ep"][data-ep="BV1multi:102"]').click()
            page.wait_for_function("document.querySelector('#sidebarPbText').textContent === '播放中'")
            page.locator('#libraryGrid [data-action="expand"]').click()
            assert "展开目录" in page.locator('#libraryGrid [data-action="expand"]').inner_text()
            page.locator('#libraryFilters [data-filter="直播"]').click()
            assert "直播测试间 A" in page.locator("#libraryGrid").inner_text()
            assert "多P合集测试" not in page.locator("#libraryGrid").inner_text()
            page.locator('#libraryFilters [data-filter="全部"]').click()
            page.locator("#librarySearch").fill("不存在xyz")
            assert "无匹配内容" in page.locator("#libraryGrid").inner_text()
            page.locator("#librarySearch").fill("")

            page.locator("#importInput").fill("definitely-not-a-valid-link")
            page.locator("#btnImport").click()
            page.wait_for_function("document.querySelector('#importFeedback').textContent.includes('definitely-not-a-valid-link')")
            assert "无法识别" in page.locator("#importFeedback").inner_text()

            # Start multi-P playback -> Playing tab shows progress bar, queue jump, equal-width 3x3 remote grid
            page.locator('#libraryGrid [data-action="play"][data-id="video-BV1multi"]').click()
            page.wait_for_function("document.querySelector('#sidebarPbText').textContent === '播放中'")
            # Mini player visible on library tab
            assert page.locator("#sidebarPlayer").is_visible()

            page.locator('#sidebarNav [data-tab="playing"]').click()
            page.wait_for_selector("#tab-playing.active")
            # Mini player hidden on playing tab
            assert not page.locator("#sidebarPlayer").is_visible()
            # Progress bar shown from resumeMap
            assert page.locator("#npProgressWrap").is_visible()
            # Queue click jump
            page.locator('#npQueueList [data-q-idx="1"]').click()
            page.wait_for_function("document.querySelector('#npHeroTitle').textContent.includes('P2')")
            # 3x3 remote grid strictly equal width
            widths = page.evaluate(
                "[...document.querySelectorAll('.remote-grid .remote-btn')].map(b => Math.round(b.getBoundingClientRect().width))"
            )
            assert len(widths) == 9, f"Expected 9 remote buttons, got {len(widths)}"
            assert max(widths) - min(widths) <= 1, f"Remote buttons not equal width: {widths}"
            assert_no_horizontal_overflow(page, "desktop-playing")

            # Hash refresh keeps active tab (unconfigured TV auto-opens Settings modal again)
            page.reload(wait_until="networkidle")
            page.wait_for_selector("#tab-playing.active")
            page.wait_for_selector("#deviceModal:not(.hidden)")
            page.locator("#btnCloseDeviceModal").click()
            page.wait_for_selector("#deviceModal.hidden", state="attached")

            # Schedule tab: default temp, create, edit, reorder, search, filter, toggle, playlist modal, searchable idle rotation
            page.locator('#sidebarNav [data-tab="schedule"]').click()
            page.wait_for_selector("#tab-schedule.active")
            page.locator("#btnAddSchedule").click()
            page.wait_for_selector("#scheduleModal:not(.hidden)")
            assert "临时" in page.locator("#schDaysHint").inner_text()
            page.locator("#schTitle").fill("测试定时")
            page.locator("#schTime").fill("21:45")
            page.locator('#schDays [data-day="1"]').click()
            page.locator("#schPickerSearch").fill("直播测试")
            assert page.locator("#schItemPicker .picker-row").count() == 1
            page.locator('#schItemPicker input[data-pick-id="live-21452505"]').check()
            page.locator("#schPickerSearch").fill("")
            page.locator('#schItemPicker input[data-pick-id="video-BV1multi"]').check()
            # Reorder second item up
            page.locator('#schSelectedOrder button[data-ord="up"][data-idx="1"]').click()
            assert "多P合集测试" in page.locator("#schSelectedOrder .order-row").nth(0).inner_text()
            page.locator('#scheduleForm button[type="submit"]').click()
            page.wait_for_selector("#scheduleModal.hidden", state="attached")
            page.wait_for_function("document.querySelector('#scheduleList').textContent.includes('测试定时')")

            # Schedule search & filter
            page.locator("#scheduleSearch").fill("不存在xyz")
            assert "无匹配节目单" in page.locator("#scheduleList").inner_text()
            page.locator("#scheduleSearch").fill("21:45")
            assert "测试定时" in page.locator("#scheduleList").inner_text()
            page.locator("#scheduleSearch").fill("")

            # Edit schedule back to temporary (toggle off day 1)
            page.locator('#scheduleList [data-sch="edit"]').click()
            page.wait_for_selector("#scheduleModal:not(.hidden)")
            page.locator('#schDays [data-day="1"]').click()
            assert "临时" in page.locator("#schDaysHint").inner_text()
            page.locator('#scheduleForm button[type="submit"]').click()
            page.wait_for_selector("#scheduleModal.hidden", state="attached")
            page.wait_for_function("document.querySelector('#scheduleList').textContent.includes('临时')")

            # Toggle switch (off -> on)
            page.locator('#scheduleList [data-sch="toggle"]').click()
            page.wait_for_selector("#scheduleList .schedule-card.disabled")
            page.locator('#scheduleFilters [data-sch-filter="已关闭"]').click()
            assert "测试定时" in page.locator("#scheduleList").inner_text()
            page.locator('#scheduleFilters [data-sch-filter="全部"]').click()

            # Playlist modal with search
            page.locator("#btnStartPlaylist").click()
            page.wait_for_selector("#playlistModal:not(.hidden)")
            page.locator("#plPickerSearch").fill("多P")
            assert page.locator("#plItemPicker .picker-row").count() == 1
            page.locator("#btnClosePlaylistModal").click()

            # Continuous playback policy drawer: searchable multi-video idle rotation
            page.locator("#continuousDrawer > summary").click()
            page.locator("#cfgIdleRandomFav").check()
            page.locator("#idleSearchInput").fill("多P")
            assert page.locator("#idleItemPicker .picker-row").count() == 1
            page.locator('#idleItemPicker input[data-idle-pick="video-BV1multi"]').check()
            page.locator("#idleSearchInput").fill("")
            page.locator('#idleItemPicker input[data-idle-pick="live-21452505"]').check()
            assert "已选 2 项" in page.locator("#idleSelectedCount").inner_text()
            page.locator("#btnSaveContinuous").click()
            page.wait_for_timeout(150)
            page.wait_for_function("document.querySelector('#continuousSummary').textContent.includes('2 项')")

            # Monitor tab: options 3-switch modal & badge sync
            page.locator('#sidebarNav [data-tab="monitor"]').click()
            page.wait_for_selector("#tab-monitor.active")
            page.locator('#monitorList [data-mon="edit"]').click()
            page.wait_for_selector("#monitorModal:not(.hidden)")
            page.locator("#monPriority").check()
            page.locator("#monOverride").check()
            page.locator("#monWake").uncheck()
            page.locator("#btnSaveMonitorModal").click()
            page.wait_for_selector("#monitorModal.hidden", state="attached")
            page.wait_for_function(
                "document.querySelector('#monitorList').textContent.includes('抢播') && document.querySelector('#monitorList').textContent.includes('覆盖停止')"
            )
            assert_no_horizontal_overflow(page, "desktop-monitor")

            # Settings -> Advanced: legacy migration & PIN lock loop
            page.locator("#btnOpenSettings").click()
            page.wait_for_selector("#deviceModal:not(.hidden)")
            page.locator("#deviceModal details.debug-drawer summary").nth(1).click()
            page.locator("#legacyConfigInput").fill(json.dumps({"port": relay_port, "switch_seconds": 300, "control_mode": "demo"}))
            page.locator("#btnMigrateLegacy").click()
            page.wait_for_function("document.querySelector('#legacyMigrateResult').classList.contains('ok')")

            # PIN lock enable -> lock -> wrong -> unlock -> disable
            page.locator("#pinInput").fill("2468")
            page.locator("#btnSavePin").click()
            page.wait_for_function("document.querySelector('#pinStatusBadge').textContent === '已开启'")
            page.locator("#btnCloseDeviceModal").click()
            page.locator("#btnLogout").click()
            page.wait_for_selector("#authGate:not(.hidden)")
            page.locator("#authPinInput").fill("0000")
            page.locator('#authForm button[type="submit"]').click()
            page.wait_for_function("document.querySelector('#authError').textContent.includes('不正确')")
            page.locator("#authPinInput").fill("2468")
            page.locator('#authForm button[type="submit"]').click()
            page.wait_for_selector("#authGate.hidden", state="attached")
            page.locator("#btnOpenSettings").click()
            page.wait_for_selector("#deviceModal:not(.hidden)")
            page.locator("#pinInput").fill("")
            page.locator("#btnSavePin").click()
            page.wait_for_function("document.querySelector('#pinStatusBadge').textContent === '未开启'")
            ctx.close()

            # ---- Mobile 390x844 ----
            mctx = browser.new_context(viewport={"width": 390, "height": 844})
            mpage = mctx.new_page()
            mpage.on("pageerror", lambda e: page_errors.append(f"mobile pageerror: {e}"))
            mpage.on(
                "console",
                lambda msg: console_errors.append(f"mobile console.error: {msg.text}")
                if msg.type == "error"
                else None,
            )
            mpage.route("**/api/tv/scan", mock_scan_route)
            mpage.goto(base_url, wait_until="networkidle")
            # Close auto-opened Settings modal if TV is unconfigured
            if mpage.locator("#deviceModal:not(.hidden)").count() > 0:
                mpage.locator("#btnCloseDeviceModal").click()
                mpage.wait_for_selector("#deviceModal.hidden", state="attached")
            assert mpage.locator("#bottomNav .bnav-item").count() == 5
            assert_no_horizontal_overflow(mpage, "mobile-library")
            mpage.locator('#bottomNav [data-tab="playing"]').click()
            mpage.wait_for_selector("#tab-playing.active")
            assert_no_horizontal_overflow(mpage, "mobile-playing")
            mpage.locator('#bottomNav [data-tab="library"]').click()
            mpage.wait_for_selector("#tab-library.active")
            # Active playback shows mobile mini control bar above bottom nav
            assert mpage.locator("#mobilePlayer").is_visible()
            mpage.locator("#btnOpenSettingsMobile").click()
            mpage.wait_for_selector("#deviceModal:not(.hidden)")
            assert_no_horizontal_overflow(mpage, "mobile-settings")
            mctx.close()
            browser.close()

        assert not page_errors, f"Page errors: {page_errors}"
        assert not console_errors, f"Console errors: {console_errors}"
        print("E2E PASS: Desktop (1280x800) + Mobile (390x844) all assertions green!")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        shutil.rmtree(data_dir, ignore_errors=True)


if __name__ == "__main__":
    run_e2e()
