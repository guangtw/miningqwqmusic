export type Artist = {
  id: string;
  name: string;
  coverUrl?: string;
};

export type Album = {
  id: string;
  name: string;
  coverUrl?: string;
};

export type Track = {
  id: string;
  name: string;
  artists: Artist[];
  album?: Album;
  durationMs: number;
  coverUrl?: string;
};

export type Playlist = {
  id: string;
  name: string;
  description?: string;
  coverUrl?: string;
  tracks: Track[];
};

export type SimilarTracks = {
  seedId: string;
  tracks: Track[];
};

export type PlaylistResolveResult = {
  playlistId: string;
  resolvedUrl?: string;
};

export type ImportedPlaylist = {
  id: string;
  name: string;
  description?: string;
  coverUrl?: string;
  tracks: Track[];
  sourceUrl: string;
  importedAt: number;
  updatedAt: number;
};

export type PlayQualityLevel =
  | "standard"
  | "higher"
  | "exhigh"
  | "lossless"
  | "hires"
  | "jyeffect"
  | "sky"
  | "dolby"
  | "jymaster";

export type PlayUnblockMode = "auto" | "force_on" | "force_off";

export type PlaySourceRequestOptions = {
  level?: PlayQualityLevel;
  unblockMode?: PlayUnblockMode;
};

export type PlaySource = {
  trackId: string;
  url: string;
  preview: boolean;
  level?: PlayQualityLevel;
  /** The returned level is a request fallback, not confirmed source metadata. */
  levelInferred?: true;
  requestedLevel?: PlayQualityLevel;
  /** 网易歌曲付费类型；free 包括免费播放、较高音质需会员的类型。 */
  access?: "free" | "vip" | "paid";
  bitrate?: number;
  restrictionReason?: string;
  resolvedVia?: "primary" | "unblock" | "grace";
  authorizationScope?: "guest" | "authorized";
  authorizationVersion?: number;
  expiresAt?: string;
  ttlSeconds?: number;
};

export type LyricLine = {
  timeMs: number;
  text: string;
};

export type TrackLyric = {
  trackId: string;
  lines: LyricLine[];
  raw?: string;
  translatedLines?: LyricLine[];
  translatedRaw?: string;
  karaokeLines?: LyricLine[];
  karaokeRaw?: string;
};

/**
 * 一首歌的节拍表（GET /api/music/track/:id/beats），沉浸舞台的节拍动画用。
 * 契约全文见 docs/beat-map-contract.md。数组按列存，省体积；时间都是毫秒、从歌曲开头算。
 */
export type TrackBeats =
  | {
      trackId: string;
      status: 'ready';
      /** 契约版本，目前是 1 */
      version: number;
      durationMs: number;
      /** 主速度；算不出稳定速度时为 null */
      bpm: number | null;
      beats: {
        /** 每一拍 / 每一下重音的时间，升序 */
        t: number[];
        /** 力度 0~1（按整首 90 分位归一） */
        s: number[];
        /** 1 = 小节第一拍（强拍），0 = 其他；没有拍号信息时整列省略 */
        down?: number[];
        /** 低频占比 0~1：1 是纯底鼓，0 是军鼓 / 镲片一类的高频；可省略 */
        low?: number[];
      };
      /** 响度包络 0~1，每 hopMs 一个值；可省略 */
      energy?: { hopMs: number; v: number[] };
    }
  | {
      trackId: string;
      /** 还在分析：retryAfterSeconds 秒后再来取 */
      status: 'pending';
      retryAfterSeconds?: number;
    }
  | {
      trackId: string;
      /** 这首拿不到能分析的音频（试听片段、版权、上游失败） */
      status: 'unavailable';
    };

export type PagedResult<T> = {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
};

export type DiscoverItemType =
  | "track"
  | "playlist"
  | "album"
  | "artist"
  | "toplist"
  | "banner"
  | "scene";

export type DiscoverItem = {
  id: string;
  title: string;
  subtitle?: string;
  coverUrl?: string;
  type: DiscoverItemType;
  targetId?: string;
  linkUrl?: string;
};

export type DiscoverBlock = {
  id: string;
  title: string;
  items: DiscoverItem[];
};

export type SearchAssist = {
  defaultKeyword?: string;
  hotKeywords: string[];
  suggestions: string[];
};

export type DiscoverData = {
  blocks: DiscoverBlock[];
  searchAssist: SearchAssist;
};

export type ToplistItem = {
  id: string;
  name: string;
  description?: string;
  coverUrl?: string;
  updateFrequency?: string;
  tracksPreview: Track[];
};

export type AlbumDetail = {
  id: string;
  name: string;
  description?: string;
  coverUrl?: string;
  publishTime?: number;
  artists: Artist[];
  tracks: Track[];
};

export type ArtistDetail = {
  id: string;
  name: string;
  coverUrl?: string;
  briefDesc?: string;
  topTracks: Track[];
};

export type ArtistSearchItem = {
  id: string;
  name: string;
  coverUrl?: string;
  musicSize?: number;
  albumSize?: number;
};

export type SongCreator = {
  name: string;
  role?: string;
};

export type SongInsight = {
  trackId: string;
  playable?: boolean;
  creators: SongCreator[];
  wikiSummary?: string;
  chorusStartMs?: number;
  alternatives: Track[];
};

export type DownloadSource = {
  trackId: string;
  level: string;
  url: string;
  bitrate?: number;
  size?: number;
  format?: string;
  ttlSeconds?: number;
};

export type TrackQualityAvailability = {
  trackId: string;
  availableLevels: PlayQualityLevel[];
  fallbackMap: Partial<Record<PlayQualityLevel, PlayQualityLevel>>;
  authorizationScope?: "guest" | "authorized";
  authorizationVersion?: number;
};

export type SceneTag = {
  id: string;
  name: string;
};

export type SceneResource = {
  id: string;
  title: string;
  subtitle?: string;
  coverUrl?: string;
  trackId?: string;
  bpm?: number;
  tag?: string;
};

export type SceneData = {
  tags: SceneTag[];
  resources: SceneResource[];
};

export type ApiSuccess<T> = {
  code: 0;
  data: T;
  message: string;
  traceId: string;
};

export type ApiFailure = {
  code: number;
  message: string;
  traceId: string;
  retryable: boolean;
  retryAfterSeconds?: number;
};

export type ApiResult<T> = ApiSuccess<T> | ApiFailure;

export type PlaybackMode = "sequence" | "loop-one" | "shuffle";

/** Public read-only comments; all content is plain text, never HTML. */
export type TrackCommentQuery = { sort: "hot" | "time"; limit: number; cursor?: string };
export type TrackCommentAuthor = { id: string | null; nickname: string; avatarUrl?: string };
export type TrackComment = {
  id: string; author: TrackCommentAuthor; content: string; time: number; likedCount: number;
  replies: { id: string | null; author: TrackCommentAuthor; content: string | null }[];
};
export type TrackCommentPage = {
  trackId: string; sort: "hot" | "time"; items: TrackComment[]; total: number;
  hasMore: boolean; nextCursor: string | null;
};
