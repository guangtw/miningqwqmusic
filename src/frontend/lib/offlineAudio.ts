import type { OfflineAudioSource, PlayQualityLevel, PlayUnblockMode, Track } from '@/src/types/music';
import { isPlayQualityLevel } from '@/src/lib/play-quality';
import { music } from '../api/music';
import { authStore } from './account';
import { artistNames } from './format';

type OfflineCommand = 'capabilities' | 'list' | 'start' | 'find' | 'remove' | 'set-cache' | 'clear-cache' | 'invalidate';
type OfflineBridge = {
  version: number;
  request(command: OfflineCommand, data?: Record<string, unknown>): Promise<unknown>;
};

export type OfflineEntry = {
  id: string;
  kind: 'download' | 'cache';
  trackId: string;
  name: string;
  artist: string;
  durationMs: number;
  quality: PlayQualityLevel;
  level: PlayQualityLevel;
  mime: string;
  bytes: number;
  writtenBytes: number;
  status: 'queued' | 'transferring' | 'ready' | 'failed';
  error?: string;
  createdAt: number;
  lastUsedAt: number;
};

// Reserved for an explicitly licensed, already-rendered asset from the server.
export type OfflineCapabilities = { version: 1; cacheEnabled: boolean; maxCacheBytes: number; processedAssetDownload: false };
export type OfflineLibrary = OfflineCapabilities & { entries: OfflineEntry[] };
export type OfflinePlayback = OfflineEntry & { url: string };

const MiB = 1024 * 1024;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const integer = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
const quality = (v: unknown): v is PlayQualityLevel => typeof v === 'string' && isPlayQualityLevel(v);

function bridge() {
  const api = typeof window !== 'undefined' && (window as Window & { MiningOffline?: OfflineBridge }).MiningOffline;
  return api && api.version === 1 && typeof api.request === 'function' ? api : undefined;
}

function capabilities(value: unknown): OfflineCapabilities {
  if (!object(value) || value.version !== 1 || typeof value.cacheEnabled !== 'boolean' ||
    !integer(value.maxCacheBytes, 64 * MiB, 1024 * MiB)) throw new Error('unsupported_client');
  return { version: 1, cacheEnabled: value.cacheEnabled, maxCacheBytes: value.maxCacheBytes, processedAssetDownload: false };
}

let confirmed: OfflineBridge | undefined;
let probing: { api: OfflineBridge; result: Promise<OfflineCapabilities> } | undefined;

export function hasOfflineAudio() { return !!confirmed && confirmed === bridge(); }

export async function offlineCapabilities(): Promise<OfflineCapabilities> {
  const api = bridge();
  if (!api) { confirmed = undefined; throw new Error('unsupported_client'); }
  if (probing?.api === api) return probing.result;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const result = Promise.race([
    Promise.resolve().then(() => api.request('capabilities')),
    new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('timeout')), 3000); }),
  ]).then(value => {
    if (api !== bridge()) throw new Error('unsupported_client');
    const caps = capabilities(value);
    confirmed = api;
    return caps;
  }).catch(error => {
    if (confirmed === api) confirmed = undefined;
    throw error;
  }).finally(() => {
    clearTimeout(timeout);
    if (probing?.api === api) probing = undefined;
  });
  probing = { api, result };
  return result;
}

export async function supportsOfflineAudio(): Promise<boolean> {
  if (hasOfflineAudio()) return true;
  try { await offlineCapabilities(); return true; } catch { return false; }
}

// A pending source/lookup must never outlive the identity that requested it.
// Observe transitions even if the account switches A -> B -> A while awaiting I/O.
let generation = 0;
let identity: string | undefined;
function observeAccount() {
  const { user, status, playbackAuthorization } = authStore.get();
  const current = JSON.stringify([status, user?.id, playbackAuthorization?.enabled, playbackAuthorization?.version]);
  if (current !== identity) { identity = current; generation++; }
}
export function offlineAccountGeneration(): number {
  if (identity === undefined) authStore.subscribe(observeAccount);
  observeAccount();
  return generation;
}
function checkGeneration(started: number) {
  if (offlineAccountGeneration() !== started) throw new Error('account_changed');
}

