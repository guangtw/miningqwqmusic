import { createAudio } from './createAudio';
import { ApiError, coverOf, music, type Track, type TrackLyric } from '../api';
import { api } from '../config/site';
import { authStore, pushRecent } from '../lib/account';
import type { OfflineAudioSource, PlayQualityLevel, PlaySource, PlayUnblockMode } from '../api/types';
import {
  cachePlayedAudio, findOfflineAudio, hasOfflineAudio, invalidateTrackCache, offlineEntryTrack,
  removeOfflineAudio, supportsOfflineAudio, type OfflineEntry, type OfflinePlayback,
} from '../lib/offlineAudio';
import { getSettings, updateSettings, type SoundMode } from '../lib/settings';
import { readJSON, writeJSON } from '../lib/storage';
import { createStore } from '../lib/store';
import { detectVisitor } from '../lib/clientDownloads';
import { toast } from '../lib/toast';
import { getPlayQualityLabel, PLAY_QUALITY_LEVELS } from '@/src/lib/play-quality';
import type { MiningStatus } from '../lib/soundStatus';

export type PlayMode = 'order' | 'loop' | 'one' | 'shuffle';

export interface PlayerState {
  queue: Track[];
  index: number;
  playing: boolean;
  loading: boolean;
  /** 毫秒；低频更新（timeupdate），需要丝滑进度的地方用 audioTime() */
  position: number;
  duration: number;
  volume: number;
  muted: boolean;
  mode: PlayMode;
  lyric: TrackLyric | null;
  /** 当前是试听片段 */
  preview: boolean;
  mining: MiningStatus;
  /** 后端报告的音质（可低于偏好）；未取到地址或缺少字段时为 null。 */
  level: PlayQualityLevel | null;
  /** 本次请求的策略与实际命中的链路分开提供给展示层。 */
  unblockMode: PlayUnblockMode;
  resolvedVia: PlaySource['resolvedVia'] | null;
  access: PlaySource['access'] | null;
  /** 展示层可据此提供“放的歌不对？”入口；播放器不自动弹提示。 */
  canSwitchToStableSource: boolean;
}

const SAVE_KEY = 'cph.player.v2';
const saved = readJSON<Partial<PlayerState>>(SAVE_KEY, {});

export const playerStore = createStore<PlayerState>({
  queue: saved.queue ?? [],
  index: saved.index ?? -1,
  playing: false,
  loading: false,
  position: 0,
  duration: saved.queue?.[saved.index ?? -1]?.durationMs ?? 0,
  volume: saved.volume ?? 0.8,
  muted: false,
  mode: saved.mode ?? 'order',
  lyric: null,
  preview: false,
  mining: 'idle',
  level: null,
  unblockMode: 'auto',
  resolvedVia: null,
  access: null,
  canSwitchToStableSource: false,
});

// Both ordinary streams and pre-rendered Mining files use this one decoder.
const audio = createAudio();
audio.preload = 'auto';
// iOS Safari 的 volume 是只读的（永远读回 1），那里没法渐变，播放暂停照旧立刻生效
audio.volume = 0.5;
// The APK can be backgrounded between play() and its promise settling. Start its
// decoder at the user's volume, without waiting for a WebView timer to unmute it.
const androidClient = detectVisitor().inClient === 'android';
const canFade = !androidClient && audio.volume === 0.5;

// ---- 淡入淡出 ----
// 只动 audio.volume：播放地址在第三方 CDN 上、不保证带 CORS，接 Web Audio 增益节点会被浏览器静音
const FADE_IN_MS = 450;
const FADE_OUT_MS = 260;
/** 渐变增益，乘在用户音量上 */
let gain = 1;
let fadeId = 0;
/** 正在淡出、淡完就暂停：声音还在，但已经算暂停了 */
let pausing = false;
const applyVolume = () => { audio.volume = playerStore.get().volume * gain; };
applyVolume();
const audible = () => !audio.paused && !pausing;

/** 把增益渐变到 to；中途被下一次渐变打断时得到 false */
function fadeTo(to: number, ms: number): Promise<boolean> {
  const id = ++fadeId;
  const from = gain;
  if (!canFade || document.hidden || from === to) {
    gain = to;
    applyVolume();
    return Promise.resolve(true);
  }
  const start = performance.now();
  const span = ms * Math.abs(to - from);
  return new Promise((resolve) => {
    const tick = () => {
      if (id !== fadeId) return resolve(false);
      const t = Math.min(1, (performance.now() - start) / span);
      // 振幅走平方曲线，听感上接近匀速
      gain = from + (to - from) * (to > from ? t * t : 1 - (1 - t) * (1 - t));
      applyVolume();
      if (t < 1) setTimeout(tick, 16);
      else resolve(true);
    };
    tick();
  });
}

/** 淡出后暂停；淡出途中又按了播放就作罢 */
function softPause() {
  if (!audible()) return;
  if (!canFade || loaded?.mining) return audio.pause();
  pausing = true;
  set({ playing: false });
  void fadeTo(0, FADE_OUT_MS).then((done) => {
    if (!done) return;
    pausing = false;
    audio.pause();
  });
}

