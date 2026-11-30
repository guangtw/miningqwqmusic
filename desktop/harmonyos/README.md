# Mining 唱片行 · 鸿蒙端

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

离线页面生成在 `entry/src/main/resources/rawfile/local.html`。修改共享前端或 `offline/` 后，重新执行 `offline/build.cjs`。脚本默认使用当前仓库的共享前端。独立检出时，可以用 `ECHO_WEB_REPO` 指定已安装依赖的共享前端目录。

## 播放与真机验收

ArkWeb 将 HTTPS 音频交给 AVPlayer，并接收时长、进度、结束和错误事件。网页继续处理歌词、队列、音质选择和播放地址续签。系统 AVSession 将锁屏操作送回网页的 Media Session 处理函数。播放期间申请 audioPlayback 长时任务，暂停或退出后释放。

先在飞行模式下导入两首设备上的歌曲，验证播放、重启后曲库保留和锁屏播控。再在设置中填写自己的站点，打开包含两首以上可播歌曲的在线歌单：

1. 播放第一首，拖动进度，确认网页歌词和进度随声音同步。
2. 锁屏后连续播放到下一首，核对锁屏曲名、歌手、进度与实际声音。
3. 从系统播控暂停、恢复、切换上下曲，再解锁确认网页队列位置一致。
4. 连续快速切歌，确认只有当前曲目出声。退出应用后确认声音停止。
5. 断网启动，恢复网络后点击「重新加载」，确认能返回唱片行。