async function request(command: OfflineCommand, data?: Record<string, unknown>): Promise<unknown> {
  const started = offlineAccountGeneration();
  const api = bridge();
  if (!api || !(await supportsOfflineAudio()) || api !== bridge()) throw new Error('unsupported_client');
  checkGeneration(started);
  const result = await api.request(command, data);
  checkGeneration(started);
  if (api !== bridge()) throw new Error('unsupported_client');
  return result;
}

function entry(v: unknown): OfflineEntry {
  if (!object(v) || typeof v.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(v.id) ||
    typeof v.trackId !== 'string' || !/^\d{1,24}$/.test(v.trackId) ||
    (v.kind !== 'download' && v.kind !== 'cache') || !quality(v.quality) || !quality(v.level) ||
    (v.status !== 'queued' && v.status !== 'transferring' && v.status !== 'ready' && v.status !== 'failed') ||
    typeof v.name !== 'string' || typeof v.artist !== 'string' || typeof v.mime !== 'string' ||
    !integer(v.durationMs, 1) || !integer(v.bytes, 1, 256 * MiB) || !integer(v.writtenBytes, 0, v.bytes) ||
    (v.status === 'ready' && v.bytes !== v.writtenBytes) || !integer(v.createdAt, 0) || !integer(v.lastUsedAt, 0)) {
    throw new Error('invalid_record');
  }
  return {
    id: v.id, kind: v.kind, trackId: v.trackId, name: v.name, artist: v.artist, durationMs: v.durationMs,
    quality: v.quality, level: v.level, mime: v.mime, bytes: v.bytes, writtenBytes: v.writtenBytes,
    status: v.status, error: typeof v.error === 'string' && /^[a-z_]{1,64}$/.test(v.error) ? v.error : undefined,
    createdAt: v.createdAt, lastUsedAt: v.lastUsedAt,
  };
}

export async function listOfflineAudio(): Promise<OfflineLibrary> {
  const raw = await request('list');
  const caps = capabilities(raw);
  if (!object(raw) || !Array.isArray(raw.entries)) throw new Error('invalid_record');
  return { ...caps, entries: raw.entries.map(entry) };
}

function changed() { window.dispatchEvent(new Event('mining-offline-changed')); }

export async function configureAudioCache(enabled: boolean, maxBytes: number) {
  const caps = capabilities(await request('set-cache', { enabled, maxBytes }));
  changed();
  return caps;
}
export async function clearAudioCache() { await request('clear-cache'); changed(); }
export async function removeOfflineAudio(id: string) { await request('remove', { id }); changed(); }
export async function invalidateTrackCache(trackId: string) { await request('invalidate', { trackId }); changed(); }

function localMediaUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return;
  try {
    const url = new URL(raw, window.location.href);
    if (url.origin === window.location.origin && /^https?:$/.test(url.protocol) &&
      !url.search && !url.hash && !url.username && !url.password &&
      /^\/(?:__android\/audio|__mining_offline_media|__mining_offline__\/media)\/[a-zA-Z0-9_-]{1,128}$/.test(url.pathname)) return url.href;
  } catch { /* unsupported native media URL */ }
}

export async function findOfflineAudio(trackId: string, requested: PlayQualityLevel, options: {
  md5?: string; anyQuality?: boolean; id?: string;
} = {}): Promise<OfflinePlayback | undefined> {
  if (!bridge()) return;
  const raw = await request('find', { ...options, trackId, quality: requested });
  if (!object(raw) || raw.status !== 'ready') return;
  const row = entry(raw);
  const url = localMediaUrl(raw.url);
  if (!url || row.trackId !== trackId || (options.id && options.id !== row.id) ||
    (!options.anyQuality && row.quality !== requested && row.level !== requested)) return;
  return { ...row, url };
}