/** Mining starts at the user's volume even when a background tab suspends JS timers. */
function softPlay(): Promise<void> {
  if (!canFade || loaded?.mining || document.hidden) {
    ++fadeId;
    pausing = false;
    gain = 1;
    applyVolume();
    return audio.play();
  }
  const id = ++fadeId;
  if (pausing) {
    pausing = false;
    set({ playing: true });
  } else if (audio.paused) {
    gain = 0;
    applyVolume();
  }
  // 等真正出声再淡入，缓冲的那段不白白耗掉渐变
  return audio.play().then(() => { if (id === fadeId) void fadeTo(1, FADE_IN_MS); });
}

/** 当前 <audio> 里装的是哪首、地址何时过期 */
let loaded: {
  id: string;
  expiresAt: number;
  mining: boolean;
  local?: OfflinePlayback;
  cache?: { source: OfflineAudioSource; quality: PlayQualityLevel; mode: PlayUnblockMode };
} | null = null;
// User seeks during resolution take precedence over the starting cursor, including zero.
let pendingLoad: { id: string; position: number; mining: boolean; remote: boolean } | null = null;
let loadToken = 0;
/** 本次加载是否已经因为地址失效重取过一次 */
let renewedOnce = false;
let recentPushed = false;
const history: number[] = [];
let canAutoAdvance = () => true;
let intendedPlaying = false;
let retryNotBefore = 0;
let loadController: AbortController | undefined;
let lastLimitToast = 0;
let remoteTarget: { positionMs: number; playing: boolean; receivedAt: number } | null = null;
export const isPlaybackIntended = () => get().loading ? intendedPlaying : audible();
export function setAutoAdvanceGuard(guard: () => boolean) { canAutoAdvance = guard; }

const set = playerStore.set;
const get = playerStore.get;

/**
 * 播放器上发生了一次「操作」：换歌、播放暂停、拖进度、换模式、改队列。
 * 一起听只把这些同步出去；照着房间状态摆播放器（applyRemote）、续签地址都不算操作，不会被回传。
 */
export type PlayerAction = 'queue' | 'playback' | 'seek' | 'mode';
const actionListeners = new Set<(type: PlayerAction) => void>();
export function onPlayerAction(fn: (type: PlayerAction) => void) {
  actionListeners.add(fn);
  return () => void actionListeners.delete(fn);
}
const emit = (type: PlayerAction) => actionListeners.forEach((fn) => fn(type));

/**
 * 队列层面的事，给心动模式这类「在播放器外面续队列」的会话用：
 * - leave：这首被换走了，带原因。只有 skip 是用户主动切歌；ended 是自然放完，failed 是音源失败，
 *   remote 是一起听同步，back / jump 是往回或在列表里点。续签、重连、换音质不算换歌，不会发。
 * - replace：整条队列被别人换掉了（放了一张新歌单、清空、一起听换队列）。
 * - end：顺序播放放到了队尾、没有下一首。
 */
export type LeaveReason = 'ended' | 'skip' | 'failed' | 'remote' | 'back' | 'jump';
export type QueueEvent = { type: 'leave'; track: Track; reason: LeaveReason } | { type: 'replace' } | { type: 'end' };
const queueListeners = new Set<(e: QueueEvent) => void>();
export function onQueueEvent(fn: (e: QueueEvent) => void) {
  queueListeners.add(fn);
  return () => void queueListeners.delete(fn);
}
const notify = (e: QueueEvent) => queueListeners.forEach((fn) => fn(e));
const leave = (reason: LeaveReason, track = currentTrack()) => { if (track) notify({ type: 'leave', track, reason }); };

/** 用户用「下一首播放」插进来、还没轮到的歌。换到它、或整条队列被换掉时移出 */
const upNext = new Set<string>();
export const isUpNext = (id: string) => upNext.has(id);

// A cached guest/authorized URL must not survive an account or entitlement change.
const authorizationKey = () => {
  const auth = authStore.get();
  return `${auth.user?.id ?? ''}:${auth.status === 'authenticated'}:${auth.playbackAuthorization?.enabled ?? false}:${auth.playbackAuthorization?.version ?? 0}`;
};
let lastAuthorization = authorizationKey();
authStore.subscribe(() => {
  const key = authorizationKey();
  if (key === lastAuthorization) return;
  lastAuthorization = key;
  // Public Mining assets do not depend on the login; ordinary and pending offline results do.
  if (pendingLoad?.mining || loaded?.mining || (!pendingLoad && !loaded)) return;
  const resumeAt = pendingLoad?.position ?? audio.currentTime * 1000;
  const autoplay = pendingLoad ? intendedPlaying : audible();
  const remote = !!remoteTarget;
  unload(true);
  set({ position: resumeAt });
  if (autoplay && navigator.onLine) void resolveAndPlay(get().index, { resumeAt, autoplay, remote, bypassOffline: true });
});

export const currentTrack = (s: PlayerState = get()) => s.queue[s.index] ?? null;

