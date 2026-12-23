import type { MiningInput } from '@/src/lib/mining-profile';
import { api, covers, legacyHarmonyTransport } from '../config/site';
import { toplistCover } from '../lib/covers';
import { authed } from '../lib/account';
import { ApiError, path, request, requestResponse } from './http';
import type {
  AlbumDetail,
  ArtistDetail,
  ArtistSearchItem,
  DiscoverData,
  DownloadSource,
  PagedResult,
  Playlist,
  PlayQualityLevel,
  PlaySource,
  PlayUnblockMode,
  PlaylistResolveResult,
  SceneData,
  SearchAssist,
  SimilarTracks,
  SongInsight,
  ToplistItem,
  Track,
  TrackLyric,
  TrackQualityAvailability,
} from './types';

const p = api.paths;
let miningPlayer: string | undefined;

interface MiningSource extends Pick<PlaySource, 'resolvedVia' | 'catalogFileMatch'>, MiningInput {
  trackId: string;
  url: string;
  preview: false;
  eq: boolean;
  frames: number;
  sampleRate: number;
  durationMs: number;
  renderVersion: string;
  miningProfile?: string;
  growing?: boolean;
  seekPreparation?: boolean;
  bufferPreparation?: boolean;
  expiresAt?: string;
  audience?: 'public' | 'playback-authorized';
}

function waitToPoll(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const cancel = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve(); }, ms);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

