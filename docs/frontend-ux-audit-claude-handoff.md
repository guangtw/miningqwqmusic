# 前端交互审计与体验演进交接（Claude 实施文档）

- **审计基线**：`origin/main @ e1c711c`（2026-12-17）
- **覆盖范围**：`app/`、`src/frontend/` 全量源码（壳层、路由与返回栈、播放器与队列、唱机与 3D 沉浸舞台、歌词/评论/内页、发现/搜索/电台/榜单/唱片架/歌单/重排、好友/私信/分享/一起听、登录/OTP/会员/熟人验证、设置/帮助/下载/管理后台、全局样式与无障碍）
- **交接对象**：Claude（按本仓库最新 `origin/main` 分批实现）

## 设计护栏与实施原则

1. **严格沿用现有「唱片行」视觉与交互语言**：保留纸张 / 夜色两套主题、黑胶物理隐喻、统一播放底栏玻璃材质（见 `docs/superpowers/specs/2026-07-13-player-dock-glass-material-unification-design.md`）以及现有 Desktop View Transitions + iPhone `deckMotion` 分流架构。
2. **优先复用既有基础设施**：尽量扩展并复用 `backstack.ts`、`usePresence`、`useConfirm`、`ReorderList`、`Highlight`、`Shell` 弹窗壳、`Toast`，不引入重型第三方 UI 依赖，不破坏既有后端契约与本地存储兼容（包括自建歌单分卷存储预算 `AUTH_JSON_BODY_MAX_FIELDS = 400`）。
3. **分层落地**：
   - **第一至三部分（P0 硬伤 / 全局基础设施 / 分模块 P1）**均为代码实证的确定性缺陷或明显体验断层，建议直接纳入修复计划；
   - **第四部分（发散式「唱片行」高光交互提案）**为面向体验跃升的增量设计，建议与项目维护者确认优先级后挑选实施，避免在单个 PR 内过度扩scope。
4. **验证纪律**：涉及列表、唱机、沉浸页、移动端底栏和手势的 PR，按 `AGENTS.md` 约定使用生产构建复验（含 iPhone WebKit、`serviceWorkers: 'block'`、Android 返回栈与窄屏/平板断点）。

---

## 建议拆 PR 路线图

| 建议批次 | 主题 | 包含范围 | 核心收益 |
| --- | --- | --- | --- |
| **PR-1** | **移动端布局、安全区、弹窗与无障碍急救** | `.np-head-tools`、移动端 `内页`/重开 `评论`、`.dialog` 滚动、`OtpInput`、`@media (max-width:480px) .person .btn.sm`、安全区与 `theme-color`、Z-Index 与统一 `.notice-stack`、平板 `>860px` 触控操作项、鸿蒙 `localOnly` 导航恢复 | 一次性消除手机/平板/PWA 上的阻断性布局坍塌与不可点击死路 |
| **PR-2** | **全局键盘、返回栈、焦点与可操作 Toast 底座** | 全局快捷键防穿透与单栈 `Escape`、弹窗焦点陷阱与背景滚动锁、切页关业务弹窗、升级可操作 `Toast`（常驻 `aria-live` + `撤销`/`重试`）、`router.ts` 浏览栈与异步滚动恢复、`useAsync` 缓存/取消/断网自恢复 | 从根上解决快捷键误触、弹窗串层、破坏性操作无撤销、返回丢进度 |
| **PR-3** | **播放器引擎、队列、离线与多标签页可靠性** | `alignDecoder` 防挂死、`QueueDrawer` 自动滚动与防误清空、`addNext` 空队列、`toggleMute` 0 音量与持久化、`removeAt` 暂停误播、`playOfflineEntry` 整架连播、离线 Mining 无感降级原声、多标签页 `BroadcastChannel` 互斥、`MediaSession` 进度、`SeekBar` 同步与热区、预生成 `shuffleOrder` | 消除播放链路里最伤信任感的卡死、静音陷阱、误播、断网拒播与双标签互撞 |
| **PR-4** | **唱机、沉浸舞台（3D 沙雕）与歌词体验打磨** | WebGL context lost 降级与恢复、沉浸页关闭释放显存与按需挂载、HUD 交互保活与 `cursor` 修复、双击全屏距离阈值、`Vinyl` 减弱动态、`Turntable` 速切 `|| 1` 与唱臂触控/键盘、`lrc.ts` 译文匹配与拉取失败重试、手动滚歌词保护、离线不再无限「正在找歌词…」 | 让普通唱机与 3D 沉浸页在所有设备上同样稳健、跟手、省电且优雅 |
| **PR-5** | **搜索、电台、唱片架、歌单、重排与社交闭环** | `SearchView` 清空 blur 竞态 / `cursor` 崩溃 / IME / 缓存与页码、`TrackList` 键盘播歌、`ReorderList` rAF 泄漏与 `pointercancel`、`App.tsx` 详情页 `key={id}`、`Library` `favSnapshot` 冻结修复、`SatiRadio`/`SportRadio`、`Chat` 重进跳顶与草稿隔离、一起听移动端入口与自动播放防倒带、`FamiliarQuest` / `MemberApply` / `Admin` | 打通日常高频浏览、整理歌单、私信一起听和后台运维的全部交互断层 |
| **PR-6+** | **「唱片行」高光交互演进（按需选做）** | 第四部分 10 项发散提案（唱机手势、唱针歌词校准与印签卡片、目录索引条、专辑入架、静心睡眠定时、聊天顺手递唱片、盲抽唱片箱、两段式抽唱片等） | 把工具体验升华成有辨识度、有温度的私人唱片行仪式感 |

---

## 一、P0 必修硬伤（崩溃 / 死路 / 布局坍塌 / 状态丢失）

> 以下条目均在 `origin/main` 源码中逐行核实，直接影响核心可用性。

### 1.1 播放核心、队列、离线与多标签页

1. **`alignDecoder` 切入更短曲目或 30s 试听时挂死 12 秒后报错**
   - **位置**：`src/frontend/player/player.ts:701-752`、`1295-1316`
   - **现状**：非 Mining 音频 `src.durationMs` 为 `undefined`，`target = Math.min(cursor.position, src.durationMs ?? Infinity)` 未按 `loadedmetadata` 后的真实 `audio.duration` 截断。比如在 1:30 处点「换回稳定音源」或切音质落到 30s 试听段时，`audio.currentTime = 90` 被浏览器截断到 `30`，`alignDecoder` 的 `<= 180ms` 条件永不满足，白等 12 秒后抛出 `播放器未能定位到当前进度。`。
   - **修法**：`waitForMedia` 拿到真实 `audio.duration` 后按 `duration * 1000` 截断 `target`；若 `src.preview` 且 `target >= duration - 1000`，从 `0` 起播并清晰标示试听状态。

2. **`QueueDrawer` 打开时自动滚到当前播放行完全失效**
   - **位置**：`src/frontend/components/QueueDrawer.tsx:16-34`、`src/frontend/lib/motion.ts:242-261`
   - **现状**：`usePresence(open, 320)` 在 `open` 变 `true` 的首帧返回 `mounted: false`，组件 `return null`；此时 `useEffect(..., [open])` 已执行，`listRef.current` 为 `null`，滚动空转；下一帧 `mounted` 变 `true` 时 `[open]` 未变，effect 不再运行。
   - **修法**：改为 `useLayoutEffect` 依赖 `[open, mounted]`，仅在 `open && mounted && listRef.current` 时滚动，并在顶栏增加「定位当前」按钮。

3. **空队列下点「下一首播放」陷入不可播死状态（移动端彻底不可见）**
   - **位置**：`src/frontend/player/player.ts:917-927`、`src/frontend/components/PlayerBar.tsx:156,171`、`src/frontend/styles/refresh.css:352-354`
   - **现状**：空队列执行 `addNext(track)` 后 `queue` 长度为 1，但 `index` 仍为 `-1`。Toast 提示「会在下一首播放」，桌面仍显示「唱机空着」且点播放键无反应；移动端 `.player.is-empty:not(.np-open) { display: none; }` 更是直接把播放栏藏掉。
   - **修法**：`!cur` 时直接 `playTrack(track)`（或置 `index: 0, position: 0, duration: track.durationMs` 让唱片上架待播）。

4. **`toggleMute()` 在音量为 0 时变成死循环陷阱，且刷新不记住静音态**
   - **位置**：`src/frontend/player/player.ts:68-69,291-297,1097-1106`、`src/frontend/components/PlayerBar.tsx:274-276`
   - **现状**：把音量拖到 0 后，`muted` 是 `false`、`volume` 是 `0`，但图标显示静音；再点静音按钮只切换 `audio.muted`，`volume` 仍为 `0`，既不出声图标也不恢复。`SAVE_KEY` 未持久化 `muted`，静音后刷新页面再次播放会直接外放。
   - **修法**：记录 `lastAudibleVolume`（默认 `0.5`），`muted || volume === 0` 时取消静音恢复该音量；持久化 `muted` 与 `lastAudibleVolume` 并在初始化同步给 `audio.muted`。