function start(track: Track, requested: PlayQualityLevel, source: OfflineAudioSource, kind: OfflineEntry['kind'], unmeteredOnly: boolean, unblockMode?: PlayUnblockMode) {
  const { url, mime, bytes, level, md5, durationMs } = source;
  return request('start', {
    kind, quality: requested, source: { url, mime, bytes, level, md5, durationMs }, unmeteredOnly, ...(unblockMode ? { unblockMode } : {}),
    track: { id: track.id, name: track.name, artist: artistNames(track.artists) },
  });
}

export async function enqueueOfflineDownload(track: Track, requested: PlayQualityLevel, unmeteredOnly = true) {
  const started = offlineAccountGeneration();
  if (!(await supportsOfflineAudio())) throw new Error('unsupported_client');
  checkGeneration(started);
  const { trackId, offline } = await music.downloadUrl(track.id, requested, 'v1');
  checkGeneration(started);
  if (trackId !== track.id || !offline) throw new Error('unsupported_source');
  const row = entry(await start(track, requested, offline, 'download', unmeteredOnly));
  if (row.trackId !== track.id || row.kind !== 'download' || row.quality !== requested) throw new Error('invalid_record');
  changed();
  return row;
}

export async function cachePlayedAudio(track: Track, requested: PlayQualityLevel, source: OfflineAudioSource, unblockMode: PlayUnblockMode = 'auto') {
  const result = await start(track, requested, source, 'cache', true, unblockMode);
  if (object(result) && result.id) changed();
}

// Enqueue at the output event, before any asynchronous bridge/authorization work.
// Web Locks orders tabs sharing this origin; native stores own file publication.
const audibleWrites = new Map<string, Promise<void>>();
export async function recordAudibleCache(track: Track, local?: OfflinePlayback,
  eligible?: { source: OfflineAudioSource; quality: PlayQualityLevel; mode: PlayUnblockMode }): Promise<void> {
  if (!bridge()) return;
  const account = offlineAccountGeneration();
  const update = async () => {
    checkGeneration(account);
    if (local?.kind === 'cache') {
      const library = await listOfflineAudio();
      for (const row of library.entries) {
        if (row.kind === 'cache' && row.trackId === track.id && row.id !== local.id) {
          checkGeneration(account);
          await removeOfflineAudio(row.id);
        }
      }
      return;
    }
    await invalidateTrackCache(track.id);
    checkGeneration(account);
    if (eligible) await cachePlayedAudio(track, eligible.quality, eligible.source, eligible.mode);
  };
  if (navigator.locks) {
    await navigator.locks.request('mining-audio-cache-' + track.id, update);
    return;
  }
  const previous = audibleWrites.get(track.id) ?? Promise.resolve();
  const pending = previous.catch(() => {}).then(update).finally(() => {
    if (audibleWrites.get(track.id) === pending) audibleWrites.delete(track.id);
  });
  audibleWrites.set(track.id, pending);
  return pending;
}

export function offlineEntryTrack(row: OfflineEntry): Track {
  return { id: row.trackId, name: row.name, durationMs: row.durationMs,
    artists: row.artist ? [{ id: '', name: row.artist }] : [] };
}

export function offlineAudioError(error: unknown): string {
  const code = error instanceof Error ? error.message : String(error);
  switch (code) {
    case 'unsupported_client': return '当前客户端不支持离线音频。';
    case 'unsupported_source': return '这首歌没有可保存的完整音源。';
    case 'space_low': return '设备空间不足。';
    case 'queue_full': return '下载队列已满，稍后再试。';
    case 'integrity_failed': return '歌曲文件校验失败，请重新下载。';
    case 'transfer_failed':
    case 'interrupted': return '下载中断，请重新下载。';
    case 'file_missing': return '本地文件已不存在。';
    case 'storage_unavailable': return '暂时无法写入本地存储。';
    case 'timeout': return '本地音频服务暂未响应。';
    case 'account_changed': return '账号状态已更改，请重试。';
    case 'invalid_record': return '无法读取本地音频记录。';
    default: return /[\u3400-\u9fff]/.test(code) ? code : '离线音频操作失败，请重试。';
  }
}