/** 高精度播放位置（毫秒），给进度条、歌词逐帧读取 */
export const audioTime = () => pendingLoad?.position ?? (loaded ? audio.currentTime * 1000 : get().position);
export const audioDuration = () => (loaded && Number.isFinite(audio.duration) ? audio.duration * 1000 : get().duration);
export const isAudioPlaying = audible;
/** 当前播放地址，供音质菜单判断是否已切到播放源。 */
export const audioSource = () => audio.currentSrc || audio.src || null;

// ---- 持久化 ----
let lastSaved = get();
playerStore.subscribe(() => {
  const { queue, index, volume, mode } = get();
  if (queue === lastSaved.queue && index === lastSaved.index && volume === lastSaved.volume && mode === lastSaved.mode) return;
  lastSaved = get();
  writeJSON(SAVE_KEY, { queue, index, volume, mode });
});

function miningSelected() {
  const settings = getSettings();
  return process.env.NEXT_PUBLIC_HARMONY_DEVICE_LIBRARY !== '1'
    && settings.sound === 'mining' && settings.quality === 'hires';
}

// ---- <audio> 事件 ----
/** 换歌时上一首还在淡出：它的进度和播完不能算到新歌头上 */
const outgoing = () => !loaded || loaded.id !== currentTrack()?.id;
function syncPosition() {
  if (!outgoing() && !(androidClient && document.hidden)) set({ position: audio.currentTime * 1000 });
}
export function advanceOnEnd() {
  if (outgoing()) return;
  if (!canAutoAdvance()) { set({ playing: false }); return; }
  if (get().mode === 'one') {
    audio.currentTime = 0;
    void softPlay().catch(() => set({ playing: false }));
    emit('seek');
  } else {
    leave('ended');
    next(true);
  }
}
function wire() {
  const on = (type: string, fn: () => void) => audio.addEventListener(type, () => {
    if (!outgoing()) fn();
  });
  on('timeupdate', syncPosition);
  on('durationchange', () => {
    if (Number.isFinite(audio.duration)) set({ duration: audio.duration * 1000 });
  });
  on('play', () => { if (!androidClient) set({ playing: !audio.paused }); });
  on('pause', () => { if (audio.paused) set({ playing: false, loading: false }); });
  on('waiting', () => { if (!audio.paused) set({ loading: true }); });
  on('playing', () => {
    if (audio.paused) return;
    set({ loading: false, playing: !pausing });
    const t = currentTrack();
    if (t && loaded?.id === t.id && loaded.cache && !remoteTarget) {
      const { source, quality, mode } = loaded.cache;
      loaded.cache = undefined;
      if (getSettings().sound === 'original') {
        void cachePlayedAudio(t, quality, source, mode).catch(() => undefined);
      }
    }
    if (t && !recentPushed) {
      recentPushed = true;
      pushRecent(t);
    }
  });
  on('ended', advanceOnEnd);
  on('error', () => {
    if (!audio.getAttribute('src')) return;
    const at = audio.currentTime * 1000;
    if (loaded?.mining) {
      intendedPlaying = false;
      const position = Number.isFinite(at) ? at : get().position;
      unload();
      set({ mining: 'unavailable', position, loading: false, playing: false });
      toast('这首歌的 Mining 音频加载失败，可以重试。');
      return;
    }
    const local = loaded?.local;
    if (local?.kind === 'cache') void removeOfflineAudio(local.id).catch(() => undefined);
    if (process.env.NEXT_PUBLIC_HARMONY_DEVICE_LIBRARY !== '1' && !renewedOnce && (!local || navigator.onLine)) {
      renewedOnce = true;
      void resolveAndPlay(get().index, { resumeAt: at, autoplay: intendedPlaying, bypassOffline: !!local, forceOriginal: !!local, remote: !!remoteTarget });
      return;
    }
    set({ loading: false, playing: false });
    leave('failed');
    toast('这首歌加载失败，稍后再试。');
  });
}
wire();
if (androidClient) document.addEventListener('visibilitychange', syncPosition);

function expiryOf(src: { expiresAt?: string; ttlSeconds?: number }) {
  if (src.expiresAt && Number.isFinite(Date.parse(src.expiresAt))) return Date.parse(src.expiresAt);
  if (src.ttlSeconds) return Date.now() + src.ttlSeconds * 1000;
  return Infinity;
}

const expiringSoon = () => !!loaded && Date.now() > loaded.expiresAt - api.playUrlRenewLeadSeconds * 1000;
let lastQualityNotice = '';
/** 只影响当前一轮播放；不写入持久音源偏好。 */
let stableSourceTrackId: string | null = null;

type PlaybackLoad = { source: PlaySource & { durationMs?: number }; local?: OfflinePlayback; cache?: OfflineAudioSource };