5. **`removeAt(i)` 暂停时删当前曲会突然外放，且破坏随机历史与末曲清理**
   - **位置**：`src/frontend/player/player.ts:1142-1153`、`985-997`、`245`
   - **现状**：(a) 删掉暂停中的当前曲调用 `resolveAndPlay(...)` 默认 `autoplay: true`，直接爆音起播；(b) 删掉最后一首未清 `duration`/`lyric`/`cursorKey`，也未通知 `replace`（心动模式仍残留）；(c) 未 `upNext.delete`；(d) `history` 存裸数字下标且不随删插重算，随机模式下「上一首」会跳错歌或失效。
   - **修法**：卸载前记录 `wasPlaying = isPlaybackIntended()` 传入 `{ autoplay: wasPlaying }`；清空末曲对齐 `clearQueue` 清理路径；`history` 改为存曲目 ID 或在删插时重映射下标。

6. **开启 Mining 声场后，断网时拒播已下载的本地离线曲目**
   - **位置**：`src/frontend/player/player.ts:688-695`、`601-606`、`src/frontend/lib/download.ts:40-41`
   - **现状**：离线下载固定保存原声文件；但用户带着 `settings.sound === 'mining'` 断网后，L693 已找到本地文件 `playback.local`，L694 却硬抛 `这首歌还没有可用的 Mining 离线缓存。`，导致飞机/地铁上所有已下载歌曲全播不了。
   - **修法**：`!navigator.onLine` 且命中本地文件时，保留用户全局 Mining 偏好不变，自动降级播放本地原声并轻提示「当前离线，暂以本地原声播放」。

7. **`playOfflineEntry` 把队列清空成 1 首，离线曲库无法连播**
   - **位置**：`src/frontend/player/player.ts:880-888`、`src/frontend/components/OfflineShelf.tsx:28-54`、`src/frontend/views/Library.tsx:192`、`src/frontend/lib/offlineAudio.ts:294-297`
   - **现状**：点击离线歌单任意一首只放 `[singleTrack]`，播完即停；`Library` 对 `offline` 隐藏了「全部播放 / 随机」，且 `offlineEntryTrack` 缺封面与专辑字段。
   - **修法**：点击离线曲目时将当前筛选下全部 `status === 'ready'` 曲目按序入队并从点击项起播；补上离线架的「全部播放 / 随机」操作栏与封面缓存兜底。

8. **离开一起听房间后 `remoteTarget` 残留，静默破坏本地进度记忆、预热与缓存**
   - **位置**：`src/frontend/lib/listen.ts:402-412,460-465`、`src/frontend/player/player.ts:203,302,385,430,956,1034`
   - **现状**：`listen.ts:end()` 未清空 `player.ts` 内的 `remoteTarget`，导致退房后继续单听时 `saveCursor()`、`warmNextMining()`、`recordOutput()` 离线缓存及续播本地缓存逻辑持续被当作远程会话跳过。
   - **修法**：从 `player.ts` 导出 `clearRemoteSession()`（清 `remoteTarget = null`），在 `listen.ts:end()` 调用。

9. **多标签页零协调：同时出声叠加 + `localStorage` 互相覆盖**
   - **位置**：`src/frontend/player/player.ts:292-306`
   - **现状**：桌面打开两个标签页分别播放时两路音频同时响，且每 5 秒各自覆盖 `SAVE_KEY` 和 `cursorKey`。
   - **修法**：接入 `BroadcastChannel('cph.player.sync')`（降级 `storage` 事件）：任一标签页启动播放时广播 `claim-audio`，其余播放中标签页自动 `softPause()` 并轻提示「已在另一个标签页开始播放，这里已暂停」。

10. **`Slider`（音量条）ARIA 仅报 `0`/`1`，右键可拖拽且易卡死拖拽态**
    - **位置**：`src/frontend/components/Slider.tsx:26-43,60-67`、`src/frontend/components/PlayerBar.tsx:277-285`
    - **现状**：`max={1}` 被 `Math.round` 成 `0` 或 `1`；未校验 `e.button !== 0` 且未跟踪 `pointerId` / `onLostPointerCapture`。
    - **修法**：按百分比输出 ARIA（0–100）；校验左键、绑定 `pointerId` 与 `onLostPointerCapture`。

---

### 1.2 正在播放、唱机与沉浸舞台

11. **`.np-head-tools` 包裹层缺少样式，破坏桌面与移动端顶栏及全屏歌词头**
    - **位置**：`src/frontend/components/NowPlaying.tsx:273-293`、`src/frontend/styles/refresh.css:660-667`
    - **现状**：新增 `<span className="np-head-tools">` 全仓零样式，导致 `refresh.css` 原有 `.np-head > .btn` 与 `.np-focus .np-head > .btn { display: none }` 全部失配。桌面无间距基线错位；移动端全屏歌词/评论（`.np-focus`）下 `ModeSwitch` 和「收起」挤在右侧把 `.np-mini` 标题压成几十像素宽或换行。
    - **修法**：定义 `.np-head-tools { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }`，同步修正 `refresh.css:660-667` 的子选择器；移动端 `.np-focus` 中收起多余顶栏控件，保持清晰单返回路径。

12. **移动端点击「唱片内页」或重开「评论」会把唱盘压塌为 0px 并裁切正文**
    - **位置**：`src/frontend/components/NowPlaying.tsx:124-128,366,375`、`src/frontend/styles/app.css:2617,5462-5466`、`src/frontend/styles/refresh.css:670`
    - **现状**：(a) 移动端点击 `内页` 未进入 `enterFocus('notes')`，Row 2 (`auto`) 撑高把 Row 1 唱盘压到 0px，同时被 `.nowplaying { overflow: hidden }` 截断无法滚到底部；(b) 关闭 `NowPlaying` 时清了 `focus` 却未重置 `view`，下次重开直接落进半塌的评论页。
    - **修法**：移动端 `内页` 与 `评论` 统一走 `enterFocus('notes' | 'comments')` 并入返回栈；`leaveFocus()` 与 `!open` 清理中同步将 `view` 重置为 `'lyrics'`。

13. **WebGL Context Lost 后沉浸页永久黑屏死机，无降级也无恢复**
    - **位置**：`src/frontend/immersive/stage.ts:260,342-346`、`src/frontend/components/Immersive.tsx:41,290-305`、`src/frontend/styles/immersive.css:284`
    - **现状**：iOS Safari/Android WebView 切后台或桌面 GPU 休眠触发 `webglcontextlost` 后，仅停渲染不回调 React；`gl` 仍为 `'on'`，文字歌词层维持 `opacity: 0`，且未监听 `webglcontextrestored`。
    - **修法**：在 `StageOptions` 补 `onContextLost` / `onContextRestored`：丢失时立即切 `gl = 'off'` 显露 2D 歌词与兜底背景；恢复时重建/重启舞台并切回 `'on'`。

14. **普通 `NowPlaying` 顶栏、展开底栏与沉浸底栏缺失 iOS/鸿蒙安全区适配**
    - **位置**：`app/layout.tsx:31`、`src/frontend/styles/app.css:1908,2661,5459`、`src/frontend/styles/refresh.css:339`、`src/frontend/styles/immersive.css:163`
    - **现状**：`.np-head` 仅 `padding-top: 14px`，在 iPhone PWA（`black-translucent`）和鸿蒙全面屏上顶栏撞刘海/灵动岛；`.player.np-open` 落回 `bottom: 10px` 撞 Home Indicator；`.im-dock` 漏了 `--harmony-safe-bottom`。
    - **修法**：三处统一对齐 `max(var(--harmony-safe-top/bottom, 0px), env(safe-area-inset-top/bottom, 0px))`。

15. **`Turntable` 连续快切时 `|| 1` 把透明新唱片闪现成不透明再飞走**
    - **位置**：`src/frontend/components/Turntable.tsx:109-112,362-364`
    - **现状**：640ms 内连切两次时，未现身的新盘 `opacity` 为 `"0"`，`Number("0") || 1` 错判成 `1`，导致放大偏移中的唱片突然 100% 闪现再飞离。
    - **修法**：改用 `Number.isFinite(parsed) ? parsed : 1`，且 `opacity < 0.02` 时直接移除不演离场动画；支持多个离场槽位并发退场并清理 `animated` Set。

16. **非同步歌词译文末句覆盖全部行 + 同步译文 0ms 严格等值大量漏匹配**
    - **位置**：`src/frontend/lib/lrc.ts:12-14,28`
    - **现状**：非同步歌词每行 `timeMs === 0`，`new Map(...)` 反复覆盖键 `0`，把最后一句译文贴到每一行下面；同步歌词里 `tlyric` 与 `lrc`/`yrc` 常见 10–150ms 偏差，严格 `Map.get(line.timeMs)` 直接丢译文；单行 `timeMs === 0` 提示也被错判为可点击寻道的同步歌词。
    - **修法**：双非同步按同长行号配对（否则不配）；同步歌词改为精确优先 + `±300ms` 最近未用译文匹配；单行 `timeMs === 0` 归为非同步。

