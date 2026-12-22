# alpha.13 功能交付与验收状态

应用版本 3.0.0-alpha.13，versionCode 16。诊断中的构建标识为 `alpha.13-live-recovery-v2`。

## 功能与文件

| 功能 | 主要文件 |
|---|---|
| 节目单独立开关、单次执行、星期和时间、排序与文本导入 | app/src/main/kotlin/tvrc/app/MainActivity.kt、Store.kt |
| 内容库删除同步、分集展开选择 | MainActivity.kt、Store.kt、Engine.kt |
| 空闲搜索、随机播放收藏 | MainActivity.kt、PlaybackMemory.kt、Engine.kt |
| 电视外部存储与本地视频导入 | TvLocalMedia.kt、MainActivity.kt、TvLocalMediaTest.kt |
| 多台电视 ADB 和播放器批量检测 | SelfTest.kt、MainActivity.kt |
| 直播预检、切换与断流恢复 | LivePlayback.kt、Engine.kt、AppGraph.kt、AdbTvController.kt |
| 视频直链与历史网页条目兼容 | WebVideo.kt、Engine.kt、PlaybackMemory.kt、Store.kt |
| 后台权限和播放诊断 | BackgroundPermissions.kt、MediaDiagnostics.kt、MainActivity.kt |

## 本次回归

- 核心模块 230 项、应用模块 85 项测试全部通过。Release 构建和 APK 签名校验通过。离线环境缺少依赖，未运行 Release Lint。
- 重点抢播在切换前检查目标直播流。收到旧播放器停止成功的回执后才清理旧连接。未收到目标直播数据时，结合电视状态判断是否需要重新拉起。正常暂停和缓冲不触发恢复。
- 新节目单未选星期时只执行一次，旧版未选星期的每天播放设置保留。
- 旧网页链接仍可在内容库复制，自动续播和节目单会跳过无法直接播放的网页。视频直链仍可播放。
- 仍需在真机确认直播切换、息屏长播和 USB 读取。以下任务中的历史反馈不代表本次构建已经完成真机验收。

## GitHub 任务与剩余问题

| Issue | 交付内容与仍需处理的条件 |
|---|---|
| #10 | 直播诊断和有限恢复已有实现。随机音乐来源仍待确认，需同条件直播长播记录。 |
| #11 | LAN 地址选择与 VPN 网络诊断已有实现。仍需 VPN 开关对照和重连实测。 |
| #12 | 停止竞态、取消队列准备和先停后播回归材料。用户已确认主要切换问题解决，需维护者按验收条件复核。 |
| #13 | 分 P 名称/CID、单集选择、节目单选集和自动续播。真实多 P 连播仍需最终确认。 |
| #14 | 监控、定时、后台权限和保活。用户确认监控、定时、后台超过 30 分钟通过，手机重启恢复和断网重连等仍待补充。 |
| #5 | 新分享域名的样例导入与电视试播仍需按原任务验收。 |
| #6、#7、#8、#9 | 首页设计、ZeroTier、mpv 安装引导和电视电源状态唤醒仍需后续推进。 |

## 新增功能的限制与待办

- 电视 USB 视频仍待用户实机确认。扫描支持常见挂载点，并记录 ROOT、DENIED、SCAN_ERROR。各厂商挂载方式和 ADB 权限可能不同。
- 电视文件管理器能播放不代表 ADB shell 或 mpv 有相同文件权限。文件按电视地址绑定，USB 拔出或挂载路径变化可能导致节目单文件失效。
- 视频直链按常见扩展名识别，临时签名地址可能过期。
- 诊断中出现 B 站上游 UPSTREAM_READ / ProtocolException，已有有限重试，具体响应读取异常原因仍待进一步证据。
- B 站账号空间导入已停用，用户可导入单条视频、合集或收藏夹。
- 多设备功能提供批量检测，播放使用当前配置电视。

## 现场调试资料

- [现场清单](alpha13-field-checklist.md)

原始诊断包含设备和网络信息，交付文档使用归纳结果。
