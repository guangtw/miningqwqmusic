# Mining唱片行 · Android 客户端

与 `desktop/windows/` 同仓库维护的独立 Android WebView 工程。加载正式站点 `https://echo.miningqwq.cn/`，沿用网站现有页面、账号、音乐库、播放器、设置与提醒体系。没有额外顶栏、地址栏、浏览器菜单或自建错误页，不需要部署网站或在手机运行 Next.js。

## 安装

从本仓库 `android-v*` Release 下载 `MiningQwQMusic-android-v*.apk`。支持 Android 8.0/API 26 及以上，通用 APK，不限定 ARM/x86 架构。获取新内容需要联网和可用的 Android System WebView；系统首次安装 APK 时可能要求允许当前来源安装应用。

应用 ID：`cn.miningqwq.music`。使用独立应用数据目录，Cookie 与站点自己的登录状态持久保存，不共享 Edge/Chrome 用户资料。卸载会删除应用登录与本地数据。

## 同时播放与桌面歌词

在「唱机调校」中打开「与其他应用同时播放」，可以在游戏或短视频出声时继续听歌。打开「桌面歌词」后，按系统提示允许悬浮窗，切到其他应用即可看到当前句。平时只有歌词文字，按住任意位置可以拖动，靠近屏幕中线会自动对齐，横屏和竖屏分别记住位置。

点一下歌词，旁边会打开控制卡：上一首、播放或暂停、下一首、锁定、关闭，以及歌词颜色、字号、双行和底色；点歌名回到应用。点卡片以外的地方或停几秒会自动收起。双行开启时，有译文显示译文，没有就显示下一句。

锁定后触摸会穿过歌词，卡片上可以立即撤销。之后用系统播放控件旁的歌词按钮解锁，同一个按钮也能打开和关闭桌面歌词；设置页同样可以解锁。

这两个开关默认关闭。开启任一项时，在线和缓存音频使用 Android 系统解码器，网页继续管理同一队列、音源和歌词。混播关闭时遵循系统音频焦点。

小米、vivo、iQOO 和 OPPO 上，混播可以单独开启。桌面歌词按系统提示授权；若当前 ROM 没有专用授权页，会打开本应用的系统详情。系统报告已限制后台运行时，「唱机调校」会显示进入应用设置的按钮，可在本机检查电池和后台权限。

Android 版本和系统 WebView 可以分别更新。部分旧机出厂的 WebView 缺少网页与原生播放器通信的接口，启动时会给出更新提示。可通过系统更新或本机应用商店更新系统 WebView。

测试后台播放时，在 Android 12、最新正式版及待验的厂商手机上运行同一组用例。连接已解锁的测试机，在本目录执行 `.\scripts\verify-mobile-playback.ps1 -Serial <adb序列号>`。脚本安装独立测试包，用第二个应用实际出声，检查混播、息屏进度、悬浮控制及关闭混播后的焦点让出。厂商 ROM 的权限管理和后台清理需在相应机型上另验。

## 壳层策略

