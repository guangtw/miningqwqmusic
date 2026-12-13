import type { ApiPlaySource, ApiPlaySourceRequestOptions, ApiQualityAvailability, ApiQualityLevel } from "@/src/lib/music/quality";
import { officialAudioHttpsUrl, offlineAudioSource } from "@/src/lib/music/offline-audio";
import { AppError, isUpstreamBackpressure } from "@/src/lib/errors";
import { fetchWithRetry } from "@/src/lib/http";
import { getMusicRequestCoordinator, MusicRequestCoordinator } from "@/src/lib/music/request-coordinator";
import { musicContext, requestContext, spendRequestBudget } from "@/src/lib/music/request-context";
import { decodeCommentCursor, normalizeTrackComments } from "@/src/lib/music/comments";
import { companionLyrics, neteaseLyricTimeline } from "@/src/lib/music/netease-lyrics";
import type { ArtistSearchInput, MusicSourceAdapter, TrackSearchInput } from "@/src/lib/music/adapter";
import type {
  AlbumDetail,
  ArtistSearchItem,
  ArtistDetail,
  DiscoverBlock,
  DiscoverData,
  DiscoverItemType,
  DownloadSource,
  PagedResult,
  Playlist,
  PlayUnblockMode,
  SceneData,
  SceneResource,
  SearchAssist,
  SongCreator,
  SongInsight,
  ToplistItem,
  Track,
  TrackLyric
} from "@/src/types/music";
import { API_QUALITY_LEVELS, parseApiQualityLevel, qualityFallback } from "@/src/lib/music/quality";

type NeteaseArtist = {
  id: number | string;
  name: string;
  img1v1Url?: string;
  picUrl?: string;
};

type NeteaseAlbum = {
  id: number | string;
  name: string;
  picUrl?: string;
  pic?: string;
  pic_str?: string;
  coverImgUrl?: string;
  blurPicUrl?: string;
  img1v1Url?: string;
};

type NeteaseSong = {
  id: number | string;
  name: string;
  fee?: number;
  ar?: NeteaseArtist[];
  artists?: NeteaseArtist[];
  al?: NeteaseAlbum;
  album?: NeteaseAlbum;
  picUrl?: string;
  coverImgUrl?: string;
  dt?: number;
  duration?: number;
  h?: Record<string, unknown> | null;
  m?: Record<string, unknown> | null;
  l?: Record<string, unknown> | null;
  sq?: Record<string, unknown> | null;
  hr?: Record<string, unknown> | null;
  mark?: number;
};

type NeteaseSongQualityDetail = {
  songId?: number | string;
  h?: Record<string, unknown> | null;
  m?: Record<string, unknown> | null;
  l?: Record<string, unknown> | null;
  sq?: Record<string, unknown> | null;
  hr?: Record<string, unknown> | null;
  db?: Record<string, unknown> | null;
  vi?: Record<string, unknown> | null;
  jm?: Record<string, unknown> | null;
  je?: Record<string, unknown> | null;
  sk?: Record<string, unknown> | null;
  sks?: Array<Record<string, unknown>> | null;
};

type AdapterConfig = {
  requestCoordinator?: MusicRequestCoordinator;
  baseUrl: string;
  apiKey?: string;
  timeoutMs: number;
  retries: number;
  playLevel: string;
  downloadLevel: string;
  vipPreviewMaxMs: number;
  lyricPreferNew: boolean;
  enableDiscover: boolean;
  enableScene: boolean;
  pathPlayUrlUnblock?: string;
  unblockSource?: string;
  unblockSources?: string[];
  pathSearch: string;
  pathTrackDetail: string;
  pathSimilarTracks: string;
  pathPlayUrl: string;
  pathLyric: string;
  pathLyricNew: string;
  pathPlaylist: string;
  pathSearchHotDetail: string;
  pathSearchDefault: string;
  pathSearchSuggestPc: string;
  pathBanner: string;
  pathPersonalized: string;
  pathToplistDetail: string;
  pathTopPlaylistHighquality: string;
  pathToplist: string;
  pathAlbum: string;
  pathAlbumDetail: string;
  pathArtistDetail: string;
  pathArtistTopSong: string;
  pathCheckMusic: string;
  pathSongCreators: string;
  pathSongWikiSummary: string;
  pathSongChorus: string;
  pathSongCopyrightRcmd: string;
  pathSongDownloadUrl: string;
  pathSongMusicDetail: string;
  pathSatiTagList: string;
  pathSatiResourceList: string;
  pathRadioSportGet: string;
};

type PlayData = {
  id?: number;
  md5?: string;
  url?: string | null;
  br?: number;
  size?: number;
  code?: number;
  time?: number;
  expi?: number;
  expiresAt?: string;
  level?: string | null;
  type?: string | null;
  message?: string | null;
  msg?: string | null;
  freeTrialInfo?: Record<string, unknown> | null;
  freeTrialPrivilege?: Record<string, unknown> | null;
  freeTimeTrialPrivilege?: Record<string, unknown> | null;
  expectedDurationMs?: number;
  access?: ApiPlaySource["access"];
};

function audioBitrateLevel(format?: string, bitrate?: number) {
  if (!bitrate || bitrate <= 0 || !["mp3", "aac", "m4a"].includes(format ?? "")) return;
  return bitrate <= 128000 ? "standard" : bitrate <= 192000 ? "higher" : "exhigh";
}

type PlayCandidate = {
  raw: unknown;
  data: PlayData;
  resolvedVia: "primary" | "unblock";
  catalogLevel?: ApiQualityLevel;
  directCatalogLookup?: true;
  offline?: ApiPlaySource["offline"];
};

type AudioUrlProbe = {
  nativeCdn?: boolean;
  contentLength?: number;
  contentType?: string;
  ok: boolean;
};

type AudioUrlValidationStatus = "valid" | "mismatch" | "unknown";

type PlaybackMetadata = {
  unrestricted?: boolean;
  durationMs?: number;
  access?: ApiPlaySource["access"];
  files?: Array<{ level: ApiQualityLevel; size: number; bitrate?: number }>;
};

type AnyRecord = Record<string, unknown>;

function asObject(value: unknown): AnyRecord {
  return value && typeof value === "object" ? (value as AnyRecord) : {};
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function hasQualityPayload(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).length > 0 && (asNumber(record.br) !== undefined || asNumber(record.size) !== undefined || asNumber(record.sr) !== undefined);
}

function asIdString(value: unknown): string | undefined {
  const stringValue = asString(value);
  if (stringValue !== undefined) return stringValue;
  const numericValue = asNumber(value);
  if (numericValue !== undefined) return String(numericValue);
  return undefined;
}

function parseCsvList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => Boolean(item));
}

const DEFAULT_UNBLOCK_SOURCES = ["byfuns", "unm", "qijieya"];
const SPECIAL_RECORDINGS = new Set(["jyeffect", "sky", "dolby", "vivid", "jymaster"]);
const EDITION_UPGRADE_TIMEOUT_MS = 2200;

function normalizePath(path: string): string {
  return path.startsWith("/") ? path : `/${path}`;
}

function trimEndSlash(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

function mapBannerTargetTypeToDiscoverType(targetType: number | undefined): DiscoverItemType {
  if (targetType === 1) return "track";
  if (targetType === 10) return "album";
  if (targetType === 100) return "artist";
  if (targetType === 1000) return "playlist";
  return "banner";
}

/** Only accept non-empty string image URLs (ignore numeric pic / picId). */
function asCoverUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text) return undefined;
  // Classic payloads sometimes put numeric picId in `pic` — not a URL.
  if (/^\d+$/.test(text)) return undefined;
  return text;
}

function resolveCoverUrl(song: NeteaseSong, albumRaw?: NeteaseAlbum): string | undefined {
  return (
    asCoverUrl(albumRaw?.picUrl) ??
    asCoverUrl(albumRaw?.pic_str) ??
    asCoverUrl(albumRaw?.coverImgUrl) ??
    asCoverUrl(albumRaw?.blurPicUrl) ??
    asCoverUrl(albumRaw?.img1v1Url) ??
    asCoverUrl(albumRaw?.pic) ??
    asCoverUrl(song.picUrl) ??
    asCoverUrl(song.coverImgUrl)
  );
}

function toTrack(song: NeteaseSong): Track {
  const artists = (song.ar ?? song.artists ?? []).map((artist) => ({
    id: String(artist.id),
    name: artist.name,
    coverUrl: asCoverUrl(artist.img1v1Url) ?? asCoverUrl(artist.picUrl)
  }));
  const albumRaw = song.al ?? song.album;
  const coverUrl = resolveCoverUrl(song, albumRaw);
  const album = albumRaw
    ? {
        id: String(albumRaw.id),
        name: albumRaw.name,
        coverUrl
      }
    : undefined;
  return {
    id: String(song.id),
    name: song.name,
    artists,
    album,
    durationMs: song.dt ?? song.duration ?? 0,
    coverUrl
  };
}

