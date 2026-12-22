# TVRC 网页端真机联调报告

> 联调日期：2026-12-22
> 构建标识：`alpha.13-live-recovery-v2-web`
> 线上地址：`https://tvrc.cdcy6.cn`
> 控端主机：`192.168.10.55`（`enp5s0`）· `tvrc-web.service`（`127.0.0.1:8108` 控制面 + `0.0.0.0:8100` 局域网媒体中继）

---

## 一、目标真机环境

| 项目 | 实测值 |
|---|---|
| 主机名 / 设备名 | `MiTV4C-f886976207c661ab`（MAC `0C:9A:42:E8:EA:BF`，特征端口 `6095` 小米电视） |
| 局域网地址 | `192.168.10.139:5555`（`ping` 0% 丢包，min `2.74 ms` / avg `15.99 ms`） |
| 机型 / 品牌 / 代号 | `MiTV4C` / `Xiaomi` / `matrix` |
| 系统版本 / SDK | Android `6.0.1`（API `23`），`Xiaomi/matrix/matrix:6.0.1/MHC19J/1266:user/release-keys` |
| CPU ABI / 屏幕 | `armeabi-v7a` / `1280x720`（density `213`） |
| 播放器 | `is.xyz.mpv` `2025-08-25-release`（`versionCode=8043`, `targetSdk=35`），`READ/WRITE_EXTERNAL_STORAGE: granted=true` |
| 其它预装播放器 | `com.xiaomi.mitv.tvplayer`, `com.mitv.videoplayer`, `com.mitv.mivideoplayer` |
| ADB 工具 | `/home/wsy/.local/bin/adb`（免 sudo） |

---

## 二、真机发现并已直接修复的 Bug（共 6 项）

