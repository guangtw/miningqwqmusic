# Android PCM 引擎交接

正式源集含 `NativePcmPlayer`、`PcmFormat`、`FrozenStage`。调试样本服务使用此引擎，而不是另有一套解码器。现有正式 PlaybackService 和网页仍使用 WebView 输出；正式桥和能力声明保持关闭。此提交不是后台卡顿修复，不能用于宣称正式会员播放已经迁移。

## 可调用接口

`new NativePcmPlayer(listener)` 后，在具备播放资格且已取得来源时调用 `start(source, stageFactory)`；`Source.open(MediaExtractor)` 在工作线程执行，每次 seek 会重新打开，描述符在 `setDataSource` 返回前保持有效。可使用 `NativePcmPlayer.file(fd, offset, length)` 或 `NativePcmPlayer.https(url)`，也可自行实现 Source。前者调用者必须保持描述符有效至每次打开结束；后者只校验 HTTPS 语法，并不验证来源授权、域名、重定向或 URL 的有效期。不要把网页提交的 URL 直接当成授权凭据。

`pause(true/false)`、`seek(ms)`、`positionMs()`、`stop()`、`close()` 分别控制暂停、重启定位、读取输出头位置、停止和销毁。seek 使用新代次并重建解码器和输出；旧代次的完成/错误/路由事件被丢弃。调用者自行管理前台服务、音频焦点、通知、授权撤销、合法队列和进程生命周期。监听器回调在主线程，路由为 `dry`、`mining`、`dry-format-fallback` 或 `dry-mining-unavailable`。

引擎支持单声道/双声道、PCM16/PCM float，其他格式明确报错；非 48 kHz 双声道使用干声。传入 `StageFactory` 后，首次输出干声后异步准备冻结核，合适格式才在同一个输出流中切入；空工厂仅干声。非阻塞写入处理部分写入，播放位置来自硬件播放头并处理 32 位回绕。大段网络读取或 DSP 正在处理时，控制响应可能延后，seek 尚无异步完成确认。不得以此代码声称锁屏、音质或实时性能已经验证。

现有离线缓存授权只允许符合规则的免费音源，不能用它推断会员播放权限；缓存代码保持原样。桥 `androidNativeCapabilities()` 仍全部返回 false，直到真实服务、权限、队列和设备验收完成。

## 构建和人工复测

环境：Android SDK 35、JDK 17/21、Python、ffmpeg。以下从 `desktop/android` 执行；`$assets` 为自己有写权限的绝对目录：

```powershell
.\gradlew.bat assembleDebug testDebugUnitTest lintDebug
python scripts/create-probe-assets.py $assets
.\gradlew.bat assembleDebug testDebugUnitTest lintDebug "-PminingProbeAssets=$assets"
```

第二条构建产生单独应用 ID `cn.miningqwq.music.pcmprobe` 的调试签名 APK。脚本校验仓库冻结核 SHA-256，生成三段 10 秒纯音：201 为 48 kHz 双声道，202 为 44.1 kHz 双声道，203 为 48 kHz 单声道。打开“Mining 端侧实验”，播放、暂停恢复、跳到第 5 秒、下一首、停止；观察 201 的 `dry` 至 `mining`，202/203 的 `dry-format-fallback`，再检查自然切歌、通知、后台和锁屏。可同时安装样本与正式应用，但不要同时播放。生成的纯音只是合成测试，不代表实际歌曲。

主机单元测试覆盖格式门禁、PCM 转换、seek 跳帧、播放头时钟及回绕、部分写入和冻结阶段分块连续性；它不执行 Android MediaCodec 或 AudioTrack。尚未进行任何设备播放或后台/锁屏实测，也未验证音频焦点、实际授权 URL/重定向、URL 续期、格式变化、长网断连、设备回收、DSP 音质或性能。生产接入与缓存、账户切换回归仍需完成。
