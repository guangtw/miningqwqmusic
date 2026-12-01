# 沉浸播放重构交接

- `PlayerBar.toggleNowPlaying()` 管理目前「打开正在播放」入口和面板的返回记录。它将面板显隐写入 `uiStore.nowPlaying`，由 `NowPlaying` 消费。后续打开方式与应用融合在这里接续。
- `NowPlaying` 根据 `settings.npMode` 在沉浸内容和普通唱机间切换。两种模式沿用共享播放器。鸿蒙离线设备库固定使用普通唱机。
- `Immersive({ open })` 是临时内容的替换点。它从 `playerStore` 读取歌曲、歌词和播放状态，复用 `SeekBar` 与现有播放操作。全屏通过同一返回栈压一层，队列抽屉是栈顶的轻浮层。
- 接入新内容时，用 `tests/e2e/immersive.spec.ts` 和 `tests/e2e/system-back.spec.ts` 从真实入口复验模式切换、窄屏、连续播放及逐层返回。
