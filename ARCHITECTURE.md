# TVRC 项目架构与 AI 接手说明

> 最后更新：2026-12-22
> 线上地址：`https://tvrc.cdcy6.cn`
> 构建标识：`alpha.13-live-recovery-v2-web`
> Git / Release：独立仓库（`main` 分支，最新标签 `v3.0.0-alpha.13`，`.gitignore` 已排除运行期数据、构建产物、APK 与密钥）

本文档是 `/home/wsy/TVRC` 的**权威接手文档**，涵盖项目架构、公网桥接与媒体中继、核心模块、已拍板的 UX 铁律、高危安全/兼容护栏、自动化测试与真机联调现状。

---

## 1. 目录结构

```text
/home/wsy/TVRC/
├── .gitignore                         # 忽略 TVRC-web/data/、APK、构建产物、local.properties、临时媒体与密钥
├── ARCHITECTURE.md                    # 本文件（架构总览与 AI 接手必读）
├── FIELD_TEST_REPORT.md               # 小米电视 MiTV4C 全链路真机联调报告与修复记录
├── TVRC-web/                          # 网页版控制台与唯一前端源码（零第三方 npm 依赖，Node 22 + PWA）
│   ├── server.mjs                     # 控制面 (127.0.0.1:8108) + 局域网媒体中继 (0.0.0.0:8100)
│   ├── lib/
│   │   ├── bili.mjs                   # B 站解析/API（直播、FLV 预检、buvid3/4、BV/多 P、`ugc_season` 合集含多 P 展开、系列/收藏夹、medialist type=1 UP 主全量游标分页、短链、主播名缓存）
│   │   ├── youtube.mjs                # 可选 yt-dlp 集成（YouTube 频道/列表/单视频导入 + 零 ffmpeg 720p HLS 双轨中继，*.googlevideo.com 严格白名单防 SSRF）
│   │   ├── douyin.mjs                 # 完全解耦的抖音集成（Playwright 解析主页/单视频 + :8100/dy/video 206 Range 中继，遇验证码立即中止）
│   │   ├── douyin_cookie.mjs          # 纯 Node 多格式 Cookie 解析与校验引擎（Netscape cookies.txt / JSON / storage_state / cURL / HTTP 头），0600 原子存储 data/douyin_cookie.json
│   │   ├── playback_guard.mjs         # 请求票据闸门 (PlaybackRequestGate)、单流直播恢复 (LivePlaybackTracker)、点播断流恢复 (VideoRelayRecovery)
│   │   ├── store.mjs                  # 原子 JSON 持久化 (data/state.json)、配置校验（含 `idle_content_ids`）、旧版 config.json 迁移、错误码表、脱敏诊断导出
│   │   ├── engine.mjs                 # 播放状态机、ADB 串行队列锁、shQuote、screencap 前缀剥离、offline 自动重连、`video-end` 自动连播、节目单调度、监控抢播、空闲多视频轮播、重启续播、SSE
│   │   └── tv_probe.mjs               # ps/pidof 存活防御、dumpsys media_session（含标题/进度）、前台应用、stripPngPrefix、多通道 /24 扫描、-print0 U 盘扫描与 tv-local:// 校验
│   ├── public/                        # 【唯一前端源码】Web 与 Android 共用，禁止往 TVRC-andrive/app/src/ 复制
│   │   ├── index.html                 # 单页壳（styles.css?v=20261222p, app.js?v=20261222s）
│   │   ├── styles.css                 # 深色极简主题样式（强调色 #FB7299）
│   │   ├── app.js                     # 纯原生 ES Module，SSE 驱动无整页闪烁
│   │   ├── manifest.json              # PWA 安装清单
│   │   ├── sw.js                      # PWA Service Worker（严禁缓存 /api/* 与 SSE）
│   │   └── icon.svg                   # 应用图标
│   ├── scripts/
│   │   └── douyin_helper.py           # 独立抖音主页/单视频抓取辅助（零外部项目/DB 依赖，只读 TVRC-web/data/douyin_cookie.json 或环境变量，严禁打印 Cookie、严禁绕过验证码）
│   ├── test/                          # 隔离自动化测试套件（38/38 + Playwright E2E，不污染 data/state.json）
│   │   ├── fixtures/mock_fetch_loader.mjs
│   │   ├── bili.test.mjs
│   │   ├── youtube.test.mjs
│   │   ├── douyin.test.mjs
│   │   ├── douyin_cookie.test.mjs
│   │   ├── store.test.mjs
│   │   ├── playback_guard.test.mjs
│   │   ├── tv_probe.test.mjs
│   │   ├── engine.test.mjs
│   │   ├── server.integration.test.mjs
│   │   └── e2e_playwright.py
│   └── data/                          # 运行期数据（已在 .gitignore 中排除，勿提交）
│       └── state.json                 # 原子写（.tmp → rename）；含内容库、节目单、监控、配置、日志、resumeMap、savedPlayback
└── TVRC-andrive/                      # 安卓 App 工程（Kotlin 后台保留 + 薄 WebView 壳）
    ├── core/                          # 纯 Kotlin 核心（:core:test 231/231 通过；含 AdbTransport/DadbClient/MediaSessionProbe/WbiSigner 等）
    └── app/                           # 构建时自动复制 ../TVRC-web/public → build/generated/webAssets/web/
        └── src/main/kotlin/tvrc/app/
            ├── MainActivity.kt        # 轻量 WebView 壳（仅放行 http://127.0.0.1|localhost，外链交系统 Intent）
            ├── LocalWebServer.kt      # 127.0.0.1 随机端口 HTTP + SSE 桥接层（已与 TVRC-web /api/* 契约对齐）
            └── Engine.kt / Store.kt / PlaybackMemory.kt / SelfTest.kt / TvLocalMedia.kt ...
```

