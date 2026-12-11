# Mining 唱片行 · 鸿蒙端

在「唱机调校」里可开启「与其他应用同时播放」。支持 API 23 桌面歌词组件的设备还可开启「桌面歌词」并锁定位置。切到后台时，系统用当前 AVSession 的 LRC 和播放时钟显示歌词；切回应用后隐藏。窗口样式和系统播控由鸿蒙管理。[华为桌面歌词接入文档](https://developer.huawei.com/consumer/cn/doc/harmonyOS-guides/avsession-desktop-lyrics/)

HarmonyOS Stage 工程，最低 API 12，面向手机和平板。首次启动直接打开随包提供的本地曲库，可通过系统文件选择器导入音乐，在设备上离线播放。导入的文件保存在应用私有目录。

在「设置 → 唱机调校」填写并保存唱片行前端网站的 HTTPS 地址。保存后会加载该站点，使用它的账户、歌单与在线播放服务。清除地址即可回到原有本地曲库。安装包没有预置在线站点，离线页面禁用网络。

## 构建与运行

工程使用 HarmonyOS 6.0.1 Release SDK（API 21）编译。先在仓库根目录安装共享前端的依赖并生成离线页面。

```powershell
npm ci
node desktop/harmonyos/offline/build.cjs
```

然后在 DevEco Studio 中打开 `desktop/harmonyos` 并构建 `entry`，或使用已配置的 HarmonyOS Command Line Tools 在仓库根目录执行以下命令。

```powershell
cd desktop/harmonyos
ohpm install
hvigorw assembleHap --mode module -p product=default -p module=entry@default -p buildMode=debug
```

当前包名为 `cn.miningqwq.echo`。安装到真机前，在 Project Structure 的 Signing Configs 中为该包名配置开发签名。

构建脚本在 `entry/src/main/resources/rawfile/` 下生成本地导入曲库 `local.html` 和断网唱片架 `saved.html`。修改共享前端或 `offline/` 后，重新执行 `offline/build.cjs`。脚本默认使用当前仓库的共享前端。独立检出时，可以用 `ECHO_WEB_REPO` 指定已安装依赖的共享前端目录。

## 播放与真机验收

ArkWeb 将 HTTPS 音频交给 AVPlayer，并接收时长、进度、结束和错误事件。网页继续处理歌词、队列、音质选择和播放地址续签。系统 AVSession 将锁屏操作送回网页的 Media Session 处理函数。播放期间申请 audioPlayback 长时任务，暂停或退出后释放。

先在飞行模式下导入两首设备上的歌曲，验证播放、重启后曲库保留和锁屏播控。再在设置中填写自己的站点，打开包含两首以上可播歌曲的在线歌单：

1. 播放第一首，拖动进度，确认网页歌词和进度随声音同步。
2. 锁屏后连续播放到下一首，核对锁屏曲名、歌手、进度与实际声音。
3. 从系统播控暂停、恢复、切换上下曲，再解锁确认网页队列位置一致。
4. 连续快速切歌，确认只有当前曲目出声。退出应用后确认声音停止。
5. 使用已配置的官方站点和已保存的完整音频，断网重启，打开「下载管理」或「缓存管理」播放、拖动。恢复网络后确认返回原站点。站点连接失败时也可用「返回唱片行」重试。

## 离线下载与播放缓存

本端使用独立 ArkTS Stage 工程。官方站点 `https://echo.miningqwq.cn` 与随包的断网唱片架通过主文档专用的 ArkWeb 消息端口握手，成功后才出现 `window.MiningOffline.version === 1`。自定义站点可以继续使用原有在线播放与本地导入功能。切换文档会撤销旧端口与媒体授权。

在线使用需要配套站点实现 `MiningOffline` v1 和 `offline=harmonyos` 元数据。桥支持 `capabilities`、`list`、`start`、`find`、`remove`、`set-cache`、`clear-cache`、`invalidate`。手动下载重新请求固定的 `download-url`，播放缓存使用已选 `unblockMode` 重新请求 `play-url`。当前会话 Cookie 只给官方同源解析接口。只有服务端允许保存的完整文件才能从受限官方 CDN 流式传入，传输禁用 HTTP 重定向。已处理资产预留字段 `processedAssetDownload` 固定为 `false`。

- 默认关闭自动缓存。开启后仅在不计量网络缓存已播放的完整音频，默认 512 MiB，可设 64–1024 MiB。按最近使用顺序淘汰，缓存完成七天后到期。手动下载使用独立目录。
- 下载默认等待不计量网络，也支持单次允许计量网络。进度和请求/实际音质分别显示，可取消、重新解析失败任务和删除。进程中断后，下次启动会保留手动下载的任务 ID 和网络选择。恢复时从头重新获取文件，避免沿用过期地址或未验证字节。应用被系统终止期间，任务在下次启动时继续。
- 每次写入临时文件，完整落盘后核对字节数、上游 MD5、传输与回读的 SHA-256 和媒体时长，再发布到持久索引。冷启动首次查找会复核摘要。`find` 返回只供当前文档使用的媒体地址。AVPlayer 使用私有 fd。ArkWeb 的普通音频元素也可通过本地 HTTP Range 响应拖动进度。
- 断网唱片架使用唱片行现有图标、空状态、字体、设置样式和 `SeekBar`。页面由壳读取随包资源，状态、音质和进度均来自原生库。恢复网络后自动尝试原地址，也可手动返回。锁屏播控沿用 AVSession。

## 云端回归

从仓库根目录构建随包页面，安装项目使用的 Playwright Chromium，运行以下测试。

```sh
node desktop/harmonyos/offline/build.cjs
node --test --test-concurrency=1 desktop/harmonyos/tests/*.test.cjs desktop/harmonyos/tests/*.test.mjs desktop/harmonyos/offline/saved-page.test.cjs
```

可用 `CHROMIUM_PATH` 指向已有 Chromium。测试在 Linux 实际写读临时文件、核对摘要，用 Chromium 解码合成 PCM、操作冷启动页面。主机适配器提供 ArkWeb、RCP、文件 API 和媒体探测接口。另有用例在传输中途退出 Node 进程，重启后检查排队、重新授权和完整读取。设备上的 AVPlayer、锁屏 AVSession、后台调度和签名安装还需在匹配版本的 SDK 与设备上验收。

本次 Linux 候选回归使用合成音频。跨层用例通过真实网页按钮将一段 20 秒 WAV 拖到 13 秒，期间冷页原生网络请求为零。另一个用例在写入 24,022 / 48,044 字节时结束进程，恢复网络后重新授权，完成文件与样本逐字节相同。

云端没有目标 HarmonyOS 6.0.1 SDK 和 Hvigor，`hvigorw assembleHap` 退出 127，未生成 HAP、AppTest 或签名包。使用 OpenHarmony 6.0 开源编译器检查了工程的 15 个 ETS 文件，并以公开声明检查了六个离线模块。华为专有 RCP 部分采用文档对应的本地类型声明。该检查没有执行鸿蒙运行时。