- 使用 Android `WebView`，没有 Edge/WebView2、Chrome Custom Tabs、TWA 或外部浏览器 Intent。
- 首次导航前同时在根容器和 WebView 设置 `IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS`，并关闭旧密码/表单保存。Android 11+ 同时排除内容捕获；注入脚本对动态表单关闭自动填充、拒绝 Credential Management 请求，避免密码保险箱或保存密码入口。
- 原生层拦截 JavaScript alert/confirm/prompt/beforeunload、新窗口、地理定位、网页权限、HTTP 认证与客户端证书提示；没有默认浏览器弹窗。网站自己的 React 弹窗、Toast 和账号表单继续使用原有实现。
- 隐藏滚动条、禁止长按浏览器菜单、关闭缩放控件与 WebView 调试。保留 Android 状态栏、手势导航和系统键盘，适配刘海、安全区与键盘高度。
- 顶层导航与原生消息只接受精确的正式 HTTPS 来源；拒绝外站、非标准端口、带用户信息的 URL、`intent:`、`file:` 和浏览器内部协议，不调用默认浏览器。新窗口内的站内链接改为当前页面导航；外链不打开。
- 保持安全浏览、HTTPS 校验与混合内容限制。网络/证书错误不显示 Chromium 默认错误页，不另建提醒体系；无已验证网络或主页面网络连接失败时打开随 APK 打包的离线库；证书错误仍走原有隐藏错误页及重试逻辑。已加载页面的接口提醒由网站原有逻辑处理。
- HTTP 音频、封面、头像、取色用图片、`srcset` 和系统媒体封面在设置地址前升级为 HTTPS，不放开明文流量或混合内容。生成封面的 SVG/data URL 与 Blob URL 保持原样。允许网页在异步取得歌曲地址后开始播放，避免 Android 将点击后的异步播放误判为无手势播放。
- 登录、注册、续期和退出的成功响应，必须等原生 Cookie 存储完成落盘确认才交还网页。v1.0.3 回到 v1.0.1 的同步保存及确认路径。保留 HttpOnly Cookie 与现有服务端轮换机制，不把刷新令牌复制到 JavaScript、LocalStorage 或 SharedPreferences。页面暂停时仍额外保存 Cookie。
- 用户主动选择头像或导入文件时，使用 Android 系统文件选择器。下载通过 Android 下载服务或受来源约束的消息桥保存，支持网页 Blob 下载，不打开浏览器下载页。Android 10+ 保存至 `Download/MiningQwQMusic/`；Android 8–9 保存至应用专属外部 Downloads 目录。Blob 单文件上限 256 MiB，按块确认传输以限制内存。
- Android 返回键先问网页（`window.__qwqBack()`，见 `src/frontend/lib/systemBack.ts`），由网页一层层退：菜单 / 抽屉 / 对话框 → 舞台全屏 → 全屏歌词 → 正在播放页 → 上一页；一级页面先回首页。网页回 `exit`（首页、什么都没开）时才 `moveTaskToBack`，不 `finish()`，音乐接着放；不额外加入退出确认弹窗。网页没有这个入口（旧站点、加载失败页）时退回原来的 WebView 历史返回。

## 缓存、回滚与视觉约束

不修改网站 CSS、动效参数、图片尺寸、模糊、阴影、透明度或页面结构。v1.0.3 按用户要求撤回 v1.0.2 的壳层性能改动：表单扫描、主题监听、原生透明背景与 Cookie 保存线程恢复 v1.0.1 实现。保留 v1.0.2 的 HTTPS 封面修复、游客封面检查和生产测试账号保护。

APK 含一个可在无网时独立打开的离线库。在线主站仍使用系统 WebView、默认 HTTP 资源缓存和站点 Service Worker。离线音频、下载队列、恢复策略和独立验收步骤见 [Android 离线音频](../../docs/android-offline-audio.md)。返回加载问题尚未在实体用户设备上定位，回滚不等于已证明该问题修复。

v1.0.4 播放时启动 Android 媒体播放前台服务。通知栏、锁屏和耳机媒体键通过同一个 MediaSession 控制网页播放器，支持播放、暂停、上下首和进度定位。系统卡片显示歌曲、歌手及可读取的封面。暂停一分钟后服务退出前台，清空音源或关闭页面时回收媒体会话状态。声音仍由 WebView 解码，厂商设备上的后台流畅度需要实机验证。

v1.0.5 将 HarmonyOS 4.x 的安卓应用环境列为兼容目标。系统可通过媒体会话读取曲名、歌手、专辑和封面；通知正文与媒体描述的副标题随播放进度更新当前时间轴歌词。无时间轴或无歌词时显示歌手。卡片实际展示哪些字段由系统决定。旧 WebView 若在页面加载后才安装播控脚本，可通过站点播放栏接收控制；原生消息仍要求 WebView 支持限定来源的 Web 消息监听器。华为专属音频播控中心的应用范围以华为公布的支持清单为准。

