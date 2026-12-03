# 私有音乐源接口契约（网易云风格）

本项目前端只调用本站 BFF，BFF 再调用你的私有音乐源。  
以下是推荐的上游最小能力与字段语义，路径可通过环境变量配置。

## 1. 搜索

- 推荐路径：`/search`
- 请求参数：`keywords`, `limit`, `offset`
- 典型响应字段：
  - `result.songs[]`
  - `result.songCount`
  - 歌曲字段：`id`, `name`, `ar[]`, `al`, `dt`

## 2. 歌曲详情

- 推荐路径：`/song/detail`
- 请求参数：`ids`
- 典型响应字段：`songs[]`

## 3. 播放链接

- 推荐路径：`/song/url/v1`
- 请求参数：`id`, `level`
- 典型响应字段：
  - `data[0].url`
  - `data[0].br`
  - `data[0].time`（毫秒，可映射为 ttl）
  - `data[0].expiresAt`（可选）

## 4. 歌词

前端从 `GET /api/music/track/{id}/lyric` 读取歌词。`src/lib/music/providers/netease-like.ts` 中的 `getTrackLyric` 默认先向配置的私有音乐源请求 `/lyric/new?id=…`。`MUSIC_SOURCE_LYRIC_PREFER_NEW=false` 会交换它与 `/lyric` 的顺序，两条路径均可配置。首选接口请求失败并由 `requestSafe` 返回空值时才尝试另一条路径。取消或上游限流按现有策略处理。首选接口成功但只有逐行歌词时，直接使用该响应。

- `lrc.lyric` 给出行时间和原文，`tlyric.lyric` 与 `romalrc.lyric` 提供独立的译文与罗马音。`yrc.lyric` 是可选字段。行头 `[起点,时长]` 和词段 `(起点,时长,标志)文字` 均使用毫秒，词段起点相对音轨开头。客户端使用 `lines[].words[]` 中的 `text`、`startMs`、`endMs`，结束时刻为起点加时长。
- `NeteaseLikeAdapter` 的 `request` 和 `src/lib/music/request-coordinator.ts` 在进程内共享上游响应，按私有源地址和凭据隔离，再按完整 URL 区分接口与歌曲 ID。成功的歌词响应新鲜期为 6 小时，其后 18 小时可先读旧值并在后台刷新。缓存中已有的原始 YRC 可直接解析，只有 LRC 的旧值仍按行显示。`src/frontend/api/http.ts` 用 `no-store` 读取本站 API，基线的 `public/sw.js` 跳过 `/api/`。
- 词段时间描述音乐源标注的这版录音。解析器和播放器均不分析人声波形。不同剪辑、翻唱或现场版可以有相同歌词和近似时长。若上游把错误标注挂到同一曲目 ID，即使表面字段一致，也不能据此验证演唱对齐。

### 从源时间到两种播放页

1. `src/lib/music/netease-lyrics.ts` 读取起点、持续时间及 `[offset:]`，分开片头署名与唱词。有普通 LRC 时，优先在前后 350 毫秒内匹配完全相同的原文，再匹配仅有空格、标点或大小写差异的原文。近处无唯一对应行时可在前后 1 秒内匹配。各步都要求双向唯一，并校验相邻行的最终顺序。一个 YRC 唱句对应多行 LRC 时，只有它能沿源词段边界完整且唯一地拼回这些相邻行，才将原词段时间分配到对应行。匹配成功的行带上词段，原译文、罗马音随行时间关联。缺少普通 LRC 时，可直接显示同一曲目的 YRC。
2. `src/frontend/components/NowPlaying.tsx` 校验当前曲目 ID。`src/frontend/lib/lrc.ts` 为本站识别为 `primary` 的全曲使用词段。备用解析返回的曲目 ID 与请求一致，且官方 CDN 实测文件长度在该曲目录版本中唯一匹配时，后端附上 `catalogFileMatch: true`。byfuns 直接按目录 ID 查询且只返回 URL 时，官方 CDN 的文件长度必须唯一匹配该曲无损或 Hi-Res 版本。Mining 会把选中源的匹配结果传给播放器，在线复用本地 Mining 文件时沿用通过哈希校验的源身份。目录与媒体时长的容差为目录时长的 2%，下限 2 秒、上限 5 秒。未确认版本的替代音源、试听、来源不明或超出容差时，逐行显示。
3. 普通唱机在现有歌词文字上按每个词段独立计算点亮比例。`src/frontend/components/Immersive.tsx` 将同一时间轴交给 `src/frontend/immersive/stage.ts` 和 `lyrics.ts`，后者将当前词段映射到原有字片。播放器媒体时钟决定词段内的进度。词与词之间保持上一个完成位置。多字词内部的点亮根据整段时长过渡，数据只精确到源端实际标注的粒度。有逐词标注时，译文按原文已唱过的字数等比点亮。无 WebGL 的沉浸页也按同一媒体时钟显示进度。仅有行时间时，沿用原歌词设计，结合字数和下一句的起点估算扫色时长，直接在歌词文字上从左向右点亮。