async function miningSource(id: string, eq: boolean, signal: AbortSignal, unblockMode: PlayUnblockMode = 'auto'): Promise<MiningSource> {
  const endpoint = path(p.mining, { id });
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
  signal.addEventListener('abort', cancel, { once: true });
  const timeoutMs = 45_000;
  const deadline = Date.now() + timeoutMs;
  const timer = setTimeout(cancel, timeoutMs);
  try {
    miningPlayer ??= globalThis.crypto?.randomUUID?.();
    let retried = false;
    while (!controller.signal.aborted) {
      if (Date.now() >= deadline) { cancel(); break; }
      const response = await requestResponse<MiningSource | { state: 'preparing'; retryAfterMs: number }>(
        endpoint, { query: { eq: Number(eq), ...(unblockMode === 'auto' ? {} : { unblockMode }) }, signal: controller.signal, sameOrigin: true, miningPlayer, nativeWave: legacyHarmonyTransport() },
      ).catch(async error => {
        if (retried || !(error instanceof ApiError) || error.status !== 503 || !error.retryable) throw error;
        const delay = (error.retryAfterSeconds ?? 1) * 1000;
        if (delay > 6000 || Date.now() + delay >= deadline) throw error;
        retried = true;
        await waitToPoll(delay, controller.signal);
        return null;
      });
      if (!response) continue;
      const { status, data: src } = response;
      if (controller.signal.aborted) break;
      if (!src || typeof src !== 'object') throw new Error('本曲的 Mining 音频信息不完整。');
      if (status === 202 && 'state' in src && src.state === 'preparing'
        && Number.isFinite(src.retryAfterMs) && src.retryAfterMs > 0) {
        await waitToPoll(Math.min(5000, Math.max(500, src.retryAfterMs)), controller.signal);
        continue;
      }
      const sessionStream = 'renderVersion' in src && src.renderVersion === 'mining-session-flac-v1';
      const filename = sessionStream ? /^[a-f0-9]{64}\.flac$/ : /^[a-f0-9]{64}\.wav$/;
      const prefix = `${endpoint}/${sessionStream ? 'session' : Number(eq)}-`;
      if (status !== 200 || !('trackId' in src) || src.trackId !== id || src.eq !== eq || src.preview !== false || src.sampleRate !== 48000
        || !Number.isSafeInteger(src.frames) || src.frames <= 0 || !Number.isFinite(src.durationMs)
        || src.durationMs !== src.frames * 1000 / src.sampleRate
        || (src.audience !== undefined && src.audience !== 'public' && src.audience !== 'playback-authorized')
        || (sessionStream ? !eq || src.audience !== 'playback-authorized' : src.renderVersion !== 'mining-b-48k-v1') || typeof src.url !== 'string'
        || !src.url.startsWith(prefix) || !filename.test(src.url.slice(prefix.length))) {
        throw new Error('本曲的 Mining 音频信息不完整。');
      }
      return src;
    }
    throw new DOMException('Aborted', 'AbortError');
  } catch (e) {
    if (controller.signal.aborted && !signal.aborted) throw new ApiError('获取 Mining 音频超时，可以重试。', 0, 0);
    throw e;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}

// ---- 榜单封面替换 ----
// 官方榜单本质上也是歌单，从搜索或直接链接进入时也要认得出来，
// 所以第一次需要时拉一次榜单列表记下 id。

let toplistIndex: Promise<Map<string, string>> | null = null;

function knownToplists(): Promise<Map<string, string>> {
  toplistIndex ??= request<ToplistItem[]>(p.toplists)
    .then((list) => new Map(list.map((t) => [t.id, t.name])))
    .catch(() => {
      toplistIndex = null;
      return new Map<string, string>();
    });
  return toplistIndex;
}

const cover = (id: string, name: string) => toplistCover(id, name).url;

async function withToplistCover<T extends { id: string; name: string; coverUrl?: string }>(item: T): Promise<T> {
  if (!covers.replaceToplist) return item;
  const name = (await knownToplists()).get(item.id);
  return name ? { ...item, coverUrl: cover(item.id, name) } : item;
}

export const music = {
  async discoverHome() {
    const d = await request<DiscoverData>(p.discoverHome);
    if (!covers.replaceToplist) return d;
    return {
      ...d,
      blocks: d.blocks.map((b) => ({
        ...b,
        items: b.items.map((it) =>
          it.type === 'toplist' && it.targetId ? { ...it, coverUrl: cover(it.targetId, it.title) } : it,
        ),
      })),
    };
  },
  searchAssist: (q = '', signal?: AbortSignal) => request<SearchAssist>(p.searchAssist, { query: { q }, signal }),

  // BFF 的分页从 1 开始
  searchTracks: (q: string, page = 1, signal?: AbortSignal) =>
    request<PagedResult<Track>>(p.searchTracks, { query: { q, page, pageSize: api.pageSize }, signal }),
  searchArtists: (q: string, page = 1, pageSize: number = api.pageSize, signal?: AbortSignal) =>
    request<PagedResult<ArtistSearchItem>>(p.searchArtists, { query: { q, page, pageSize }, signal }),
  async searchPlaylists(q: string, page = 1, pageSize: number = api.pageSize, signal?: AbortSignal) {
    const r = await request<PagedResult<Playlist>>(p.searchPlaylists, { query: { q, page, pageSize }, signal });
    signal?.throwIfAborted();
    return { ...r, items: await Promise.all(r.items.map(withToplistCover)) };
  },

  track: (id: string) => request<Track>(path(p.track, { id })),
  miningSource,
  playUrl: (id: string, level: PlayQualityLevel, token?: string | null, signal?: AbortSignal, unblockMode: PlayUnblockMode = 'auto', offline?: 'v1') =>
    authed<PlaySource>(path(p.playUrl, { id }), { query: { level, unblockMode, offline }, token, signal }),
  lyric: (id: string, signal?: AbortSignal, enrich = false) => request<TrackLyric>(path(p.lyric, { id }), { query: enrich ? { timing: 'words' } : undefined, signal }),
  similar: (id: string, signal?: AbortSignal) => request<SimilarTracks>(path(p.similar, { id }), { signal }),
  qualityOptions: (id: string, token?: string | null) =>
    authed<TrackQualityAvailability>(path(p.qualityOptions, { id }), { token }),
  insight: (id: string, signal?: AbortSignal) => request<SongInsight>(path(p.insight, { id }), { signal }),
  downloadUrl: (id: string, level: PlayQualityLevel, offline?: 'v1') =>
    request<DownloadSource>(path(p.downloadUrl, { id }), { query: { level, offline } }),
  sati: (tag?: string) => request<SceneData>(p.sceneSati, { query: { tag } }),
  sport: (bpm: number) => request<SceneData>(p.sceneSport, { query: { bpm } }),

  async playlist(id: string) {
    return withToplistCover(await request<Playlist>(path(p.playlist, { id })));
  },
  resolvePlaylist: (input: string) => request<PlaylistResolveResult>(p.playlistResolve, { query: { input } }),
  async toplists() {
    const list = await request<ToplistItem[]>(p.toplists);
    toplistIndex = Promise.resolve(new Map(list.map((t) => [t.id, t.name])));
    if (!covers.replaceToplist) return list;
    return list.map((t) => ({ ...t, coverUrl: cover(t.id, t.name) }));
  },
  async toplist(id: string) {
    const pl = await request<Playlist>(path(p.toplist, { id }));
    return covers.replaceToplist ? { ...pl, coverUrl: cover(id, pl.name) } : pl;
  },
  album: (id: string) => request<AlbumDetail>(path(p.album, { id })),
  artist: (id: string, signal?: AbortSignal) => request<ArtistDetail>(path(p.artist, { id }), { signal }),
};
