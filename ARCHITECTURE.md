# TVRC 项目架构与 AI 接手说明

> 最后更新：2026-12-22
> 线上地址：`https://tvrc.cdcy6.cn`
> 构建标识：`alpha.13-live-recovery-v2-web`

本文档描述 `/home/wsy/TVRC` 的当前架构、公网桥接链路、运行服务、前端设计约定（**含用户明确纠正过的 UX 铁律**）及后续 AI 接手时必须注意的事项。

---

## 1. 目录结构

```text
/home/wsy/TVRC/
├── TVRC-PR17-项目交接说明.md          # 上游 PR #17 安卓源码交接说明
├── TVRC-alpha13-PR17-1e5280b.zip      # 原始安卓源码压缩包（勿删）
├── TVRC-alpha13-PR17-1e5280b.zip.sha256
├── ARCHITECTURE.md                    # 本文件
├── TVRC-andrive/                      # 安卓工程：Kotlin 后台保留 + 薄 WebView 壳（构建时自动同步 TVRC-web/public 为唯一前端源码）
│   └── app/src/main/kotlin/tvrc/app/
│       ├── MainActivity.kt            # 轻量 WebView 壳（约 120 行，替代原 1704 行手写 View）
│       └── LocalWebServer.kt          # 127.0.0.1 本地 HTTP + SSE 桥接层（映射 /api/* 到 Kotlin 后台）
└── TVRC-web/                          # 网页版控制台与唯一前端源码（零第三方依赖 Node.js 22 + PWA）
    ├── server.mjs                     # HTTP 控制面 (127.0.0.1:8108) + 局域网媒体中继 (0.0.0.0:8100)
    ├── lib/
    │   ├── bili.mjs                   # B 站解析/API（直播、FLV 预检、buvid3/4、BV/多 P、合集/系列/收藏夹、medialist type=1 UP 主全量游标分页、短链、主播名缓存）
    │   ├── youtube.mjs                # 可选 yt-dlp 集成：YouTube 频道/列表/单视频导入 + 零 ffmpeg 720p HLS 双轨中继（*.googlevideo.com 严格白名单防 SSRF）
    │   ├── playback_guard.mjs         # 请求票据闸门 (PlaybackRequestGate)、单流直播恢复 (LivePlaybackTracker)、点播断流恢复 (VideoRelayRecovery)
    │   ├── store.mjs                  # 原子 JSON 持久化 (data/state.json)、配置校验、旧版 config.json 迁移、错误码表、诊断包导出
    │   ├── engine.mjs                 # 播放状态机、ADB 串行队列锁、节目单调度、监控抢播、重启队列续播、真实状态探测、SSE
    │   └── tv_probe.mjs               # pidof/ps 存活、dumpsys media_session（含标题/进度）、前台应用、/24 扫描、U 盘 -print0 扫描与 tv-local:// 校验
    ├── public/
    │   ├── index.html                 # 单页壳（桌面侧栏 + 移动底栏 + 设置/监控/节目单/本地视频/截图弹窗 + PWA）
    │   ├── styles.css                 # 深色极简主题样式（B 站粉 #FB7299 强调色）
    │   ├── app.js                     # 纯原生 ES Module 前端，SSE 驱动无整页闪烁
    │   ├── manifest.json              # PWA 安装清单（支持添加到手机主屏幕）
    │   ├── sw.js                      # PWA Service Worker（不缓存 /api/* 与 SSE）
    │   └── icon.svg                   # 应用图标
    └── data/
        └── state.json                 # 运行期状态数据（含内容库、节目单、监控、配置、日志、resumeMap）
```

---

## 2. 整体网络与控制架构