### 格式依据

- 歌词接口按歌曲 ID 获取源端已有的数据，该项目的接口文档给出可选字段 `yrc.lyric`、逐词标注和 JSON 歌手／制作署名的示例。[API 实现](https://github.com/NeteaseCloudMusicApiEnhanced/api-enhanced/blob/23d9e9d7ee5dfeccfc3b15916ccd9da1f76d3ea4/module/lyric_new.js#L4-L16) · [字段文档](https://github.com/NeteaseCloudMusicApiEnhanced/api-enhanced/blob/23d9e9d7ee5dfeccfc3b15916ccd9da1f76d3ea4/public/docs/home.md#L1508-L1556)
- AMLL 的格式对照区分普通 LRC 和逐词 YRC。其 YRC 读取器也以词段本身的起点和时长求词末。[格式对照](https://github.com/amll-dev/applemusic-like-lyrics/blob/4d8e0270e95c49cb061599de9d08ecf93c0147eb/packages/lyric/README.md#L41-L50) · [YRC 时间处理](https://github.com/amll-dev/applemusic-like-lyrics/blob/4d8e0270e95c49cb061599de9d08ecf93c0147eb/packages/lyric/src/formats/yrc.ts#L47-L80)
- Mineradio 的视觉参考将逐词数据与普通行区分处理，oirge 的版本记录另列 KRC 词时间相对行首的规则。本项目继续使用仓库内原有唱机和舞台组件。[原视觉参考](https://github.com/XxHuberrr/Mineradio-paused/blob/649c787d22fd283b5431899eca3ee6a509319247/public/js/modules/06-lyrics/00-lyrics-fetch-parse.js#L273-L283) · [oirge 的多格式说明](https://github.com/oirge/Mineradio/blob/70dd16a18e16e92d8062a9ab5ecfe51d72134365/CHANGELOG.md#L647-L657)
- 独立对照的 Lyricify 样本同时包含 JSON 署名、零时长的标点和同一毫秒开始的下一词。本项目据此处理边界，测试使用自行编写的合成歌词。[Lyricify YRC 样本](https://github.com/WXRIW/Lyricify-Lyrics-Helper/blob/3fc579b029c24a1f54ebb2fd002ee3624c85c7e7/Lyricify.Lyrics.Demo/RawLyrics/YrcDemo.txt#L1-L5)

## 5. 歌单详情

- 推荐路径：`/playlist/detail`
- 请求参数：`id`
- 典型响应字段：
  - `playlist.id`, `playlist.name`, `playlist.description`, `playlist.coverImgUrl`
  - `playlist.tracks[]`

## 6. 安全与鉴权

- 鉴权：推荐 BFF 在服务端请求头注入 `x-api-key`（若暂未启用，可留空并后续补上）。
- 前端绝不持有上游鉴权信息。
- 建议上游开启 HTTPS 与限流策略，并保留 traceId 透传能力。
# 只读歌曲评论补充（2026-11-03）

前端接口为 `GET /api/music/track/{id}/comments?sort=hot|time&limit=20&cursor=...`，不开放评论写操作。后端固定调用 `/comment/new`，`type=0`，hot/time分别映射sortType2/3；对外游标绑定歌曲、排序和每页大小，时间分页透传上游返回的时间cursor。

成功要求上游code200、comments数组、totalCount、hasMore及匹配的sortType（若返回）。被回复引用随评论返回，不额外请求楼中楼。正文保持纯文本，丢弃上游Cookie、IP和未定义富文本字段。返回失败或异常格式时不以空评论、mock数据替代，沿用共享请求预算、120秒读取缓存和冷却机制。完整DTO与接入约定见 [私信与评论](social-and-messages.md)。