---

## 2. 整体架构与数据流

```mermaid
flowchart LR
    U["用户浏览器 / 手机 PWA"] -->|"HTTPS *.cdcy6.cn"| E["云端 85.189.59.8\nedge-proxy (nginx)"]
    E -->|"http://127.0.0.1:19000"| T["SSH 反向隧道\nlocal-gateway-tunnel.service"]
    T -->|"127.0.0.1:19000"| C["本机 Docker\nlocal-gateway (Caddy)"]
    C -->|"Host: tvrc.cdcy6.cn\nflush_interval -1"| W["tvrc-web.service\nNode 22 (127.0.0.1:8108)"]
    W -->|"ADB TCP :5555\n/home/wsy/.local/bin/adb"| TV["局域网电视\n(is.xyz.mpv)"]
    TV -->|"HTTP 拉流\n/live /video /yt/*"| R["局域网媒体中继\n(0.0.0.0:8100)"]
    R --> W
    W -->|"HTTPS"| B["B 站 API / CDN"]
    W -->|"yt-dlp + HTTPS\n(*.googlevideo.com)"| Y["YouTube CDN"]

    A["手机安卓 App (TVRC-andrive)"] -->|"Gradle syncWebAssets"| P["TVRC-web/public/"]
    A -->|"WebView ↔ 127.0.0.1"| L["LocalWebServer.kt"]
    L -->|"Kotlin Engine + Dadb"| TV
```

### 网络与物理隔离
- **控制面**（`127.0.0.1:8108`）：仅通过本机 Caddy 暴露给 `https://tvrc.cdcy6.cn`（带 `flush_interval -1` 保 SSE 不缓冲）。
- **局域网媒体面**（`0.0.0.0:<config.port>`，默认 `8100`）：**仅**暴露 `/status`、`/live`、`/live.flv`、`/video`、`/yt/*`、`/dy/video` 供电视 `mpv` 拉流，不暴露网页 UI 或 `/api/*`（已实测 `:8100/api/status` 返回 `404`）。
- **流媒体策略**：
  - B 站直播中继**禁发 `Range`**；
  - B 站/直链点播中继透传 `Range`（支持 `206 Partial Content`）；
  - YouTube 点播走 **零 `ffmpeg` HLS Master Playlist 双轨中继**（`/yt/master.m3u8` + `/yt/video.m3u8` + `/yt/audio.m3u8` + `/yt/seg`），电视无需直连 Google，无转码、零 CPU 负担，720p H.264 + 高码率音频原生同步。

---

## 3. 运行服务、本机工具与权限边界

