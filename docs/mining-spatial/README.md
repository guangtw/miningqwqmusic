# 给 Claude 的 Mining 自研音质交接

本文记录冻结算法和早期本机处理的验收历史。当前播放器、离线渲染入口与素材授权要求见[云端 Mining 声场](cloud-render.md)。新版数据和局限见 [v5 声学验证](acoustics-v5.md)，本地盲听和复现见 [Codex 与 3090 交接](../../ops/mining-lab/README.md)。

以 `05f866a48ea42aa3e201ff9406baa4c96fd1d87d`（舞台 #37）为底。这个交接提供试听冻结源码、哈希和本地验收入口。前端命名、样式、交互及播放集成由 Claude 完成。

## 冻结目标

用户确认的是 `Live-Room-Bass-AB.html` 的 **B（舒展声场与低频）**，SHA-256 为 `1aa3e2455c1caff526c3f727f1782321801555ed36dd1b24c1409a0b23bb1e0d`。该页 A 是上一篇已认可的声场与智能 EQ，B 在 A 的基础上加入侧向声场、动态低频和居中咬字。A/B 同读一个输入，网页示例中的 B 响度配平为 −0.32 dB，两路主输出共用 0.70 增益。配平是试听设置，不是全曲库产品预设。Hi‑Res 原声的基准是输入直通，对应更早的原声对比页 A，本次冻结页的 A 也经过处理。

| 冻结环节 | 代码与信号 |
| --- | --- |
| 原有声场 | [stage-and-contour.js](frozen/stage-and-contour.js) 的 `buildGraph`。M/S 折叠，M → 中置与固定中置交叉项，S → 对齐直通及随宽度调节的卷积，重组成 L=M+S、R=M−S。 |
| B 新增声场 | 同文件 `buildRoomContour` 的 `alignedSide → band → ambience → side`。只取输入差声道，390 Hz 高通、6.1 kHz 低通，两次短反射为 11.3/18.7 ms，继续随输入宽度收放。 |
| 已选智能 EQ | [smart-eq.js](frozen/smart-eq.js) 和 [smart-eq.worklet.js](frozen/smart-eq.worklet.js)，固定进 B 的是 `tonal.select(1)`。两侧低中频 330 Hz、中央清晰度 2.45 kHz、中央齿音 7.2 kHz、两侧空气感 8.9 kHz。原有 FFT 检测分别读取 M/S。 |
| B 低频和咬字 | [contour.worklet.js](frozen/contour.worklet.js) 的 `BassContour` 驱动 `buildRoomContour` 的两个中央滤波器（77 Hz、1.86 kHz）。低频已重时自动收回增益，强齿音令咬字增益退出。两声道共享中央输出。 |
| 切换参考 | [comparison.js](frozen/comparison.js) 和 [comparison.worklet.js](frozen/comparison.worklet.js)。B 取 `contour.join`，A 取 `join`，两路沿用同一声场延时，35 ms 样本级淡变。 |

