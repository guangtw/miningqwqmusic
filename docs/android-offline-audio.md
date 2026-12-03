# Android 离线音频

Android 1.0.6（versionCode 7）使用系统 DownloadManager 传输音频，把通过校验的文件保存在应用的内部目录。断网时从 APK 内置离线库播放。在线的下载按钮、自动缓存触发点与权限判断依赖共享站点实现同版本协议。只有在线站点返回 v1 所需的可信元数据时才能创建新任务。卸载会删除应用数据。

## 下载与缓存

| | 手动下载 | 自动播放缓存 |
|---|---|---|
| 加入条件 | 用户选音质，站点重新请求官方下载源。默认等不计量网络，单次操作可明确允许计量网络。 | 用户开启开关，站点在实际播放后提交完整可缓存音源，原生要求已验证的不计量网络。 |
| 保存 | 保留至用户删除。同一曲目、所选音质和种类的重复请求返回现有任务。失败条目可重新解析后重试。 | 默认关闭、容量 512 MiB，可设 64–1024 MiB。按最近使用时间淘汰，验证后七天到期。 |
| 管理 | 看进度、取消、重试、播放或删除。单文件最大 256 MiB，最多同时保留三个活动下载。 | 单个活动传输。可关闭自动填充、调整上限、清空或按歌曲失效。关闭会结束未完成的缓存。所有缓存操作只对 `kind: "cache"` 生效。 |

首次播放后的自动保存会另起一次不计量网络传输。播放时的流式请求和缓存填充可能各读取一次音频。传输进度来自系统 DownloadManager。达到 100% 后要通过字节数和 MD5 比对、私存写入与同步、重新读取文件核验 MD5、解码时长检查，才会返回 `ready`。选择的音质在 `quality`，实际文件音质在 `level`。MD5 用来和服务端已验证的源文件比对，服务端还要核实歌曲身份与权限。

## 桥协议

主框架必须来自 `https://echo.miningqwq.cn`，系统 WebView 必须支持受来源限制的 Web 消息。在线页和 APK 页先检查 `window.MiningOffline.version === 1`，再等待 `await MiningOffline.request('capabilities')` 返回 `version === 1` 才显示功能。旧 WebView 可能在页面完成后才注入桥。

| 命令 | 请求数据及结果 |
|---|---|
| `capabilities` | 返回 `version`、`cacheEnabled`、`maxCacheBytes`。1.0.10 提供 `renderedPlaybackCache: true`，可缓存已播放的 Mining 成品。 |
| `list` | 返回配置与 `entries`。每条记录有 `id`、`kind`、`trackId`、歌名/艺人、`quality`、`level`、`mime`、`durationMs`、`bytes`、`writtenBytes`、`status`、创建及最近使用时间，失败时有 `error`。 |
| `start` | 传 `{kind, track: {id, name, artist}, quality, source, unmeteredOnly}`。`source` 取当前站点 API 返回的原始六个 v1 字段 `url, mime, bytes, md5, durationMs, level`。返回任务或被缓存策略跳过时的空对象。 |
| `find` | 传 `{trackId, quality, id?, md5?, anyQuality?}`。命中并通过首次播放回读校验才返回可播记录与同源本地媒体 URL。未命中返回空对象。联网先核实当前源，再用其 MD5 匹配。校验值变化会失效对应的播放缓存。选择已保存的条目时传精确 `id`。 |
| `remove` | 传 `{id}`。取消系统传输或删除已保存文件。 |
| `set-cache` | 传 `{enabled, maxBytes}` 并返回配置。缩小容量会淘汰缓存。 |
| `clear-cache` | 删除全部缓存，保留下载、开关及容量。 |
| `invalidate` | 传 `{trackId}`。删除该曲所有音质的缓存。 |

状态依次为等待符合条件网络的 `queued`、系统传输中的 `transferring`、验证通过的 `ready`。中断、文件缺失或校验失败的任务为 `failed`。命令失败返回带错误码的 rejected Promise。响应采用字段白名单。列表不含原音频凭据、MD5、系统下载 ID 或物理路径。播放使用受来源限制的同源资源。完整 GET 返回 200，单个 Range 返回 206。超界范围由原生返回 416，WebView 也可能在 JavaScript 获得响应前拒绝请求。