async function loadPlayback(
  trackId: string, quality: PlayQualityLevel, mode: PlayUnblockMode, signal: AbortSignal,
  allowOffline: boolean, entry?: OfflineEntry,
): Promise<PlaybackLoad> {
  // In the standalone Harmony device library, playUrl selects a user-imported file in AVPlayer.
  if (process.env.NEXT_PUBLIC_HARMONY_DEVICE_LIBRARY === '1') {
    return { source: await music.playUrl(trackId, quality, authStore.get().token, signal, mode) };
  }
  // Keep ordinary web playback on its original request path, including during shell injection.
  const supported = allowOffline && typeof window !== 'undefined' && 'MiningOffline' in window
    && (hasOfflineAudio() || await supportsOfflineAudio());
  signal.throwIfAborted();
  const lookup = (opts: Parameters<typeof findOfflineAudio>[2]) =>
    findOfflineAudio(trackId, quality, opts).catch(() => undefined);
  const saved = (local: OfflinePlayback): PlaybackLoad => ({
    source: { trackId, url: local.url, level: local.level, preview: false }, local,
  });
  if (entry || (supported && !navigator.onLine)) {
    const local = supported ? await lookup({ anyQuality: true, ...(entry ? { id: entry.id } : {}) }) : undefined;
    if (local) return saved(local);
    throw new Error('没有这首歌可用的离线文件。');
  }
  const token = authStore.get().token;
  const original = supported; // Only ordinary playback reaches this resolver.
  try {
    const source = original ? await music.playUrl(trackId, quality, token, signal, mode, 'v1')
      : await music.playUrl(trackId, quality, token, signal, mode);
    signal.throwIfAborted();
    if (supported && (source.preview || source.access === 'paid' || source.access === 'vip')) {
      void invalidateTrackCache(trackId).catch(() => undefined);
    } else if (original && source.trackId === trackId && source.offline && source.access === 'free') {
      const local = await lookup({ md5: source.offline.md5 });
      if (local) return { source: { ...source, url: local.url, level: local.level, levelInferred: undefined }, local };
      return { source, cache: source.offline };
    }
    return { source };
  } catch (error) {
    // A transport failure can recover an already verified file. Never override an HTTP/rights response.
    if (!supported || signal.aborted || !(error instanceof ApiError) || error.status !== 0) throw error;
    const local = await lookup({ anyQuality: true });
    if (local) return saved(local);
    throw error;
  }
}