```mermaid
flowchart LR
    U["用户浏览器 / 手机"] -->|"HTTPS *.cdcy6.cn"| E["云端 85.189.59.8\nedge-proxy (nginx)"]
    E -->|"http://127.0.0.1:19000"| T["SSH 反向隧道\nlocal-gateway-tunnel.service"]
    T -->|"127.0.0.1:19000"| C["本机 Docker\nlocal-gateway (Caddy)"]
    C -->|"Host: tvrc.cdcy6.cn\nflush_interval -1"| W["tvrc-web.service\nNode 22 (127.0.0.1:8108)"]
    W -->|"ADB TCP :5555\n/home/wsy/.local/bin/adb"| TV["局域网电视\n(mpv)"]
    TV -->|"HTTP 拉流\n/live /video"| R["局域网媒体中继\n(0.0.0.0:8100)"]
    R --> W
    W -->|"HTTPS"| B["B 站 API / CDN"]
```

### 关键设计点
- **云端无需额外改动**：`agent@85.189.59.8` 上的 `edge-proxy` 已有 `*.cdcy6.cn` 泛域名 HTTPS 证书，并统一反代至 `http://127.0.0.1:19000`（经 `local-gateway-tunnel.service` 回到本机 Caddy）。
- **控制面与媒体面物理隔离**：
  - `127.0.0.1:8108`：网页 UI 与 `/api/*` 控制接口（仅通过本机 Caddy 暴露给 `tvrc.cdcy6.cn`）。
  - `0.0.0.0:<config.port>`（默认 `8100`）：**仅**暴露 `/status`、`/live`、`/live.flv`、`/video`、`/yt/*`（YouTube HLS 中继，严格 `*.googlevideo.com` 白名单），供局域网电视 `mpv` 拉流，不暴露管理界面或 `/api/*`。
  - 直播中继**禁发 `Range`**；点播中继透传 `Range`（支持 `206`）。
- **ADB 已本机免 sudo 安装**：官方 Google `platform-tools`（`adb 1.0.41 / 37.0.3`）位于 `/home/wsy/.local/platform-tools/adb`，已软链至 `/home/wsy/.local/bin/adb`。

---

## 3. 服务与重要配置文件

| 组件 | 位置 / 命令 | 说明 |
|---|---|---|
| 网页后端服务 | `~/.config/systemd/user/tvrc-web.service` | `systemctl --user restart tvrc-web.service`（已 `enable`） |
| 反向隧道服务 | `~/.config/systemd/user/local-gateway-tunnel.service` | 复用现有隧道 `agent@85.189.59.8:2222` → `127.0.0.1:19000` |
| 本机网关路由 | `/home/wsy/.config/local-gateway/Caddyfile` | 新增了 `@tvrc host tvrc.cdcy6.cn`（含 `flush_interval -1` 保 SSE/流媒体不缓冲） |
| 重载网关命令 | `docker exec local-gateway caddy reload --config /etc/caddy/Caddyfile` | 改动 Caddyfile 后必须先 `validate` 再 `reload` |
| 云端反代配置 | `agent@85.189.59.8:/home/wsy/edge-proxy/nginx/default.conf` | **只读参考，勿轻易修改**（共享多业务） |
| 状态数据 | `/home/wsy/TVRC/TVRC-web/data/state.json` | 原子写（`.tmp` → `rename`）；当前 `control_mode: "adb"`，`tv: ""` |

### 权限现状
- 本机 `sudo` **需要交互密码**（不要假设有免密 sudo）。
- 本机 `docker` 命令**可直接执行**（无需 sudo）。
- `ssh agent@85.189.59.8`（端口 2222，密钥 `/home/wsy/.ssh/cdcy6`）已配好且云端 `sudo -n` 免密。

---

## 4. 后端模块与主要 API

