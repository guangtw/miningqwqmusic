# Android 原生播放交接（未完成）

本提交只提供能力协商，不含正式原生音频播放实现，也不能解决后台卡顿。正式包中 PlaybackService 仍控制 WebView 音频；MediaCodec/AudioTrack 只在 debug 的 ProbePlaybackService 使用打包的合成 FLAC。探针对解码格式限制为 48 kHz、双声道 PCM16，不能直接接管实际会员音源。

## 当前接口

`src/frontend/player/androidNative.ts` 导出 `androidNativeCapabilities(): Promise<AndroidNativeCapabilities>`。仅顶层正式来源、桥版本 1、完整布尔能力字段才会返回桥的能力；不存在、超时或格式错误返回全部 false。当前原生快照全部 false。若后续要在 player.ts 接入，应在决定播放路径前读取，只有 `nativePlayback` 为 true 且具备所需能力才交由未来的原生传输 API；目前无需接入，也没有 start、queue、seek 或 state API。网页播放器应维持原有普通播放。

桥由现有 WebMessageListener 限制正式来源与 main frame。能力查询不会授权音源。不要把桥送来的 URL 当作授权证明，也不要把探针音频路径宣布为生产能力。会员完整音源应采用可核验的正式授权，明确会话变化、续期、队列中权限撤销以及跳转主机策略；现有离线缓存授权只允许符合规则的免费音源，不能用它推断会员播放权限。缓存策略保持原样。

## 仍需实现和验证

- 实现正式前台服务持有的解码和 AudioTrack、音频焦点、错误恢复、生命周期与单一输出时钟；不能依赖 WebView 定时器驱动队列。
- 实现安全的正式来源音源与续期协议、暂停/精确 seek、媒体键、状态事件、原生队列和自然切歌；处理不同采样率、声道、PCM 格式和部分写入。
- EQ 与冻结 Mining 的受控初始化、回退、性能和完整尾音；先验证音质、延迟和性能，再声明相应能力。
- 集成后验证网页和原生不会同时出声，缓存和账户切换规则不退化；真机验证锁屏、后台、耳机、来电、长时间播放和系统回收。当前均未验证。

## 回归命令

在 `desktop/android` 运行 `./gradlew.bat assembleDebug testDebugUnitTest lintDebug`。有专用 Android 测试设备时运行 `./gradlew.bat connectedDebugAndroidTest`；该测试不能替代实体手机长时间锁屏播放检查。调试 APK 使用调试签名，不能保证覆盖安装正式版。