发布的 [卷积核](../../public/audio/mining-kernels.json) 是已确认试听页 B 的 JSON 原文数据，七档均选自 ensemble bank 的 `[0, 2, 3]`。它由 MIT Compact KEMAR 30° / 65° 测量数据和项目处理生成，SHA-256 为 `2c837afa6cd75dc0574f92344847d09112825fe88a5712f3940a8cd799279357`。署名为 Bill Gardner / Keith Martin，Copyright 1994 MIT Media Laboratory。[MIT Media Lab 数据来源](https://sound.media.mit.edu/resources/KEMAR.html) 与 [随核分发的署名](../../public/audio/mining-kernels.NOTICE.txt)。

## 音源和处理开关

产品顶级入口并列为 Hi‑Res 与 Mining 自研（后者为工作称呼）。两者请求同一音源档 `hires`，分别记录用户选择、当前实际源档、完整/试听状态和 DSP 生效状态。低档常规源仍由原菜单提供。EQ 为单独音效偏好，切换 EQ 不重取音源、不影响源档偏好，切换这两个顶级入口也不覆写 EQ 偏好。

| 入口 | EQ 关 | EQ 开 |
| --- | --- | --- |
| Hi‑Res | 原始音源直通。正常播放路径应允许绕开 Web Audio。 | 原始声场 + 智能 EQ，四路智能 EQ 和中央低频/咬字使用原始 M/S，关闭所有空间项。 |
| Mining 自研 | 使用冻结 B 的原有和新增声场。四路智能 EQ 及中央低频和咬字归零。 | 完整冻结 B（声场、四路智能 EQ、中央低频和咬字）。 |

上表把 B 新增低频和咬字也归入 EQ 开关。默认 EQ 状态、偏好控件位置、状态文案和视觉设计由 Claude 决定。验收完整 B 时显式打开 EQ。切换时把控制信号缓变到零或恢复，并处理不同路径的固有延时。原声档保留可直通能力，实时比较可以在处理成功的会话里用对齐的参考支路。禁用 DSP 时保留实际源档并显示当前原声状态。对外将 Mining 描述为本机播放处理，与真实源档一起展示。

## 接入点与回退

- `src/frontend/config/site.ts` 的 `qualities` 与 `QualityMenu.tsx`、`QualityPicker.tsx` 是入口。筛掉 `jyeffect`、`sky`、`dolby`、`jymaster` 四个前端选项，核对 `HelpView.tsx`、`QualityMark.tsx`、`sourceRecovery.ts` 及播放器显示。旧偏好恢复为 Hi‑Res 原声入口，EQ 按独立偏好恢复。旧后端类型、枚举与 API 供兼容调用使用，无需改接口。
- `src/frontend/player/player.ts` 的 `setQuality`、`resolveAndPlay`、`state.level`，以及 `src/frontend/player/createAudio.ts` 为播放接入点。Mining 应为独立客户端处理选择，勿将其加入 `PlayQualityLevel` 或发给 `play-url`。`src/frontend/lib/settings.ts` 保存选择和 EQ 偏好。复用现有鉴权、官方/解灰偏好、续签和稳定源恢复。切歌、快速切换及旧请求返回继续遵循 load token，保留进度、暂停、媒体会话和音量。
- 音源上限采用项目已核验可取的完整 Hi‑Res。现有 `ops/scripts/verify-account-session.cjs` 已定义完整授权 Hi‑Res 用例，通过 Range 查 FLAC STREAMINFO，校验采样率、位深与约 276.447 秒全长。此前的本地 96 kHz 样本仅用于 DSP 验证。本交接未向线上重取地址。具体曲目仍以已确认可用且完整的实际播放响应为准。
- 优先同一录音的完整 Hi‑Res，其次完整无损和既有可播降档。回退显示实际档；无完整源时按现有试听/不可播逻辑，并明确提示。见 `docs/playback-source-preference.md`。旧 `netease-like.ts::toPlaySource` 会给裸 URL 回填请求档，`quality-options` 也是目录信息。两者单独都不足以验证实际文件是 Hi‑Res。复用已有的已核实结果和文件证据，缺少佐证时显示「源档未确认」等状态，别拿请求值冒充已核实档位。已知可播放的原始地址仍可用。
- Web Audio 实时处理依赖可用的 `AudioContext`、`AudioWorklet`、允许读取媒体 PCM 的 CORS、以及用户手势触发的播放和 `resume()`。用具备 CORS 的媒体路径，验证实际响应及重定向后的授权。先保留可直通的原生播放器，未完成资格检查时别给唯一可播元素永久创建 `MediaElementAudioSourceNode`；跨域节点可能输出静音，简单断线或关闭上下文无法恢复原标签播放。初始化、上下文唤醒、Worklet、解码或移动端后台恢复失败时，回到可直接播放的元素；遭遇自动播放限制时保留位置并让用户点播。避免两路同时有声。
- 复用共享声场与 EQ 检测，实时运行。无需预渲染曲库。浏览器实际采样率和输出设备决定最终播放链路，页面选中 Hi‑Res 无法承诺设备端 bit-perfect。机型耗电、后台播放、蓝牙切换和跨域真实 CDN 需产品接入后实测。

## 本地复现

依赖 Node.js、项目的 Playwright npm 依赖和已安装的 Edge（可用 `SPATIAL_BROWSER=chrome`）。路径参数指向本机留存的冻结 HTML。若 npm 依赖装在其他检出目录，把该目录作为 bench 的第二个参数。

```sh
node docs/mining-spatial/extract.mjs "<local>/Live-Room-Bass-AB.html"
node docs/mining-spatial/bench.mjs "<local>/Live-Room-Bass-AB.html"
```

脚本先验原 HTML 和逐段源码哈希，浏览器只接收本地提取的 DSP 与卷积核；测试信号现场合成，不读取或发送 HTML 的媒体正文。可用原页面手工听 B，保留其 −0.32 dB 示范配平。见 [实测输出](results.json)。

## 已验证与待验收

- Edge 156 的 OfflineAudioContext 在 44.1、48、96 kHz 验证左右方向，单边输入的对应输出大约领先对侧 8.24–8.36 dB。测得冻版空间基础卷积本身存在固定中置交叉项。对完全居中输入，EQ 开关前后 Side 最大差为 2.24e−8；原声 EQ 路也没有制造 Side。这里验证的是咬字和低频不会把中央拉向两边，不是宣称空间模式做到双声道逐样本相同。
- 测试适配图覆盖两档 × EQ 两态。Hi‑Res/EQ 关与输入逐样本一致。打开 EQ 在两档都有实际波形变化。冻结比较器使用四次切换（含快速反切），相对于 35 ms 线性淡变的最大误差为 1.93e−7；这不是产品播放器已实现开关的验收。
- 先前原页面的 48 kHz 浏览器实时采集落在 −16.33/−16.32 LUFS，两个片段的真峰值为 −3.46/−3.22 dBTP。冻结 QA 中，12 首独立曲目的 450–6500 Hz Side 相对 Mid 变化中位数为 +0.63 dB；低频控制用例里短促低频约 +1.51 dB，持续强低频约 +0.07 dB。
- Claude 接入后验证真实来源及实际标签，旧偏好迁移、同曲切档、播放器 EQ 参数缓变、进度与暂停保持，以及 iOS/Android 真机的自动播放、CORS、功耗和原声回退。当前分支交付基准与契约，没有产品集成测试结果。

## 前端接入（Claude，2026-12-01）

### 已接入

| 位置 | 做了什么 |
| --- | --- |
| `src/frontend/player/sound/graph.ts` | 冻结 B 的 Web Audio 图，逐项移植 `buildGraph` / `buildTonalStage` / `buildRoomContour`。另加一条原声支路（原始 M/S → 同一套智能 EQ 与中央低频/咬字，空间项全关），入口延时对齐卷积固有延时，两路走冻结的 `aligned-comparison` 做 35 ms 淡变。EQ 开关 = 检测器控制信号后面一只 GainNode 缓变到 0/1（时间常数 60 ms），为 1 时与冻结版逐样本相同。 |
| `src/frontend/player/sound/engine.ts` | 一只 AudioContext + 一张图 + 主增益。处理模式主增益沿用冻结的 0.70，两项都关时回 1。iOS/WebView 在每次点按时预先唤醒 context。 |
| `src/frontend/player/sound/kernels.ts` | 运行时取核 `NEXT_PUBLIC_MINING_KERNEL_URL`（默认 `/audio/mining-kernels.json`），按 `sha256.json` 的 `kernel-bank` 校验，对不上就不用。 |
| `public/audio/mining-dsp.worklet.js` | 三份冻结 Worklet 原文按冻结页顺序拼接，单测逐字节核对。 |
| `src/frontend/player/player.ts` | 两只 `<audio>`：直通元素永不进 Web Audio；处理元素 `crossOrigin=anonymous`，第一次需要时才建。挑元素看设置、浏览器能力和该源站本会话有没有被判过无 CORS。回退：处理元素拿到元数据前出错 → 判无 CORS，同地址同位置回直通（直通也出错就撤销判断、走原有续签）；context 起不来（自动播放限制）→ 回直通；Worklet/建图失败 → 回直通并可重试。处理中切 EQ、切 Hi-Res/Mining 只做缓变，不重取音源；直通中打开处理 → 同地址交给处理元素从当前位置接着放。load token、续签、稳定源恢复、一起听、媒体会话沿用原逻辑。 |
| `src/frontend/lib/settings.ts` | 新增 `sound: 'original' \| 'mining'` 与 `eq: boolean`。Mining 只在 `quality = hires` 时成立，选任何具体档位即回到原声；EQ 是独立偏好，切档、切入口都不改它。旧的 `jyeffect/sky/dolby/jymaster` 偏好恢复为 Hi-Res 原声，EQ 照旧。默认 EQ 关。 |
| 音质面板 / 设置页 | 三档：常规、无损（SQ、Hi-Res）、本机声场（Mining 声场）。下面一行「智能均衡」开关和一句状态（原声 / 正在处理什么 / 为什么退回原声，可重试的给「重试」）。播放台标签在源档标识后跟「Mining」或「均衡」。播放响应没报 `level` 时标签显示「源档未确认」，不拿请求值顶替。四个环绕/母带档从前端下架，后端类型和接口未动。 |

### 验证

- `node docs/mining-spatial/port-check.mjs`（合成核，Chromium 156 headless）：44.1/48/96 kHz 下，Mining+EQ、Mining 仅声场与冻结版最大差 ≤ 6e-8；原声+EQ 与冻结滤波器接原始 M/S 一致（差 0）；原声 EQ 关等于延时后的输入（≤ 6e-8）。播放中 1.0 s 关 EQ、1.6 s 开回、2.0 s 切原声、2.016 s 快速切回 Mining：切换前后各 50/80 ms 内的最大相邻样本跳变与同一位置常开时持平（差 < 0.2%），2.5 s 后回到常开状态（差 ≤ 5e-5）。没核时只建原声支路。
- 单测：`tests/unit/frontend-sound.test.ts`（Worklet 逐字节、核哈希、偏好迁移、状态文案）、`frontend-player-sound.test.ts`（挑元素、三种回退、只缓变不重取、直通中交接、EQ 偏好独立）、`frontend-quality-picker.test.tsx`。
- e2e：`tests/e2e/mining-sound.spec.ts` 在真 Chromium 里跑通 EQ 处理链出声、真实无 CORS 源站（另起无 ACAO 服务器）回退直通继续播放、缺核如实提示、旧母带偏好恢复为 Hi-Res、无 level 显示「源档未确认」。`record-store.spec.ts` 里四个旧档位用例按新语义改写。

### 交回 Codex 的事

1. **核的发布**：`public/audio/mining-kernels.json` 随站点发布，署名见同目录的 `mining-kernels.NOTICE.txt`。
2. **真核基准**：`node docs/mining-spatial/port-check.mjs` 校验发布核 SHA-256，并用七档采样率对照冻结图和产品图。也可另行用本地冻结页运行 `bench.mjs`。
3. **真实 CDN 的 CORS**：处理元素用 `crossOrigin=anonymous` 直接加载播放地址。网易 CDN 及跳转后的地址若不给 `Access-Control-Allow-Origin`，前端会自动退回直通并提示，但 Mining/EQ 就用不上了。需要后端确认实际响应头，必要时考虑同源代理。
4. **`level` 的真实性**：`netease-like.ts::toPlaySource` 会给裸 URL 回填请求档。前端现在只认响应里的 `level`，没有就显示「源档未确认」；回填的请求值会被当成已核实档位显示。建议后端在没有文件证据时不返回 `level`（或另给一个 `levelVerified`）。
5. **响度**：处理模式沿用冻结的 0.70 主增益，直通是 1.0，所以从 Hi-Res 原声切到 Mining/EQ 会低约 3.1 dB。这是冻结试听的设置，不是产品响度配平；需要按曲库实测决定是否配平。
6. **真机**：iOS Safari / Android APK WebView 的自动播放、AudioWorklet 支持、后台播放与锁屏、蓝牙切换、耗电。这台 Linux 上只验了桌面 Chromium。