## 构建与验证

环境：JDK 17/21、Android SDK Platform 35、Build Tools 35.0.0；项目内固定 Gradle 8.12.1、AGP 8.9.1 与 AndroidX WebKit 1.12.1。设置 `ANDROID_HOME`，或通过未提交的 `local.properties` 指定 SDK。

```powershell
cd desktop/android
.\gradlew.bat assembleDebug
.\gradlew.bat testDebugUnitTest lintDebug
# 启动安卓模拟器或连接启用 USB 调试的设备后：
.\gradlew.bat connectedDebugAndroidTest
```

常规测试覆盖来源边界、首次导航前的自动填充配置、新窗口与外链拦截、实际网页中的脚本弹窗/动态密码表单、网络错误页隐藏、HTTPS 音源与真实图片加载、Cookie 保存确认、原有进度条保留，以及 Blob 文件写入 Downloads 后的内容校验。返回用例通过系统触摸进入榜单，再调用原生返回入口，确认回到已加载的首页时保留同一网页且不出现数据加载占位；这不覆盖用户实体设备上的所有返回路径。`ArtworkAuditInstrumentedTest` 以游客身份验证首页、滚动后的卡片、歌单、曲目封面、排行榜、歌手与专辑的可见图片，要求 `naturalWidth > 0`，不以占位块代替加载成功。

`LiveSessionInstrumentedTest` 为显式启用的真实联调测试，常规运行时跳过。仅接受随机生成的 `android-qa-<32位随机标识>@example.test` 测试身份，使用生产 API 注册临时账号。`bootstrap` 创建/登录测试身份，`coldStart` 在独立应用进程验证恢复；`refreshThenAwaitKill` 在 Cookie 轮换成功后发出检查点，宿主立即强制结束应用，再运行 `coldStart` 验证；`actualMedia` 从真实后端取得两首歌曲并验证音频时间前进。测试密码只存在测试代码的临时设备数据中，发行 APK 不包含这些测试类；测试结束须按随机邮箱和测试昵称精确删除临时账号及关联数据。

完整脚本将登录与两首真实音频验证放在同一页面生命周期中，在刷新 Cookie 确认落盘后立即强制结束应用。随后 `ColdCookieInstrumentedTest` 从全新 Android 进程读取磁盘 Cookie，直接向真实后端的只读会话接口确认仍属于同一测试身份，不依赖仍存活的 WebView 内存缓存。

生产账号联调默认禁用。只有明确授权的维护运行才能执行 `.\scripts\verify-live.ps1 -AllowProductionTestAccount`；脚本在创建账号前预检 SSH 清理权限，通过现有 SSH 服务对临时测试身份授予短时播放权限并探测真实音源，在 `finally` 中删除该随机身份及关联记录。不修改已有账号、会员、会话、服务配置或数据库结构。日常验证只运行上述游客检查；不要在用户日常设备上运行账号联调。

播放底栏的 `.mini-progress` 是原网页移动端的精简进度条，本客户端保留它，不作为浏览器装饰隐藏。

## 签名与发布

```powershell
# 首次生成发行密钥。已有密钥时必须恢复并复用，不能重新生成。
.\scripts\init-signing.ps1
.\scripts\package.ps1 -Version 1.0.6 -SourceCommit (git rev-parse HEAD)
```

`signing.properties`、发行密钥、SDK 路径、构建目录和 `artifacts/` 都在 Git 忽略列表。首次生成的密钥与签名配置恢复副本保存在 `%LOCALAPPDATA%\MiningQwQMusicAndroid\signing\`；请私下备份，后续版本复用同一密钥才能覆盖升级。密钥和密码不得上传 GitHub。

APK、`SHA256SUMS.txt` 与 `build-info.json` 发布到同仓库独立的 `android-v*` Release。源码位于 `desktop/android/`，网站发布仍使用原有流程；打包安卓不运行网站部署脚本。