| 组件 | 位置 / 命令 | 说明 |
|---|---|---|
| 网页后端服务 | `~/.config/systemd/user/tvrc-web.service` | `systemctl --user restart tvrc-web.service`（已 `enable`） |
| 反向隧道服务 | `~/.config/systemd/user/local-gateway-tunnel.service` | 复用现有隧道 `agent@85.189.59.8:2222` → `127.0.0.1:19000` |
| 本机网关路由 | `/home/wsy/.config/local-gateway/Caddyfile` | **只动 `@tvrc` 段**（共享 `douyin.cdcy6.cn`、`bitwarden.cdcy6.cn`） |
| 重载网关命令 | `docker exec local-gateway caddy reload --config /etc/caddy/Caddyfile` | 修改后必须先 `validate` 再 `reload` |
| 云端反代配置 | `agent@85.189.59.8:/home/wsy/edge-proxy/nginx/default.conf` | **只读参考，严禁修改**（共享多业务） |
| 本机免 sudo 工具 | `~/.local/bin/{node,adb,yt-dlp}`、`~/.local/jdk-17`、`~/.local/android-sdk` | `node 22.14`、`adb 1.0.41`、`yt-dlp 2026.12.12`、Temurin JDK 17、Android SDK 35 |
| Playwright Python | `/home/wsy/douyin-lead-platform/.venv/bin/python` | 前端截图与 E2E 测试（本机 Chrome 未开远程调试，不要用 `browser` 子代理） |

### 权限红线
- 本机 `sudo` 需要交互密码，不要假设免密；`docker` 可直接执行。
- **不要碰无关共享服务**：`local-gateway` 的其他域名、云端 `85.189.59.8` 上的 `edge-proxy`/`discourse`/`persona`/`forgejo`。
- **不要提交运行期数据**：`TVRC-web/data/state.json` 已在 `.gitignore` 中排除（线上当前已连接小米电视 `192.168.10.139:5555` 并有用户导入内容）。

---

## 4. `TVRC-web` 主要 API

| 方法 & 路径 | 说明 |
|---|---|
| `GET /api/health` | 健康检查与构建标识 |
| `GET /api/state` | 全量状态快照（`meta`/`config`/`library`/`schedules`/`monitors`/`playback`/`relay`/`adb`/`tvProbe`/`traces`/`records`/`resumeMap`） |
| `GET /api/events` | SSE 实时状态推送（`event: state`） |
| `POST /api/import` | 批量导入：B 站直播/BV（含 `ugc_season` 完整合集识别与 `initialIndex` 定位）/多 P/合集/系列/收藏夹/UP 主全量投稿（首选 `medialist type=1` 游标分页，规避 `HTTP 412`）/`b23.tv` 短链、YouTube 频道/列表/单视频（需 `yt-dlp`）、直链/网页链接 |
| `POST /api/library/import-local` | 导入 `tv-local://<host>:<port><path>` 地址强绑定本地视频 |
| `GET /api/library/:id` / `POST /api/library/:id/favorite` / `DELETE /api/library/:id` | 按需拉取完整条目（含数千条 `episodes` 明细）/ 收藏切换 / 删除并清理节目单与 `idle_content_ids` 引用（不存在返回 `404`） |
| `POST /api/playback/{start,stop,next,prev,retry,random-favorite,jump}` | 播放状态机（直播 FLV 预检、先停旧再起新、`startFromZero`、传 `itemId + episodeId` 会整列合集/多 P 入队并从该集起播、队列跳转） |
| `PUT /api/playback/repeat` / `DELETE /api/playback/resume?key=...` | 队列循环 / 清除断点续播进度 |
| `POST /api/schedules` / `PUT\|DELETE /api/schedules/:id` / `POST .../{toggle,run}` | 节目单 CRUD（`days: []` 默认为**临时**，触发一次后自动关闭；支持 `wake` 与开关状态切换） |
| `POST /api/monitors` / `PATCH\|DELETE /api/monitors/:roomId` / `POST /api/monitors/check-now` | 开播监控（`priority`、`allowOverride`、`autoWake`） |
| `PUT /api/config` | 部分字段更新不重置 `control_mode`；支持 `idle_content_ids` 有序空闲轮播数组（与 `idle_content_id` 双向同步）；严格校验 `cfg.tv` 主机名与端口；改 `port` 自动重绑 `:8100` |
| `POST /api/config/migrate-legacy` | 旧版 Termux `config.json` 幂等迁移（`8099→8100`，支持预览或 `apply: true`） |
| `POST /api/tv/connect` | TCP 探测 + `adb connect` + `offline` 自动 `disconnect` 重连 + `unauthorized` 授权检测 |
| `POST /api/tv/key` | 白名单 ADB 遥控按键（3×3 全部 9 键已真机实测生效） |
| `POST /api/tv/probe` | `(ps -A; ps)` 存活 + `dumpsys media_session`（标题/进度/时长）+ 前台窗口探测 |
| `GET /api/tv/screenshot` | `adb exec-out screencap -p` 并剥离 ROM 头部 debug 文本（如小米电视 `argc: 2 \n`），返回合法 PNG |
| `POST /api/tv/scan` | 多通道局域网发现：`adb mdns services` + `/24:5555`（`600ms` 超时 + `savedTv` `1200ms` 复测）+ SSDP 友好名 + IEEE OUI 厂商/随机 MAC/反向 DNS/ICMP，`unreachableDevices` 独立分组 |
| `POST /api/tv/local-media` | ADB 扫描 `/storage`、`/mnt/media_rw`、`/sdcard/Movies\|Download\|DCIM`（`-print0` 安全处理中文/空格/`#`） |
| `POST /api/selftest` / `POST /api/tvs/check` | 系统自检 / 多台电视批量 TCP 检测 |
| `GET /api/diagnostics/export` / `POST /api/diagnostics/clear` | 脱敏诊断包导出 `.txt` / 清空 |
| `GET /api/auth/status` / `POST /api/auth/{login,logout,set-pin}` | 应用级访问口令锁（**当前已关闭**，按用户决策统一迁至外层 `https://go.cdcy6.cn/` 网关层 Cookie/SSO 鉴权；`/api/health` 与 `:8100` 拉流面不受影响） |
| `GET /api/douyin/cookie/status` / `POST\|DELETE /api/douyin/cookie` | 上传/粘贴解析 `cookie.txt`（支持 Netscape/JSON/`storage_state`/cURL/HTTP 头，`0600` 存 `data/douyin_cookie.json`），状态接口严格脱敏不回显值 |
| `GET /api/proxy/cover?url=...` | 封面防盗链代理（严格白名单：`*.hdslb.com` / `*.biliimg.com` / `*.bilivideo.com` / `*.ytimg.com` / `*.douyinpic.com` / `*.byteimg.com`；按域名匹配 Referer） |