17. **`Vinyl` 无视「减弱动态」设置，仍在满速无限旋转**
    - **位置**：`src/frontend/components/Vinyl.tsx:47-52`、`src/frontend/styles/motion.css:814-834`
    - **现状**：WAAPI 动画不受 `motion.css` 约束，且 `!motionEnabled()` 分支里仍写了 `if (s.value) a.play()`。
    - **修法**：`!motionEnabled()` 时 `a.pause(); s.snap(0)`，并订阅 `subscribeSettings` 与 `prefers-reduced-motion` 变化即时生效。

18. **`Immersive` `exitFullscreen` 缺少回退兜底，返回栈脱节时困死在纯净全屏**
    - **位置**：`src/frontend/components/Immersive.tsx:55-57`（对照 `NowPlaying.tsx:120-123`）
    - **修法**：`if (layer.current != null && hasLayer(layer.current)) popLayer(layer.current); else leaveFullscreen();`。

---

### 1.3 发现、搜索、唱片架、列表与拖拽

19. **`SearchView` 清空按钮触发过期 120ms `onBlur` 定时器，焦点与联想永久失效**
    - **位置**：`src/frontend/views/SearchView.tsx:377-378,392-396`
    - **现状**：点清空 `×` 先 `blur` 埋下 120ms 后 `setFocus(false)`，随后 `onClick` 重新 `focus()` 置 `true`，120ms 后旧定时器把 `focus` 打回 `false`，继续输入新词不再显示聚焦下划线和联想框。
    - **修法**：清空按钮加 `onMouseDown={(e) => e.preventDefault()}`，同时用 ref 管理并清理 blur 定时器。

20. **`SearchView` 快速输入叠加方向键时 `suggest[cursor]` 越界抛 `TypeError`**
    - **位置**：`src/frontend/views/SearchView.tsx:303-317,360-363,379-385`
    - **现状**：新联想返回条数变少时未重置 `cursor`，按回车 `go(suggest[cursor])` 传入 `undefined`，执行 `kw.trim()` 直接报错。
    - **修法**：每次 `setSuggest` 同步 `setCursor(-1)`，且提交处严格判空 `cursor >= 0 && suggest[cursor]`。

21. **`TrackList` 在平板触屏（`>860px`）无法呼出 `⋯` 菜单，且桌面键盘完全无法播放任何歌曲**
    - **位置**：`src/frontend/components/TrackList.tsx:181-192,244-247`、`src/frontend/styles/app.css:1456-1463,3343-3350`
    - **现状**：(a) `.track .more` 默认 `display: none`，仅在 `:hover` 或 `max-width: 860px` 展示，iPad 横屏/安卓平板完全打不开单曲菜单；(b) `TrackRow` 未绑定 `aria-expanded` 使样式规则失效，且 `display: none` 导致键盘 Tab 跳过；(c) 行容器是无 `tabIndex`/无 `onKeyDown` 的 `div`，键盘用户无法启动播放。
    - **修法**：用 `@media (hover: none), (pointer: coarse), (max-width: 860px)` 展示 `.more`；桌面改为 `opacity: 0` + `:hover`/`:focus-within`/`[aria-expanded='true']` 显露并绑定真实 `aria-expanded`；为行或行首序号提供键盘可聚焦播放触发。

22. **`ReorderList` 快点松手泄漏 60fps 无限 `rAF` 且行卡死抬起态；`pointercancel` 误提交乱序**
    - **位置**：`src/frontend/components/ReorderList.tsx:58-101,144`
    - **现状**：`up()` 读取 React 闭包态 `drag`，若在提交渲染前抬起则直接 `return`，留下永不停止的 `autoscroll` rAF 和永久 `lifted` 行；`onPointerCancel={up}` 在系统手势打断时反而提交半途错位顺序。
    - **修法**：把实时拖拽状态镜像到 `ref`；为 `onPointerCancel` 单独实现 `cancel()`（停 rAF、清态、不回调 `onChange`）。

23. **`App.tsx` 详情路由缺少 `key={id}`，同类型切换泄漏删除确认态与重排草稿**
    - **位置**：`src/frontend/App.tsx:47-56`、`src/frontend/views/MyPlaylist.tsx:26-28`、`src/frontend/components/DetailHeader.tsx:33`、`src/frontend/components/TrackList.tsx:145`
    - **现状**：自建歌单 A → B、艺人 A → B、专辑 A → B 不重新挂载，导致 A 上刚点了一下的「删除确认态（3s）」延续到 B 上（在 B 点一次删除直接删掉 B！），重排草稿、简介展开态和 iPhone 分批计数也一并串态。
    - **修法**：在 `App.tsx` 为 `PlaylistView`、`MyPlaylistView`、`AlbumView`、`ArtistView` 加上 `key`（或显式监听 `id` 重置全部局部态并验证 View Transitions 兼容）。

24. **`Library` `favSnapshot` 永久冻结收藏列表，云端同步与新收藏消失、「全部播放」放出已取消曲目**
    - **位置**：`src/frontend/views/Library.tsx:136-146,195-202`
    - **现状**：只要进入唱片架时本地已有 ≥1 首收藏，`favSnapshot` 就永久锁死。随后 `pullLibrary()` 拉回的云端收藏、从「最近播放」或唱机新点的红心都不会出现，Tab 计数与列表条数错位；全部取消收藏后列表仍留鬼影且「全部播放」把已取消的歌全塞进队列。
    - **修法**：改成动态合并：以实时 `order` 为主源（新收藏/云端同步立即出现），仅额外维护 `removedWhileHere` 集合把本页刚取消的曲目原地淡化保留（配合撤销条），点击「全部播放」时过滤掉已取消项。

25. **鸿蒙 `localOnly` 移动端（`<=860px`）导航彻底消失，无法进入设置**
    - **位置**：`src/frontend/RecordStoreShell.tsx:111`、`src/frontend/components/Sidebar.tsx:91,98`、`src/frontend/styles/refresh.css:54-56`
    - **现状**：`localOnly` 隐藏了 `<TabBar />`，而 `refresh.css` 在 `<=860px` 无条件隐藏 `.side .nav`，导致「唱片架」「设置」全灭。
    - **修法**：将 `.side .nav { display: none; }` 改为仅存在底栏时生效（如 `.app:has(.dock) .side .nav` 或由壳层标记类名）。

---

### 1.4 社交、一起听、弹窗、OTP 与全局壳层

26. **`.dialog` 无 `max-height` 与纵向滚动，小屏/键盘弹出时注册与验证码弹窗被裁出视口**
    - **位置**：`src/frontend/styles/app.css:3021-3033`、`src/frontend/components/LoginDialog.tsx:118`、`PlaylistDialogs.tsx:166-226`
    - **现状**：仅 `.share-dialog` 有 `max-height` + `overflow-y: auto`，注册页、邮箱验证码页、歌单导入预览页在 iPhone SE / 横屏 / 键盘弹起时关闭按钮与提交按钮被挤出屏幕且无法滚动。
    - **修法**：全局 `.dialog` 增加 `max-height: calc(100dvh - 32px); overflow-y: auto; overscroll-behavior: contain;`。

27. **`OtpInput` 设 `font-size: 1px` 触发 iOS 自动放大，且 `maxLength={6}` 截断带空格粘贴的验证码**
    - **位置**：`src/frontend/components/OtpInput.tsx:50,54,62`、`src/frontend/styles/app.css:7319-7331`
    - **现状**：iOS Safari 对 `<16px` 输入框强制缩放页面；复制 `"123 456"` 或 `" 123456"` 粘贴时，浏览器先按 `maxLength=6` 截成 `"123 45"`，再过滤非数字只剩 5 位；此外左移光标时假光标仍停末尾。另全站多个移动端输入框字号为 14–15px，同样触发 iOS 缩放。
    - **修法**：`.otp-input` 改为 `font-size: 16px`（`@media (max-width: 860px)` 下表单输入统一 `>= 16px`）；移除 `maxLength`，`onPaste` 提取连续 6 位数字（兜底清非数字截 6 位），并将真实选区钉在末尾。

28. **重进任意已缓存私信会话反跳到顶部并误触发 `loadOlder`**
    - **位置**：`src/frontend/views/Chat.tsx:236-248,271-285`、`src/frontend/RecordStoreShell.tsx:99-102`
    - **现状**：父级 `RecordStoreShell` 的 `useLayoutEffect([route.path])` 在子级 `ChatLog` 之后执行，把 `ChatLog` 刚置底的 `scrollTop` 重置回 `0`，立刻触发顶部 `IntersectionObserver` 拉取历史消息。
    - **修法**：`RecordStoreShell` 对 `/chat/:id` 跳过默认 `scrollTo(0, route.scrollY)`（或由聊天页接管初始滚动锚点），并在 `loadOlder` 的 `finally` 中安全清理 `anchor.current`。