/** 取播放地址并装进 <audio>；resumeAt 用于续签后从原位置继续 */
async function resolveAndPlay(
  index: number,
  opts: {
    autoplay?: boolean; resumeAt?: number; startAt?: number; skipped?: number; remote?: boolean;
    bypassOffline?: boolean; forceOriginal?: boolean; offlineEntry?: OfflineEntry;
  } = {},
): Promise<void> {
  const { queue } = get();
  const track = queue[index];
  if (!track) return;
  // An explicit pick from the offline shelf plays that saved original rendition.
  const mining = !opts.offlineEntry && !opts.forceOriginal && miningSelected();
  loadController?.abort();
  if (!mining && Date.now() < retryNotBefore && !opts.offlineEntry && !(hasOfflineAudio() && !navigator.onLine && !opts.remote && !opts.bypassOffline)) {
    unload();
    intendedPlaying = false;
    if (Date.now() - lastLimitToast > 3000) {
      lastLimitToast = Date.now();
      toast(`音乐上游限制了请求频率，请在 ${Math.ceil((retryNotBefore - Date.now()) / 1000)} 秒后重试。`);
    }
    return;
  }
  if (!opts.remote) remoteTarget = null;
  intendedPlaying = opts.autoplay !== false;
  const fresh = opts.resumeAt == null;
  const token = ++loadToken;
  loadController = new AbortController();
  const signal = loadController.signal;
  // 上一首先淡出，和取地址同时进行；淡完再换源
  pausing = false;
  if (!audio.paused) set({ playing: false });
  const clearSource = mining || loaded?.mining;
  pendingLoad = { id: track.id, position: Math.max(0, opts.resumeAt ?? opts.startAt ?? 0), mining, remote: !!opts.remote };
  loaded = null;
  let silenced: Promise<void> | undefined;
  if (clearSource) {
    // Stop the previous asset before reporting the newly selected cloud quality.
    ++fadeId;
    audio.pause();
    if (audio.getAttribute('src')) {
      audio.removeAttribute('src');
      audio.load();
    }
  } else {
    silenced = fadeTo(0, FADE_OUT_MS).then(() => { if (token === loadToken) audio.pause(); });
  }
  if (fresh) {
    upNext.delete(track.id);
    stableSourceTrackId = null;
    lastQualityNotice = '';
    renewedOnce = false;
    recentPushed = false;
    set({ index, position: 0, duration: track.durationMs, lyric: null, preview: false, level: null,
      resolvedVia: null, access: null, canSwitchToStableSource: false });
    updateMediaSession(track);
  }
  const unblockMode: PlayUnblockMode = stableSourceTrackId === track.id ? 'force_off'
    : getSettings().preferUnblock === true ? 'force_on' : 'auto';
  set({ loading: true, unblockMode, canSwitchToStableSource: false,
    mining: mining ? 'resolving' : 'idle', ...(clearSource ? { level: null, access: null, resolvedVia: null, preview: false } : {}) });

  try {
    // Coalesce same-tick changes before starting either request.
    await Promise.resolve();
    if (token !== loadToken || signal.aborted) return;
    const requestedQuality = opts.offlineEntry?.quality ?? getSettings().quality;
    const allowOffline = !opts.remote && !opts.bypassOffline && stableSourceTrackId !== track.id;
    if ((fresh || !get().lyric) && navigator.onLine) loadLyric(track.id, token, signal);
    const { source: src, local, cache }: PlaybackLoad = mining
      ? { source: await music.miningSource(track.id, getSettings().eq, signal) }
      : await loadPlayback(track.id, requestedQuality, unblockMode, signal, allowOffline, opts.offlineEntry);
    if (token !== loadToken) return;
    if (!src.url) throw new ApiError('没有可用的播放地址', 0, 0);
    await silenced;
    if (token !== loadToken || !pendingLoad) return;
    const at = pendingLoad.position;
    pendingLoad = null;
    loaded = { id: track.id, mining, expiresAt: mining || local ? Infinity : expiryOf(src), local,
      cache: cache ? { quality: requestedQuality, source: cache, mode: unblockMode } : undefined };
    audio.src = src.url;
    if (mining) set({ duration: src.durationMs!, mining: 'ready' });
    const alignRemote = () => {
      if (!remoteTarget || token !== loadToken) return;
      const target = remoteTarget;
      const elapsed = target.playing ? Math.max(0, performance.now() - target.receivedAt) : 0;
      const duration = audioDuration();
      const position = Math.min(duration || Infinity, target.positionMs + elapsed);
      audio.currentTime = position / 1000;
      set({ position });
      if (!target.playing) audio.pause();
    };
    if (remoteTarget) audio.addEventListener('loadedmetadata', alignRemote, { once: true });
    // 暂停状态下不会触发 timeupdate，进度条的位置要自己同步一下
    if (at || opts.resumeAt != null || opts.startAt != null || mining || opts.offlineEntry) {
      audio.currentTime = at / 1000;
      set({ position: at });
    }
    const sourceLevel = src.levelInferred ? null : src.level ?? null;
    set({ preview: src.preview, level: sourceLevel, resolvedVia: src.resolvedVia ?? null, access: src.access ?? null });
    const qualityNotice = `${track.id}:${requestedQuality}:${sourceLevel ?? 'unknown'}`;
    if (fresh && src.preview) toast(src.restrictionReason && /[一-鿿]/.test(src.restrictionReason)
      ? src.restrictionReason : '这首只能试听片段。');
    else if (sourceLevel && sourceLevel !== requestedQuality && qualityNotice !== lastQualityNotice) {
      toast(`本曲实际以「${getPlayQualityLabel(sourceLevel)}」音质播放。`);
    }
    lastQualityNotice = qualityNotice;
    if (remoteTarget) alignRemote();
    if (intendedPlaying) await softPlay().catch(() => {
      if (token === loadToken && audio.paused) set({ playing: false });
    });
    if (token !== loadToken) return;
    if (remoteTarget) alignRemote();
    set({ loading: false, canSwitchToStableSource: (!!local && navigator.onLine)
      || (src.resolvedVia === 'unblock' && src.access === 'free' && !src.preview) });
  } catch (e) {
    if (token !== loadToken) return;
    if (signal.aborted || (e as Error).name === 'AbortError') return;
    const position = pendingLoad?.position ?? get().position;
    if (mining) {
      unload();
      intendedPlaying = false;
      set({ mining: 'unavailable', position, loading: false, playing: false });
      toast((e as Error).message || '本曲的 Mining 音频暂不可用。');
      return;
    }
    if (e instanceof ApiError && (e.code === 2002 || e.status === 429)) {
      retryNotBefore = Date.now() + Math.max(1, e.retryAfterSeconds ?? 30) * 1000;
    }
    const skipped = (opts.skipped ?? 0) + 1;
    const songUnavailable = e instanceof ApiError && [3001, 3002].includes(e.code);
    if (fresh) leave('failed', track);
    if (songUnavailable && fresh && canAutoAdvance() && !opts.remote && skipped < Math.min(queue.length, 3)) {
      toast(`《${track.name}》暂时放不了：${(e as Error).message}`);
      await new Promise(resolve => setTimeout(resolve, 1000));
      if (token !== loadToken) return;
      if (!intendedPlaying) { pendingLoad = null; set({ loading: false, playing: false }); return; }
      const retry = resolveAndPlay(nextIndex(index), { ...opts, startAt: undefined, skipped });
      emit('playback');
      return retry;
    }
    intendedPlaying = false;
    pendingLoad = null;
    loaded = null;
    set({ loading: false, playing: false });
    toast((e as Error).message || '获取播放地址失败。');
  }
}

function loadLyric(id: string, token: number, signal?: AbortSignal) {
  music
    .lyric(id, signal)
    .then((lyric) => token === loadToken && set({ lyric }))
    .catch(() => token === loadToken && set({ lyric: { trackId: id, lines: [] } }));
}