---

## 5. 接手 AI 必须遵守的 UX 铁律

1. **单一前端源码**：UI 只改 `TVRC-web/public/`，严禁往 `TVRC-andrive/app/src/` 复制第二份 HTML/CSS/JS。每次改 `app.js` 或 `styles.css` 必须同步递增 `index.html` 中的 `?v=...` 版本号（当前 `styles.css?v=20261222p`、`app.js?v=20261222s`）。
2. **「功能完整，但简洁」**：保留全部实机功能（探测、看门狗、截图、扫描电视、U 盘视频、监控三开关、节目单排序/临时默认/搜索筛选、目录展开收起/搜索翻页、连播收藏、空闲多视频搜索轮播、空闲停止），但不要把低频参数/长文案堆在主界面。
3. **状态与设置位置已定案**：
   - 桌面端左侧栏导航为 `正在播放 / 内容库 / 节目单 / 监控`，状态小字放品牌名正下方，`设置` 放左下角（带连接圆点）；
   - 手机端底栏 5 项为 `播放 / 内容库 / 节目单 / 监控 / 设置`，状态小字紧挨顶栏 `TVRC` 右侧；
   - 迷你控制卡/底栏浮条**仅在起播或出错、且不在「正在播放」页时显示**。
4. **「设置」弹窗精简有序**：打开即自动扫描局域网（跳过虚拟网卡），展示厂商/名称/MAC/延迟/特征端口，支持筛选，**不可达设备独立分组**（跳过无 MAC 的 ARP 扫描空占位）；`手动输入地址与端口` 与 `高级与调试` 默认折叠。
5. **严禁重复标题/按钮**：顶栏已有 `<h1>` 则内容区不重复 `<h2>`；监控三开关收在每条 `选项` 弹窗内；`sw.js` 严禁缓存 `/api/*` 与 SSE。
6. **SSE 刷新不得打断输入状态**：目录内搜索框（`.dir-search`）需保持焦点与滚动位置；空闲轮播选择器使用 `ui.idleDirty` 保护未保存的多选排序与搜索词。