| 方法 & 路径 | 说明 |
|---|---|
| `GET /api/health` | 健康检查与构建标识 |
| `GET /api/state` | 全量状态快照（含 `meta`、`config`、`library`、`schedules`、`monitors`、`playback`、`relay`、`adb`、`tvProbe`、`traces`、`records`） |
| `GET /api/events` | SSE 实时状态推送（`event: state`） |
| `POST /api/import` | 批量导入（直播间号/URL、BV、多 P、合集/系列/收藏夹、`space.bilibili.com/<mid>` WBI 投稿、`b23.tv` 短链、分享文案、直链/旧网页） |
| `POST /api/library/import-local` | 将扫描到的电视本地/U 盘视频以 `tv-local://<host>:<port><path>` 强绑定地址导入内容库 |
| `POST /api/library/:id/favorite` / `DELETE /api/library/:id` | 收藏切换 / 删除并同步清理节目单引用 |
| `POST /api/playback/{start,stop,next,prev,retry,random-favorite,jump}` | 播放状态机控制（直播切换前做 FLV 文件头预检；抢播先停旧播放器再起播；支持队列跳转与 `startFromZero`） |
| `PUT /api/playback/repeat` / `DELETE /api/playback/resume?key=...` | 切换当前队列循环 / 清除指定条目断点续播进度 |
| `POST /api/schedules` / `PUT|DELETE /api/schedules/:id` / `POST .../{toggle,run}` | 节目单 CRUD（`days: []` 表示仅一次，执行后自动关闭；支持 `wake` 下发） |
| `POST /api/monitors` / `PATCH|DELETE /api/monitors/:roomId` / `POST /api/monitors/check-now` | 开播监控（含 `priority`、`allowOverride`、`autoWake`） |
| `PUT /api/config` | 保存配置（支持部分字段更新不覆盖 `control_mode`；修改 `port` 自动重绑 `:8100`；支持 `auto_resume` / `idle_content_id` / `idle_random_favorite`） |
| `POST /api/config/migrate-legacy` | 旧版二代 Termux `config.json` 幂等迁移（`8099→8100`、数值收敛、`setup_seen→wizard_completed`，支持预览或 `apply: true`） |
| `POST /api/tv/connect` | TCP 探测 + `adb connect` + `unauthorized` 授权检测（传 `save: true` 可同时持久化电视地址） |
| `POST /api/tv/key` | 安全白名单 ADB 遥控按键（唤醒、播放/暂停、快进/快退、音量±、静音、返回、主页等） |
| `POST /api/tv/probe` | 立即执行 `pidof/ps` + `dumpsys media_session`（含标题/进度/时长）+ 前台窗口探测 |
| `GET /api/tv/screenshot` | `adb exec-out screencap -p` 返回当前电视画面 PNG |
| `POST /api/tv/scan` | 多通道局域网自动发现：`adb mdns services`（含无线调试动态端口）+ `/24:5555` 与邻居多端口 + SSDP 友好名 + 本机 IEEE OUI 厂商/随机 MAC/反向 DNS/特征端口 + ICMP 连通性，独立返回 `unreachableDevices` |
| `POST /api/tv/local-media` | 通过 ADB 扫描 `/storage`、`/mnt/media_rw`、`/sdcard/Movies|Download` 视频文件 |
| `POST /api/selftest` / `POST /api/tvs/check` | 系统自检 / 多台电视批量 TCP 检测 |
| `GET /api/diagnostics/export` / `POST /api/diagnostics/clear` | 脱敏诊断包导出 `.txt` / 清空 |
| `GET /api/auth/status` / `POST /api/auth/{login,logout,set-pin}` | 可选访问口令锁（当前默认未开启） |
| `GET /api/proxy/cover?url=...` | B 站封面防盗链代理（严格白名单：`*.hdslb.com` / `*.bilivideo.com`，防 SSRF） |

---

## 5. 前端结构与用户明确要求的 UX 铁律（接手必读）

> 以下几条是用户在本轮对话中**反复强调并拍板**的，改 UI 或移植到安卓端时**严禁违背**：

1. **「功能完整，但简洁」**
   - 不要为了简洁把必要的实机功能砍掉（探测、看门狗、截图、扫描电视、U 盘视频、监控三开关、节目单排序、连播收藏、空闲停止都必须保留）。
   - 也不要把低频参数/调试信息/长说明文案堆在主界面上。