function nextIndex(from: number): number {
  const { queue, mode } = get();
  if (mode === 'shuffle' && queue.length > 1) {
    let i = from;
    while (i === from) i = Math.floor(Math.random() * queue.length);
    return i;
  }
  return (from + 1) % queue.length;
}

// ---- 对外操作 ----

export function playList(tracks: Track[], start = 0) {
  if (!tracks.length) return toast('这里没有能播放的歌。');
  history.length = 0;
  upNext.clear();
  notify({ type: 'replace' });
  set({ queue: tracks, index: start });
  void resolveAndPlay(start);
  emit('queue');
}

export function playOfflineEntry(entry: OfflineEntry) {
  if (entry.status !== 'ready') return;
  history.length = 0;
  upNext.clear();
  notify({ type: 'replace' });
  set({ queue: [offlineEntryTrack(entry)], index: 0 });
  void resolveAndPlay(0, { offlineEntry: entry });
  emit('queue');
}

/** 播放一首歌；startAt（毫秒）给了就从那里开始，例如首页卷首语「从这句开始听」 */
export function playTrack(track: Track, startAt?: number) {
  const { queue, index } = get();
  const existing = queue.findIndex((t) => t.id === track.id);
  // 正在放的就是这首：直接跳过去，不重新取地址
  if (existing >= 0 && existing === index && loaded?.id === track.id && startAt != null) {
    seek(startAt);
    if (!isPlaybackIntended()) toggle();
    return;
  }
  if (existing >= 0) return jumpTo(existing, startAt);
  const q = [...queue];
  q.splice(index + 1, 0, track);
  set({ queue: q });
  jumpTo(index + 1, startAt);
  emit('queue');
}

/** 只知道 id 时（例如首页推荐里的单曲）先取详情再播 */
export async function playTrackById(id: string) {
  try {
    playTrack(await music.track(id));
  } catch (e) {
    toast((e as Error).message);
  }
}

export function addNext(track: Track) {
  const { queue } = get();
  const cur = currentTrack();
  const q = queue.filter((t) => t.id === cur?.id || t.id !== track.id);
  const at = cur ? q.findIndex((t) => t.id === cur.id) + 1 : 0;
  q.splice(at, 0, track);
  if (track.id !== cur?.id) upNext.add(track.id);
  set({ queue: q, index: cur ? at - 1 : get().index });
  toast(`《${track.name}》会在下一首播放。`);
  emit('queue');
}

export function jumpTo(i: number, startAt?: number) {
  if (i !== get().index) leave(i < get().index ? 'back' : 'jump');
  if (get().index >= 0) history.push(get().index);
  void resolveAndPlay(i, { startAt });
  emit('playback');
}

export function toggle() {
  const s = get();
  const track = currentTrack(s);
  if (!track) return;
  emit('playback');
  if (pendingLoad?.id === track.id) {
    intendedPlaying = !intendedPlaying;
    if (remoteTarget) remoteTarget.playing = intendedPlaying;
    if (!intendedPlaying) softPause();
    return;
  }
  if (loaded?.id !== track.id) {
    const resume = s.mining === 'unavailable' || s.position > 0 || stableSourceTrackId === track.id;
    return void resolveAndPlay(s.index, resume ? { resumeAt: s.position } : {});
  }
  if (audible()) { intendedPlaying = false; return softPause(); }
  intendedPlaying = true;
  // 暂停太久地址可能过期，先续签
  if (expiringSoon()) return void resolveAndPlay(s.index, { resumeAt: audio.currentTime * 1000, autoplay: true, remote: !!remoteTarget });
  void softPlay().catch(() => set({ playing: false }));
}

/** 上一首 / 下一首换到了哪一格、往哪个方向。唱机和播放台按方向换唱片；点列表、一起听同步算往后 */
let step = { index: -1, dir: 1 as 1 | -1, at: 0 };
export const swapDirection = (index = get().index): 1 | -1 =>
  step.index === index && performance.now() - step.at < 2000 ? step.dir : 1;

export function next(auto = false) {
  const { queue, index, mode } = get();
  if (!queue.length) return;
  if (auto && !canAutoAdvance()) return;
  if (auto && mode === 'order' && index === queue.length - 1) {
    set({ playing: false });
    emit('playback');
    notify({ type: 'end' });
    return;
  }
  if (!auto) leave('skip');
  history.push(index);
  step = { index: nextIndex(index), dir: 1, at: performance.now() };
  void resolveAndPlay(step.index);
  emit('playback');
}

export function prev() {
  const { queue, index, mode } = get();
  if (!queue.length) return;
  if (audio.currentTime > 4) {
    audio.currentTime = 0;
    emit('seek');
    return;
  }
  const back = mode === 'shuffle' ? history.pop() : undefined;
  leave('back');
  step = { index: back ?? (index - 1 + queue.length) % queue.length, dir: -1, at: performance.now() };
  void resolveAndPlay(step.index);
  emit('playback');
}