---

## 6. 高危逻辑、安全护栏与平台兼容坑（严禁误改回 Bug）

1. **ADB Shell 转义（P0）**：`adb shell am start -d <url>` 必须用 `shQuote()`（Node）或 `escapeForShell()`（Kotlin）转义，否则 `&cid=...` 会被电视 `/system/bin/sh` 当成后台符截断，导致所有点播/多 P 失效。
2. **Android 6.0.1 `toybox pidof` 缺陷（P0）**：小米电视 `MiTV4C` 上 `pidof is.xyz.mpv` 会忽略参数吐出全系统 160+ PID 且 `exit=0`。
   - `TVRC-web`：使用 `(ps -A 2>/dev/null; ps 2>/dev/null) | grep -F` + `parseProcessAlive` `<= 8` PID 防御与包名边界正则；
   - `TVRC-andrive`：`AdbTransport.isAlive()` 已同步增加 `<= 8` PID 防御与包名边界正则。
3. **小米电视 `screencap -p` debug 前缀（P1）**：输出开头多出 9 字节 `argc: 2 \n`，必须用 `stripPngPrefix()` 截齐 `\x89PNG\r\n\x1a\n` 魔数后返回（实测 720p 直播/点播均清晰无 DRM 黑屏，耗时 `4~6.5s`）。
4. **抢播顺序与护栏**：FLV 预检成功 → `force-stop` 旧播放器 →（按 `wake` 决定是否 `KEYCODE_WAKEUP`）→ `am start` 新流；预检失败必须保留原直播。`allowOverride: false` 不得覆盖手动停止。
5. **点播播完自动连播与 `switch_seconds` 护栏**：`adb` 模式下 `switch_seconds` 仅用于直播轮换，**不得**在中途截断正在播放的点播视频；`_onTick()` 必须在 `VideoRelayRecovery` **之前**执行 `_shouldAdvanceOnVideoEnd()`（基于 `observedPositionMs` / `observedDurationMs` 接近结尾 + `mpv` 退出/停止/末尾暂停判定），确保合集/分 P 播完后推进下一集而非误触发断流重播当前集。
6. **B 站 UP 主全量拉取与合集解析**：`/x/space/wbi/arc/search` 在连续翻页时会触发 `HTTP 412` 风控，必须首选 **`x/v2/medialist/resource/list?type=1&biz_id=<mid>&otype=2`**（首屏 `oid=0, ps=100`，后续 `oid=last.id, ps=50`，因为 `oid!=0` 时 `ps=100` 会报 `-400`），仅在无数据时回退 WBI/旧接口。单个 `/video/BV...` 若带 `ugc_season`，`getVideoView()` 必须解析完整合集（含合集内多 P 展开）并入库为 `SERIES`。
7. **流量计数与隔离**：`recordRelayEvent(..., alreadyCounted=true)` 防止 `totalBytes` 双倍累计；`PUT /api/config` 不得在省略字段时重置 `control_mode`；`TVRC-web` 所有 `_execAdb` 必须走 `_adbChain` 串行队列。
8. **防 SSRF 与路径穿越**：
   - 封面代理仅允许 `*.hdslb.com`、`*.biliimg.com`、`*.bilivideo.com`、`*.ytimg.com`、`*.douyinpic.com`、`*.byteimg.com`（按域名匹配 Referer）；
   - YouTube `/yt/seg` 仅允许 `*.googlevideo.com`（实测内网 URL 返回 `403`），支持 `HEAD` 请求；
   - 抖音 `/dy/video` 仅允许 `*.douyinvod.com`/`*.zjcdn.com`/`*.bytecdn.cn` 等 CDN，签名过期 `403/410` 时丢弃旧 body 后刷新一次；
   - SSDP 描述仅抓同 IP 私网 HTTP；
   - `tv-local://` 强绑定电视 `host:port` 并禁 `..`；
   - 遥控按键仅允许 `TV_KEY_MAP` 白名单；
   - `serveStatic` / `serveAsset` 校验目录边界防穿越。