2. **「空闲 / 播放状态」的位置已定案，不要再挪回内容区上方或底部做独立横栏**
   - **桌面端**：左侧栏导航为 **`正在播放` / `内容库` / `节目单` / `监控`**（`正在播放` 是独立页面，含封面/实时电视画面双模式、5s 自动抓图、实机状态四宫格、进度与从头播、队列点击跳转、报错诊断、3×3 遥控面板、空闲快速开播）。状态小字（`● 空闲` / `播放中` / `异常`）放在品牌名正下方；只有起播/出错且不在「正在播放」页时才显示侧栏迷你控制卡。
   - **手机端**：底部导航栏 5 项（**`播放 / 内容库 / 节目单 / 监控 / 设置`**）；状态小字紧挨顶栏 `TVRC` 右侧；只有起播/出错且不在「正在播放」页时才在底栏上方浮出迷你控制条。
   - **原因**：放在内容区顶部或底部会在「内容库 / 节目单 / 监控」三个标签页重复出现同一块横栏。
3. **「设置」位置已定案**
   - **桌面端**：放**左侧栏左下角**（带连接状态小圆点），顶栏右上角留空（仅开启口令锁时显示 `锁定`）。
   - **手机端**：放在底部导航栏第 5 项（`播放 / 内容库 / 节目单 / 监控 / 设置`）。
   - **自动弹窗**：打开网页且 `config.tv` 为空（且非 `demo` 模式）时自动弹出「设置」窗口；关闭后可随时从左下角/底栏打开。
4. **「设置」弹窗里只露核心项**
   - 默认打开即**自动扫描局域网**（跳过 `docker0`/TUN 虚拟网卡），展示丰富设备信息（主机名/友好名、IEEE OUI 厂商或随机 MAC、延迟、特征端口标签：`小米电视` / `Google Cast` / `AirPlay` / `打印机` / `SMB/共享` / `Web` / `网关`），提供分类筛选（`全部` / `可连接` / `疑似电视` / `在线` / `不可达`）与关键字过滤，并将**不可达/离线地址独立分组显示**；`手动输入地址与端口` 默认折叠。
   - `直播画质`、`换台间隔`、`监控间隔`、`本机拉流地址`、`控制模式`、`中继端口`、`空闲停止`、`mpv 包名/Activity`、`运行自检`、`中继统计`、`多台电视检测`、`访问口令`、`诊断日志` 全部收进默认折叠的 **`高级与调试`**。
5. **严禁出现重复标题或重复按钮**
   - 顶栏已有 `<h1>节目单</h1>`，内容区里不要再放 `<h2>节目单</h2>`。
   - 全局顶栏不要放与监控页重复的刷新按钮。
   - 监控列表行保持精简，`高优抢播` / `允许覆盖手动停止` / `自动唤醒电视` 收纳在每条的 **`选项`** 弹窗中。
6. **避免静态资源缓存错配**
   - `server.mjs` 已对静态资源返回 `Cache-Control: no-store, no-cache, must-revalidate`。
   - 每次修改 `public/app.js` 或 `public/styles.css` 后，记得同步递增 `public/index.html` 里的 `?v=...` 版本号（当前 `?v=20261222p`）。

---

## 6. 下一个 AI 接手后的验证与避坑清单

1. **改前端必须截图亲眼确认，不要盲改代码**：
   - 本机已有可用 Playwright：`/home/wsy/douyin-lead-platform/.venv/bin/python`
   - 每次 UI 改动后截桌面端（`1280×800` 三页 + 弹窗）和手机端（`390×844`）图并检查 `pageerror` / `console.error`。
   - 注：Antigravity 自带的 `browser` 子代理依赖本机 Chrome DevToolsActivePort，当前环境未开 Chrome 远程调试会连不上，直接用上面的 Playwright Python 环境最快。
2. **改 JS/HTML 后做一致性与语法检查**：
   - 对 `TVRC-web` 下全部 `.mjs`/`.js` 跑 `node --check`。
   - 校验 `app.js` 内所有 `$('#id')` 在 `index.html` 中均存在、无重复 `id`。
   - 修改后端代码后执行 `systemctl --user restart tvrc-web.service`。