export function seek(ms: number) {
  const track = currentTrack();
  if (!track || !Number.isFinite(ms)) return;
  const position = Math.max(0, ms);
  if (pendingLoad?.id === track.id) pendingLoad.position = position;
  else if (loaded?.id === track.id) audio.currentTime = position / 1000;
  else return;
  if (remoteTarget) remoteTarget = null;
  set({ position });
  emit('seek');
}

/**
 * 一起听：照着房间里的状态摆好播放器。
 * 换了歌就按新位置重新取地址；同一首只在差得多时才挪进度，免得来回抖。
 */
export function applyRemote(r: { queue: Track[]; index: number; positionMs: number; playing: boolean; mode?: PlayMode }) {
  const s = get();
  const replacingLocal = !remoteTarget && (!!loaded?.local || (!!pendingLoad && !pendingLoad.remote && !pendingLoad.mining && 'MiningOffline' in window));
  remoteTarget = { positionMs: Math.max(0, r.positionMs), playing: r.playing, receivedAt: performance.now() };
  intendedPlaying = r.playing;
  const sameQueue = s.queue.length === r.queue.length && s.queue.every((t, i) => t.id === r.queue[i]?.id);
  if (!sameQueue) {
    history.length = 0;
    upNext.clear();
    notify({ type: 'replace' });
  }
  if (currentTrack(s) && currentTrack(s)!.id !== r.queue[r.index]?.id) leave('remote', currentTrack(s)!);
  set({ ...(sameQueue ? {} : { queue: r.queue }), ...(r.mode ? { mode: r.mode } : {}) });
  const track = r.queue[r.index];
  if (!track) {
    unload();
    set({ queue: [], index: -1, position: 0, duration: 0, playing: false, loading: false, lyric: null });
    return;
  }
  if (replacingLocal) {
    void resolveAndPlay(r.index, { startAt: r.positionMs, autoplay: r.playing, remote: true });
    return;
  }
  if (loaded) loaded.cache = undefined;
  if (currentTrack(s)?.id === track.id && s.mining === 'unavailable') {
    // Room progress reports update the desired cursor without retrying a failed asset.
    intendedPlaying = false;
    set({ index: r.index, position: Math.max(0, r.positionMs) });
    return;
  }
  const duration = loaded?.mining ? audioDuration() : track.durationMs;
  if (r.playing && loaded?.id === track.id && duration > 0 && r.positionMs >= duration && canAutoAdvance()) {
    set({ index: r.index });
    advanceOnEnd();
    return;
  }
  if (currentTrack(s)?.id === track.id && s.loading) {
    set({ index: r.index });
    if (!r.playing) softPause();
    return;
  }
  // 房间里的队列只带当前这首前后一段，传来传去序号会挪：认歌不认序号，同一首就只改序号、不重新加载
  if (loaded?.id !== track.id || currentTrack(s)?.id !== track.id) {
    void resolveAndPlay(r.index, { startAt: r.positionMs, autoplay: r.playing, remote: true });
    return;
  }
  if (s.index !== r.index) set({ index: r.index });
  if (Math.abs(audio.currentTime * 1000 - r.positionMs) > 1500) {
    audio.currentTime = r.positionMs / 1000;
    set({ position: r.positionMs });
  }
  if (r.playing && !audible()) {
    if (expiringSoon()) void resolveAndPlay(r.index, { resumeAt: r.positionMs, autoplay: true, remote: true });
    else void softPlay().catch(() => toast('浏览器拦下了自动播放，点一下播放键跟上大家。'));
  } else if (!r.playing) softPause();
}

export function setVolume(v: number) {
  audio.muted = false;
  set({ volume: Math.max(0, Math.min(1, v)), muted: false });
  applyVolume();
}

export function toggleMute() {
  audio.muted = !audio.muted;
  set({ muted: audio.muted });
}

const MODES: PlayMode[] = ['order', 'loop', 'one', 'shuffle'];
export const MODE_LABEL: Record<PlayMode, string> = {
  order: '顺序播放',
  loop: '列表循环',
  one: '单曲循环',
  shuffle: '随机播放',
};

export function cycleMode() {
  const mode = MODES[(MODES.indexOf(get().mode) + 1) % MODES.length];
  set({ mode });
  toast(MODE_LABEL[mode]);
  emit('mode');
}

function unload(keepSourceChoice = false) {
  loadToken += 1;
  pendingLoad = null;
  loadController?.abort();
  fadeId += 1;
  pausing = false;
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  loaded = null;
  if (!keepSourceChoice) {
    lastQualityNotice = '';
    stableSourceTrackId = null;
  }
  set({ playing: false, loading: false, mining: 'idle', level: null, resolvedVia: null, access: null,
    canSwitchToStableSource: false, unblockMode: keepSourceChoice ? get().unblockMode : 'auto' });
}

export function removeAt(i: number) {
  const { queue, index } = get();
  const q = queue.filter((_, k) => k !== i);
  if (i === index) {
    unload();
    set({ queue: q, index: q.length ? Math.min(i, q.length - 1) : -1, playing: false, position: 0 });
    if (q.length) void resolveAndPlay(Math.min(i, q.length - 1));
  } else {
    set({ queue: q, index: i < index ? index - 1 : index });
  }
  emit('queue');
}