29. **移动端私信输入框未计入 `--dock-full` 安全区且被底栏与软键盘挤压遮挡**
    - **位置**：`src/frontend/styles/app.css:5829,6033,6055-6062`、`src/frontend/styles/refresh.css:35-41`
    - **现状**：`.chat-compose` 写死底部留白 `84px`，而刘海 iPhone 的 `--dock-full` 高 `108px`，底栏直接盖住输入胶囊底部；拉起软键盘时固定底栏更吃掉大半可视区。
    - **修法**：在 `/chat/:id` 页面隐藏移动端 `TabBar`（保留极简悬浮小唱片或在输入框聚焦时收起底栏），`.chat-compose` 与 `.chat-fresh` 底部使用 `env(safe-area-inset-bottom)` / `--dock-full` 变量。

30. **`@media (max-width: 480px)` 下 `.person .btn.sm` 把全部纯文字按钮压成 34px 方块**
    - **位置**：`src/frontend/styles/app.css:6173-6181`、`Friends.tsx:69,85,150`、`ListenDrawer.tsx:90,181`
    - **现状**：原意是把带图标的「私信 / 一起听」收成 34px 图标钮，但选择器误伤了 `.person` 内全部 `.btn.sm`，导致「通过请求」「加好友」「通过」「加入」「邀请」「已邀请」在小屏手机上全部压扁换行溢出。
    - **修法**：改为 `.person .btn.sm:has(.btn-label)`（或仅给需折叠按钮显式加 `.icon-collapse` 类）。

31. **移动端空队列时完全找不到「一起听」入口，且账号页文案指错位置**
    - **位置**：`src/frontend/components/PlayerBar.tsx:30,214`、`src/frontend/styles/app.css:5373`、`refresh.css:352`、`Immersive.tsx:333-350`、`AccountView.tsx:420`
    - **现状**：手机端进入应用若当前没放歌，`.player` 隐藏、`.t-side` 隐藏，用户输入 6 位房号无处可点；沉浸页也完全没有一起听状态或入口；`AccountView` 仍写着「在播放栏右边的『一起听』里开」。
    - **修法**：在 `FriendsView` 顶栏与 `AccountView` 好友区块增加直达「一起听」入口（随时可开房/输码入房），沉浸底栏补 LIVE 态入口，同步更正引导文案。

32. **一起听客端自动播放被拦时无提示，手动点播放反把全房间倒带**
    - **位置**：`src/frontend/player/player.ts:801-804,936-940,1093`、`src/frontend/lib/listen.ts:138-147`
    - **现状**：入房切新歌被浏览器拦截自动播放时静默失败；访客点击播放键想听声，`toggle()` 却向外发 `'playback'` 事件把停在旧时间戳的位置广播出去，强制倒带房主与所有成员。
    - **修法**：为远程同步记录 `autoplayBlocked` 状态并弹出专属「点一下入座出声」胶囊/提示；点击仅执行 `resync(room.id)` + 本地出声，绝不反推 `'playback'`。

33. **全局快捷键穿透模态框/熟人验证 + 切页不关业务弹窗**
    - **位置**：`src/frontend/RecordStoreShell.tsx:26-47,99-102`、`Immersive.tsx:106-118`
    - **现状**：在弹窗或熟人验证答题中按 `/` 会直接跳去搜索页销毁答题进度，按 `L` 在弹窗背后开唱机，在 `tablist`/`radiogroup` 按 `←/→` 错调音频进度；切路由时 `RecordStoreShell` 漏关 `login`、`playlist`、`importing`、`share`。
    - **修法**：见下方「二、全局基础设施 2.1 与 2.2」。

34. **Z-Index 层级打架 + 角落通知覆盖抽屉、遮挡播放器、静默隐藏下载中的客户端更新**
    - **位置**：`src/frontend/styles/app.css:2117,2955-2957,3023,3103,5081,5126-5129,6616,6629-6631`、`familiar.css:39`
    - **现状**：(a) `DmNotice(47)`/`InviteCard(46)` 盖在打开的队列/一起听抽屉 `(45)` 上挡住按钮；(b) `:is(.invite-card, .dm-notice) ~ .client-update { display: none; }` 在来私信时直接把正在下载的更新条变没；(c) 移动端 `.toast`/`notice`/`.drawer` 都写死 `bottom: 84–88px`，与 `--dock-full(108px)`、`.player.np-open(130px)`、`.im-dock(123px)` 互相撞车；(d) `.toast(70)` 被 `FamiliarQuest(90)` 盖住不可见；(e) 挂在 `body` 的 `.q-panel(60)` 盖在 `.dialog(60)` 上。
    - **修法**：见下方「二、全局基础设施 2.3」。

35. **静态浅色 `theme-color`、缺失 `viewportFit: "cover"` 与移动端顶栏无上安全区**
    - **位置**：`app/layout.tsx:63-65`、`RecordStoreShell.tsx:90-95`、`app.css:3245`、`refresh.css:50-53`
    - **现状**：深色模式、沉浸夜景、熟人验证深棕背景下移动浏览器状态栏/地址栏仍刺眼地亮着 `#f3eee4`；缺 `viewportFit: "cover"` 使 `env(safe-area-inset-*)` 在部分 iOS 环境下退化为 0；移动端 `.side` 顶栏无 `safe-area-inset-top`，PWA 下与状态栏重叠。
    - **修法**：见下方「二、全局基础设施 2.6」。

---

## 二、全局基础设施与无障碍底座（一次修好，全域受益）

建议优先做这 7 个横向小基建，能同时消除十余处重复的体验隐患：

### 2.1 统一键盘调度与单栈 `Escape` 分发
- 在 `RecordStoreShell.tsx` 引入统一门控：当任意业务弹窗（`login`/`playlist`/`importing`/`share`）、抽屉或 `FamiliarQuest` 打开时屏蔽全局播放/跳转快捷键（`Space`/`←`/`→`/`L`/`/`/`F`）；当焦点在 `[role="tab"]`、`[role="radio"]`、`[role="menuitem"]` 时不抢占方向键。
- 移除 8 个组件（`LoginDialog`、`PlaylistDialogs`、`ListenDrawer`、`QueueDrawer`、`FamiliarQuest`、`PopMenu`、`TrackMenu`、`QualityMenu`）里各自独立的 `window.addEventListener('keydown', Escape)`，收敛为一个顶层 `Escape` 监听：依次调用 `closeTopSoft()` → `closeTopLayer()`（复用 `backstack.ts` 现成栈！），确保每次只关最上面那一层。
- 补齐桌面高频快捷键并在 `SettingsView` 同步更新说明：`M` 静音、`↑/↓` 音量 ±5%、`Q` 开关队列、`R` 切播放模式、`F` 沉浸全屏、`Esc` 逐层关闭；为 `SeekBar` 与 `Slider` 补 `Home`/`End`/`PageUp`/`PageDown`。
- 切路由时 `RecordStoreShell.tsx:101` 一并关闭 `login: false, playlist: null, importing: false, share: null`。

### 2.2 模态框焦点陷阱、焦点归还与背景滚动锁
- 抽一个轻量 `useDialogFocus(open, ref)` 挂入 `Shell`（`PlaylistDialogs`）、`LoginDialog`、抽屉与 `FamiliarQuest`：打开时记下 `document.activeElement` 并锁住 `Tab`/`Shift+Tab` 循环在容器内；关闭时把焦点还给触发按钮；打开期间给 `.main` 加 `inert` 或锁定背景滚动，防止背景穿透滚动。
- 全站所有 `role="radiogroup"` / `role="tablist"` 支持左右方向键切换；为 `.share-search` 和 `.fq-note-line input` 补回清晰的 `:focus-within` / `:focus` 轮廓；表单 `.field-error` 统一加 `role="alert"`。

### 2.3 统一 Z-Index 标尺与单一角落通知栈 `.notice-stack`
- 在 `tokens.css` 明确定义单一层级阶梯：
  `--z-dock: 29` < `--z-np: 30` < `--z-player: 40` < `--z-notices: 42` < `--z-drawer: 50` < `--z-dialog: 60` < `--z-pop: 65` < `--z-quest: 80` < `--z-toast: 95` < `--z-edge-back: 200`。
- 将 `ListenInviteCard`、`DmNotice`、`ClientUpdateNotice` 放进一个纵向 Flex 容器 `.notice-stack`（自然堆叠，不再写死 `+ 82px` 也不再用 `display: none` 藏掉下载中的更新卡片），其 `bottom` 随当前状态动态取 `var(--dock-full)` / 展开 `NowPlaying` 顶沿 / `.im-dock` 顶沿之上。
- 移动端（`<=860px`）的 `QueueDrawer` / `ListenDrawer` 改为贴底圆角底部抽屉（Bottom Sheet，`max-height: 75svh` + 顶部抓手 + 下滑关闭 + `padding-bottom: env(safe-area-inset-bottom)`），彻底告别和顶栏/展开底栏互相叠压。