function toTrackFromLoose(rawSong: unknown): Track {
  const song = asObject(rawSong);
  const artistsLoose = asArray<AnyRecord>(song.ar ?? song.artists);
  const artists = artistsLoose.map((artist) => ({
    id: String(artist.id ?? ""),
    name: String(artist.name ?? "未知歌手"),
    coverUrl: asString(artist.img1v1Url) ?? asString(artist.picUrl)
  }));

  const albumLoose = asObject(song.al ?? song.album);
  const coverUrl =
    asCoverUrl(albumLoose.picUrl) ??
    asCoverUrl(albumLoose.pic_str) ??
    asCoverUrl(albumLoose.coverImgUrl) ??
    asCoverUrl(albumLoose.blurPicUrl) ??
    asCoverUrl(albumLoose.img1v1Url) ??
    asCoverUrl(albumLoose.pic) ??
    asCoverUrl(song.picUrl) ??
    asCoverUrl(song.coverImgUrl);

  return {
    id: String(song.id ?? ""),
    name: String(song.name ?? "未知歌曲"),
    artists,
    album:
      albumLoose.id || albumLoose.name
        ? {
            id: String(albumLoose.id ?? ""),
            name: String(albumLoose.name ?? "未知专辑"),
            coverUrl
          }
        : undefined,
    durationMs: asNumber(song.dt) ?? asNumber(song.duration) ?? 0,
    coverUrl
  };
}

export class NeteaseLikeAdapter implements MusicSourceAdapter {
  private readonly config: AdapterConfig;
  private readonly requests: MusicRequestCoordinator;

  constructor(config: Partial<AdapterConfig> & Pick<AdapterConfig, "baseUrl" | "timeoutMs" | "retries">) {
    this.requests = config.requestCoordinator ?? getMusicRequestCoordinator(config.baseUrl, config.apiKey);
    this.config = {
      baseUrl: trimEndSlash(config.baseUrl),
      apiKey: config.apiKey,
      timeoutMs: config.timeoutMs,
      retries: config.retries,
      playLevel: config.playLevel ?? "standard",
      downloadLevel: config.downloadLevel ?? "exhigh",
      vipPreviewMaxMs: config.vipPreviewMaxMs ?? 60000,
      lyricPreferNew: config.lyricPreferNew ?? true,
      enableDiscover: config.enableDiscover ?? true,
      enableScene: config.enableScene ?? true,
      pathPlayUrlUnblock: config.pathPlayUrlUnblock,
      unblockSource: config.unblockSource,
      unblockSources: config.unblockSources ?? [],
      pathSearch: config.pathSearch ?? "/search",
      pathTrackDetail: config.pathTrackDetail ?? "/song/detail",
      pathSimilarTracks: config.pathSimilarTracks ?? "/simi/song",
      pathPlayUrl: config.pathPlayUrl ?? "/song/url/v1",
      pathLyric: config.pathLyric ?? "/lyric",
      pathLyricNew: config.pathLyricNew ?? "/lyric/new",
      pathPlaylist: config.pathPlaylist ?? "/playlist/detail",
      pathSearchHotDetail: config.pathSearchHotDetail ?? "/search/hot/detail",
      pathSearchDefault: config.pathSearchDefault ?? "/search/default",
      pathSearchSuggestPc: config.pathSearchSuggestPc ?? "/search/suggest/pc",
      pathBanner: config.pathBanner ?? "/banner",
      pathPersonalized: config.pathPersonalized ?? "/personalized",
      pathToplistDetail: config.pathToplistDetail ?? "/toplist/detail",
      pathTopPlaylistHighquality: config.pathTopPlaylistHighquality ?? "/top/playlist/highquality",
      pathToplist: config.pathToplist ?? "/toplist",
      pathAlbum: config.pathAlbum ?? "/album",
      pathAlbumDetail: config.pathAlbumDetail ?? "/album/detail",
      pathArtistDetail: config.pathArtistDetail ?? "/artist/detail",
      pathArtistTopSong: config.pathArtistTopSong ?? "/artist/top/song",
      pathCheckMusic: config.pathCheckMusic ?? "/check/music",
      pathSongCreators: config.pathSongCreators ?? "/song/creators",
      pathSongWikiSummary: config.pathSongWikiSummary ?? "/song/wiki/summary",
      pathSongChorus: config.pathSongChorus ?? "/song/chorus",
      pathSongCopyrightRcmd: config.pathSongCopyrightRcmd ?? "/song/copyright/rcmd",
      pathSongDownloadUrl: config.pathSongDownloadUrl ?? "/song/download/url/v1",
      pathSongMusicDetail: config.pathSongMusicDetail ?? "/song/music/detail",
      pathSatiTagList: config.pathSatiTagList ?? "/sati/tag/list",
      pathSatiResourceList: config.pathSatiResourceList ?? "/sati/resource/list",
      pathRadioSportGet: config.pathRadioSportGet ?? "/radio/sport/get"
    };
  }

  private async request<T>(path: string, query: Record<string, string | number | boolean>, project?: (raw: unknown) => T, fresh = false,
    retries = Math.min(1, this.config.retries)) {
    const url = new URL(`${this.config.baseUrl}${normalizePath(path)}`);
    Object.entries(query).forEach(([key, value]) => {
      url.searchParams.set(key, String(value));
    });
    const volatile = fresh || [this.config.pathPlayUrl, this.config.pathPlayUrlUnblock, this.config.pathSongDownloadUrl,
      this.config.pathCheckMusic, this.config.pathSatiResourceList, this.config.pathRadioSportGet].includes(path);
    const ttlMs = volatile ? 0 : path === "/comment/new" ? 20000
      : [this.config.pathSearch, this.config.pathSearchSuggestPc].includes(path) ? 45000
      : [this.config.pathTrackDetail, this.config.pathSongMusicDetail, this.config.pathLyric, this.config.pathLyricNew].includes(path) ? 6 * 3600000
      : path === this.config.pathPlaylist ? 120000 : 600000;
    const scope = path === this.config.pathPlayUrlUnblock || query.unblock === true ? `unblock:${query.source ?? "default"}` : path;
    return this.requests.share(`${fresh ? "fresh" : project ? "mapped" : "json"}:${retries}:${url}`, () => fetchWithRetry<T>(
      url.toString(),
      {
        method: "GET",
        signal: requestContext()?.signal,
        headers: {
          "Content-Type": "application/json",
          "x-echo-priority": String(requestContext()?.priority ?? 1),
          "x-echo-owner": requestContext()?.owner ?? "anonymous",
          ...(this.config.apiKey ? { "x-api-key": this.config.apiKey } : {})
        }
      },
      {
        timeoutMs: this.config.timeoutMs,
        retries,
        beforeAttempt: spendRequestBudget,
        execute: task => this.requests.run(task, scope),
        onBackpressure: (ms, confirmedNetease) => {
          if (process.env.MUSIC_SOURCE_EGRESS_MANAGED === "1" && !confirmedNetease) {
            this.requests.coolDown(ms ?? 30000, scope);
            throw new AppError("当前音乐接口请求过多，请稍后再试。", { code: 2010, status: 503, retryable: true,
              retryAfterSeconds: Math.ceil((ms ?? 30000) / 1000) });
          }
          return this.requests.rateLimit(ms);
        },
        onUnavailable: ms => this.requests.coolDown(ms, scope)
      }
    ).then(raw => project ? project(raw) : raw), ttlMs, 0, volatile || path === "/comment/new" ? 0 : Math.min(ttlMs * 3, 86400000));
  }