export function clearQueue() {
  unload();
  history.length = 0;
  upNext.clear();
  notify({ type: 'replace' });
  set({ queue: [], index: -1, playing: false, loading: false, position: 0, duration: 0, lyric: null });
  emit('queue');
}

/**
 * 换一条队列但不打断正在出声的这首：新队列 index 处还是同一首歌时只改队列和序号，
 * 否则从那一格开始放。给心动模式开启、退出还原用；不算「换掉队列」（不发 replace）。
 */
export function replaceQueue(queue: Track[], index: number, opts: { autoplay?: boolean } = {}) {
  const same = queue[index] && queue[index].id === currentTrack()?.id;
  history.length = 0;
  if (same || !queue[index]) {
    set({ queue, index: queue[index] ? index : -1 });
  } else {
    set({ queue });
    void resolveAndPlay(index, { autoplay: opts.autoplay });
  }
  emit('queue');
}

/** 往队尾追加，不动正在放的和手动插进来的下一首 */
export function appendToQueue(tracks: Track[]) {
  if (!tracks.length) return;
  set({ queue: [...get().queue, ...tracks] });
  emit('queue');
}

/** 不弹提示地设定播放模式（心动模式进出时用） */
export function setMode(mode: PlayMode) {
  if (get().mode === mode) return;
  set({ mode });
  emit('mode');
}

// ---- 系统媒体控制 ----
function updateMediaSession(track: Track) {
  if (process.env.NEXT_PUBLIC_HARMONY_DEVICE_LIBRARY === '1' || !('mediaSession' in navigator)) return;
  const cover = coverOf(track);
  navigator.mediaSession.metadata = new MediaMetadata({
    title: track.name,
    artist: track.artists.map((a) => a.name).join(' / '),
    album: track.album?.name ?? '',
    artwork: cover ? [{ src: cover, sizes: '512x512' }] : [],
  });
}

if (process.env.NEXT_PUBLIC_HARMONY_DEVICE_LIBRARY !== '1' && 'mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', () => { if (!isPlaybackIntended()) toggle(); });
  navigator.mediaSession.setActionHandler('pause', () => {
    intendedPlaying = false;
    softPause();
    emit('playback');
  });
  navigator.mediaSession.setActionHandler('previoustrack', prev);
  navigator.mediaSession.setActionHandler('nexttrack', () => next());
  navigator.mediaSession.setActionHandler('seekto', (d) => d.seekTime != null && seek(d.seekTime * 1000));
}

// 刷新页面后恢复的那首歌也先把歌词取回来，打开唱机时不用等按下播放
{
  const restored = currentTrack();
  if (restored && navigator.onLine) loadLyric(restored.id, loadToken);
}

function reloadSelection() {
  const s = get();
  if ((!loaded && !pendingLoad && s.mining !== 'unavailable') || !currentTrack(s)) return;
  const autoplay = pendingLoad || s.loading ? intendedPlaying : audible();
  void resolveAndPlay(s.index, { resumeAt: audioTime(), autoplay });
}

export function setSound(mode: SoundMode) {
  setQuality('hires', mode);
}

export function setEq(on: boolean) {
  if (getSettings().eq === on) return;
  updateSettings({ eq: on });
  if (!loaded?.local && (!pendingLoad || pendingLoad.mining) && miningSelected()) reloadSelection();
}

export function retrySound() {
  const s = get();
  if (miningSelected() && s.mining === 'unavailable') {
    void resolveAndPlay(s.index, { resumeAt: s.position, autoplay: true });
  }
}

/** Switching to a different source preserves the current cursor and pause intent. */
export function setQuality(level: PlayQualityLevel, mode: SoundMode = 'original') {
  const s = get();
  const upgradeOfficial = mode === 'original' && !!loaded && !s.loading && !s.preview && s.resolvedVia === 'primary' && s.level === 'exhigh'
    && PLAY_QUALITY_LEVELS.indexOf(level) > PLAY_QUALITY_LEVELS.indexOf('exhigh');
  const previous = getSettings();
  if (previous.quality === level && previous.sound === mode && !upgradeOfficial && !(mode === 'mining' && loaded?.local)) return;
  updateSettings({ quality: level, sound: mode, ...(upgradeOfficial ? { preferUnblock: true } : {}) });
  if (upgradeOfficial) stableSourceTrackId = null;
  reloadSelection();
}

/** 展示层主动调用：本曲临时改走官方；切歌后仍沿用持久解灰偏好。 */
export function switchToStableSource(expectedTrackId?: string): boolean {
  const s = get();
  const track = currentTrack(s);
  if (!loaded || !track || (expectedTrackId != null && expectedTrackId !== track.id) || s.loading || !s.canSwitchToStableSource) return false;
  stableSourceTrackId = track.id;
  if (hasOfflineAudio()) void invalidateTrackCache(track.id).catch(() => undefined);
  void resolveAndPlay(s.index, { resumeAt: audio.currentTime * 1000, autoplay: s.playing });
  return true;
}