### 2.4 升级可操作 `Toast`（无障碍 + 错误优先 + `撤销`/`重试` 胶囊）
- `src/frontend/lib/toast.ts` 与 `Toast.tsx` 扩展接口：`toast(text, { tone?: 'info' | 'error'; durationMs?: number; action?: { label: string; onClick: () => void } })`。
- DOM 中常驻 `<div aria-live="polite">`（不因隐藏卸载节点，修复 VoiceOver/NVDA 漏播报）；按文案字数动态给 3.2s–6s 停留时间，鼠标悬停或键盘聚焦时暂停计时；普通 `info` 不立即顶掉尚未读完的 `error`（可做 2 槽微队列）。

### 2.5 触摸、平板、路由栈与滚动恢复修补
- **全站 `:hover` 收口**：把只为鼠标准备的悬停位移/显露样式包进 `@media (hover: hover)`，消除触屏粘滞悬停；把原本依赖 hover 的功能控件（`.track .more` 等）放开到 `@media (hover: none), (pointer: coarse)`；修复 `<44px` 高危小热区（特别是 `Chat` 失败条上 11px 紧挨的 `重发`/`不发了`、移动端 `<=420px` 仅 32px 的 `.inbox`/`.who`、`.dm-notice-x`、`.bar` 18px 进度条）。
- **`router.ts` 浏览栈与滚动恢复**：当前 `stack[len - 2].hash === location.hash` 会在浏览器「前进」或用户点链 `A -> B -> A` 时污染栈与滚动位置；建议基于 `history.state` 的单调条目 ID 记录各条目的 `scrollY`。同时处理非缓存页的**异步加载后滚动恢复**（数据首帧就绪后再恢复一次目标 `scrollY`），以及同路径改查询参数（如重新搜索/切搜索 Tab）时重置滚动到顶。
- **`systemBack.ts` iOS PWA 边缘返回**：首页且无浮层时左边缘拖出不再显示可返回箭头（避免误导）；把 `touchcancel` 从 `onEnd` 拆开，取消触摸时不误触发 `systemBack()`。
- **移动端横屏短视口（`@media (max-height: 520px) and (orientation: landscape)`）**：为 `NowPlaying` 提供双列紧凑布局（左小唱盘 + 右标题歌词），修复 `844×390` 横屏唱盘缩成 0px。

### 2.6 动态 `theme-color`、安全区与纸张主题对比度校正
- `app/layout.tsx` 补 `viewportFit: "cover"` 及浅/深媒体查询默认 `themeColor`；在 `RecordStoreShell`、`NowPlaying`（沉浸态）和 `FamiliarQuest` 切换时动态同步 `<meta name="theme-color">`（纸张 `#f3f2ee` / 夜色 `#0d0d0e` / 沉浸 `#050404` / 熟人验证 `#2d1f17`）。
- 移动端 `.side` 顶栏补齐 `padding-top: calc(max(var(--harmony-safe-top, 0px), env(safe-area-inset-top, 0px)) + 10px)`。
- **封面提色可读性（`lib/palette.ts:64`）**：纸张主题固定 `--accent-l: 47%` 会让明黄/青绿封面在浅底上及白字按钮（`.lyric-go`、`.badge`）对比度掉到 `< 2:1`。建议在纸张主题对 `h ∈ [35°, 195°]` 自适应压低明度（或用 `oklch` 等感知亮度约束），保证 WCAG AA 可读性；图片短暂加载失败时不把 `DEFAULT_TINT` 永久写死进缓存。

### 2.7 `useAsync` 缓存、取消与断网自恢复
- **位置**：`src/frontend/lib/useAsync.ts:26-57`、`src/frontend/api/music.ts`
- **修法**：`reload()` 改为主动删对应 `cacheKey` 而不是靠 `tick === 0` 永久废掉组件后续缓存；无 `cacheKey` 时也比对序列化 `deps` 杜绝旧数据闪现；把 `AbortSignal` 贯通到 `Home`、`Charts`、`SatiRadio`、`Collection`、`SharedPlaylist`、`searchAssist`；网络错误（`status === 0`）下监听 `window` `'online'` 事件自动重试。

---

## 三、分模块 P1 体验断层与边缘态清单

### 3.1 播放器、进度条、音质、心动模式与离线

| 编号 | 模块与位置 | 现状问题 | 建议改法 |
| --- | --- | --- | --- |
| P1-01 | `player.ts:701-704,1236` | 非 Mining 续播失败时 `waitForMedia` 误报硬编码文案「这台设备暂时无法播放本曲的 Mining 音频」，且绕过 URL 续期重试 | 按 `mining` 参数区分报错文案，并允许普通音频执行 `renewedOnce` 续期重试 |
| P1-02 | `SeekBar.tsx:84-107`, `RecordStoreShell.tsx:29-40` | 键盘/点歌词/拖唱臂寻道后进度条最多滞后 500ms；缓冲中寻道直接冻住；键盘寻道读节流 `position` 而非 `audioTime()`；缺桌面悬停预览、边缘裁剪防溢出与已缓冲进度条 | 订阅 `seek` 事件或 `seekSeq` 立即重绘；`!advancing` 均允许重绘；键盘读 `audioTime()`；触屏扩热区到 40px+ 并常显微圆点；桌面补悬停时间戳（钳位防切边）和 `buffered` 浅轨 |
| P1-03 | `player.ts:1155-1216` | `MediaSession` 未调用 `setPositionState` / `playbackState`（锁屏进度条在 Mining 流上失常），缺 `seekbackward`/`seekforward`，封面未用 `sized(...,512)`，`clearQueue` 不清系统卡片 | 补齐 `playbackState`、`setPositionState`、±10s 处理器、`sized` 封面及清空清理 |
| P1-04 | `player.ts:414,941`, `PlayerBar.tsx:241`, `Immersive.tsx:342` | 加载中按钮仍显示三角 Play，用户误以为没触发再点一次反把 `intendedPlaying` 静默切为 `false`；沉浸页播放键无 loading 圈；淡出暂停 260ms 内曲终仍误自动下一首 | 暴露播放意图（加载待播时显示可取消的暂停态）；沉浸页补 spinner；`advanceOnEnd` 守卫 `pausing \|\| !intendedPlaying` |
| P1-05 | `player.ts:37,793`, `PlayerBar`/`NowPlaying`/`QualityMenu` | 30s VIP 试听（`s.preview`）仅播 3.2s Toast，之后全界面无任何持久标示，听到 0:30 突断不知原因 | 曲名或总时长旁常驻克制的 `试听` 细标 |
| P1-06 | `player.ts:622,820-838`, `QueueDrawer.tsx` | 连续多首不可播时 1s 连跳覆盖报错，停止后队列里看不出哪首失败；429 限流拦截前先调了 `unload()` 把正在放的歌干掉了 | 记录会话级失败曲目原因并在队列淡显 + 单行重试；限流守卫前移到 `unload()` 之前 |
| P1-07 | `sourceRecovery.ts:47-58`, `HelpView.tsx:25,46`, `player.ts:807`, `app.css:8188` | 仍残留已下线的 `jymaster`「超清母带」判断与帮助文案；移动端 `.src-bar` 隐藏却照样跑完 6s 提醒并耗尽单次额度；离线官方文件在线播放误弹「这是其他音源完整版」；切稳定源后缺一键「换回完整版」 | 清理 `jymaster` 遗留；仅在提示可见时启动计时；区分本地官方缓存与 unblock 源；完成态提供回切入口 |
| P1-08 | `player.ts:641,1318-1350`, `QualityMenu.tsx`, `QualityPicker.tsx` | 切音质先静音停播再等最长 45s 准备（失败即死寂）；Mining 失败时底栏 `Mining` 标无异常色且无法单曲一键改用原声，重点击 Mining 卡还静默空转；升极高→无损静默改全局 `preferUnblock` 无提示；动态高度变化不重算 `place()`；实际音质高于所选仍误报「降级」 | 先后台准备就绪再无缝切流（失败保留原流）；Mining 失败时按钮加琥珀提示点、支持重点击重试并在状态行加「本曲用原声」；`ResizeObserver` 重算弹层位置；区分升级与降级文案；首次自动开启 `preferUnblock` 轻提示 |
| P1-09 | `player.ts:388,858-866`, `Turntable.tsx:94`, `Immersive.tsx:154` | 随机模式无记忆（短歌单反复 A→B→A），且导致 `warmNextMining` 禁用、唱机预载错封面、沉浸 3D 预告卡片与实际下一首不符 | 维护锚定当前曲的 Fisher-Yates `shuffleOrder` 队列排列，一并打通预热、封面预载与沉浸预告 |
| P1-10 | `PlayerBar.tsx:223-236`, `HeartBurst.tsx:35`, `heartMode.ts:45,161,285`, `Library.tsx:208` | 心动模式下点播放模式按钮一键退出易误触；对新歌重开心动模式无动效也无提示；唱片架按钮状态与点击语义不统一；限流退回原队列无说明；队列整份双写 `localStorage` | 退出心动支持 Toast 撤销（或允许单曲循环不退心动）；按会话 ID 触发 `HeartBurst`；限流/耗尽给清晰反馈与「恢复原队列」；精简持久化字段避免超配额 |
| P1-11 | `download.ts:33-65`, `OfflineShelf.tsx:56-117`, `offlineAudio.ts:246` | 网页下载大 FLAC 无进度/不可取消，失败后异步 `window.open` 被浏览器拦截器吞掉；客户端开 Mining 时直接拒下；离线列表无状态计数、无批量重试、无在播态、5 项 `.seg` 手机换行变椭圆、删除无确认；`randomUUID`/`localStorage` 缺防御 | Mining 开启时自动按 Hi-Res 原声下载并轻提示；网页用 `ReadableStream` 显进度+可取消+可点击兜底链；离线架加计数、播放态、重试全部、删除二次确认与水平滚动芯片条 |
| P1-12 | `player.ts:679`, `NowPlaying.tsx:445`, `Immersive.tsx:292` | 离线播放跳过拉词，页面永远显示「正在找歌词…」 | 识别离线状态显示「离线播放，暂无法获取歌词」（进阶可随离线音频一并缓存 LRC） |
| P1-13 | `PlayerBar.tsx:177-286`, `Slider.tsx`, `motion.css:658,814` | 桌面音量缺滚轮调节与拖拽百分比浮标；`.np-text` 不可键盘触发；迷你盘按钮展开后 `aria-label` 仍写「打开」；减弱动态把 loading spinner 冻死 | 补音量区滚轮 ±5% 与浮标、动态 `aria-label` 与快捷键 `title`、减弱动态下用柔和呼吸环替代旋转圈 |