3. **不要碰无关服务**：
   - `local-gateway` Caddyfile 里还有 `douyin.cdcy6.cn`、`bitwarden.cdcy6.cn`，修改时只动 `@tvrc` 段。
   - `85.189.59.8` 上的 `edge-proxy`、`discourse`、`persona`、`forgejo` 均勿改动。
4. **已知待办 / 未真机验证项**：
   - **安卓端单前端统一已完成源码改造、契约对齐与编译验证（`TVRC-andrive`）**：已改为 `WebView` 壳 + `LocalWebServer`（`127.0.0.1`），`app/build.gradle.kts` 构建时自动同步 `../TVRC-web/public` 到 `build/generated/webAssets/web/`，并已删除无用的 `Ui.kt` 与 8 个旧手写 View Robolectric UI 测试。本机已免 `sudo` 安装 Temurin JDK 17（`/home/wsy/.local/jdk-17`）与 Android SDK 35 / Build Tools 35.0.0（`/home/wsy/.local/android-sdk`，复用 `~/.local/platform-tools`），并生成 `TVRC-andrive/local.properties`。已补齐 `LocalWebServer.kt` 与 `TVRC-web` 前后端 API 契约差异，并同步修复 `AdbTransport.isAlive(pkg)` 的 Android 6.0.1 `toybox pidof` 误报缺陷；通过 `:core:test`（231/231）、`:app:testDebugUnitTest`（69/69）与 `:app:assembleDebug`（`app-debug.apk`，`1.4 MB`，含最新 `app.js?v=20261222p`）。

### 6.5 自动化测试套件（均隔离运行，不污染 `data/state.json` 或真机）

```bash
# 1. TVRC-web 单元测试 + HTTP 控制面与局域网中继集成测试（31/31）
cd /home/wsy/TVRC/TVRC-web && /home/wsy/.local/bin/node --test test/*.test.mjs

# 2. 前后端 E2E 测试（桌面 1280×800 + 手机 390×844，独立临时目录 + mock B 站）
/home/wsy/douyin-lead-platform/.venv/bin/python /home/wsy/TVRC/TVRC-web/test/e2e_playwright.py

# 3. TVRC-andrive 全量 JVM / Robolectric 单测 + APK 打包
cd /home/wsy/TVRC/TVRC-andrive && JAVA_HOME=/home/wsy/.local/jdk-17 bash ./gradlew "-Dorg.gradle.java.home=/home/wsy/.local/jdk-17" :core:test :app:testDebugUnitTest :app:assembleDebug --no-daemon
```

