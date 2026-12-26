# Mining唱片行 · Windows 客户端

基于 [guangtw/miningqwqmusic](https://github.com/guangtw/miningqwqmusic) 的 WinUI 3 桌面客户端。保留唱片行原有的视觉、音乐库、账号和播放体验，正式服务地址为 `https://echo.miningqwq.cn/`。

## 安装与运行

普通用户请使用[官网提供的 Windows x64 EXE 安装包](https://echo.miningqwq.cn/api/downloads/windows)。官网不提供便携版入口；历史 GitHub Release 中仍可能保留 Portable.zip 资产。

打开 `artifacts/MiningQwQMusic-win-x64/MiningQwQMusic.exe`。发行目录包含 .NET 与 Windows App SDK 运行时，不要求用户安装开发工具；请保留完整目录。需要系统中的 WebView2 Evergreen Runtime。搜索和获取新歌曲时需要联网，已保存的完整音频可在断网后播放。

从源码构建的发行目录采用 unpackaged 模型，无需旁加载证书。未签名、未提交 Microsoft Store。Windows 11 为当前实测环境，Windows 10 的兼容性尚未实机验证。

## Windows 适配

- 前端覆盖整个窗口，只保留右上角原生最小化、最大化和关闭按钮；没有额外顶栏、菜单、渐变遮罩或整条顶部留白。
- 顶部空白区域支持原生拖动、双击最大化和 Snap，按实际 DPI 与网页交互控件位置更新区域；详情页的收起按钮和窄屏导航局部避开系统按钮。
- 单实例：再次启动唤回已有窗口；默认关闭到系统托盘，音乐和下载继续。托盘菜单支持打开窗口、播放/暂停、切歌和彻底退出；资源管理器重启后重新注册图标。
- 关闭行为、全屏、下载任务、重新加载和退出自然合并进网站原有“唱机调校”页，复用原来的字段与分段按钮样式。仅在客户端能力握手成功后加入，不使用 User-Agent 猜测，不显示平台识别提示；普通浏览器不受影响。
- 保留原站的 Media Session 系统媒体键、歌曲信息和封面，托盘菜单提供播放、上一首、下一首入口。
- Windows“另存为”和原生下载提示；音源跨域导致网页下载回退到外链时，可在原生对话框选择“下载文件”。下载任务列表是打开时的状态快照。退出会取消未完成任务。
- 原生加载、网络故障重试和播放器崩溃恢复页面。
- 在「唱机调校」或托盘菜单开启桌面歌词。原生透明置顶窗口跟随播放器的明暗主题，不抢焦点。当前句按匹配录音的原始词时间点亮，副行优先显示译文，没有译文时预告下一句。播放器通过受信任的 WebView2 通道推送时间和文本，关闭歌词时取消订阅。
- 鼠标移上歌词可以切歌、暂停、调整字号、锁定和关闭，拖动文字能移动窗口。锁定后点击会穿透，可在托盘或设置中解锁。位置、字号和锁定状态会保留，设置中可以重置位置。
- 壳层不显示快捷键提示，菜单与关于页不加入快捷键文案。

图标直接使用主仓库最新的“赭红封套 + 花体 M + 黑胶”正式图标；应用、安装器、快捷方式和托盘保持一致。来源提交与原图 SHA-256 记录在 `src/MiningQwQMusic/Assets/BrandSource.json`。`scripts/update-icon.ps1` 仅缩放正式 PNG 生成 Windows ICO，不重新绘制。

## 同心圆角窗口

Windows 10 1903 及以上默认使用「同心圆角」。1.0.8 起，新安装及没有保存过圆角设置的旧版本使用 40 DIP 外框，播放台下角按实际缩放和边距计算。最大化、贴靠、全屏时为直角，高对比度下用系统外观。右上角的系统按钮在指针靠近时显示，移开后自动收起。可在「唱机调校 → 窗口圆角」选择「跟随系统」，从托盘退出后再打开。升级保留已有的 `WindowRadius`，8–40 表示自定义半径，0 表示跟随系统。

窗口保留普通窗口的样式，最大化、贴靠和动画仍由 Windows 负责，但系统外框的厚度归零，网页铺满整个窗口。系统阴影和 Windows 10 的 1 像素边框都依附于外框，随之消失。`Services/WindowEdge.cs` 另外负责：让窗口底层透明，裁剪 XAML 内容和 WebView2，画 1 像素描边，在窗口内侧登记 4 像素宽的缩放区。

跨版本和多显示器验证见 [真机检查清单](docs/window-corners-checklist.md)。

## 本机下载和播放缓存

下载入口沿用歌曲菜单。安装配套站点后，进入“我的唱片架”可查看本机任务、进度、所选音质与实际音质，取消、重试或删除单项。“唱机调校”里的播放缓存默认关闭，开启后仅在不计量网络上自动保存。初始上限为 512 MiB，可调为 64–1024 MiB。缓存七天后过期，容量满时先淘汰最久未使用的缓存。清空缓存保留手动下载。退出进程时尚未完成的传输会在下次启动时标为可重试。

Windows 在顶层受信任页面完成能力握手后提供 `MiningOffline` v1。缓存通过现有 `play-url` 接口按本次播放的选源模式重新验证，下载通过 `download-url` 获取独立授权。接口需支持 `offline=windows`。本机只保存服务端允许离线的免费完整官方文件，落盘后回读并验证长度、上游 MD5 和 Windows 媒体时长。私有文件位于本用户的应用数据目录。网页通过 `find` 取得当前页面有效的同源媒体地址，可正常请求字节范围。当前 `processedAssetDownload` 固定为 `false`。

断网启动会打开随包提供的唱片架，可播放和拖动已保存的音频。页面直接使用站点的 `tokens.css`、`app.css`、`motion.css`、`refresh.css`；顶部链接或重新联网事件可返回原站。发布前须在 Windows 上核对断网退出并重开程序、拖动、系统断开/恢复网络，以及目标运行时和音频格式。

## 浏览器界面处理

WebView2 仅提供内容渲染，不启动 Edge 窗口。所有设置在首次导航之前生效：关闭密码保存、通用自动填充、浏览器快捷键、默认右键菜单、开发者工具、状态栏、内置错误页面、默认脚本弹窗和浏览器缩放控件。脚本 alert/confirm/prompt 转为 WinUI 对话框；下载不会显示浏览器下载面板。只在用户点击原生对话框“打开链接”后才调用默认浏览器。

应用使用 `%LOCALAPPDATA%\MiningQwQMusic\WebView2` 独立数据目录，不共享用户 Edge 配置。Cookie 和站点自己的登录会话仍然持久保存。网页权限请求默认拒绝；证书错误取消导航。顶层导航与消息桥仅信任精确的 HTTPS 正式站点来源，拒绝相似域名、其他端口、内置浏览器协议和本地文件链接。不通过关闭浏览器安全功能实现适配。

## 开发与验证

工具：.NET 8 SDK、WinUI 开发环境；Node.js 仅用于桥接脚本测试。NuGet 依赖版本固定在项目文件。

```powershell
git submodule update --init
dotnet build src/MiningQwQMusic/MiningQwQMusic.csproj -p:Platform=x64
dotnet run --project tests/ShellPolicy.Tests/ShellPolicy.Tests.csproj
dotnet run --project tests/Offline.Tests -c Release
dotnet run --project tests/Offline.Windows.Tests -c Release
dotnet run --project tests/Offline.WebView2.Tests -c Release
node --test tests/desktop-bridge.test.cjs tests/desktop-settings.test.cjs tests/offline-bridge.test.cjs
# 需安装仓库 npm 依赖和 Playwright Chromium
node --test tests/offline-shell.test.cjs tests/offline-host.integration.cjs
.\scripts\build.ps1 -Run
```

可选安装到当前用户并创建开始菜单入口：`scripts\install.ps1`；加 `-DesktopShortcut` 创建桌面快捷方式。不会添加开机启动或修改默认浏览器。

Windows 源码位于主仓库的 `desktop/windows/`。客户端运行时加载正式网站，网站可独立更新，无需因每次网页发布重新打包客户端。此版本依赖线上服务，未内置 Next.js BFF 或私有音源密钥。原站设置页结构、播放按钮或路由改变后应复测接入脚本。

## Windows Release

安装版 EXE、便携版 ZIP 和 `SHA256SUMS.txt` 发布到同仓库的 `windows-v*` Release。源码和网站统一维护，发布版本相互独立，不执行网站的生产部署脚本。

```powershell
.\scripts\package.ps1 -Version 1.0.0 -SourceCommit (git rev-parse HEAD)
```

打包安装器还需要 Inno Setup 6.5 或更高版本。常规打包会先验证存储协议和 Windows 媒体时长。GitHub Actions 构建还运行独立的本机 WebView2 回放测试，手动打包可用 `-VerifyWebView` 启用。若系统缺少测试所需组件，日志会标明跳过。安装器按当前用户安装，提供开始菜单、桌面快捷方式和系统卸载入口，保留应用数据。Windows 11 为当前实测环境；发行文件尚未代码签名。

## 数据与限制

客户端设置保存至 `%LOCALAPPDATA%\MiningQwQMusic\settings.json`。`app.log` 仅记录操作名称、异常类型与错误码，不记录 URL、Cookie、密码或歌曲数据。清除该目录会删除客户端登录与本地音乐库，请在操作前自行备份。

原桌面壳的历史验证覆盖真实窗口、菜单、设置、站点加载与导航。离线候选的验证以本次测试或构建日志为准。跨平台测试使用合成 PCM 音频和受控的 HTTP 响应，Windows 专项时长测试使用系统媒体 API。账号登录/注册需要用户自行操作；真实音源可用性、付费歌曲、服务端授权和特定设备的系统媒体控件取决于原网站和系统。

实现所依据的 Microsoft 文档：[WinUI WebView2](https://learn.microsoft.com/windows/apps/develop/ui/controls/webview2)、[WebView2 与 Edge 的功能差异](https://learn.microsoft.com/microsoft-edge/webview2/concepts/browser-features)、[原生标题栏](https://learn.microsoft.com/windows/apps/develop/ui/controls/title-bar)。