| # | 严重度 | 问题现象与根因 | 修复位置与方案 |
|---|---|---|---|
| 1 | **P0 致命** | **点播/多 P URL 的 `&cid=...` 被远端 shell 截断**：`am start -d http://...:8100/video?bvid=...&cid=... -n is.xyz.mpv/.MPVActivity` 未加引号，电视 `/system/bin/sh` 将 `&` 解析为后台执行符，丢失 `cid` 和 `-n`，导致所有点播与多 P 无法起播。 | [engine.mjs](file:///home/wsy/TVRC/TVRC-web/lib/engine.mjs)：新增 `shQuote()`，对 `am start` 的 `-d`（`mediaUrl`）与 `-n`（`mpv_activity`）安全加单引号。 |
| 2 | **P0 致命** | **Android 6.0.1 `toybox pidof` 忽略参数返回全系统 PID**：`pidof is.xyz.mpv` 在该 ROM 上打印全系统 160+ 个 PID 且 `exit=0`，导致停止/强杀后仍误报 `mpvAlive: true`，破坏状态探测与 `VideoRelayRecovery`。 | [engine.mjs](file:///home/wsy/TVRC/TVRC-web/lib/engine.mjs) `probeTvState()` 改为 `(ps -A 2>/dev/null; ps 2>/dev/null) \| grep -F ${quotedPkg} \| grep -v grep \|\| true`；[tv_probe.mjs](file:///home/wsy/TVRC/TVRC-web/lib/tv_probe.mjs) `parseProcessAlive()` 增加 PID 数量上限（`<= 8`）与包名边界正则。 |
| 3 | **P1 高** | **小米电视 `screencap -p` 输出混入 9 字节 debug 前缀 `argc: 2 \n`**：导致 `/api/tv/screenshot` 返回非标准 PNG（`file` 识别为 `data`），浏览器无法渲染实时电视画面。 | [tv_probe.mjs](file:///home/wsy/TVRC/TVRC-web/lib/tv_probe.mjs) 新增 `stripPngPrefix(buf)` 查找 `\x89PNG\r\n\x1a\n` 魔数切片；[engine.mjs](file:///home/wsy/TVRC/TVRC-web/lib/engine.mjs) `captureTvScreenshot()` 剥离前缀后返回。 |
| 4 | **P2 中** | **`connectTv()` 未特判 `offline` 僵死传输**：现场初始为 `192.168.10.139:5555 offline`，旧逻辑直接落入通用失败分支。 | [engine.mjs](file:///home/wsy/TVRC/TVRC-web/lib/engine.mjs) `connectTv()` 检测 `offline` 后自动执行 `adb disconnect` + 重连一次，并给出明确中文提示。 |
| 5 | **P2 中** | **按 `HOME` 切后台后状态文案被 `已暂停` 掩盖**：`mpv` 退后台自动 pause（`state=2`），旧优先级返回 `已暂停` 而非 `已被切走 (com.mitv.tvhome)`；另 Android 6.0.1 `dumpsys media_session` 不输出 `DURATION`，导致 `resumeMap.durationMs` 为 `0`。 | [engine.mjs](file:///home/wsy/TVRC/TVRC-web/lib/engine.mjs)：将 `mpvInForeground === false` 提至 `session?.state === 2` 前并拼接为 `已被切走 (<pkg>) · 已暂停`；`resumeMap.durationMs` fallback 使用 `current.durationMs`。 |
| 6 | **P3 低** | **局域网扫描 Wi-Fi 偶发漏检已保存电视**：Playwright `设置` 弹窗实测时 `fastTcpProbe(ip, 5555, 350)` 偶发超时，把 `192.168.10.139` 误归类为 `疑似电视（尚未开调试）`。 | [tv_probe.mjs](file:///home/wsy/TVRC/TVRC-web/lib/tv_probe.mjs)：`scanLanForAdb()` 默认超时放宽至 `600ms`，并对 `savedTv` 补充 `1200ms` 定向复测。另在 `runSelfTest()` 文案中补明 `/live、/video（及 /relay/live、/relay/video）`。 |

---

## 三、全链路实测清单与结果

### 1. 连接与基础环境

| 测试项 | 结果 | 原始输出 / 耗时 / 证据 |
|---|---|---|
| 排查 `offline` 状态 | **Pass** | `adb disconnect 192.168.10.139:5555 && adb connect 192.168.10.139:5555` → `unauthorized transport_id:4/5` → 用户电视端允许后 → `device product:matrix model:MiTV4C device:matrix transport_id:5` |
| 局域网扫描与一键连接保存 | **Pass** | `POST /api/tv/scan` 识别 `MiTV4C-f886976207c661ab`（`192.168.10.139:5555`、`小米电视`，耗时 `3.9s~5.0s`）；`POST /api/tv/connect`（`save: true`）成功持久化 `config.tv` 并变绿 |
| 系统自检 `POST /api/selftest` | **Pass** | 8/8 全绿：B 站接口 `86ms`、本机 `192.168.10.55`、HTTP 中继、电视 TCP `4ms`、本机 ADB CLI、ADB 授权、`is.xyz.mpv` 已安装、内容库 |
| 电视侧访问媒体中继 `:8100/status` | **Pass** | 电视端无 `curl`，用 `wget -qO- -T 5 http://192.168.10.55:8100/status` 返回 `{"ok":true,"schemaVersion":1,"capabilities":["live","video","status"],"rooms":[6,21452505]}` |

### 2. 真实状态探测与截图

| 测试项 | 结果 | 原始输出 / 耗时 / 证据 |
|---|---|---|
| 空闲态 `dumpsys media_session` / 窗口 / `ps` | **Pass** | `0 Sessions`，`mCurrentFocus=com.mitv.tvhome/...MainActivityUserMode`；修复 `pidof` bug 后停止态探测准确返回 `mpvAlive: false`, `session: null` |
| 播放中 `dumpsys media_session` | **Pass** | `mpv is.xyz.mpv/mpv`，`active=true`，`state=PlaybackState {state=3, position=17000, ...}`，`metadata:size=5, description=live?room=545068, null, null`（点播为 `video?bvid=BV1GJ411x7h7&cid=137649199`，注意 ROM **不输出** `DURATION`） |
| 暂停态 `dumpsys media_session` | **Pass** | 按 `PLAY_PAUSE` 后 `state=2, position=34000`，探测返回 `stateLabel: "暂停"`, `statusText: "已暂停"` |
| `GET /api/tv/screenshot`（桌面 & 播放中） | **Pass** | **修复 `argc: 2 \n` 前缀后**直接返回标准 `PNG image data, 1280 x 720, 8-bit/color RGBA`：桌面 `230 KB / 1.21s`、直播 A `1.35 MB / 6.10s`、直播 B `1.49 MB / 6.50s`、点播 `743 KB / 4.19s`；**均无黑屏/DRM 遮挡**，画面清晰 |

### 3. 直播播放、中继与抢播

| 测试项 | 结果 | 原始输出 / 耗时 / 证据 |
|---|---|---|
| 直播 A（`545068` 老实憨厚的笑笑）起播 | **Pass** | FLV 预检 `458ms`（`d1--cn-gotcha04.bilivideo.com`, `qn=250`, `avc`）；`activeStreams: 1`，`totalBytes` `1,862,730 → 2,481,080`；`mpv` 高清出画 |
| 切到直播 B（`21686237` 央视新闻）与流量累计 | **Pass** | 预检 `334ms`；旧流结束 `21,541,824 B` + 新流活跃 `1,490,340 B` = `totalBytes 23,032,164 B`，**零双倍累计**；旧流断开未打断新流 B |
| 切走桌面状态显示 | **Pass** | 按 `HOME` 后（修复后）返回 `foregroundPkg: "com.mitv.tvhome"`, `mpvInForeground: false`, `statusText: "已被切走 (com.mitv.tvhome) · 已暂停"` |
| 抢播失败保护 / `allowOverride` / `autoWake` | **Pass（真机实测 + 单测）** | 隔离 `TvrcEngine` 直连小米电视 `192.168.10.139:5555` 实测：① 直播 A（`545068`）播中抢播离线 C（`21452505`）→ `preserved: true, forceStopSent: false, current: 545068`；② `USER_STOP` 后 `allowOverride: false` 监控 → 保持 `IDLE`；③ `allowOverride: true, autoWake: false` 监控 → `forceStop: true, amStart: true, wakeup: false`，电视实测确认播 B（`live?room=21686237`）；④ `autoWake: true` 切回 A → `forceStopBeforeStart: true, wakeup: true` |
| 强杀 `mpv` 自动恢复（`LivePlaybackTracker`） | **Pass** | 对直播 A 执行 `am force-stop is.xyz.mpv` → 探测 `播放器已退出` → 连续 2 次确认 → `直播恢复 (EOF)，第 1/3 次` → 自动重开，恢复后 `recoveryCount: 1, lastTrigger: "recovery", playing: true, positionMs: 18000` |

### 4. 点播、断点续播、队列与遥控按键

| 测试项 | 结果 | 原始输出 / 耗时 / 证据 |
|---|---|---|
| `206` Range 拉流 | **Pass** | `curl -H "Range: bytes=0-1023" http://192.168.10.55:8100/video?bvid=BV1GJ411x7h7&cid=137649199` 返回 `HTTP/1.1 206 Partial Content`, `Content-Range: bytes 0-1023/51973319` |
| 单 P 点播 `BV1GJ411x7h7`（`shQuote` 修复后） | **Pass** | `session.title: "video?bvid=BV1GJ411x7h7&cid=137649199"`，`playing: true`，画面与进度正常 |
| 断点续播 `--ei position <ms>` | **Pass** | 播 > 15s 后停止，`state.json` 落盘 `resumeMap["BV1GJ411x7h7:137649199"] = {positionMs: 25000, durationMs: 213000}`；再播 6s 后 `positionMs: 27000`；另实测直传 `--ei position 95000` 后 `position=96000` 且截图确认已跳转至 1m35s 画面 |
| 「从头播」`startFromZero: true` | **Pass** | 6s 后 `positionMs: 4000`（成功跳过 25s 断点） |
| 多 P 视频 `BV1ys411472E`（16 P）队列控制 | **Pass** | `start`（`idx=0` P1）→ `next`（`idx=1` P2）→ `prev`（`idx=0` P1）→ `jump 2`（`idx=2` P3）→ `repeat: true` 全部通过 |
| 3×3 遥控按键逐键实测 | **Pass（9/9）** | `PLAY_PAUSE (85)` 播放↔暂停；`SEEK_FWD (90)` `13s→82s`；`SEEK_BACK (89)` `82s→27s`；`VOLUME_DOWN (25)` `15→14`；`VOLUME_UP (24)` `14→15`；`VOLUME_MUTE (164)` `false→true→false`；`BACK (4)` 退出播放器回桌面；`HOME (3)` 切桌面；`WAKEUP (224)` 保持 `Awake / state=ON` |

### 5. 节目单、本地视频与重启续播

| 测试项 | 结果 | 原始输出 / 耗时 / 证据 |
|---|---|---|
| 「仅一次」多内容节目单到点触发 | **Pass** | 创建 `10:39` 节目单（`days: []`，`itemIds: ['live-21686237', 'video-BV1GJ411x7h7']`），`10:39:00` 准时触发，执行后自动 `enabled: false`, `lastRunKey: "2026-12-22 10:39"`，队列长度 `2` |
| 电视本地视频扫描（无 U 盘） | **Pass** | `ROOT: /sdcard/Movies`, `/sdcard/Download`, `/sdcard/DCIM`；`find -print0` 在 Android 6.0.1 toybox 可用；`/mnt/media_rw` 为 `Permission denied`（未插 U 盘） |
| 中文/空格/`#` 本地文件扫描与 `tv-local://` 导入 | **Partial** | 推送 `/sdcard/Download/测试 视频 #1.mp4` 后扫描准确返回 URL 编码的 `tv-local://192.168.10.139:5555/sdcard/Download/%E6%B5%8B%E8%AF%95%20%E8%A7%86%E9%A2%91%20%231.mp4` 并成功导入与拉起 `mpv` 前台（`mpvInForeground: true`, `mpvAlive: true`）；但测试脚本约 3s 即探测并删除文件，未捕获到 `session` 出画确认（已确认 `is.xyz.mpv` 拥有 `READ_EXTERNAL_STORAGE` 权限） |
| 服务重启自动续播 | **Pass** | 播放中 `systemctl --user restart tvrc-web.service`，2.5s 后日志记录 `服务重启后自动续播队列（共 1 项）` 并成功恢复 `BV1GJ411x7h7`（`positionMs: 122000`） |
| 手动停止后重启不得续播 | **Pass** | `POST /api/playback/stop` 后重启服务，5s 后仍为 `state: IDLE`, `current: null` |

### 6. 前端 Playwright 验收与公网校验

- **`TVRC-andrive` 同步修复与构建验证**：在 [AdbTransport.kt](file:///home/wsy/TVRC/TVRC-andrive/core/src/main/kotlin/tvrc/core/adb/AdbTransport.kt) 中同步修复 `isAlive(pkg)`（规避 Android 6.0.1 `toybox pidof` 吐全系统 PID 误报，并补充 `grep` 过滤与包名边界正则），新增回归单测；执行 Gradle 全量验证通过：`:core:test` **231/231**、`:app:testDebugUnitTest` **69/69**、`:app:assembleDebug` 成功生成 `app-debug.apk`（`1.4 MB`，内含最新 `?v=20261222p` 前端资源）。
- **Playwright 验收**：`e2e_playwright.py` 全部通过；真机桌面端 `1280×800` 与手机端 `390×844` 全部 **`overflow=False`**、**`PAGE_ERRORS: []`**、**`CONSOLE_ERRORS: []`**。
- 网页端「电视画面」切换实测：点击 `#btnStageScreen` 后，`#npScreenImg` 成功加载 `blob:` PNG，**`naturalWidth=1280, naturalHeight=720`**，`errs: []`。
- 局域网扫描修复复测：`POST /api/tv/scan` 稳定识别 `found: ['192.168.10.139:5555']`（耗时 `5.05s`）。
- 单元测试：`node --test test/*.test.mjs` → **29 / 29 通过**（约 `450ms`）。
- 语法检查：全部 `.mjs` / `.js` `node --check` 零报错。
- 公网校验：`https://tvrc.cdcy6.cn/api/health` → `HTTP 200`（`alpha.13-live-recovery-v2-web`）；`https://tvrc.cdcy6.cn/` → `HTTP 200`（`1.03s`）。

---

## 四、剩余边界与后续建议

1. **外置 U 盘实插场景**：当前电视未插 U 盘，`/mnt/media_rw` 为 `Permission denied`；后续插入真实 U 盘后建议再测一次 `sm list-volumes public` 与 `tv-local://` 长时间播放确认。
2. **数据清理状态**：测试期间新增的临时直播间、点播/多 P、本地视频条目与 `10:39` 临时节目单已全部清理；`data/state.json` 已从 [state.json.bak.fieldtest](file:///home/wsy/TVRC/TVRC-web/data/state.json.bak.fieldtest) 还原，并保留已授权的 `config.tv = "192.168.10.139:5555"`（`control_mode: "adb"`）。
3. **截图耗时**：小米电视 Android 6.0.1 播放 720p 视频时 `screencap -p` 约需 `4~6.5s`（桌面约 `1.2s`），网页端 5s 自动刷新基本匹配，不建议再缩短轮询间隔。
4. **`is.xyz.mpv` 快进/快退步长**：`KEYCODE_MEDIA_FAST_FORWARD (90)` 与 `REWIND (89)` 在默认配置下步长约 `60s`（大步跳转）。