### 3.2 正在播放、唱机、沉浸舞台、歌词、评论与内页

| 编号 | 模块与位置 | 现状问题 | 建议改法 |
| --- | --- | --- | --- |
| P1-14 | `Immersive.tsx:82-90,273`, `immersive.css:45,60-68`, `stage.ts:681,697` | 手机拖进度条 >3.2s 或开音质/队列菜单时 HUD 淡出消失；隐身 HUD 仍 `pointer-events: auto` 吃掉触控/误点；内联 `style.cursor` 覆盖 `cursor: none`/`grabbing`；双击全屏无坐标距离判断，连点封面玩涟漪反被拉进全屏；桌面无显式全屏钮 | 菜单/抽屉/拖拽期间暂停 idle 计时；idle 态 `.im-chrome > *` 设 `pointer-events: none` 由整屏轻点唤醒；`cursor` 改为 `data-cursor` 属性控制；双击校验位移 `<28px` 并补低存在感全屏按钮 |
| P1-15 | `NowPlaying.tsx:256`, `Immersive.tsx:142,170`, `stage.ts:360` | 选过一次沉浸后，关闭面板乃至刷新页面仍常驻挂载 Three.js、WebGL 渲染缓冲与每首换歌 512px 封面计算；`reducedMotion` 初始锁死；`stage.ts` `Math.min(dpr, budgetDpr())` 令全屏退出或单帧抖动后清晰度永久锁低 | 仅在 `(open && immersive) \|\| prep` 挂载（关闭后宽限 15–30s 释放 GPU）；抽离无 Three 依赖的 `webglAvailable()`；暴露 `setReducedMotion`；拆开 `budgetDpr` 与可恢复的 `adaptiveScale` |
| P1-16 | `LinerNotes.tsx:88`, `ListenDrawer.tsx:167`, `ShareDialog.tsx:149`, `NowPlaying.tsx:233,242` | 面板内裸链接、`/` 快捷键、清空队列绕过 `toggleNowPlaying` 留下僵尸返回记录；从正在播放跳艺人/专辑时，关闭过渡与切页并发导致底页在动效中途突变 | 全站浮层内跳转统一走 `leaveNowPlayingThen(fn)`；合并关闭与切页为单次原子过渡或等待过渡收束 |
| P1-17 | `Turntable.tsx:308-334`, `app.css:2769-2942` | 唱臂缺 `touch-action: none`（手机拖拽被页面滚动打断）、缺左键/多指/`onLostPointerCapture` 防护、作为 `role="slider"` 不可聚焦且朗读毫秒原值 | 补 `touch-action: none`、指针防护、`tabIndex={0}`、`aria-valuetext` 与方向键寻道 |
| P1-18 | `player.ts:855`, `NowPlaying.tsx:147,181-216,445,477-504` | 歌词接口报错伪装成「纯音乐，安静听。」无重试；手动滚词保护仅 2.5s，强抢已点亮 6s 的跳转按钮并生硬 `scrollTop` 瞬移，且未追踪触屏长按/滚动条；移动端 3 行预览也会误触发滚词锁；`<button class="lyric-go">` 嵌套在 `role="button"` 内致键盘双次寻道 | 区分 `loading`/`ready`/`empty`/`error` 并提供「重试」；手动滚词宽限延至 5–6s 且选中态不抢回、回位改平滑滚动并显示「回到当前句」胶囊；拆分嵌套按钮统一键鼠行为 |
| P1-19 | `motion.ts:89-159`, `motion.css:221`, `refresh.css:380` | iPhone `deckMotion` 关闭时因选择器权重低于 `refresh.css`，`.player` 透明脱离 `.player-skin` 玻璃壳；沉浸模式缺 `.im-disc` 飞盘；飞行中途再切状态产生双克隆错乱 | 同步驱动或动画期收起 `.player-skin`；补 `.im-disc` 兜底目标；为 `deckMotion` 加取消令牌 |
| P1-20 | `NowPlaying.tsx:44,85,339`, `Turntable.tsx:76`, `LinerNotes.tsx:15-33`, `Comments.tsx:34`, `comments.ts:67,79` | 面板关闭时 `NowPlaying` 与 `Turntable` 仍以 4Hz 空重渲染；`LinerNotes` 忽略拉取报错且无权限警告和空页提示同时出现；`splitCredits` 静默截断第 5 行以后的演职员；评论 `IntersectionObserver` 每帧重建、吸顶头透明透字、`4001` 刷新闪现空态 | 效仿 `Immersive` 在未打开时不订阅高频 `position`；透传 `insight` 错误与重试；`useCallback` 稳定 `more`/`retry`；给 `.cmt-head` 加渐变衬底；修复 `4001` 恢复闪屏 |
| P1-21 | `immersive/lyrics.ts:145`, `immersive.css:252,291`, `HeartButton.tsx:6`, `bakedArt.ts:18` | 3D 歌词两行硬上限把长英文/说唱压极小且 `[...text]` 拆散 emoji；`.im-hint` 在 861–1196px 撞底栏；非同步歌词 `.im-plain` 盖在亮沙雕和标题上；`HeartButton` 未按 `track.id` 重置导致切歌误播点赞爆裂动画；`bakedArt` 缓存无上限且旋屏拉伸 | 3D 歌词支持 `Intl.Segmenter` 与 3 行自适应换行；调整 `.im-hint` 断点位置；给 `.im-plain` 加渐变遮罩和底边距；`HeartButton` 绑定 `key={track.id}`；`bakedArt` 限 LRU 上限并按方向失效 |

### 3.3 发现、搜索、电台、榜单、唱片架、歌单与导航壳层

