# 沉浸播放重构交接

- `PlayerBar.toggleNowPlaying()` 管理目前「打开正在播放」入口和面板的返回记录。它将面板显隐写入 `uiStore.nowPlaying`，由 `NowPlaying` 消费。后续打开方式与应用融合在这里接续。
- `NowPlaying` 根据 `settings.npMode` 在沉浸内容和普通唱机间切换。两种模式沿用共享播放器。鸿蒙离线设备库固定使用普通唱机。
- `Immersive({ open })` 是临时内容的替换点。它从 `playerStore` 读取歌曲、歌词和播放状态，复用 `SeekBar` 与现有播放操作。全屏通过同一返回栈压一层，队列抽屉是栈顶的轻浮层。
- 接入新内容时，用 `tests/e2e/immersive.spec.ts` 和 `tests/e2e/system-back.spec.ts` 从真实入口复验模式切换、窄屏、连续播放及逐层返回。

## 3D 场景（2026-12-01，按 `docs/immersive-opus-handoff.md` 重做）

参考的是 Mineradio 的三件事：浮在空间里的 3D 歌词、可交互的 3D 场景、随歌律动的粒子封面。实现是唱片行自己的（three.js，MIT），没有用 Mineradio 的代码或素材。

| 文件 | 内容 |
| --- | --- |
| `src/frontend/components/Immersive.tsx` | 控件层（自动淡出，功能不删）、全屏与返回栈、文字歌词层、按需加载场景 |
| `src/frontend/immersive/stage.ts` | 场景编排：镜头与拖动/缩放/回位、版式、歌词落点、指针交互、后期（泛光、暗角、颗粒） |
| `src/frontend/immersive/field.ts` | 马赛克浮雕封面：N×N 块端正的厚砖，格内平均色、高度按画面明暗起伏，换歌时一圈波从中心推开换色 |
| `src/frontend/immersive/cover.ts` | 封面 → 马赛克色、浮雕高度、色板；读不到像素时用主色合成 |
| `src/frontend/immersive/lyrics.ts` | 3D 歌词：每个字一块字片，弧形排开、翻起入场、逐字波峰点亮、漂向镜头退场、mip 光晕 |
| `src/frontend/immersive/backdrop.ts` | 带封面色相的夜空（封面背后一团柔光、远处一道淡地平线）和往远处退进雾里的点阵地形 |
| `src/frontend/immersive/cards.ts` | 右侧「接下来」3D 卡片，点一下跳到那首 |
| `src/frontend/immersive/pulse.ts` | 律动源：处理链在出声时用真实频谱（`sound/engine.spectrumTap`），否则按歌词时间轴起拍 |

约定：

- 场景永远是夜里，色板按固定亮度归一，封面再亮也不会把天空冲白。
- 律动只改高度和小幅亮度，不闪；点的排布只由网格决定，没有随机抖动。
- 砖永远端正，只沿前后方向起落；封面本身摆好就不动，转视角靠镜头。频谱在时间上再抹平一层，砖是缓缓起落而不是逐帧跳。
- 不为性能砍效果：分辨率按约 260 万像素的预算定，高分屏不叠多重采样、1 倍屏开 2 倍；持续掉帧时只把像素比往下调（最低 0.75），不重排版面也不重建歌词。浏览器退到软件渲染（SwiftShader、llvmpipe）时内部分辨率减半、关多重采样（`.im-stage[data-renderer]`）。
- 文字歌词层（`region "歌词"`）始终在 DOM 里，给读屏和测试用；没有 WebGL 时它就是可见的歌词。
- 调试：`window.__immersive` 是当前场景，`maxDt` 可调大让软件渲染下截图走完动画；`.im-stage` 上有 `data-ready / data-pulse / data-morph / data-cover / data-lyric-lines`。

待定（交回）：原声直通播放不进 Web Audio，拿不到频谱，粒子只能按歌词起拍；要真律动需要决定是否在沉浸页打开时允许走中性处理链（CORS 通过时），或由后端给节拍表。