#### 本轮 TDD 捕获并修复的真实缺陷
- `TVRC-web/lib/bili.mjs`：`parseSource` 现于正则与短链匹配前拒绝含 `username`/`password` 的 URL；`getUpSpaceAll` 改为首选 B 站 `x/v2/medialist/resource/list?type=1` 游标分页（`oid=0, ps=100` → `oid=last.id, otype=2, ps=50`）彻底规避 `wbi/arc/search` 的 `HTTP 412` 风控并自动提取 UP 主昵称（实测 `mid=23191782` 从 `30` 条修复为 **`1694/1694` 条 / `3.45s`**）。
- `TVRC-web/lib/store.mjs`：`validateConfig` 严格校验 `cfg.tv` 主机名字符与端口后缀（拒绝 `:notaport`、越界端口及含空格地址）。
- `TVRC-web/lib/tv_probe.mjs`：修复 `parseMediaSession` 的 `metaDescRe` 残留 `size=<N>` 问题；抽出 `filterUnreachableArpEntries` 保证无 MAC 的 `FAILED`/`INCOMPLETE` ARP 占位不混入 `unreachableDevices`。
- `TVRC-web/server.mjs`：非法 JSON / 超大请求体改为返回 `400` / `413`（原为 `500`）；`PUT /api/config` 不再将非法 `control_mode` 静默改为 `demo`；`:8100` 中继面移除 `/api/status` 仅保留 `/status`、`/live`、`/live.flv`、`/video`；`serveStatic` 补齐 `path.sep` 边界校验。
- `TVRC-web/public/app.js`：`doImport` 全失败返回 HTTP `400` 时展示每条输入的真实失败原因（而非笼统的 `请求失败 (400)`），`index.html` 同步递增至 `?v=20261222p`。
- `TVRC-andrive`：`LocalWebServer.kt`、`Engine.kt`、`PlaybackMemory.kt`、`MainActivity.kt` 完成与 `TVRC-web` API 契约对齐及 `shouldOverrideUrlLoading` 仅放行 `http://127.0.0.1|localhost`；`Engine.kt` 同步改用 `medialist type=1` 游标分页拉取 UP 主全部投稿；`AdbTransport.kt` 同步修复 `isAlive(pkg)` 防御 Android 6.0.1 `toybox pidof` 误报全系统 PID 并增加包名边界与 `grep` 过滤。
   - **实机电视联调（已完成首轮全链路验收，详见 [FIELD_TEST_REPORT.md](file:///home/wsy/TVRC/FIELD_TEST_REPORT.md)）**：已接入 **小米电视 `MiTV4C`（`192.168.10.139:5555`，Android `6.0.1` / API `23`，`1280×720`，`is.xyz.mpv 2025-08-25-release`）** 并完成全链路实测。已现场发现并修复 6 项 ROM 兼容与可靠性问题（并补充回归单测）：
     - `adb shell am start -d <mediaUrl>` 未加引号导致 `&cid=...` 被远端 `/system/bin/sh` 解析为后台符 → 已用 `shQuote()` 转义
     - Android 6.0.1 `toybox pidof <pkg>` 忽略参数打印全系统 160+ PID 且 `exit=0` → 已改为 `(ps -A 2>/dev/null; ps 2>/dev/null) | grep -F` 并在 `parseProcessAlive` 增加 `<= 8` PID 防御与包名边界正则
     - 小米电视 `/system/bin/screencap -p` 开头混入 9 字节 `argc: 2 \n` 导致 PNG 损坏 → 已新增 `stripPngPrefix()` 截齐 `\x89PNG\r\n\x1a\n` 魔数（实测直播/点播均高清出画无 DRM 黑屏，耗时 `4~6.5s`）
     - `connectTv()` 新增 `offline` 僵死传输自动 `adb disconnect` + 重连与明确提示
     - `statusText` 将 `mpvInForeground === false` 提至 `已暂停` 前（输出 `已被切走 (<pkg>) · 已暂停`）；`resumeMap.durationMs` 在 Android 6.0.1 `dumpsys media_session` 缺失 `DURATION` 时 fallback 至 `current.durationMs`
     - `scanLanForAdb()` 默认超时 `350ms → 600ms`，并对 `savedTv` 补充 `1200ms` 定向复测
     - 已实测验证：`--ei position <ms>` 在 `is.xyz.mpv 2025-08-25-release` 上**原生生效**；3×3 全部 9 个遥控按键生效；`find -print0` 在 Android 6.0.1 toybox 上正常扫描中文/空格/`#` 文件名；`LivePlaybackTracker` 强杀恢复、多 P 队列、节目单到点自动关闭、重启续播与手动停止后不续播均通过。
     - **待插 U 盘复测**：当前电视未插 U 盘（`/mnt/media_rw` 为 `Permission denied`）；`tv-local://` 已验证扫描/导入/拉起，后续插入真实 U 盘后可复测 `sm list-volumes public` 与长时间本地播放。
   - **可选增强（按用户需要决定）**：
     - 是否清空 `data/state.json` 中的示例直播间（`live-21452505`、`live-6` 与监控 `21452505`）
     - 是否为 `tvrc.cdcy6.cn` 开启网页访问口令锁（当前默认未开启）
     - `TVRC-web` 后台能力已与 `TVRC-andrive` 对齐（含 WBI UP 主空间导入、请求票据与单流直播/点播恢复、队列重启续播、`tv-local://` 地址强绑定、`-print0` 增强 U 盘扫描、ADB 串行队列锁、旧版 `config.json` 迁移）；仅安卓端原生 `ForegroundService`/`WakeLock`/`BootReceiver` 由 `systemd` 替代