| 编号 | 模块与位置 | 现状问题 | 建议改法 |
| --- | --- | --- | --- |
| P1-22 | `SearchView.tsx:35-51,100-112,176-234,285-408` | 无 IME `compositionstart/end` 防护（拼音选词被方向键截走）；联想缺 `Esc` 关闭与 `aria-activedescendant`，且用 `onMouseDown` 导致拖离误触和键盘无法激活；无 `cacheKey` 且 `page` 不进 URL（返回丢滚动、丢页码、毁封面飞回，切词带旧页码多发一次请求）；点清空回不了落地页；总览拆成两段 `<TrackList>` 割裂队列；`BestMatch` 缺报错提示、局部接口失败静默 | 完整接管 IME 状态、Esc、标准 `onClick` + `aria-activedescendant`；`page` 入 URL 并加 `cacheKey`；清空回落地页；仅 Tab 超出视口时滚入；总览统一队列；透出局部报错 |
| P1-23 | `Radio.tsx:21-163`, `radio.ts:31-55` | `SatiRadio` 切未缓存分类时整个分类栏消失（报错后彻底无路切回），点在播白噪音从 0:00 重放而非暂停，点默认首个分类重复请求；`SportRadio` 22 个串并行请求不可取消，离开页面几秒后突然抢播覆盖当前歌曲 | 持久保留已加载分类栏；点当前曲改 `toggle()`；同分类忽略点击；`sportMix` 接入 `AbortSignal` 随卸载/重选取消并锁定/标示生成中步频 |
| P1-24 | `TrackMenu.tsx`, `PopMenu.tsx`, `app.css:2127,3417`, `motion.css:704` | 菜单缺键盘上下键导航、首项聚焦与关闭焦点归还；右键左边界偏左反盖住歌名；短屏/iOS 用 `100vh` 裁切底部「新建歌单」；`PopMenu` 无内滚动且页面滚动时不关闭；向下展开未加 `.q-below` 致反向弹动；按数字 `from.index` 移除在同步后可能删错歌；移动端隐藏专辑/艺人列却无法从菜单跳转，且无「加入队列末尾」 | 补 WAI-ARIA 菜单键盘与焦点流；右键优先向光标右侧展开；换 `100dvh` + 内滚动 + 滚页关闭 + `.q-below`；改按 `trackId` 删除；菜单补「查看专辑 / 查看艺人 / 加入队尾」；已收录歌单支持勾选切换或清晰说明 |
| P1-25 | `PlaylistDialogs.tsx`, `ReorderList.tsx`, `MyPlaylist.tsx`, `SharedPlaylist.tsx` | `ImportDialog` 关闭重开有旧 Promise 竞态、无取消按钮、无曲目预览；复制超 64 字歌单后再编辑简介被字数校验卡死；`ReorderList` 松手后锁输入 420ms、拖到顶沿外滚速无上限、吸顶栏盖住上滚热区、切页/返回静默丢未保存重排；`MyPlaylist` 手机端文案写「拖动/右键」、等待同步不能手动重试；`SharedPlaylist` 重复存单无去重状态 | 接入请求代次/取消；长标题兼容或放宽截断提示；去 420ms 锁、钳制滚速并计入吸顶栏高度、`useBackClose` 保护未保存重排；按设备区分文案；共享歌单记录已保存态 |
| P1-26 | `Collection.tsx:52,148-239`, `app.css:3340` | 移动端专辑页隐藏所有合作艺人；榜单从 `#/toplist/:id` 进藏掉收藏/分享而从搜索进却显示；随机按钮用不均匀 `.sort(Math.random()-0.5)` 且不切出单曲循环；空列表仍画空表头 | 移动端专辑页在合作曲目显示艺人副标；统一榜单收藏/分享能力；复用 Fisher-Yates 并切出单曲循环；空列表渲染 `<Empty />` |
| P1-27 | `Sidebar.tsx`, `TabBar.tsx`, `swipeNav.ts:150`, `Home.tsx`, `Rail.tsx`, `DetailHeader.tsx`, `Cover.tsx` | 再点当前高亮 Tab 不回顶；`Sidebar` 打开 `#/toplist/:id` 丢高亮；`swipeNav` 在 `#/search?q=...` 失灵；最小化 `TabBar` 隐藏链接仍可 Tab 聚焦；认证检查期手机端临时失踪设置入口；`Feature.playAll` 缺防重/报错且非歌单报错；`Feature` 黑胶闲置永转；`Rail` 子项变化不重算遮罩与箭头；`DetailHeader` 用 `length > 110` 猜截断不准；`Cover` 内联 ref 每帧复检 | 同 Tab 再点平滑回顶；补 `toplist: 'charts'` 别名；`swipeNav` 按 `pathOf` 匹配；隐藏链接设 `tabIndex={-1}`；`Rail` 观察内容尺寸；`DetailHeader` 实测 `scrollHeight > clientHeight`；修复 `Cover` 缓存/坏图回调 |

### 3.4 社交、私信、一起听、账号、熟人验证、设置与管理后台

| 编号 | 模块与位置 | 现状问题 | 建议改法 |
| --- | --- | --- | --- |
| P1-28 | `LoginDialog.tsx`, `AccountView.tsx`, `Avatar.tsx`, `account.ts:107` | 验证码登录中误点背景或切 Tab 丢失 `challenge` 与冷却期（需重发易撞限流）；邮箱框回车无反应；密码框无显隐切换且编辑不自动清错；注册成功但兑换邀请码失败时立刻关窗仅闪 3.2s Toast；单点「退出登录」无确认；`Avatar` 坏图无文字兜底；操作中途 401 会话过期直接卸载当前页毁掉所有未保存表单 | 提升 `challenge` 缓存防误关丢失；无挑战时回车发码；加密码显隐钮与输入清错；邀请码失败留窗提示；登出加二次确认或反馈；`Avatar` 加 `onError` 兜底；区分「会话过期」保留底页原地弹登录续签 |
| P1-29 | `Chat.tsx`, `Friends.tsx`, `ShareDialog.tsx`, `DmNotice.tsx`, `messages.ts` | 聊天无未读分割线且打开即全标已读；草稿 `Map` 不随登出清理导致共享设备隐私泄漏；失败消息 `重发`/`不发了` 热区极小且误删不可恢复，macOS Safari IME 组合后回车易误发；好友搜索切词瞬闪旧空态、`incoming_pending` 未同步时按钮永久禁用、全部操作缺 `busy` 防重；`ChatHead` 未识别对方已发来请求；`ShareDialog` 重试堆叠重复失败卡片、自动聚焦附言弹起手机键盘、长附言撑爆弹窗；`DmNotice` 在共享歌单页误屏蔽私信、多发件人互相覆盖、触屏 `pointerenter` 粘滞 | 补「以上为历史消息」分割线；草稿按账号隔离并随登出清空；放大失败操作区并加「编辑重发」；记录 `compositionend` 50ms 护栏；`Friends` 比对 `searchedQuery`、补 `busy` 与 `incoming` 识别；`ShareDialog` 复用失败消息 ID、禁自动聚焦附言、限制预览行数；`DmNotice` 排除 `/shared/`、仅鼠标悬停保活、支持多发件人计数 |
| P1-30 | `ListenDrawer.tsx`, `listen.ts:50,175`, `MusicCard.tsx:159`, `heartMode.ts:339` | 只标「房主」不标实际掌机人（`playbackLeaderUserId`），心动模式被接管停掉无提示；非 `GONE` 同步报错静默吞掉；重连态底栏无提示；「刚刚」时间与邀请卡过期时间永不刷新；「已邀请」拒绝后永不复位；「离开房间」无确认且缺「重新同步」钮 | 明确标示「正在掌机」；同步失败弹 Toast、底栏加微弱重连点；每 30s 刷新相对时间；离开房间改 2 步确认；补「重新同步」钮；15s 或拒绝后复位邀请按钮 |
| P1-31 | `FamiliarQuest.tsx`, `FamiliarStages.tsx`, `familiar.css`, `MemberApply.tsx`, `MemberCard.tsx` | 抽时期卡片点一下直接锁死 24 小时零确认；关闭/返回不提醒直接清空答题草稿甚至打断落针动画；`hide` 缺回退兜底；剩余次数仅靠 3 个无标签小针图标；429 无倒计时禁用；灵动岛 iPhone `.fq-leave` 与内容重叠；`Signboard` 超过 6 字横向溢出、`Chalk` 360px 挤碰、`Roster` 拼音中途字号跳变；`MemberApply` 第 4 步「兑换」永不点亮、过期后不自动刷新、与 `MemberCard` 同屏出现两个兑换框 | 抽时期改两段式确认；草稿存 `sessionStorage` 离开前提醒；加 `setOpen(false)` 兜底、文字次数与 429 倒计时；补足安全区上距、字牌弹性换行与 IME 结束后再缩字号；修正第 4 步高亮、过期自动重拉、合并重复兑换表单 |
| P1-32 | `HelpView.tsx:81`, `App.tsx:34-40`, `SettingsView.tsx`, `OfflineCacheField.tsx`, `Admin*.tsx`, `app/offline/page.tsx` | `HelpView` 外链未开新标签直接杀掉站内播放；客户端内重定向让 `DownloadView` 的端内状态与 FAQ 不可达；手机端显示桌面快捷键表；`OfflineCacheField` 混用 `MB`/`MiB` 且越界无错误文案；`Admin` 撤销会员与熟人资格无确认、15s 轮询抖动一次就清空整表且后台标签页仍在轮询、无分页/筛选、`armed` 确认态永不自动复位、导入无预览、点编辑不滚入视口且切项静默丢 15 字段草稿、`Limit` 仅靠 `blur` 保存；`app/offline/page.tsx` 为零间距死胡同 | 外链加 `target="_blank" rel="noopener noreferrer"`；保留端内直达 `#/download`；触屏隐藏快捷键；统一单位与校验；管理台补 3s 自动复位的二次确认、可见性节流、错误保底旧表、分页筛选、脏草稿确认与滚入视口；改造离线页为可重连/直达离线架的唱片行状态页 |

---

## 四、发散式「唱片行」高光交互提案（按节奏选做）

> 以下 10 项基于当前代码已有能力延伸，高度贴合「私人黑胶唱片行」气质，可由维护者挑选纳入后续迭代。

### 1. 「唱针撤销条」全域无打扰可逆微交互
- **灵感**：实体唱片行里放错一张盘只要顺手拿回来，不该每次都弹生硬对话框，也绝不能让手滑一去不返。
- **落地**：依托升级后的 `Toast`（带右侧 `撤销` 细胶囊），统一接入：清空播放队列、从自建歌单移除单曲、删除自建歌单（本地先移出，延迟 4.5s 再发云端 `DELETE`）、取消收藏、退出心动模式、清空搜索历史、删除离线缓存。

