# TVStationRemote · PR #17 项目交接说明

本包用于开发、代码审查和真机复测。解压后，包含 `settings.gradle.kts` 的目录就是 Android Studio 应打开的项目根目录。

| 项目 | 标识 |
|---|---|
| 上游评审 | [GoodbyeLina/CDCY-BiliTVremotecontroller #17](https://github.com/GoodbyeLina/CDCY-BiliTVremotecontroller/pull/17)，目标分支 `main` |
| 源码快照 | [1e5280be93f21929ea5a74114ec19c56eb089028](https://github.com/linsan0412123-hash/CDCY-BiliTVremotecontroller/commit/1e5280be93f21929ea5a74114ec19c56eb089028) |
| 修复分支 | `linsan0412123-hash:fix/alpha13-live-recovery-schedule` |
| 应用 | `tvrc.app` · `3.0.0-alpha.13` · versionCode 16 · 最低 Android 8.0（API 26） |
| 诊断构建标识 | `alpha.13-live-recovery-v2` |

**识别版本时请看构建标识。** 多个测试包共用 alpha.13 和 versionCode 16。可在「设备 → 导出诊断」生成的文本中查找「构建标识」。本次交付对应 PR 提交，拉取上游 main 前请确认 PR 是否已合并。

## 1　交接范围

源码包包含 `app/`、`core/` 的生产代码和测试、Gradle Wrapper、构建文件、许可证和本版测试文档。上述文件来自同一提交。压缩包另附此说明和 `SHA256SUMS.txt`。未打包 Git 历史、历史发行物、开发机配置、缓存、签名密钥、原始诊断或用户数据。

| 变更 | 主要文件和评审重点 |
|---|---|
| 直播 A 切至监控直播 B | `Engine.kt`、`LivePlayback.kt`、`AppGraph.kt`、`AdbTvController.kt`。先确认 B 开播并试读 FLV 数据，预检失败保留 A。确认旧播放器停止后才清理原连接。 |
| 后台和息屏恢复 | `LivePlayback.kt`、`Engine.kt`、`PlaybackRelaySupport.kt`。核对当前播放请求、房间、连接和电视状态。旧连接的结束事件不得打断新直播。 |
| 节目单 | `MainActivity.kt`、`Store.kt`。长标题换行，开关独立保存。新节目单未选星期表示仅一次，旧版每天执行的设置保留。 |
| 历史数据兼容 | `WebVideo.kt`、`PlaybackMemory.kt`。已保存的普通网页可复制，节目单和自动续播跳过此类条目。支持媒体直链，未增加网站分享页解析功能。 |
| 电视本地视频 | `TvLocalMedia.kt`。增加外置卷、常见挂载路径和权限诊断。文件与电视地址绑定。 |

应用代码在 `app/src/main/kotlin/tvrc/app/`，核心模块在 `core/src/main/kotlin/tvrc/core/`。对应测试在各模块的 `src/test/`。详见 [验收状态](docs/testing/alpha13-delivery.md) 和 [现场清单](docs/testing/alpha13-field-checklist.md)。

## 2　构建与测试

1. 安装 JDK 17、Android SDK Platform 35 和 Build Tools 35.0.0。项目使用 Gradle Wrapper 8.10.2、Android Gradle Plugin 8.5.2 和 Kotlin 2.0.21。无需单独安装 Gradle。
2. 设置 `JAVA_HOME` 指向 JDK 17，设置 `ANDROID_HOME` 指向 Android SDK，或在项目根目录的 `local.properties` 中配置 `sdk.dir`。首次构建需要能下载 Wrapper、Gradle 依赖和 Robolectric 测试资源。
3. **注意仓库中的 JDK 路径。** `gradle.properties` 含原开发环境的 `org.gradle.java.home`。下面的命令用本机环境变量覆盖它。使用 Android Studio 时，如同步提示 JDK 路径不存在，请在本地注释该行，并把 Gradle JDK 选为 17。请勿提交个人路径。

Windows PowerShell

```powershell
.\gradlew.bat "-Dorg.gradle.java.home=$env:JAVA_HOME" :core:test :app:testDebugUnitTest :app:assembleDebug
```

macOS、Linux 或 WSL

```bash
bash ./gradlew "-Dorg.gradle.java.home=$JAVA_HOME" :core:test :app:testDebugUnitTest :app:assembleDebug
```

Debug 安装包位于 `app/build/outputs/apk/debug/app-debug.apk`。测试报告分别位于 `core/build/reports/tests/test/index.html` 和 `app/build/reports/tests/testDebugUnitTest/index.html`。

**发布前注意**

- 交付构建已通过核心 230 项和应用 85 项测试。原 Release 构建已通过 APK 签名检查，离线环境缺少 Lint 依赖，排除了 `:app:lintVitalRelease`。发布前在依赖齐全的环境中运行 `:app:lintRelease :app:assembleRelease`，不要沿用跳过检查的参数。
- 当前 Release 沿用调试签名。其他开发机新生成的调试密钥可能不同，即使包名和版本相同，也可能无法覆盖原安装。请保留原测试设备上的数据，优先使用独立测试设备或相同签名的正式交付包。不要把密钥随源码转发。

## 3　真机复测顺序

先在「设备 → 开始自检」确认手机与电视网络互通、电视已授权 ADB 且播放器可用。直播测试期间避开已有的定时任务，记录原有开关状态，结束后恢复。

1. **抢播。** 先播直播 A，再启用不同房间 B 的重点抢播。B 未就绪时 A 应继续播放。B 可用后核对电视实际声音和画面。测试中途手动停止或切台，旧请求不应重新拉起。预检成功只能说明直播源返回了 FLV 文件头。
2. **后台与锁屏。** 同一房间先前台 5 分钟，再退到桌面 5 分钟，最后息屏 20～30 分钟。记录退出、卡顿或恢复时间，以及通知栏播放服务是否存在。暂停和缓冲不应触发重连。
3. **节目单。** 创建同一时刻的三条节目单，中间一条使用长标题。仅关闭中间一条，重开应用核对三条状态。再错开触发时间，确认关闭项不会执行，单次项触发后关闭，每天项保持启用。
4. **U 盘。** 用中文名、带空格和子目录文件测试导入与播放。若列表为空，记录电视文件管理器能否打开同一文件，立即导出诊断。检查 `VOLUME`、`ROOT`、`DENIED` 和 `SCAN_ERROR`。不同设备的挂载路径和读取权限可能不同。

## 4　已知边界和故障反馈

直播启动后 30 秒没有收到请求、连接报错或结束，以及连续 45 秒没有传输进度且播放器明确停止，都会进入相应判断。恢复还需连续两次采样、电视可达及直播源可用。每 10 分钟最多检查恢复 3 次。手机进程被系统终止时，进程内恢复无法运行。预检通过后若电视启动或解码失败，仍可能中断。以上场景尚需真机验证。

出现异常时，先记下准确时间和操作顺序，在「设备 → 导出诊断」保存记录，再手动重试。反馈请附构建标识、手机及电视型号、前后台状态、实际声画、恢复耗时和脱敏后的日志片段。请勿将原始诊断、地址令牌、设备标识或私人视频链接直接发到公开 PR。

## 5　校验文件

外部同名 `.zip.sha256` 用于核对整个压缩包。Windows 可使用 `Get-FileHash -Algorithm SHA256 .\TVRC-alpha13-PR17-1e5280b.zip`，将输出与校验文件比较。解压后可在项目根目录执行 `sha256sum -c SHA256SUMS.txt`，macOS 可用 `shasum -a 256 -c SHA256SUMS.txt`。