9. **性能与并发护栏（勿退化）**：
   - **SSE / `/api/state` 瘦身**：`store.getPublicState()` 对超过 10 条的合集不广播全量 `episodes`/`bvids`（只发 `episodeCount`），队列超过 60 项仅发当前索引附近窗口（`queueTotal` + `queueWindowStart`）；前端点「展开目录」时按需调 `GET /api/library/:id`（首屏渲染 120 集 + `显示更多` 分页 + 目录内搜索，避免一次性塞入数千 DOM 节点卡顿）。实测含 3,900+ 集数据时 `/api/state` 仅 **`~49 KB`（`< 10 ms`）**。
   - **Singleflight 去重**：`YoutubeClient.resolveHls()` 与 `DouyinClient.resolveStreamUrl()` 已按视频 ID 合并并发解析，避免同时拉起多个 `yt-dlp` / Chromium 进程。
   - **可移植路径**：`adb`、`yt-dlp`、Python 解释器均使用 `os.homedir()` 或环境变量（`TVRC_ADB_PATH` / `TVRC_YTDLP_PATH` / `TVRC_PYTHON_PATH`），勿写死用户名路径。
   - **Android 自动隐藏 Web 专有项**：前端请求 `/api/douyin/cookie/status` 返回 `404` 时自动隐藏 `#dyCookieSection`。
   - **Kotlin 2.0 注意**：KDoc 注释内勿写 `/api/*`（会开嵌套块注释）；`for` 循环里勿写 `ifBlank { continue }`；`Json.kt` 无 `boolOrNull()`，请使用 `(node as? JsonValue.Bool)?.value == true`。
10. **平台支持边界**：
    - **B 站 / 直链 / `tv-local://`**：Web 与 Android 双端支持（注：Android Kotlin 端 `Engine.kt` 已支持 `ugc_season`，但 `idle_content_ids` 多视频空闲轮播、`episodeId` 整列连播和 `video-end` 自动连播目前仅在 `TVRC-web` 服务端完整实现，Android 后端暂向后兼容单条 `idle_content_id`）；
    - **YouTube**：仅 `TVRC-web` 服务端支持（依赖本机 `~/.local/bin/yt-dlp`，手机独立 App 无法自带 `yt-dlp`）；
    - **抖音主页/单视频**：完全解耦独立，仅 `TVRC-web` 服务端支持（在「设置 → 高级与调试 → 抖音 Cookie」上传 `cookie.txt` 或粘贴，支持 Netscape / JSON / `storage_state` / cURL / HTTP 头，以 `0600` 权限存 `TVRC-web/data/douyin_cookie.json`；`scripts/douyin_helper.py` 仅读 `TVRC_DOUYIN_COOKIE_FILE` / `data/douyin_cookie.json` / `TVRC_DOUYIN_COOKIE`，**不依赖任何外部项目代码或数据库**）。遇验证码/扫码门禁立即中止提示用户，严禁绕过。`/dy/video` 严格校验 `*.douyinvod.com`/`*.zjcdn.com` 等 CDN 白名单并支持 `206 Range` 与签名过期自动刷新一次。

---

## 7. 自动化测试与验证命令

每次修改后按影响范围运行以下验证（均隔离运行，不污染 `data/state.json`）：

```bash
# 1. JS/MJS 语法检查
for f in /home/wsy/TVRC/TVRC-web/*.mjs /home/wsy/TVRC/TVRC-web/lib/*.mjs /home/wsy/TVRC/TVRC-web/public/*.js; do node --check "$f" || exit 1; done

# 2. TVRC-web 单元测试 + HTTP/中继集成测试（38/38）
cd /home/wsy/TVRC/TVRC-web && /home/wsy/.local/bin/node --test test/*.test.mjs

# 3. Playwright 前后端 E2E（桌面 1280×800 + 手机 390×844）
/home/wsy/douyin-lead-platform/.venv/bin/python /home/wsy/TVRC/TVRC-web/test/e2e_playwright.py

# 4. 改后端后重启并校验公网与中继隔离
systemctl --user restart tvrc-web.service
curl -sS https://tvrc.cdcy6.cn/api/health
curl -s -o /dev/null -w "8100 /status=%{http_code}\n" http://127.0.0.1:8100/status
curl -s -o /dev/null -w "8100 /api/status=%{http_code}\n" http://127.0.0.1:8100/api/status

# 5. TVRC-andrive 全量 JVM/Robolectric 单测 + APK 打包（覆盖原 macOS JDK 路径）
cd /home/wsy/TVRC/TVRC-andrive && JAVA_HOME=/home/wsy/.local/jdk-17 bash ./gradlew "-Dorg.gradle.java.home=/home/wsy/.local/jdk-17" :core:test :app:testDebugUnitTest :app:assembleDebug --no-daemon
```