  private async requestSafe<T>(path: string, query: Record<string, string | number | boolean>, fresh = false): Promise<T | null> {
    try {
      return await this.request<T>(path, query, undefined, fresh);
    } catch (error) {
      if (requestContext()?.signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
      if (isUpstreamBackpressure(error)) throw error;
      return null;
    }
  }

  private extractPlayData(raw: unknown, trackId: string): PlayData | null {
    const payload = asObject(raw);
    const pickFromCandidate = (value: unknown): PlayData | null => {
      if (typeof value === "string" && value.trim()) {
        return { url: value.trim() };
      }
      if (Array.isArray(value)) {
        const matching = value.find(item => asIdString(asObject(item).id) === trackId);
        return matching ? pickFromCandidate(matching) : value.length === 1 ? pickFromCandidate(value[0]) : null;
      }
      if (value && typeof value === "object") {
        const id = asIdString(asObject(value).id);
        return id === undefined || id === trackId ? value as PlayData : null;
      }
      return null;
    };

    const result = asObject(payload.result);
    const topData = pickFromCandidate(payload.data);
    const entry = topData ?? pickFromCandidate(result.data) ?? (asString(payload.url) ? pickFromCandidate(payload) : null);
    if (entry) return {
      ...entry,
      url: officialAudioHttpsUrl(entry.url) ?? entry.url,
      level: parseApiQualityLevel(entry.level) ?? parseApiQualityLevel(asString(result.level)) ?? parseApiQualityLevel(asString(payload.level)),
      br: asNumber(entry.br) ?? asNumber(result.br) ?? asNumber(payload.br),
      time: asNumber(entry.time) ?? asNumber(result.time) ?? asNumber(payload.time),
      type: asString(entry.type) ?? asString(result.type) ?? asString(payload.type)
    };

    return null;
  }

  private isVipPreview(data: PlayData): boolean {
    if (Object.keys(asObject(data.freeTrialInfo)).length) return true;
    const time = asNumber(data.time);
    if (!time || time <= 0) return false;
    const expected = data.expectedDurationMs;
    if (expected && expected > 0) {
      const tolerance = Math.max(2000, Math.min(5000, expected * 0.02));
      return time + tolerance < expected;
    }
    return time <= this.config.vipPreviewMaxMs;
  }

  private hasPlayableUrl(data: PlayData | null | undefined): data is PlayData & { url: string } {
    return Boolean(asString(data?.url));
  }

  private hasTopLevelRestrictionSignal(raw: unknown): boolean {
    const payload = asObject(raw);
    const topLevelCode = asNumber(payload.code);
    if (typeof topLevelCode === "number" && topLevelCode !== 200) {
      return true;
    }
    const topLevelMessage = (asString(payload.message) ?? asString(payload.msg) ?? "").toLowerCase();
    return Boolean(topLevelMessage && /(trial|preview|vip|copyright|无版权|试听|付费)/i.test(topLevelMessage));
  }

  private hasTrialRestrictionSignal(data: PlayData | null | undefined): boolean {
    if (!data) return false;
    if (typeof data.code === "number" && data.code !== 200) return true;

    const freeTrialInfo = asObject(data.freeTrialInfo);
    if (Object.keys(freeTrialInfo).length) return true;

    const freeTrialPrivilege = asObject(data.freeTrialPrivilege);
    if (
      freeTrialPrivilege.resConsumable === true ||
      freeTrialPrivilege.userConsumable === true ||
      freeTrialPrivilege.cannotListenReason != null ||
      freeTrialPrivilege.playReason != null
    ) {
      return true;
    }

    const freeTimeTrialPrivilege = asObject(data.freeTimeTrialPrivilege);
    const remainTime = asNumber(freeTimeTrialPrivilege.remainTime) ?? 0;
    const trialType = asNumber(freeTimeTrialPrivilege.type) ?? 0;
    if (remainTime > 0 || trialType > 0) {
      return true;
    }

    const restrictionMessage = (asString(data.message) ?? asString(data.msg) ?? "").toLowerCase();
    return Boolean(restrictionMessage && /(trial|preview|vip|copyright|无版权|试听|付费)/i.test(restrictionMessage));
  }

  private isRestrictedPlaySource(raw: unknown, data: PlayData | null): boolean {
    if (!this.hasPlayableUrl(data)) return true;
    if (this.isVipPreview(data)) return true;
    if (this.hasTrialRestrictionSignal(data)) return true;
    return this.hasTopLevelRestrictionSignal(raw);
  }

  private getPlaySourceRank(raw: unknown, data: PlayData | null): number {
    if (!this.hasPlayableUrl(data)) return 0;

    let rank = 1;
    if (!this.isVipPreview(data)) rank += 2;
    if (!this.hasTrialRestrictionSignal(data)) rank += 1;
    if (!this.hasTopLevelRestrictionSignal(raw)) rank += 1;
    return rank;
  }

  private pickBetterPlayCandidate(
    current: PlayCandidate | null,
    candidate: PlayCandidate | null
  ): PlayCandidate | null {
    if (!candidate) return current;
    if (!current) return candidate;

    const currentRank = this.getPlaySourceRank(current.raw, current.data);
    const candidateRank = this.getPlaySourceRank(candidate.raw, candidate.data);
    return candidateRank > currentRank ? candidate : current;
  }

  private shouldAttemptUnblock(raw: unknown, data: PlayData | null): boolean {
    return this.isRestrictedPlaySource(raw, data);
  }

  private resolvePlayLevel(options?: ApiPlaySourceRequestOptions): string {
    return options?.level ?? this.config.playLevel;
  }

  private resolvePlayUnblockMode(options?: ApiPlaySourceRequestOptions): PlayUnblockMode {
    return options?.unblockMode ?? "auto";
  }

  private async resolveUnblockPlayLevel(trackId: string, requestedLevel: string): Promise<string> {
    const requested = parseApiQualityLevel(requestedLevel);
    if (!requested || !["jyeffect", "sky", "dolby", "vivid"].includes(requested)) return requestedLevel;
    try {
      const availability = await this.getTrackQualityAvailability(trackId);
      return qualityFallback(requested, availability.availableLevels) ?? requestedLevel;
    } catch (error) {
      if (requestContext()?.signal?.aborted || (error instanceof Error && error.name === "AbortError") ||
          (error instanceof AppError && [2002, 2008, 2011].includes(error.code))) throw error;
      // Missing catalog metadata must not disable the existing matching path.
      return requestedLevel;
    }
  }

  private buildPrimaryPlayQuery(trackId: string, level: string, unblockMode: PlayUnblockMode): Record<string, string | number | boolean> {
    if (unblockMode === "force_on") {
      return {
        id: trackId,
        level,
        unblock: true,
        source: this.config.unblockSources?.[0] || this.config.unblockSource || DEFAULT_UNBLOCK_SOURCES[0]
      };
    }
    if (unblockMode === "force_off") {
      return {
        id: trackId,
        level,
        unblock: false
      };
    }
    return {
      id: trackId,
      level,
      unblock: false
    };
  }

  private debugUnblockTrace(trackId: string, stage: string, extra?: Record<string, unknown>) {
    if (process.env.NODE_ENV !== "development") return;
    const details = extra ? ` ${JSON.stringify(extra)}` : "";
    console.info(`[music-unblock] track=${trackId} stage=${stage}${details}`);
  }

  private getRestrictionReason(raw: unknown, data: PlayData | null | undefined): string | undefined {
    if (!data || !this.hasPlayableUrl(data)) return "missing_url";
    if (this.isVipPreview(data)) return "vip_preview";
    if (this.hasTrialRestrictionSignal(data)) return "trial_restriction";
    if (this.hasTopLevelRestrictionSignal(raw)) return "upstream_restriction";
    return undefined;
  }

  private toPlaySource(trackId: string, candidate: PlayCandidate, requestedLevel: string): ApiPlaySource {
    const { raw, data, resolvedVia, offline, catalogLevel, directCatalogLookup } = candidate;
    // Direct catalog providers can respond with just a URL.
    // For that shape, require the exact, unique official lossless catalog size.
    const directLosslessMatch = directCatalogLookup && typeof asObject(raw).data === "string" &&
      data.id == null && (catalogLevel === "lossless" || catalogLevel === "hires");
    const catalogFileMatch = catalogLevel && (asIdString(data.id) === trackId || directLosslessMatch);
    const preview = this.isVipPreview(data);
    const format = asString(data.type)?.toLowerCase();
    const bitrate = asNumber(data.br);
    const bitrateLevel = audioBitrateLevel(format, bitrate);
    const evidencedLevel = parseApiQualityLevel(data.level) ?? bitrateLevel;
    const inferredLevel = !evidencedLevel && resolvedVia === "unblock" ? parseApiQualityLevel(requestedLevel) : undefined;
    return {
      trackId,
      url: data.url ?? "",
      preview,
      // Preserve the legacy fallback while distinguishing it from actual source evidence.
      level: evidencedLevel ?? inferredLevel,
      ...((data.time || data.expectedDurationMs) ? { durationMs: data.time || data.expectedDurationMs } : {}),
      ...(offline ? { offline } : {}),
      ...(catalogFileMatch && !preview ? { catalogFileMatch: true as const } : {}),
      ...(inferredLevel ? { levelInferred: true as const } : {}),
      access: data.access,
      bitrate,
      restrictionReason: this.getRestrictionReason(raw, data),
      resolvedVia,
      ttlSeconds: data.expi ? Math.max(10, Math.floor(data.expi)) : undefined,
      expiresAt: data.expiresAt
    };
  }

  private async getTrackPlaybackMetadata(trackId: string, includeEditions: boolean, forOffline = false): Promise<PlaybackMetadata> {
    try {
      // Persistent copies require a fresh fee decision, including after catalog changes.
      const raw = await this.requestSafe<{ songs?: NeteaseSong[] }>(this.config.pathTrackDetail, { ids: trackId }, forOffline);
      const song = raw?.songs?.find(item => String(item.id) === trackId);
      const fee = asNumber(song?.fee);
      const access = fee === 0 || fee === 8 ? "free" : fee === 1 ? "vip" : fee === 4 ? "paid" : undefined;
      const detail = includeEditions
        ? (await this.requestSafe<{ data?: NeteaseSongQualityDetail }>(this.config.pathSongMusicDetail, { id: trackId }))?.data
        : undefined;
      const edition = detail?.songId == null || String(detail.songId) === trackId ? detail : undefined;
      const tiers = { standard: song?.l ?? edition?.l, higher: song?.m ?? edition?.m, exhigh: song?.h ?? edition?.h,
        lossless: song?.sq ?? edition?.sq, hires: song?.hr ?? edition?.hr,
        jyeffect: edition?.je, dolby: edition?.db, vivid: edition?.vi, jymaster: edition?.jm, sky: edition?.sk };
      const files: NonNullable<PlaybackMetadata["files"]> = [];
      for (const [level, file] of Object.entries(tiers)) {
        const size = asNumber(file?.size);
        if (size && size > 0) files.push({ level: level as ApiQualityLevel, size, bitrate: asNumber(file?.br) });
      }
      for (const file of edition?.sks ?? []) {
        const size = asNumber(file.size);
        if (size && size > 0 && !files.some(item => item.level === "sky" && item.size === size)) {
          files.push({ level: "sky", size, bitrate: asNumber(file.br) });
        }
      }
      return { durationMs: asNumber(song?.dt) ?? asNumber(song?.duration), access, unrestricted: fee === 0, files };
    } catch (error) {
      if (requestContext()?.signal?.aborted || (error instanceof Error && error.name === "AbortError") ||
          (error instanceof AppError && [2002, 2008, 2011].includes(error.code))) throw error;
      // Missing auxiliary metadata must not disable an otherwise playable URL.
      return {};
    }
  }

  private async probeAudioUrl(url: string): Promise<AudioUrlProbe | null> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await this.requests.run(() => {
        timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
        return fetch(url, {
        method: "HEAD",
        redirect: "follow",
        signal: requestContext()?.signal ? AbortSignal.any([controller.signal, requestContext()!.signal!]) : controller.signal
        });
      }, "audio-probe");
      await response.body?.cancel();
      if (!response.ok) return null;
      return {
        ok: true,
        nativeCdn: new URL(response.url || url).hostname.endsWith(".music.126.net"),
        contentLength: asNumber(response.headers.get("content-length")),
        contentType: asString(response.headers.get("content-type"))
      };
    } catch (error) {
      if (requestContext()?.signal?.aborted) throw error;
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private getMinimumExpectedContentLength(durationMs: number, bitrate?: number): number {
    const seconds = Math.max(1, Math.floor(durationMs / 1000));
    const bitrateFloor = bitrate && bitrate > 0
      ? Math.max(48000, Math.floor(bitrate * 0.4))
      : 48000;
    return Math.floor((seconds * bitrateFloor) / 8);
  }

  private validateProbeAgainstTrackLength(
    probe: AudioUrlProbe,
    trackDurationMs: number | undefined,
    data: PlayData
  ): AudioUrlValidationStatus {
    if (!probe.ok) return "unknown";
    if (!probe.contentType || !probe.contentType.toLowerCase().startsWith("audio/")) {
      return "mismatch";
    }

    const expectedDurationMs = trackDurationMs ?? (data.time && data.time > this.config.vipPreviewMaxMs ? data.time : undefined);
    if (!expectedDurationMs || expectedDurationMs <= this.config.vipPreviewMaxMs) {
      return "valid";
    }

    if (!probe.contentLength) return "unknown";
    return probe.contentLength >= this.getMinimumExpectedContentLength(expectedDurationMs, data.br) ? "valid" : "mismatch";
  }

  private async validateCandidateUrl(
    trackId: string,
    label: string,
    metadata: PlaybackMetadata,
    candidate: PlayCandidate,
    forOffline = false
  ): Promise<AudioUrlValidationStatus> {
    const { data } = candidate;
    const trackDurationMs = metadata.durationMs;
    const url = asString(data.url);
    if (!url) return "mismatch";

    const probe = await this.probeAudioUrl(url);
    if (candidate.resolvedVia === "unblock" && probe?.nativeCdn && probe.contentLength) {
      const files = metadata.files?.filter(file => file.size === probe.contentLength);
      if (files?.length === 1) {
        candidate.catalogLevel = files[0].level;
        data.level = files[0].level;
        data.br = files[0].bitrate ?? data.br;
      }
    }
    const status = this.validateProbeAgainstTrackLength(probe ?? { ok: false }, trackDurationMs, data);
    if (forOffline && status === "valid" && metadata.unrestricted && probe?.nativeCdn &&
        probe.contentLength && probe.contentLength === asNumber(data.size)) {
      const format = asString(data.type)?.toLowerCase();
      candidate.offline = offlineAudioSource(trackId, {
        id: asIdString(data.id), url, md5: asString(data.md5), bytes: probe.contentLength,
        durationMs: metadata.durationMs, format,
        level: parseApiQualityLevel(data.level) ?? audioBitrateLevel(format, asNumber(data.br))
      });
    }
    this.debugUnblockTrace(trackId, `${label}-probe`, {
      status,
      contentLength: probe?.contentLength,
      contentType: probe?.contentType,
      trackDurationMs
    });
    return status;
  }

  async searchTracks(input: TrackSearchInput): Promise<PagedResult<Track>> {
    const offset = (input.page - 1) * input.pageSize;
    const raw = await this.request<{ result?: { songs?: NeteaseSong[]; songCount?: number } }>(
      this.config.pathSearch,
      {
        keywords: input.keyword,
        limit: input.pageSize,
        offset
      }
    );

    const songs = raw.result?.songs ?? [];
    let items = songs.map(toTrack);

    // Classic /search often omits album.picUrl; one batch song/detail fills covers.
    const missingCoverIds = items.filter((track) => !track.coverUrl && !track.album?.coverUrl).map((track) => track.id);
    if (missingCoverIds.length) {
      try {
        const detailRaw = await this.request<{ songs?: NeteaseSong[] }>(this.config.pathTrackDetail, {
          ids: missingCoverIds.join(",")
        });
        const coverById = new Map<string, string>();
        (detailRaw.songs ?? []).forEach((song) => {
          const track = toTrack(song);
          const cover = track.coverUrl ?? track.album?.coverUrl;
          if (cover) coverById.set(track.id, cover);
        });
        if (coverById.size) {
          items = items.map((track) => {
            const cover = coverById.get(track.id);
            if (!cover) return track;
            return {
              ...track,
              coverUrl: track.coverUrl ?? cover,
              album: track.album
                ? { ...track.album, coverUrl: track.album.coverUrl ?? cover }
                : track.album
            };
          });
        }
      } catch {
        // Keep search results even if cover enrichment fails.
      }
    }

    return {
      items,
      page: input.page,
      pageSize: input.pageSize,
      total: raw.result?.songCount ?? songs.length
    };
  }

  async searchArtists(input: ArtistSearchInput): Promise<PagedResult<ArtistSearchItem>> {
    const offset = (input.page - 1) * input.pageSize;
    const raw = await this.request<{
      result?: { artists?: Array<{ id?: number | string; name?: string; picUrl?: string; img1v1Url?: string; musicSize?: number; albumSize?: number }>; artistCount?: number };
    }>(this.config.pathSearch, {
      keywords: input.keyword,
      type: 100,
      limit: input.pageSize,
      offset
    });
    const artists = raw.result?.artists ?? [];
    return {
      items: artists.map((artist) => ({
        id: String(artist.id ?? ""),
        name: artist.name ?? "未知歌手",
        coverUrl: artist.picUrl ?? artist.img1v1Url,
        musicSize: asNumber(artist.musicSize),
        albumSize: asNumber(artist.albumSize)
      })),
      page: input.page,
      pageSize: input.pageSize,
      total: raw.result?.artistCount ?? artists.length
    };
  }

  async searchPlaylists(input: TrackSearchInput): Promise<PagedResult<Playlist>> {
    const offset = (input.page - 1) * input.pageSize;
    const raw = await this.request<{
      result?: {
        playlists?: Array<{ id?: number | string; name?: string; coverImgUrl?: string; picUrl?: string; description?: string }>;
        playlistCount?: number;
      };
    }>(this.config.pathSearch, {
      keywords: input.keyword,
      type: 1000,
      limit: input.pageSize,
      offset
    });
    const playlists = raw.result?.playlists ?? [];
    return {
      items: playlists.map((playlist) => ({
        id: String(playlist.id ?? ""),
        name: playlist.name ?? "未知歌单",
        coverUrl: playlist.coverImgUrl ?? playlist.picUrl,
        description: asString(playlist.description),
        tracks: []
      })),
      page: input.page,
      pageSize: input.pageSize,
      total: raw.result?.playlistCount ?? playlists.length
    };
  }

  async getTrackDetail(trackId: string): Promise<Track> {
    const raw = await this.request<{ songs?: NeteaseSong[] }>(this.config.pathTrackDetail, { ids: trackId });
    const song = raw.songs?.find(item => String(item.id) === trackId);
    if (!song) {
      throw new AppError("Track not found", { code: 3001, status: 404, retryable: false });
    }
    return toTrack(song);
  }

  async getTrackQualityAvailability(trackId: string): Promise<ApiQualityAvailability> {
    return this.requests.share(`quality:${trackId}`, () => this.resolveTrackQualityAvailability(trackId), 3600000, 0, 21600000);
  }

  peekTrackQualityAvailability(trackId: string): ApiQualityAvailability | undefined {
    return this.requests.peek(`quality:${trackId}`);
  }

  private async resolveTrackQualityAvailability(trackId: string): Promise<ApiQualityAvailability> {
    const [detailRaw, qualityRaw] = await Promise.all([
      this.request<{ songs?: NeteaseSong[] }>(this.config.pathTrackDetail, { ids: trackId }),
      this.request<{ data?: NeteaseSongQualityDetail }>(this.config.pathSongMusicDetail, { id: trackId })
    ]);

    const detailSong = detailRaw.songs?.find(item => String(item.id) === trackId);
    const qualityDetail = qualityRaw.data?.songId == null || String(qualityRaw.data.songId) === trackId ? qualityRaw.data : undefined;

    if (!detailSong && !qualityDetail) {
      throw new AppError("Track not found", { code: 3001, status: 404, retryable: false });
    }

    const availableLevels = API_QUALITY_LEVELS.filter((level) => {
      if (level === "standard") return hasQualityPayload(detailSong?.l) || hasQualityPayload(qualityDetail?.l);
      if (level === "higher") return hasQualityPayload(detailSong?.m) || hasQualityPayload(qualityDetail?.m);
      if (level === "exhigh") return hasQualityPayload(detailSong?.h) || hasQualityPayload(qualityDetail?.h);
      if (level === "lossless") return hasQualityPayload(detailSong?.sq) || hasQualityPayload(qualityDetail?.sq);
      if (level === "hires") return hasQualityPayload(detailSong?.hr) || hasQualityPayload(qualityDetail?.hr);
      if (level === "jyeffect") return hasQualityPayload(qualityDetail?.je);
      if (level === "sky") return hasQualityPayload(qualityDetail?.sk) || Boolean(qualityDetail?.sks?.length);
      if (level === "dolby") return hasQualityPayload(qualityDetail?.db);
      if (level === "vivid") return hasQualityPayload(qualityDetail?.vi);
      if (level === "jymaster") return hasQualityPayload(qualityDetail?.jm);
      return false;
    });

    const fallbackMap: ApiQualityAvailability["fallbackMap"] = {};
    for (const level of API_QUALITY_LEVELS) {
      const fallback = qualityFallback(level, availableLevels);
      if (fallback) {
        fallbackMap[level] = fallback;
      }
    }

    return {
      trackId,
      availableLevels,
      fallbackMap
    };
  }

  async getPlaySource(trackId: string, options?: ApiPlaySourceRequestOptions): Promise<ApiPlaySource> {
    const key = JSON.stringify(["play", trackId, this.resolvePlayLevel(options), this.resolvePlayUnblockMode(options),
      options?.level === "sky" ? options.immerseType : undefined, options?.forOffline === true, options?.forMining === true,
      this.config.pathPlayUrl, this.config.pathPlayUrlUnblock, this.config.unblockSources, this.config.unblockSource]);
    // Authorization is checked by the route on every request. Separate guest/authorized
    // modes and quality levels; retain only in-flight results, never completed URLs.
    return this.requests.share(key, () => this.resolvePlaySource(trackId, options), 0, 5000);
  }

  private async resolvePlaySource(trackId: string, options?: ApiPlaySourceRequestOptions): Promise<ApiPlaySource> {
    const unblockMode = this.resolvePlayUnblockMode(options);
    const requestedLevel = this.resolvePlayLevel(options);
    const nativeEdition = this.config.unblockSources?.[0] === "byfuns" && SPECIAL_RECORDINGS.has(requestedLevel);
    let level = !nativeEdition && unblockMode === "force_on"
      ? await this.resolveUnblockPlayLevel(trackId, requestedLevel) : requestedLevel;
    const mining = options?.forMining && !options.forOffline && requestedLevel === "hires";
    const sources = this.config.unblockSources ?? [];
    // With three configured sources, the ordinary URL, catalog and each
    // alternative together fit the five-attempt playback budget.
    const preferCatalog = !options?.forOffline && (requestedLevel === "hires" || nativeEdition) &&
      DEFAULT_UNBLOCK_SOURCES.every((provider, i) => sources[i] === provider);
    const playbackSources = preferCatalog ? ["byfuns", "qijieya", "unm"] :
      mining && sources.length >= 2 ? sources.slice(0, 3) : [];
    let deferredRetry: string | undefined;
    let sourceError: unknown;
    const candidateRequest = async (path: string, query: Record<string, string | number | boolean>) => {
      // Give every configured alternative a turn before repeating a failed lookup.
      const defer = path === this.config.pathPlayUrlUnblock && playbackSources.includes(String(query.source));
      try { return await this.request<AnyRecord>(path, query, undefined, false, defer ? 0 : undefined); }
      catch (error) {
        if (requestContext()?.signal?.aborted || (error instanceof Error && error.name === "AbortError") ||
          (error instanceof AppError && [2002, 2008, 2011].includes(error.code)) || unblockMode === "force_off") throw error;
        if (defer && this.config.retries > 0 && error instanceof AppError && error.retryable &&
            (error.code === 2001 || error.code === 2005)) deferredRetry ??= String(query.source);
        sourceError = error;
        return null;
      }
    };
    let trackMetadataPromise: ReturnType<NeteaseLikeAdapter["getTrackPlaybackMetadata"]> | null = null;
    const ensureTrackMetadata = () => {
      trackMetadataPromise ??= this.getTrackPlaybackMetadata(trackId, nativeEdition && unblockMode !== "force_off", options?.forOffline);
      return trackMetadataPromise;
    };
    const candidateData = async (payload: unknown): Promise<PlayData | null> => {
      const extracted = this.extractPlayData(payload, trackId);
      if (!this.hasPlayableUrl(extracted)) return extracted;
      const metadata = await ensureTrackMetadata();
      return { ...extracted, expectedDurationMs: metadata.durationMs, access: metadata.access };
    };
    const shouldRejectCandidate = async (candidate: PlayCandidate, label: string) => {
      const expected = candidate.data.expectedDurationMs;
      if (candidate.resolvedVia === "unblock" && expected && candidate.data.time &&
          candidate.data.time > expected + Math.max(2000, Math.min(5000, expected * 0.02))) return true;
      if (this.isRestrictedPlaySource(candidate.raw, candidate.data)) {
        return false;
      }
      const validation = await this.validateCandidateUrl(trackId, label, await ensureTrackMetadata(), candidate, options?.forOffline);
      return validation === "mismatch";
    };
    const unblockPath = this.config.pathPlayUrlUnblock;
    const matchSource = async (source: string, tier: string): Promise<PlayCandidate | null> => {
      if (!unblockPath) return null;
      const raw = await candidateRequest(unblockPath, { id: trackId, level: tier, ...(source ? { source } : {}) });
      const data = await candidateData(raw);
      if (!this.hasPlayableUrl(data)) return null;
      const extraCatalogSource = (mining || preferCatalog) && source === "qijieya";
      const candidate: PlayCandidate = { raw, data, resolvedVia: "unblock",
        ...(source === "byfuns" || extraCatalogSource ? { directCatalogLookup: true as const } : {}) };
      if (await shouldRejectCandidate(candidate, source ? `match-${source}` : "match-default")) return null;
      // A bare URL from the extra provider carries no duration or trial flag.
      // Require the exact size of a unique native catalog file before using it.
      if (extraCatalogSource && !["lossless", "hires"].includes(candidate.catalogLevel ?? "")) return null;
      return candidate;
    };
    const bestOrdinaryTier = async () => {
      const { files } = await ensureTrackMetadata();
      if (files?.some(file => file.level === "hires")) return "hires";
      if (files?.some(file => file.level === "lossless")) return "lossless";
      return undefined;
    };
    const tryEditionUpgrade = async (current: PlayCandidate, ...providers: string[]) => {
      const currentTier = parseApiQualityLevel(current.data.level);
      const parent = requestContext();
      if (!parent || parent.budget.remaining <= 0 || !currentTier || currentTier === "hires" || SPECIAL_RECORDINGS.has(currentTier)) return current;
      const target = await bestOrdinaryTier();
      if (!target || target === currentTier) return current;

      const deadline = AbortSignal.timeout(EDITION_UPGRADE_TIMEOUT_MS);
      const signal = parent.signal ? AbortSignal.any([parent.signal, deadline]) : deadline;
      try {
        for (const source of providers) {
          if (signal.aborted || parent.budget.remaining <= 0) break;
          const upgrade = await musicContext.run({ ...parent, signal }, () => matchSource(source, target));
          const tier = upgrade?.catalogLevel;
          if (upgrade && !this.isRestrictedPlaySource(upgrade.raw, upgrade.data) &&
              (tier === requestedLevel || tier === "hires" || (tier === "lossless" && currentTier !== "lossless"))) return upgrade;
        }
      } catch {
        parent.signal?.throwIfAborted();
      }
      return current;
    };
    const primaryQuery = this.buildPrimaryPlayQuery(trackId, level, nativeEdition ? "force_off" : unblockMode);
    if (requestedLevel === "sky" && level === "sky" && options?.immerseType) primaryQuery.immerseType = options.immerseType;
    // Enhanced's forced v1 silently falls back to official audio if its plugin
    // fails. Use the named direct-ID match endpoint so another full source can
    // still be tried when byfuns fails for this recording.
    const directMatchFirst = Boolean(unblockPath && unblockMode === "force_on" && primaryQuery.source === "byfuns");
    const primary = directMatchFirst
      ? candidateRequest(unblockPath!, { id: trackId, level, source: "byfuns" })
      : candidateRequest(this.config.pathPlayUrl, primaryQuery);
    // Session rendering requires both access and duration. Start the shared
    // catalog lookup alongside the first URL, within the same request budget.
    const [response] = await Promise.all([primary, mining ? ensureTrackMetadata() : undefined]);
    const raw = response ?? {};
    const data = await candidateData(raw);
    const primaryRestricted = this.isRestrictedPlaySource(raw, data);
    let bestCandidate: PlayCandidate | null = this.hasPlayableUrl(data)
      ? { raw, data, resolvedVia: unblockMode === "force_on" && !nativeEdition ? "unblock" : "primary",
        ...(directMatchFirst ? { directCatalogLookup: true as const } : {}) }
      : null;
    if (bestCandidate && (await shouldRejectCandidate(bestCandidate, "primary"))) {
      bestCandidate = null;
    }

    // Once a complete native file is available, only spend a short extra window
    // on the same-ID provider, and only if this recording has a better ordinary tier.
    if (nativeEdition && unblockMode !== "force_off" && unblockPath && bestCandidate && !primaryRestricted) {
      bestCandidate = await tryEditionUpgrade(bestCandidate, ...(preferCatalog ? ["qijieya", "byfuns"] : ["byfuns"]));
      return this.toPlaySource(trackId, bestCandidate, requestedLevel);
    }
    const shouldTryUnblock = unblockMode !== "force_off" && (!bestCandidate || this.shouldAttemptUnblock(raw, data));
    this.debugUnblockTrace(trackId, "v1", {
      level,
      unblockMode,
      hasUrl: this.hasPlayableUrl(data),
      preview: Boolean(data && this.isVipPreview(data)),
      restricted: primaryRestricted,
      shouldTryUnblock
    });

    const usable = (candidate: PlayCandidate | null): candidate is PlayCandidate =>
      candidate !== null && (!(mining || (options?.forOffline && unblockMode === "force_on")) ||
        !this.isRestrictedPlaySource(candidate.raw, candidate.data));
    if (!unblockPath || !shouldTryUnblock) {
      if (usable(bestCandidate)) {
        return this.toPlaySource(trackId, bestCandidate, level);
      }
      throw new AppError("Play source unavailable", { code: 3002, status: 404, retryable: true });
    }

    if (nativeEdition) level = await bestOrdinaryTier() ?? "hires";
    else if (unblockMode === "auto") level = await this.resolveUnblockPlayLevel(trackId, requestedLevel);

    const fallbackSources = this.config.unblockSources?.length
      ? this.config.unblockSources
      : this.config.unblockSource
        ? [this.config.unblockSource]
        : [];
    // Never call the plugin's implicit "try every source" path before explicit sources.
    const sourceCandidates = (playbackSources.length ? playbackSources : fallbackSources.slice(0, 2))
      .filter(source => !directMatchFirst || source !== "byfuns");

    // The optional final slot is used only after a transient failure, and
    // never adds an attempt beyond the original retry or playback budget.
    function* candidates() {
      for (const source of sourceCandidates) {
        if (playbackSources.length && (requestContext()?.budget.remaining ?? Infinity) <= (directMatchFirst ? 1 : 0)) break;
        yield source;
      }
      const remaining = requestContext()?.budget.remaining ?? Infinity;
      if (deferredRetry && remaining > (directMatchFirst ? 1 : 0)) yield deferredRetry;
    }
    for (const source of candidates()) {
      try {
        let candidate = await matchSource(source, level);
        if (!candidate) continue;
        if (!this.isRestrictedPlaySource(candidate.raw, candidate.data)) {
          if (nativeEdition && source === "byfuns" && fallbackSources.includes("qijieya")) {
            candidate = await tryEditionUpgrade(candidate, "qijieya");
          }
          return this.toPlaySource(trackId, candidate, level);
        }
        bestCandidate = this.pickBetterPlayCandidate(bestCandidate, candidate);
      } catch (error) {
        if (requestContext()?.signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
        if (error instanceof AppError && [2002, 2008, 2011].includes(error.code)) throw error;
        sourceError = error;
        // 当前解灰 source 不可用时自动尝试下一个 source。
        this.debugUnblockTrace(trackId, source ? "match-source-error" : "match-no-source-error", { source });
      }
    }

    if (directMatchFirst) {
      const official = await candidateRequest(this.config.pathPlayUrl, this.buildPrimaryPlayQuery(trackId, requestedLevel, "force_off"));
      const officialData = await candidateData(official);
      if (this.hasPlayableUrl(officialData)) {
        const candidate: PlayCandidate = { raw: official, data: officialData, resolvedVia: "primary" };
        if (!(await shouldRejectCandidate(candidate, "official-fallback"))) {
          bestCandidate = this.pickBetterPlayCandidate(bestCandidate, candidate);
        }
      }
    }
    if (usable(bestCandidate)) {
      return this.toPlaySource(trackId, bestCandidate, level);
    }

    if (sourceError) throw sourceError;
    throw new AppError("Play source unavailable", { code: 3002, status: 404, retryable: true });
  }

  async getTrackComments(trackId: string, query: import("@/src/types/music").TrackCommentQuery): Promise<import("@/src/types/music").TrackCommentPage> {
    const page = decodeCommentCursor(trackId, query);
    const raw = await this.request<unknown>("/comment/new", { id: trackId, type: 0, sortType: query.sort === "hot" ? 2 : 3,
      pageNo: page.pageNo, pageSize: query.limit, ...(page.cursor ? { cursor: page.cursor } : {}) });
    return normalizeTrackComments(trackId, query, page.pageNo, raw);
  }

  async getSimilarTracks(seedId: string): Promise<Track[]> {
    return this.request(this.config.pathSimilarTracks, { id: seedId, limit: 5 }, raw => {
      const payload = asObject(raw);
      if (payload.code !== 200 || !Array.isArray(payload.songs)) {
        throw new AppError("相似歌曲响应异常", { code: 2006, status: 502 });
      }
      const seen = new Set([seedId]);
      const tracks: Track[] = [];
      for (const item of payload.songs) {
        const song = asObject(item);
        const id = String(song.id ?? "");
        if (!/^[1-9]\d{0,19}$/.test(id) || !asString(song.name)) {
          throw new AppError("相似歌曲缺少有效的曲目资料", { code: 2006, status: 502 });
        }
        if (seen.has(id)) continue;
        seen.add(id);
        const artists = asArray<unknown>(song.ar ?? song.artists).map(asObject).filter(a => asString(a.name));
        tracks.push(toTrackFromLoose({ ...song, ar: artists }));
        if (tracks.length === 5) break;
      }
      return tracks;
    });
  }

  async getTrackLyric(trackId: string): Promise<TrackLyric> {
    const primaryPath = this.config.lyricPreferNew ? this.config.pathLyricNew : this.config.pathLyric;
    const fallbackPath = this.config.lyricPreferNew ? this.config.pathLyric : this.config.pathLyricNew;
    let raw = await this.requestSafe<AnyRecord>(primaryPath, { id: trackId });
    if (!raw) {
      raw = await this.requestSafe<AnyRecord>(fallbackPath, { id: trackId });
    }

    const responseId = asIdString(raw?.songId ?? raw?.id);
    if (responseId !== undefined && responseId !== trackId) return { trackId, lines: [] };

    const base = asString(asObject(raw?.lrc).lyric) ?? "";
    const yrc = asObject(raw?.yrc);
    const yrcId = asIdString(yrc.songId);
    const matchingYrc = yrcId === undefined || yrcId === trackId;
    const timed = matchingYrc ? asString(yrc.lyric) ?? "" : "";
    const { lines, retimed } = neteaseLyricTimeline(base, timed);
    const translation = asString(asObject(raw?.tlyric).lyric);
    const romanization = asString(asObject(raw?.romalrc).lyric);
    const translated = translation ?? (matchingYrc ? asString(asObject(raw?.ytlrc).lyric) : undefined) ?? "";
    const karaoke = romanization ?? (matchingYrc ? asString(asObject(raw?.yromalrc).lyric) : undefined) ?? "";

    return {
      trackId,
      raw: base,
      lines,
      translatedRaw: translated || undefined,
      translatedLines: companionLyrics(translated, translation ? retimed : undefined),
      karaokeRaw: karaoke || undefined,
      karaokeLines: companionLyrics(karaoke, romanization ? retimed : undefined)
    };
  }

  async getPlaylist(playlistId: string): Promise<Playlist> {
    const raw = await this.request<{ playlist?: AnyRecord }>(this.config.pathPlaylist, { id: playlistId });
    const playlist = raw.playlist;
    if (!playlist) {
      throw new AppError("Playlist not found", { code: 3003, status: 404, retryable: false });
    }

    const tracks = asArray<NeteaseSong>(playlist.tracks).map(toTrack);
    return {
      id: String(playlist.id ?? playlistId),
      name: String(playlist.name ?? "未知歌单"),
      description: asString(playlist.description),
      coverUrl: asString(playlist.coverImgUrl),
      tracks
    };
  }

  async getSearchAssist(keyword: string): Promise<SearchAssist> {
    const [defaultRaw, hotRaw, suggestRaw] = await Promise.all([
      this.requestSafe<AnyRecord>(this.config.pathSearchDefault, {}),
      this.requestSafe<AnyRecord>(this.config.pathSearchHotDetail, {}),
      keyword.trim()
        ? this.requestSafe<AnyRecord>(this.config.pathSearchSuggestPc, { keyword: keyword.trim() })
        : Promise.resolve(null)
    ]);

    const defaultKeyword =
      asString(asObject(defaultRaw?.data).realkeyword) ??
      asString(asObject(defaultRaw?.data).showKeyword) ??
      asString(asObject(asObject(defaultRaw?.data).styleKeyword).keyWord);

    const hotKeywords = asArray<AnyRecord>(hotRaw?.data)
      .map((item) => asString(item.searchWord))
      .filter((item): item is string => Boolean(item))
      .slice(0, 12);

    const suggestKeywords = (() => {
      const suggestData = asObject(suggestRaw?.data);
      const fromSuggests = asArray<AnyRecord>(suggestData.suggests)
        .map((item) => asString(item.keyword) ?? asString(item.text))
        .filter((item): item is string => Boolean(item));
      const fromRecs = asArray<AnyRecord>(suggestData.recs)
        .map((item) => asString(item.keyword) ?? asString(item.text))
        .filter((item): item is string => Boolean(item));
      const merged = [...fromSuggests, ...fromRecs];
      return Array.from(new Set(merged)).slice(0, 10);
    })();

    return {
      defaultKeyword,
      hotKeywords,
      suggestions: suggestKeywords
    };
  }

  async getDiscoverData(): Promise<DiscoverData> {
    if (!this.config.enableDiscover) {
      return { blocks: [], searchAssist: { defaultKeyword: undefined, hotKeywords: [], suggestions: [] } };
    }

    const [assist, bannerRaw, personalizedRaw, toplistRaw, highQualityRaw] = await Promise.all([
      this.getSearchAssist(""),
      this.requestSafe<AnyRecord>(this.config.pathBanner, {}),
      this.requestSafe<AnyRecord>(this.config.pathPersonalized, { limit: 13 }),
      this.requestSafe<AnyRecord>(this.config.pathToplistDetail, {}),
      this.requestSafe<AnyRecord>(this.config.pathTopPlaylistHighquality, { limit: 12 })
    ]);

    const blocks: DiscoverBlock[] = [];

    const banners = asArray<AnyRecord>(bannerRaw?.banners)
      .map((item, index) => {
        const targetType = asNumber(item.targetType);
        const mappedType = mapBannerTargetTypeToDiscoverType(targetType);
        const targetId = asIdString(item.targetId) ?? asIdString(item.encodeId);
        const linkUrl = asString(item.url);
        return {
          id: String(item.targetId ?? item.encodeId ?? `banner-${index}`),
          title: asString(item.typeTitle) ?? "推荐内容",
          subtitle: asString(item.copywriter) ?? asString(item.typeTitle) ?? "精选内容推荐",
          coverUrl: asString(item.imageUrl) ?? asString(item.pic),
          type: mappedType,
          targetId,
          linkUrl: mappedType === "banner" ? linkUrl : undefined
        };
      })
      .slice(0, 8);
    if (banners.length) {
      blocks.push({ id: "discover-banner", title: "推荐内容", items: banners });
    }

    const personalized = asArray<AnyRecord>(personalizedRaw?.result)
      .map((item) => ({
        id: String(item.id ?? ""),
        title: asString(item.name) ?? "推荐歌单",
        subtitle: asString(item.copywriter),
        coverUrl: asString(item.picUrl),
        type: "playlist" as const,
        targetId: String(item.id ?? "")
      }))
      // 多要一张：首页封面故事会占掉第一张，剩下 12 张在 2/3/4/6 列下都能排满整行
      .slice(0, 13);
    if (personalized.length) {
      blocks.push({ id: "discover-personalized", title: "推荐歌单", items: personalized });
    }

    const topListEntries = asArray<AnyRecord>(toplistRaw?.list)
      .map((item) => ({
        id: String(item.id ?? ""),
        title: asString(item.name) ?? "榜单",
        subtitle: asString(item.updateFrequency) ?? asString(item.description),
        coverUrl: asString(item.coverImgUrl),
        type: "toplist" as const,
        targetId: String(item.id ?? "")
      }))
      .slice(0, 10);
    if (topListEntries.length) {
      blocks.push({ id: "discover-toplist", title: "热门榜单", items: topListEntries });
    }

    const highQualityEntries = asArray<AnyRecord>(highQualityRaw?.playlists)
      .map((item) => ({
        id: String(item.id ?? ""),
        title: asString(item.name) ?? "精品歌单",
        subtitle: asString(item.description),
        coverUrl: asString(item.coverImgUrl),
        type: "playlist" as const,
        targetId: String(item.id ?? "")
      }))
      .slice(0, 12);
    if (highQualityEntries.length) {
      blocks.push({ id: "discover-highquality", title: "精品歌单", items: highQualityEntries });
    }

    return {
      blocks,
      searchAssist: assist
    };
  }

  async getToplist(): Promise<ToplistItem[]> {
    const raw = await this.request<AnyRecord>(this.config.pathToplist, {});
    const items = asArray<AnyRecord>(raw.list);
    return items.map((item) => {
      const previewTracks = asArray<AnyRecord>(item.tracks).slice(0, 3).map((track, index) => ({
        id: String(track.id ?? `${item.id}-preview-${index}`),
        name: asString(track.first) ?? asString(track.name) ?? "未知歌曲",
        artists: [
          {
            id: "",
            name: asString(track.second) ?? "未知歌手"
          }
        ],
        durationMs: asNumber(track.dt) ?? 0
      }));
      return {
        id: String(item.id ?? ""),
        name: asString(item.name) ?? "未知榜单",
        description: asString(item.description),
        coverUrl: asString(item.coverImgUrl),
        updateFrequency: asString(item.updateFrequency),
        tracksPreview: previewTracks
      };
    });
  }

  async getAlbumDetail(albumId: string): Promise<AlbumDetail> {
    const raw = await this.request<AnyRecord>(this.config.pathAlbum, { id: albumId });
    const albumRaw = asObject(raw.album);
    const songs = asArray<NeteaseSong>(raw.songs);
    const artists = asArray<NeteaseArtist>(albumRaw.artists).map((artist) => ({
      id: String(artist.id),
      name: artist.name,
      coverUrl: artist.img1v1Url ?? artist.picUrl
    }));

    return {
      id: String(albumRaw.id ?? albumId),
      name: String(albumRaw.name ?? "未知专辑"),
      description: asString(albumRaw.description),
      coverUrl: asString(albumRaw.picUrl) ?? asString(albumRaw.blurPicUrl),
      publishTime: asNumber(albumRaw.publishTime),
      artists,
      tracks: songs.map(toTrack)
    };
  }

  async getArtistDetail(artistId: string): Promise<ArtistDetail> {
    const [detailRaw, topSongRaw] = await Promise.all([
      this.requestSafe<AnyRecord>(this.config.pathArtistDetail, { id: artistId }),
      this.requestSafe<AnyRecord>(this.config.pathArtistTopSong, { id: artistId })
    ]);

    const artistRoot = asObject(detailRaw?.data);
    const artist = asObject(artistRoot.artist);
    const topSongs = asArray<NeteaseSong>(topSongRaw?.songs);

    return {
      id: String(artist.id ?? artistId),
      name: asString(artist.name) ?? "未知歌手",
      coverUrl: asString(artist.cover) ?? asString(artist.avatar) ?? asString(artist.picUrl),
      briefDesc: asString(artist.briefDesc),
      topTracks: topSongs.map(toTrack)
    };
  }

  async getTrackInsight(trackId: string): Promise<SongInsight> {
    const [playableRaw, creatorsRaw, wikiRaw, chorusRaw, alternativesRaw] = await Promise.all([
      this.requestSafe<AnyRecord>(this.config.pathCheckMusic, { id: trackId }),
      this.requestSafe<AnyRecord>(this.config.pathSongCreators, { id: trackId }),
      this.requestSafe<AnyRecord>(this.config.pathSongWikiSummary, { id: trackId }),
      this.requestSafe<AnyRecord>(this.config.pathSongChorus, { id: trackId }),
      this.requestSafe<AnyRecord>(this.config.pathSongCopyrightRcmd, { songid: trackId })
    ]);

    const creatorRoles = asArray<AnyRecord>(asObject(creatorsRaw?.data).songCreatorsRoleVos);
    const creators: SongCreator[] = [];
    creatorRoles.forEach((roleItem) => {
      const roleName = asString(roleItem.roleName);
      asArray<AnyRecord>(roleItem.creatorMetaVOS).forEach((creator) => {
        const name = asString(creator.artistName);
        if (name) creators.push({ name, role: roleName });
      });
    });

    const chorusCandidates = asArray<AnyRecord>(chorusRaw?.chorus).concat(asArray<AnyRecord>(chorusRaw?.data));
    const chorusStartMs = asNumber(chorusCandidates[0]?.startTime);
    const wikiBlocks = asArray<AnyRecord>(asObject(wikiRaw?.data).blocks);
    const wikiSummary = wikiBlocks
      .flatMap((block) => asArray<AnyRecord>(block.creatives))
      .flatMap((creative) => asArray<AnyRecord>(creative.resources))
      .map((resource) => asString(asObject(resource.uiElement).mainTitle ? asObject(asObject(resource.uiElement).mainTitle).title : undefined))
      .find((text) => Boolean(text));

    const alternativesRoot = asObject(alternativesRaw?.data);
    const altSong = alternativesRoot.originSong ? [alternativesRoot.originSong] : [];
    const alternatives = altSong.map(toTrackFromLoose);

    return {
      trackId,
      playable: playableRaw ? Boolean(playableRaw.success) : undefined,
      creators,
      wikiSummary,
      chorusStartMs,
      alternatives
    };
  }

  async getDownloadSource(trackId: string, level?: string, forOffline = false): Promise<DownloadSource> {
    const metadata = forOffline ? await this.getTrackPlaybackMetadata(trackId, false, true) : undefined;
    if (forOffline && (!metadata?.unrestricted || !metadata.durationMs)) {
      throw new AppError("此歌曲没有可保存的完整官方音源。", { code: 3011, status: 404 });
    }
    const targetLevel = level ?? this.config.downloadLevel;
    const raw = await this.request<AnyRecord>(this.config.pathSongDownloadUrl, {
      id: trackId,
      level: targetLevel
    });
    const data = asObject(raw.data);
    const url = asString(data.url);
    if (!url) {
      throw new AppError("Download source unavailable", { code: 3011, status: 404, retryable: true });
    }

    return {
      trackId,
      ...(forOffline && !this.isRestrictedPlaySource(raw, { ...data, url, expectedDurationMs: metadata?.durationMs }) ? {
        offline: offlineAudioSource(trackId, {
          id: asIdString(data.id), url, md5: asString(data.md5), bytes: asNumber(data.size),
          durationMs: metadata?.durationMs, format: asString(data.type),
          level: parseApiQualityLevel(asString(data.level)) ?? audioBitrateLevel(asString(data.type)?.toLowerCase(), asNumber(data.br))
        })
      } : {}),
      level: asString(data.level) ?? targetLevel,
      url,
      bitrate: asNumber(data.br),
      size: asNumber(data.size),
      format: asString(data.type),
      ttlSeconds: asNumber(data.expi)
    };
  }

  async getSatiScene(tag?: string): Promise<SceneData> {
    if (!this.config.enableScene) {
      return { tags: [], resources: [] };
    }

    const tagRaw = await this.requestSafe<AnyRecord>(this.config.pathSatiTagList, {});
    const tags = asArray<AnyRecord>(tagRaw?.data).map((item) => ({
      id: String(item.tag ?? item.id ?? ""),
      name: asString(item.tagDesc) ?? asString(item.text) ?? asString(item.tag) ?? "未知标签"
    }));

    const selectedTag = tag ?? tags[0]?.id ?? "RCMD";
    const resourcesRaw = await this.requestSafe<AnyRecord>(this.config.pathSatiResourceList, { tag: selectedTag });
    const resources = asArray<AnyRecord>(resourcesRaw?.data).map(
      (item): SceneResource => ({
        id: String(item.id ?? item.trackId ?? ""),
        title: asString(item.name) ?? "未知声音",
        subtitle: asString(item.category),
        coverUrl: asString(item.pic),
        trackId: item.trackId ? String(item.trackId) : undefined,
        tag: asString(item.category)
      })
    );

    return { tags, resources };
  }

  async getSportScene(bpm: number): Promise<SceneData> {
    if (!this.config.enableScene) {
      return { tags: [], resources: [] };
    }

    const raw = await this.requestSafe<AnyRecord>(this.config.pathRadioSportGet, { bpm: Math.max(30, bpm) });
    const tracks = asArray<AnyRecord>(raw?.data);
    const resources = tracks.map(
      (item): SceneResource => ({
        id: String(item.id ?? item.trackId ?? ""),
        title: asString(item.name) ?? "跑步漫游歌曲",
        subtitle: asArray<AnyRecord>(item.ar)
          .map((artist) => asString(artist.name))
          .filter((artist): artist is string => Boolean(artist))
          .join(" / "),
        coverUrl: asString(asObject(item.al).picUrl),
        trackId: item.id ? String(item.id) : undefined,
        bpm
      })
    );
    return {
      tags: [{ id: "sport", name: `跑步漫游 · ${bpm} BPM` }],
      resources
    };
  }
}

export function createNeteaseLikeAdapterFromEnv() {
  const baseUrl = process.env.MUSIC_SOURCE_BASE_URL ?? "";
  const apiKey = process.env.MUSIC_SOURCE_API_KEY ?? "";

  if (!baseUrl) {
    throw new AppError("Missing MUSIC_SOURCE_BASE_URL", {
      code: 2007,
      status: 500,
      retryable: false
    });
  }

  const envEnabled = (key: string, fallback = false) => {
    const value = process.env[key];
    if (!value) return fallback;
    return ["1", "true", "yes", "on"].includes(value.toLowerCase());
  };

  const unblockSources = parseCsvList(process.env.MUSIC_SOURCE_UNBLOCK_SOURCES);
  const unblockSourceLegacy = process.env.MUSIC_SOURCE_UNBLOCK_SOURCE ?? "";
  const resolvedUnblockSources = unblockSources.length
    ? unblockSources
    : parseCsvList(unblockSourceLegacy).length
      ? parseCsvList(unblockSourceLegacy)
      : DEFAULT_UNBLOCK_SOURCES;

  return new NeteaseLikeAdapter({
    baseUrl,
    apiKey: apiKey || undefined,
    timeoutMs: Number(process.env.MUSIC_SOURCE_TIMEOUT_MS ?? "6000"),
    retries: Number(process.env.MUSIC_SOURCE_RETRY_TIMES ?? "2"),
    playLevel: process.env.MUSIC_SOURCE_PLAY_LEVEL ?? "standard",
    downloadLevel: process.env.MUSIC_SOURCE_DOWNLOAD_LEVEL ?? "exhigh",
    vipPreviewMaxMs: Number(process.env.MUSIC_SOURCE_VIP_PREVIEW_MAX_MS ?? "60000"),
    lyricPreferNew: envEnabled("MUSIC_SOURCE_LYRIC_PREFER_NEW", true),
    enableDiscover: envEnabled("MUSIC_SOURCE_ENABLE_DISCOVER", true),
    enableScene: envEnabled("MUSIC_SOURCE_ENABLE_SCENE", true),
    pathPlayUrlUnblock: process.env.MUSIC_SOURCE_PATH_PLAY_URL_UNBLOCK ?? "/song/url/match",
    unblockSource: unblockSourceLegacy,
    unblockSources: resolvedUnblockSources.join(",") === "unm,msls,qijieya" ? DEFAULT_UNBLOCK_SOURCES : resolvedUnblockSources,
    pathSearch: process.env.MUSIC_SOURCE_PATH_SEARCH ?? "/search",
    pathTrackDetail: process.env.MUSIC_SOURCE_PATH_TRACK_DETAIL ?? "/song/detail",
    pathSimilarTracks: process.env.MUSIC_SOURCE_PATH_SIMILAR_TRACKS ?? "/simi/song",
    pathPlayUrl: process.env.MUSIC_SOURCE_PATH_PLAY_URL ?? "/song/url/v1",
    pathLyric: process.env.MUSIC_SOURCE_PATH_LYRIC ?? "/lyric",
    pathLyricNew: process.env.MUSIC_SOURCE_PATH_LYRIC_NEW ?? "/lyric/new",
    pathPlaylist: process.env.MUSIC_SOURCE_PATH_PLAYLIST ?? "/playlist/detail",
    pathSearchHotDetail: process.env.MUSIC_SOURCE_PATH_SEARCH_HOT_DETAIL ?? "/search/hot/detail",
    pathSearchDefault: process.env.MUSIC_SOURCE_PATH_SEARCH_DEFAULT ?? "/search/default",
    pathSearchSuggestPc: process.env.MUSIC_SOURCE_PATH_SEARCH_SUGGEST_PC ?? "/search/suggest/pc",
    pathBanner: process.env.MUSIC_SOURCE_PATH_BANNER ?? "/banner",
    pathPersonalized: process.env.MUSIC_SOURCE_PATH_PERSONALIZED ?? "/personalized",
    pathToplistDetail: process.env.MUSIC_SOURCE_PATH_TOPLIST_DETAIL ?? "/toplist/detail",
    pathTopPlaylistHighquality: process.env.MUSIC_SOURCE_PATH_TOP_PLAYLIST_HIGHQUALITY ?? "/top/playlist/highquality",
    pathToplist: process.env.MUSIC_SOURCE_PATH_TOPLIST ?? "/toplist",
    pathAlbum: process.env.MUSIC_SOURCE_PATH_ALBUM ?? "/album",
    pathAlbumDetail: process.env.MUSIC_SOURCE_PATH_ALBUM_DETAIL ?? "/album/detail",
    pathArtistDetail: process.env.MUSIC_SOURCE_PATH_ARTIST_DETAIL ?? "/artist/detail",
    pathArtistTopSong: process.env.MUSIC_SOURCE_PATH_ARTIST_TOP_SONG ?? "/artist/top/song",
    pathCheckMusic: process.env.MUSIC_SOURCE_PATH_CHECK_MUSIC ?? "/check/music",
    pathSongCreators: process.env.MUSIC_SOURCE_PATH_SONG_CREATORS ?? "/song/creators",
    pathSongWikiSummary: process.env.MUSIC_SOURCE_PATH_SONG_WIKI_SUMMARY ?? "/song/wiki/summary",
    pathSongChorus: process.env.MUSIC_SOURCE_PATH_SONG_CHORUS ?? "/song/chorus",
    pathSongCopyrightRcmd: process.env.MUSIC_SOURCE_PATH_SONG_COPYRIGHT_RCMD ?? "/song/copyright/rcmd",
    pathSongDownloadUrl: process.env.MUSIC_SOURCE_PATH_SONG_DOWNLOAD_URL ?? "/song/download/url/v1",
    pathSongMusicDetail: process.env.MUSIC_SOURCE_PATH_SONG_MUSIC_DETAIL ?? "/song/music/detail",
    pathSatiTagList: process.env.MUSIC_SOURCE_PATH_SATI_TAG_LIST ?? "/sati/tag/list",
    pathSatiResourceList: process.env.MUSIC_SOURCE_PATH_SATI_RESOURCE_LIST ?? "/sati/resource/list",
    pathRadioSportGet: process.env.MUSIC_SOURCE_PATH_RADIO_SPORT_GET ?? "/radio/sport/get"
  });
}