### 2. 「触手可及的唱机手势」物理闭环
- **移动端 `NowPlaying`**：顶部/唱盘区下拉跟手弹簧收起；轻点黑胶唱盘直接落针/抬针（播放/暂停）；在唱盘上左右横滑直接把唱片甩飞切歌（直接驱动 `Turntable` 现有方向 `leave`/`enter` 动画！）；支持横滑切换 `唱机 ⇄ 歌词 ⇄ 内页 ⇄ 评论`。
- **移动端展开迷你底栏**：左右横滑切上一首/下一首，上滑拉起 `NowPlaying`。
- **桌面端 `Turntable` 唱臂暗示**：鼠标靠近唱头时唱臂微浮 15% 并亮出单色时间戳，无声教会用户「唱臂就是活的模拟进度条」。

### 3. 「不打断氛围的试听与队列管理」
- **现状痛点**：在搜索页或首页点一首歌想试听，结果把辛辛苦苦搭的队列或正顺耳的心动模式整个覆写销毁。
- **落地**：单曲菜单补「加入播放队列末尾」（复用已导出的 `appendToQueue`）；在心动模式或活跃队列下，搜索/私信单曲点按提供轻量单曲插入而不毁队列（或支持悬停/长按从 `insight.chorus` 副歌段快速试听 15 秒）；`QueueDrawer` 复用 `ReorderList` 支持拖拽排歌、25 首以上支持行内过滤，以及一键「把当前队列存为歌单」（复用 `PlaylistDialog`）。

### 4. 「唱针校准」歌词工具箱 & 「唱片行印签」歌词卡片分享
- **精准解决本站痛点**：替补音源（unblock）与网易云 LRC 常见 0.5–3s 前奏偏移。
- **唱针校准胶囊**（歌词区低存在感常驻/悬停浮层）：
  - **译**：原文 / 双语 / 仅译文三态切换；
  - **±0.5s**：按 `trackId` 本地记住单曲歌词偏移；
  - **A- / A+**：歌词字号档位；
  - **回到当前句**：手动滚离当前句后柔和浮出，取代生硬的 2.5s 自动拉回。
- **唱片行印签卡片**：长按或点选 1–4 句连续歌词，生成活字印刷风印签（复用 Bodoni/宋体、封面提色、`At 01:42` 卷首语气质），一键复制文本、导出高清图，或直接经 `ShareDialog` 递给好友；同时首页「今日卷首语」点播后可一键直达该句歌词位置。

### 5. 「唱片目录索引条」+「专辑入架 & 艺人货架」+「盲抽唱片箱」
- **唱片目录索引条**：20 首以上的歌单/自建歌单/收藏顶部提供可展开细条——**行内瞬时过滤**（直连已有 `<Highlight />`）、**非破坏性临时排序**（默认/曲名/艺人/时长）、**「定位当前曲目」**针落脉冲滚动、以及**「多选」悬浮玻璃条**（批量入单 / 批量下一首 / 批量离线下载 / 批量移除）。
- **专辑与艺人货架**：给 `AlbumView` 加上 `KeepTool` 让专辑作为唱片架的一等公民陈列；给 `ArtistView` 增加滑动双栏「热门单曲 / 专辑」与分享按钮；给 `LinerNotes` 的词曲编曲人与曲风标签加上可点击搜索跳转，并把被 `splitCredits` 截掉的完整演职员表作为空白内页兜底。
- **可交互 `<Crate />`**：把唱片架顶部纯装饰的 `<Crate />` 做成隐藏小仪式——点一下最前面的黑胶封套弹簧抽出半张，随机盲抽一首收藏上唱机。
- **自选歌单封套**：在编辑歌单时允许任选曲目封面或调用 `lib/covers.ts` 生成的唱片行排版封套，不再逼用户把想当封面的歌硬拖到第 1 首。

### 6. 「静心睡眠定时（含渐弱）」与「乐段微调」
- 在 `SatiRadio`（助眠/白噪音/冥想）顶部与播放器播放菜单内加入**睡眠定时**（15 / 30 / 60 分钟 / 播完本曲），倒计时最后 15 秒平滑淡出音量，定时结束后保持当前曲目与进度停播；播放栏旁仅以一枚极细倒计时胶囊呈现。
- 面向扒谱/练歌用户，可在 `NowPlaying` 更多菜单里提供克制的 **A-B 乐段循环**（进度条上标两枚铜色微针）与普通直通音频下的 **0.75x–1.25x 播速微调**。

### 7. 「票根直达」一起听 & 聊天框「顺手递一张正在放的唱片」
- 支持 `#/listen/ABC123` 直达链接：点开后在 `ListenDrawer` 展示带打孔票根样式的房间预览（房内成员 + 正在旋转的唱片）再点入座；配合「正在掌机」标识、「重新同步」和「点一下入座出声」构成完整无卡点体验。
- 在 `Chat.tsx` 输入框 `.chat-box` 内，只要唱机里有歌，右侧提供一个极克制的迷你黑胶按钮**「递上正在放的这首」**，一键将当前歌曲以 `MusicCard` 发进对话，免去「离聊 → 开唱机 → 更多 → 分享 → 再选同一好友」的 5 步绕路。

### 8. 「沉浸舞台（3D 沙雕）」同源真律动与功能平权
- Mining 云端流（`/api/music/track/:id/mining/...`）与本地离线音频天然同源无 CORS 限制，可接入 `PulseDriver` 已写好的 `fromSpectrum()` 频谱采样，让纯音乐与高动态曲目也能真正驱动细沙起伏与涟漪。
- 沉浸页曲名与艺人支持点击跳转详情；不切出沉浸即可经轻量抽屉看评论/内页/一起听；首次进入手机端沉浸页轻弹一次性手势说明（拖动转视角 / 双指缩放 / 点封面荡涟漪）。

### 9. 「离线整架连播 & 断网唱机」全链路闭环
- 改造 `app/offline/page.tsx` 为唱片行风格状态页（「暂离网络 · 本地唱片照常可放」），自动监听 `online` 重连并一键直达 `/#/library` 离线唱片架；全站 `ErrorState` 在 `!navigator.onLine` 且有本地缓存时直接提供「听已下载的歌 →」出口。
- 离线架补齐整架连播、随机、失败一键全重试与离线自动原声降级，让飞行/地铁场景真正零阻塞。

### 10. 「两段式抽唱片」与「续签会员卡」无损恢复
- **熟人验证两段式抽唱片**：首次点选时期封套先让 45 转唱片弹簧半抽出预览，并浮出黄铜确认胶囊「就抽这张（24 小时内固定）」，把惩罚性的误触陷阱变成有仪式感的抽盘手感。
- **401 原地续签**：任意编辑页（写管理题库、改资料、打长私信）遇会话过期时不卸载当前视图，保持底页并弹出预填邮箱的 `LoginDialog`（「登录已过期，重新登录后继续刚才的操作」），续签后原地接着干。

---

## 五、给 Claude 的前端回归验收清单

每批 PR 合并前建议至少覆盖以下真实场景：

1. **视口与设备矩阵**：桌面 `1440×900` / `1024×768`、iPad 横屏 `1024×768`（`pointer: coarse` / `hover: none`）、手机 `390×844` / `360×780`、手机横屏 `844×390`、iPhone 生产构建（Playwright WebKit + `devices['iPhone 13']` + `serviceWorkers: 'block'` + `deviceScaleFactor: 1`）、鸿蒙 `localOnly` 构建。
2. **返回栈与手势**：桌面 `Esc` 逐层关闭（Menu → Drawer → Dialog → Immersive Fullscreen → NowPlaying）；Android `window.__qwqBack()` 逐层退回；iOS PWA 顶部/底部安全区与左边缘返回（首页不显示假箭头）。
3. **播放与状态完整性**：空队列「下一首播放」；音量 0 点静音恢复与刷新记忆；暂停删当前曲不误播；短曲/30s 试听切源不挂死 12s；离线+Mining 正常降级播本地曲；双标签页互斥暂停；队列打开自动居中到第 140 首。
4. **表单与无障碍**：iOS 下聚焦 `OtpInput` 不缩放且粘贴 `"123 456"` 完整填入；键盘全程只用 Tab/Enter/Space/方向键可完成「搜歌（含中文 IME）→ 播歌 → 呼出单曲菜单 → 加歌单 → 开关唱机 → 调节进度/音量」；开启减弱动态后黑胶静止、loading 态清晰可见。
5. **自动化测试**：补全对应单元测试（`lrc.ts`、`shuffleOrder`、`router`、`useAsync`、`toast`）与 Playwright E2E（`immersive.spec.ts`、`system-back.spec.ts`、队列/搜索/弹窗/聊天回归），确保 `npm run test:run`、TypeScript 检查与生产构建全部通过。