WebView 的请求加载器读取流的完整大小后会按 Range 再做一次定位。原生流先提供原文件长度，首次跳转或直接读取时才定位，读到请求终点即结束。这样显式、开放和后缀范围都能返回精确的字节。[Chromium InputStreamReader 源码](https://chromium.googlesource.com/chromium/src/+/main/components/embedder_support/android/util/input_stream_reader.cc)

## 在线服务依赖

- 手动下载使用 `GET /api/music/track/:id/download-url?level=<所选音质>&offline=android` 返回的 `data.offline`，重试也要重新解析。服务端用独立官方下载接口、目录元数据和账号权限判断可下载性。没有完整可核验的文件时，客户端保留失败状态。
- 播放缓存使用 `GET /api/music/track/:id/play-url?level=<所选音质>&unblockMode=<现有模式>&offline=android` 的 `data.offline`。按 PR #27 的合同，服务端须验证免费、完整、官方 CDN、歌曲 ID 和实际音质、大小、时长、MD5。没有该描述、属于付费/试听或未经验证的来源时继续原线上行为。原生只接受 HTTPS 的官方 `.music.126.net` 子域、受支持的质量和格式。
- 原生入队前按曲目、请求音质及现有选源模式向同源固定 API（`offline=v1`）再做一次权限与内容核实。元数据请求不接收跳转，有超时和体积上限，仅对固定站点使用当前会话所需的 Cookie。不把账户 Cookie 发给 CDN。只采用这次服务端返回的 CDN 地址，且实际音质、格式、字节数、时长和 MD5 都要与网站的候选一致。账号变化、取消、关闭或清空缓存、页面进入后台时，尚在授权中的对应任务不会再加入系统队列。
- 本地离线层不改变站点会员、来源切换、一起听或音效策略，不在设备渲染 Mining 声场。Android 1.0.10 和鸿蒙 0.1.15 支持 Mining 播放缓存。终端从当前会话核实成品，服务器比对渲染输入与允许离线的完整文件摘要。终端校验并保存同一录音的 FLAC，断网唱片架显示 Mining 声场。随后切回普通音质并实际播放会更新该曲缓存。
- 加入队列后由系统负责网络等待。停止或销毁 Activity 不取消系统任务。前台启动或重新进入会对账，存在待办时才定时检查。系统任务已排入而进程未记下 ID 时，按该记录的私有暂存目标恢复。若系统任务和文件都已丢失，记录变为可重试。已验证文件已落盘而系统临时文件尚未移除时，下次对账会完成清理。

## 冷启动与返回站点

启动器入口检测默认网络的已验证状态。无有效网络时导航至固定同源 HTTPS 路径 `/__android/offline`，由 APK 的 `assets/android-offline.html` 响应。主站主框架连接或 DNS 错误也可打开本页。WebView 及 Service Worker 的原生请求拦截都对该精确路径返回同一份页面，保留真实 HTTPS 文档来源，并避免已安装的站点 Service Worker 用通用 PWA 断网页替代。声轨从 Android 同源资源读取。页面可通过现有进度条定位。连接恢复时，空闲离线页返回既有站点首页。已选本地音频继续保留播放位置，可以手动返回。后台媒体沿用现有 MediaSession。

## 独立验收

仓库根目录安装现有 Node 依赖后，可运行 `node desktop/android/scripts/verify-offline-shell.cjs`。可选环境变量 `CHROMIUM_PATH` 指向已安装的 Chromium。它通过打包的 HTML、实际的壳 JS 和合成 PCM WAV 检查离线 UI、媒体时钟、拖动、重试与恢复。原生桥和网络在这个测试中由夹具提供。

在 `desktop/android` 中使用 JDK 17、Platform 35、Build Tools 35.0.0：

```sh
./gradlew assembleDebug assembleDebugAndroidTest testDebugUnitTest lintDebug assembleRelease
```

专用空白 AVD 上先关闭所有网络，再运行独立 Android 仪器用例。测试会拒绝在实体设备或已有离线曲库上初始化合成夹具。

```sh
adb -e shell cmd connectivity airplane-mode enable
adb -e shell svc wifi disable
adb -e shell svc data disable
adb -e install -r app/build/outputs/apk/debug/app-debug.apk
adb -e install -r app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
adb -e shell am instrument -w -e offlineFixture true -e class cn.miningqwq.music.OfflineLibraryInstrumentedTest cn.miningqwq.music.test/androidx.test.runner.AndroidJUnitRunner
```

跨进程用例在同一专用断网 AVD 分两次启动仪器。第一阶段落盘合成记录，宿主强制结束应用，第二阶段通过启动器读取上次记录，用新的应用进程播放并定位。

```sh
adb -e shell am instrument -w -e offlineFixture true -e offlineProcessPhase seed -e class cn.miningqwq.music.OfflineProcessInstrumentedTest cn.miningqwq.music.test/androidx.test.runner.AndroidJUnitRunner
adb -e shell am force-stop cn.miningqwq.music
adb -e shell am instrument -w -e offlineFixture true -e offlineProcessPhase verify -e class cn.miningqwq.music.OfflineProcessInstrumentedTest cn.miningqwq.music.test/androidx.test.runner.AndroidJUnitRunner
```

Debug APK 使用调试签名。没有本地 `signing.properties` 时 Release 构建生成未签名 APK。最终发布使用此前已发布 APK 对应的原签名，在持有它的环境通过项目现有打包流程验签与生成校验清单。