---

## 8. 当前验证状态与剩余待办

- **已验证通过**：
  - `TVRC-web` 单测/集成 **38/38**（含 `ugc_season` 合集含多 P 解析、`video-end` 自动连播、空闲多视频轮播 `idle_content_ids`、接口同步用例）、Playwright E2E（桌面 1280×800 + 手机 390×844）全绿、公网 `https://tvrc.cdcy6.cn` 正常（`/api/state` 瘦身后 **`~49 KB`**，应用级口令锁已按用户决策关闭、待外层 `go.cdcy6.cn` 统一 Cookie/SSO 网关接入）；
  - `TVRC-andrive` `:core:test` **231/231**、`:app:testDebugUnitTest` **69/69**、`assembleDebug` 成功（`app-debug.apk`，`1.4 MB`，SHA-256 `129edb33b49b05d0e40bd6ebdc5828e2a09342ae8e69b39d0a8795fd7dd76aaf`，已同步最新 **`styles.css?v=20261222p`** + **`app.js?v=20261222s`**）；
  - Git 提交 `96981d9` 与标签 `v3.0.0-alpha.13` 已推送至 `origin`（`git@github.com:lessthan00/TVRC.git`）；
  - 小米电视 `MiTV4C`（`192.168.10.139:5555`，Android `6.0.1` / API `23`，`is.xyz.mpv 2025-08-25-release`）全链路真机验收通过（详见 [FIELD_TEST_REPORT.md](file:///home/wsy/TVRC/FIELD_TEST_REPORT.md)）：直播切换/抢播/失败保留/`allowOverride`/`autoWake`、强杀自动恢复、点播 `206`、断点续播 `--ei position`、多 P 队列、3×3 全部 9 个遥控键、节目单到点触发与自动关闭、重启续播/停播不续播、B 站 UP 主 `23191782` 全量 `1694/1694` 导入（`3.45s`）、YouTube `kPK1TVtO-Pk` 720p 双轨音画实播与 `@wujixuanshi` 频道 `2200` 条导入、抖音主页 `未明子` 导入（自动过滤图文笔记）与 `7720209718219771179` 1080p 原画实播（`206 Range`）。
- **待硬件/用户确认与后续对齐项**：
  - **GitHub Release 上传 APK**：本机仅配置 SSH key（无 `gh` CLI 与 `GITHUB_TOKEN`），Tag `v3.0.0-alpha.13` 已推送，需在网页端 `https://github.com/lessthan00/TVRC/releases/new?tag=v3.0.0-alpha.13` 或配置 `GITHUB_TOKEN` 后上传 `TVRC-andrive/app/build/outputs/apk/debug/app-debug.apk`；
  - **Android Kotlin 后端对齐**：如纯手机端（不经 `TVRC-web`）也需要多视频空闲轮播、目录内点击分集整列连播和 `video-end` 自动连播，需同步扩展 `TVRC-andrive` 的 `PlaybackMemory.kt` / `LocalWebServer.kt` / `Engine.kt`；
  - **旧数据重导**：线上 `state.json` 中此前单独导入的 `BV1A14y1T7Rh` 不会自动改写，删除后重导即可拉取完整 20 集合集 `未明子歌集`；
  - **外置 U 盘实插**：当前电视未插 U 盘（`/mnt/media_rw` 为 `Permission denied`），插入后可复测 `sm list-volumes public` 与 `tv-local://` 长时播放；
  - **安卓 App 真机安装验证**：`app-debug.apk` 安装到真实手机后可验证局域网直连电视与长期前台保活；
  - **抖音 Cookie 维护**：`TVRC-web/data/douyin_cookie.json`（`0600` 权限，已在 `.gitignore` 排除）过期后由用户在网页「设置 → 高级与调试 → 抖音 Cookie」重新上传 `cookie.txt`；
  - **访问口令安全**：`tvrc.cdcy6.cn` 应用级口令锁已关闭（统一移至 `go.cdcy6.cn` 外层 Cookie/SSO 网关管理）；若临时重新开启，**严禁将明文口令写入文档、日志或 Git**。
