import { sourceWords } from '../../lib/lyrics';
import { canUseWordTiming } from '../lib/lrc';
import { createAudio } from './createAudio';
import { CurrentTrackBuffer } from './currentTrackBuffer';
import { createPlaybackTrace } from './playbackTrace';
import { ApiError, coverOf, music, type Track, type TrackLyric } from '../api';
import { api, legacyHarmonyTransport, miningAvailable, mobilePlayback } from '../config/site';
import { authStore, pushRecent } from '../lib/account';
import type { OfflineAudioSource, PlayQualityLevel, PlaySource, PlayUnblockMode } from '../api/types';
import {
  recordAudibleCache, findRenderedCopy, findOfflineAudio, hasOfflineAudio, offlineEntryTrack,
  removeOfflineAudio, supportsOfflineAudio, type OfflineEntry, type OfflinePlayback,
} from '../lib/offlineAudio';
import { getSettings, updateSettings, type SoundMode } from '../lib/settings';
import { readJSON, writeJSON } from '../lib/storage';
import { createStore } from '../lib/store';
import { detectVisitor } from '../lib/clientDownloads';
import { isIOS } from '../lib/device';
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
  /** 上一次听得见的音量：拖到 0 之后点静音键，回到这里 */
  lastVolume: number;
  mode: PlayMode;
  lyric: TrackLyric | null;
  /** 当前是试听片段 */
  preview: boolean;
  mining: MiningStatus;
  miningDetail: string | null;
  /** EQ variant actually loaded in the decoder. null for ordinary audio. */
  activeMiningEq: boolean | null;
  /** 后端报告的音质（可低于偏好）；未取到地址或缺少字段时为 null。 */
  level: PlayQualityLevel | null;
  /** 本次请求的策略与实际命中的链路分开提供给展示层。 */
  unblockMode: PlayUnblockMode;
  resolvedVia: PlaySource['resolvedVia'] | null;
  catalogFileMatch: boolean;
  access: PlaySource['access'] | null;
  /** 展示层可据此提供“放的歌不对？”入口；播放器不自动弹提示。 */
  canSwitchToStableSource: boolean;
}

const SAVE_KEY = 'cph.player.v2';
const saved = readJSON<Partial<PlayerState>>(SAVE_KEY, {});
// 旧版默认 80%，上次手动音量初值为 50%。手动确认 80% 会同时写入两个 80%。
// 仅迁移可识别的默认组合，缺少历史值的旧存档、静音与自定义音量保持原样。
const useSystemVolume = mobilePlayback && !saved.muted && (saved.volume == null ||
  (saved.volume === 0.8 && saved.lastVolume === 0.5));
const cursorKey = 'cph.player.cursor.v1';
const savedCursor = readJSON<{ id?: string; ms?: number }>(cursorKey, {});
const restoredTrack = saved.queue?.[saved.index ?? -1];
const restoredPosition = restoredTrack && savedCursor?.id === restoredTrack.id && Number.isFinite(savedCursor.ms)
  ? Math.max(0, Math.min(savedCursor.ms!, restoredTrack.durationMs)) : 0;

// 旧版在空唱机上点「下一首播放」会存下「有歌、但没有当前曲」的队列，打开后放不了：指到第一首
if (saved.queue?.length && !restoredTrack) saved.index = 0;

export const playerStore = createStore<PlayerState>({
  queue: saved.queue ?? [],
  index: saved.index ?? -1,
  playing: false,
  loading: false,
  position: restoredPosition,
  duration: saved.queue?.[saved.index ?? -1]?.durationMs ?? 0,
  volume: useSystemVolume ? 1 : saved.volume ?? 0.8,
  muted: saved.muted ?? false,
  lastVolume: useSystemVolume ? 1 : saved.lastVolume || saved.volume || 0.5,
  mode: saved.mode ?? 'order',
  lyric: null,
  preview: false,
  mining: 'idle', miningDetail: null,
  activeMiningEq: null,
  level: null,
  unblockMode: 'auto',
  resolvedVia: null, catalogFileMatch: false,
  access: null,
  canSwitchToStableSource: false,
});

// All online qualities use the same media decoder and system transport.
const audio = Object.assign(createAudio(), { miningTransportOwner: true });

audio.preload = 'auto';
// iOS Safari 的 volume 是只读的（永远读回 1），那里没法渐变，播放暂停照旧立刻生效
audio.volume = 0.5;
const client = detectVisitor().inClient;
const androidClient = client === 'android';
const canFade = audio.volume === 0.5;

// ---- 淡入淡出 ----
// 只动 audio.volume：播放地址在第三方 CDN 上、不保证带 CORS，接 Web Audio 增益节点会被浏览器静音
const FADE_IN_MS = 480;
const FADE_OUT_MS = 280;
/** 渐变增益，乘在用户音量上 */
let gain = 1;
let fadeId = 0;
/** 正在淡出、淡完就暂停：声音还在，但已经算暂停了 */
let pausing = false;
const applyVolume = () => { audio.volume = playerStore.get().volume * gain; };
applyVolume();
audio.muted = playerStore.get().muted;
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
  const span = ms * Math.sqrt(Math.abs(to - from));
  return new Promise((resolve) => {
    let done = false;
    const finish = (completed: boolean) => {
      done = true;
      document.removeEventListener('visibilitychange', onVisibility);
      resolve(completed);
    };
    const onVisibility = () => { if (document.hidden) tick(); };
    const tick = () => {
      if (done) return;
      if (id !== fadeId) return finish(false);
      const t = document.hidden ? 1 : Math.min(1, (performance.now() - start) / span);
      // Mirror the same smooth amplitude envelope in both directions. Zero
      // slope at both ends avoids a step at full level or a click at pause.
      const u = to > from ? t : 1 - t;
      const level = u * u * u * (10 + u * (6 * u - 15));
      gain = t === 1 ? to : Math.min(from, to) + Math.abs(to - from) * level;
      applyVolume();
      if (t < 1) setTimeout(tick, 16);
      else finish(true);
    };
    document.addEventListener('visibilitychange', onVisibility);
    tick();
  });
}

/** 淡出后暂停；淡出途中又按了播放就作罢 */
function softPause() {
  if (!audible()) return;
  if (pendingLoad) return; // The outgoing decoder already has a fade and a source-change barrier.
  if (!canFade || document.hidden) return audio.pause();
  pausing = true;
  set({ playing: false });
  void fadeTo(0, FADE_OUT_MS).then((done) => {
    if (!done) return;
    pausing = false;
    audio.pause();
  });
}

function softPlay(): Promise<void> {
  if (!canFade || document.hidden) {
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
  publicMining?: boolean;
  cloudSource?: Awaited<ReturnType<typeof music.miningSource>>;
  warmedNext?: boolean;
  quality?: PlayQualityLevel;
  awaitingVolume?: boolean;
  cursor?: number;
  seeking?: boolean;
  outputRecorded?: 'original' | 'processed';
  local?: OfflinePlayback;
  cache?: { source: OfflineAudioSource; quality: PlayQualityLevel; mode: PlayUnblockMode };
} | null = null;
// User seeks during resolution take precedence over the starting cursor, including zero.
let pendingLoad: { id: string; position: number; mining: boolean; remote: boolean; seekController?: AbortController } | null = null;
let loadToken = 0;
/** 本次加载是否已经因为地址失效重取过一次 */
let renewedOnce = false;
let recentPushed = false;
/** 听过的歌（曲目 id），随机播放时「上一首」按它往回走。存 id 不存位置：队列增删之后位置会错开 */
const history: string[] = [];
let canAutoAdvance = () => true;
let intendedPlaying = false;
let retryNotBefore = 0;
let repairedClock = false;
let loadController: AbortController | undefined;
let lastLimitToast = 0;
let remoteTarget: { positionMs: number; playing: boolean; receivedAt: number } | null = null;
export const isPlaybackIntended = () => pendingLoad || get().loading ? intendedPlaying : audible();
export function setAutoAdvanceGuard(guard: () => boolean) { canAutoAdvance = guard; }

const set = playerStore.set;
const get = playerStore.get;
const trace = createPlaybackTrace(() => audio, () => {
  const s = get();
  return { queueIndex: s.index, load: loadToken, uiMs: Math.round(s.position),
    source: loaded?.local ? 'local' : s.resolvedVia ?? null, quality: s.level, processing: s.mining };
});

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
  if (!pendingLoad && loaded?.publicMining) return;
  if (!pendingLoad && !loaded) return;
  const resumeAt = audioTime();
  const autoplay = pendingLoad ? intendedPlaying : isPlaybackIntended();
  const remote = !!remoteTarget;
  unload(true);
  set({ position: resumeAt });
  if (autoplay && navigator.onLine) void resolveAndPlay(get().index, { resumeAt, autoplay, remote, bypassOffline: true });
});

export const currentTrack = (s: PlayerState = get()) => s.queue[s.index] ?? null;
if (androidClient) Object.assign(window, { miningAllowsLyricWords(id: string) {
  const state = get();
  const track = currentTrack(state);
  return track?.id === id && canUseWordTiming(state, track.durationMs);
} });

/** 高精度播放位置（毫秒），给进度条、歌词逐帧读取 */
function mediaCursor() {
  const sampled = audio.currentTime * 1000;
  const previous = loaded?.cursor ?? 0;
  // A decoder can clear its timeline before dispatching error or loadedmetadata.
  if (!Number.isFinite(sampled) || loaded?.seeking || audio.seeking) return previous;
  const cold = loaded?.cloudSource?.renderVersion === 'mining-session-flac-v1';
  return (cold || sampled < 350) && sampled + 1500 < previous ? previous : sampled;
}
export const audioTime = () => pendingLoad?.position ?? (loaded ? mediaCursor() : get().position);
export const audioDuration = () => loaded?.cloudSource?.durationMs ?? (loaded && Number.isFinite(audio.duration) ? audio.duration * 1000 : get().duration);
export const isAudioPlaying = audible;
/** 当前播放地址，供音质菜单判断是否已切到播放源。 */
export const audioSource = () => loaded ? audio.currentSrc || audio.src || null : null;

// ---- 持久化 ----
let lastSaved = get();
playerStore.subscribe(() => {
  const { queue, index, volume, muted, lastVolume, mode } = get();
  if (queue === lastSaved.queue && index === lastSaved.index && volume === lastSaved.volume && muted === lastSaved.muted &&
    lastVolume === lastSaved.lastVolume && mode === lastSaved.mode) return;
  lastSaved = get();
  writeJSON(SAVE_KEY, { queue, index, volume, muted, lastVolume, mode });
});

let persistedAt = 0;
function saveCursor(force = false) {
  const track = currentTrack();
  if (!track || (pendingLoad?.id ?? loaded?.id) !== track.id || remoteTarget) return;
  if (!force && Date.now() - persistedAt < 5000) return;
  persistedAt = Date.now();
  writeJSON(cursorKey, { id: track.id, ms: audioTime() });
}
window.addEventListener('pagehide', () => saveCursor(true));
document.addEventListener('visibilitychange', () => { if (document.hidden) saveCursor(true); });

function miningSelected() {
  const settings = getSettings();
  return process.env.NEXT_PUBLIC_HARMONY_DEVICE_LIBRARY !== '1'
    && settings.sound === 'mining' && settings.quality === 'hires';
}

const sessionFlac = /^\/api\/music\/track\/\d+\/mining\/session-[0-9a-f]{64}\.flac$/;
let listeningCopy: CurrentTrackBuffer | undefined;
let copyExpiry: ReturnType<typeof setTimeout> | undefined;
function copyToOpen() {
  const url = listeningCopy?.readyUrl;
  return url && audio.getAttribute('src') !== url ? loaded?.cloudSource : undefined;
}
function discardCopy() {
  clearTimeout(copyExpiry);
  listeningCopy?.dispose();
  listeningCopy = undefined;
}

function prepareCopy(source: CloudPlayback) {
  if (listeningCopy && listeningCopy.path !== source.url) discardCopy();
  if (!source.transientBuffer || !sessionFlac.test(source.url) || listeningCopy || legacyHarmonyTransport()) return;
  const until = authStore.get().playbackAuthorization?.expiresAt;
  const deadline = Math.min(source.playbackUntil ?? Infinity, until ? Date.parse(until) : Infinity);
  if (!(deadline > Date.now())) return;
  listeningCopy = new CurrentTrackBuffer(source.url, source.frames, deadline);
  const expire = () => {
    const left = deadline - Date.now();
    if (left > 0) {
      copyExpiry = setTimeout(expire, Math.min(2147483647, left));
      return;
    }
    if (loaded?.cloudSource?.url === source.url || pendingLoad?.id === source.trackId) unload(true);
    else discardCopy();
  };
  if (Number.isFinite(deadline)) expire();
}
/** Only the currently loaded cloud rendition owns a measurement timeline. */
export function miningGainUrl() {
  const url = loaded?.cloudSource?.url.replace(/\.wav$/, '.flac');
  return url && !outgoing() && get().activeMiningEq === true && sessionFlac.test(url)
    ? url.replace(/\.flac$/, '.gains') : null;
}

// The progressive response has no final byte count. A native decoder can play
// it immediately, but may clamp seeks to zero until it opens a finite resource.
function seekableUrl(source: { url: string; growing?: boolean }) {
  return source.growing ? source.url.replace(/\.flac$/, '.wav') : source.url + '?indexed=1';
}

async function waitForRenderedPosition(url: string, ms: number, duration: number, signal: AbortSignal) {
  const frame = Math.max(1, Math.round(Math.min(duration, ms + 1000) * 48));
  let previous = -1;
  let progressedAt = performance.now();
  while (true) {
    const request = new AbortController();
    const cancel = () => request.abort();
    signal.throwIfAborted();
    signal.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(cancel, 15000);
    let response: Response;
    try {
      response = await fetch(url + (ms === 0 ? '?buffer=1' : '?seekFrame=' + frame), {
        method: 'HEAD', credentials: 'same-origin', cache: 'no-store', signal: request.signal,
      });
    } catch (error) {
      if (!signal.aborted && request.signal.aborted) throw Error('读取 Mining 渲染进度超时。');
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
    }
    if (response.status === 204) return;
    const frames = response.headers.get('X-Mining-Rendered-Frames');
    const rendered = Number(frames);
    if (response.status !== 202 || !frames || !Number.isSafeInteger(rendered) || rendered < 0) {
      throw Error('无法读取目标位置的 Mining 音频。');
    }
    if (rendered > previous) progressedAt = performance.now();
    if (performance.now() - progressedAt > 30000) throw Error('目标位置的 Mining 渲染已停止。');
    previous = rendered;
  }
}

function needsIndexedMedia(el: HTMLAudioElement, position: number) {
  const url = el.getAttribute('src')?.replace(/\?listen=1$/, '');
  if (!url || !sessionFlac.test(url.replace(/\.wav$/, '.flac')) || position <= 0) return false;
  // A finite WAVE advertises the whole track as seekable before the server has
  // rendered it. Only bytes buffered by this decoder are safe for a direct seek.
  const ranges = el.buffered;
  if (!ranges) return true;
  for (let i = 0; i < ranges.length; i++) {
    if (position >= ranges.start(i) && position <= ranges.end(i)) return false;
  }
  return true;
}

function releaseCloudSource() {
  const url = listeningCopy?.path ?? audio.getAttribute('src')?.split('?')[0].replace(/\.wav$/, '.flac');
  discardCopy();
  if (url && sessionFlac.test(url)) {
    void fetch(url, { method: 'DELETE', credentials: 'same-origin', keepalive: true }).catch(() => {});
  }
}
window.addEventListener('pagehide', (event) => { if (!event.persisted) releaseCloudSource(); });

// ---- <audio> 事件 ----
/** 换歌时上一首还在淡出：它的进度和播完不能算到新歌头上 */
const outgoing = () => !loaded || loaded.id !== currentTrack()?.id;
function warmNextMining(position: number) {
  const source = loaded?.cloudSource;
  if (!loaded || loaded.warmedNext || !source || position < 5000 || source.durationMs - position > 12000 ||
      position >= source.durationMs || audio.paused || audio.seeking || remoteTarget || !navigator.onLine ||
      !sessionFlac.test(source.url) || !canAutoAdvance()) return;
  const { mode, queue, index } = get();
  if (mode !== 'order' && mode !== 'loop') return;
  const next = queue[index + 1] ?? (mode === 'loop' ? queue[0] : undefined);
  if (!next || next.id === loaded.id || !/^[1-9]\d{0,19}$/.test(next.id)) return;
  loaded.warmedNext = true;
  const preference = getSettings().preferUnblock ? 'force_on' : 'auto';
  void fetch(source.url + '?next=' + next.id + '&unblockMode=' + preference, {
    method: 'POST', credentials: 'same-origin', mode: 'same-origin', redirect: 'error',
    cache: 'no-store', signal: loadController?.signal,
  }).catch(() => {});
}

function syncPosition() {
  if (outgoing() || !loaded || loaded.seeking) return;
  if (loaded.cloudSource?.renderVersion === 'mining-session-flac-v1' && !audio.paused && !audio.seeking && audio.readyState >= 2 &&
      audio.currentTime * 1000 + 1500 < (loaded.cursor ?? 0) && !repairedClock) {
    repairedClock = true;
    void resolveAndPlay(get().index, { resumeAt: loaded.cursor, autoplay: intendedPlaying,
      remote: !!remoteTarget, resumeCloud: loaded.cloudSource });
    return;
  }
  const position = mediaCursor();
  loaded.cursor = position;
  if (loaded.mining) warmNextMining(position);
  saveCursor();
  if (!(mobilePlayback && document.hidden)) set({ position });
}
export function advanceOnEnd() {
  if (outgoing()) return;
  if (!canAutoAdvance()) { set({ playing: false }); return; }
  if (get().mode === 'one') {
    repairedClock = false;
    if (loaded) loaded.cursor = 0;
    const resumeCloud = copyToOpen();
    if (resumeCloud && !remoteTarget) {
      // Starting the loop must not require another range from an expired ticket.
      void resolveAndPlay(get().index, { resumeAt: 0, resumeCloud });
    } else {
      audio.currentTime = 0;
      void softPlay().catch(() => set({ playing: false }));
    }
    emit('seek');
  } else {
    leave('ended');
    next(true);
  }
}
function recordOutput() {
  const track = currentTrack();
  if (!track || !loaded || loaded.id !== track.id || remoteTarget || audio.paused || !('MiningOffline' in window)) return;
  loaded.awaitingVolume = audio.muted || audio.volume === 0;
  if (loaded.awaitingVolume) return;
  const processed = loaded.mining;
  const version = processed ? 'processed' : 'original';
  if (loaded.outputRecorded === version) return;
  loaded.outputRecorded = version;
  void recordAudibleCache(track, loaded.local, processed ? undefined : loaded.cache, loaded.cloudSource?.url).catch(() => {});
}

// Some WebViews close a progressive FLAC after its first packets, then
// neither resume nor surface an error. Re-open the same render once as a
// finite stream at the last audible position. Never restart at zero.
let stalledPlayback: ReturnType<typeof setTimeout> | undefined;
function clearStallWatch() {
  clearTimeout(stalledPlayback);
  stalledPlayback = undefined;
}
function watchInterruptedStream() {
  const current = loaded;
  const source = current?.cloudSource;
  const at = mediaCursor();
  if (stalledPlayback !== undefined || !get().loading || !source?.growing ||
      !source.seekPreparation || !sessionFlac.test(source.url) || at <= 0 ||
      !audio.getAttribute('src')?.split('?')[0].endsWith('.flac') || audio.seeking || audio.paused) return;
  stalledPlayback = setTimeout(() => {
    stalledPlayback = undefined;
    if (loaded !== current || !intendedPlaying || !get().loading || audio.paused || audio.seeking ||
        audio.ended || (!navigator.onLine && !listeningCopy?.readyUrl)) return;
    if (Math.abs(mediaCursor() - at) > 100) return watchInterruptedStream();
    trace?.('stalled', at);
    void resolveAndPlay(get().index, { resumeAt: at, autoplay: true, remote: !!remoteTarget, resumeCloud: source });
  }, listeningCopy?.readyUrl ? 150 : at < 5000 ? 750 : 1800);
}
window.addEventListener('online', watchInterruptedStream);

function wire(el: HTMLAudioElement) {
  if (trace) {
    for (const event of ['loadstart', 'playing', 'pause', 'waiting', 'stalled', 'timeupdate',
      'seeking', 'seeked', 'ended', 'error', 'emptied', 'ratechange', 'loadedmetadata']) {
      el.addEventListener(event, () => { if (el === audio) trace(event); });
    }
  }
  const on = (type: string, fn: () => void) => el.addEventListener(type, () => {
    if (el === audio && !outgoing()) fn();
  });
  on('seeking', () => { if (loaded) loaded.seeking = true; });
  on('seeked', () => {
    if (!loaded?.seeking) return;
    loaded.seeking = false;
    // System transport controls can seek directly on Harmony's native decoder.
    if (Number.isFinite(audio.currentTime)) loaded.cursor = audio.currentTime * 1000;
    repairedClock = false;
    syncPosition();
  });
  on('timeupdate', syncPosition);
  on('durationchange', () => {
    if (loaded?.cloudSource) set({ duration: loaded.cloudSource.durationMs });
    else if (Number.isFinite(audio.duration)) set({ duration: audio.duration * 1000 });
  });
  on('play', () => { if (!androidClient) set({ playing: audible() }); });
  on('volumechange', () => { if (loaded?.awaitingVolume) recordOutput(); });
  on('pause', () => {
    if (audio.paused) {
      clearStallWatch();
      if (!audio.ended) listeningCopy?.setPaused(true, mediaCursor());
      if (loaded) loaded.awaitingVolume = false;
      saveCursor(true);
      set({ playing: false, loading: false });
    }
  });
  on('waiting', () => {
    if (loaded) loaded.awaitingVolume = false;
    if (!audio.paused) {
      set({ loading: true });
      watchInterruptedStream();
    }
  });
  on('playing', () => {
    if (audio.paused) return;
    clearStallWatch();
    listeningCopy?.setPaused(false, mediaCursor());
    set({ loading: false, playing: !pausing });
    const t = currentTrack();
    recordOutput();
    if (t && !recentPushed) {
      recentPushed = true;
      pushRecent(t);
    }
  });
  on('ended', () => {
    const source = loaded?.cloudSource;
    const position = mediaCursor();
    if (!source || position + 1500 >= source.durationMs) { advanceOnEnd(); return; }
    recoverMining(position, 'Mining 音频提前结束。');
  });
  on('error', () => {
    if (!audio.getAttribute('src')) return;
    const at = mediaCursor();
    if (loaded?.mining) {
      if (loaded.local?.kind === 'cache') void removeOfflineAudio(loaded.local.id).catch(() => {});
      recoverMining(at, 'Mining 音频解码失败。');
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
    toast('这首歌加载失败，稍后再试。', { tone: 'error' });
  });
}
wire(audio);
if (mobilePlayback) document.addEventListener('visibilitychange', () => {
  syncPosition();
  // The decoder may already be running while the callback that starts fade-in is suspended.
  if (document.hidden && loaded && intendedPlaying && !pausing && gain < 1) {
    ++fadeId;
    gain = 1;
    applyVolume();
  }
});

function expiryOf(src: { expiresAt?: string; ttlSeconds?: number }) {
  if (src.expiresAt && Number.isFinite(Date.parse(src.expiresAt))) return Date.parse(src.expiresAt);
  if (src.ttlSeconds) return Date.now() + src.ttlSeconds * 1000;
  return Infinity;
}

const expiringSoon = () => !!loaded && Date.now() > loaded.expiresAt - api.playUrlRenewLeadSeconds * 1000;
let lastQualityNotice = '';
/** 只影响当前一轮播放；不写入持久音源偏好。 */
let stableSourceTrackId: string | null = null;

type PlaybackLoad = { source: PlaySource & { durationMs?: number; audience?: string }; local?: OfflinePlayback; cache?: OfflineAudioSource };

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
    if (!source.preview && original && source.trackId === trackId && source.offline && source.access === 'free') {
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

type CloudPlayback = Awaited<ReturnType<typeof music.miningSource>> & { local?: OfflinePlayback };
async function miningPlayback(id: string, eq: boolean, signal: AbortSignal, mode: PlayUnblockMode): Promise<CloudPlayback> {
  if (!remoteTarget && 'MiningOffline' in window) {
    const copy = await findRenderedCopy(id, mode, signal).catch(() => undefined);
    signal.throwIfAborted();
    if (copy) {
      const { local, resolvedVia, catalogFileMatch } = copy;
      return { trackId: id, url: local.url, local, preview: false, eq: true, sampleRate: 48000,
        frames: local.durationMs * 48, durationMs: local.durationMs, renderVersion: 'mining-session-flac-v1',
        resolvedVia, catalogFileMatch };
    }
  }
  return music.miningSource(id, eq, signal, mode);
}

function stopMining(position: number, message: string) {
  unload(true);
  set({ position, loading: false, playing: false, mining: 'unavailable', miningDetail: message });
  toast(message, { tone: 'error' });
}

function recoverMining(position: number, message: string) {
  const source = copyToOpen();
  if (!renewedOnce && (navigator.onLine || source) && miningSelected()) {
    renewedOnce = true;
    void resolveAndPlay(get().index, { resumeAt: position, autoplay: intendedPlaying, remote: !!remoteTarget, resumeCloud: source });
  } else stopMining(position, message);
}

/** 取播放地址并装进 <audio>；resumeAt 用于续签后从原位置继续 */
async function resolveAndPlay(
  index: number,
  opts: {
    autoplay?: boolean; resumeAt?: number; startAt?: number; skipped?: number; remote?: boolean;
    resumeCloud?: CloudPlayback; bypassOffline?: boolean; forceOriginal?: boolean; offlineEntry?: OfflineEntry;
  } = {},
): Promise<void> {
  const { queue } = get();
  const track = queue[index];
  if (!track) return;
  // An explicit shelf selection plays the exact saved rendition.
  const mining = !opts.offlineEntry && !opts.forceOriginal && miningSelected();
  clearStallWatch();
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
  const leavingCloud = (loaded?.mining || pendingLoad?.mining) && (!mining || (loaded ?? pendingLoad)?.id !== track.id);
  const drainCloud = leavingCloud && !!listeningCopy && !listeningCopy.readyUrl && !audio.paused;
  if (leavingCloud && !drainCloud) releaseCloudSource();
  const previousOutput = opts.resumeCloud && opts.resumeCloud.url === loaded?.cloudSource?.url ? loaded.outputRecorded : undefined;
  const clearSource = mining || loaded?.mining || pendingLoad?.mining;
  pendingLoad = { id: track.id, position: Math.max(0, opts.resumeAt ?? opts.startAt ?? 0), mining, remote: !!opts.remote };
  loaded = null;
  const replace = () => {
    if (token !== loadToken) return;
    audio.pause();
    if (drainCloud) releaseCloudSource();
    if (clearSource && audio.getAttribute('src')) {
      audio.removeAttribute('src');
      audio.load();
    }
  };
  let silenced: Promise<void> | undefined;
  const stalled = opts.resumeCloud && get().loading && !audio.seeking && audio.readyState < 3;
  if (!stalled && !audio.paused && !audio.ended && !audio.error && (audio.readyState == null || audio.readyState >= 2) && gain > 0) {
    silenced = fadeTo(0, FADE_OUT_MS).then(replace);
  } else {
    ++fadeId;
    replace();
  }
  if (fresh) {
    if (!opts.remote) writeJSON(cursorKey, { id: track.id, ms: pendingLoad.position });
    upNext.delete(track.id);
    stableSourceTrackId = null;
    lastQualityNotice = '';
    renewedOnce = false;
    repairedClock = false;
    recentPushed = false;
    set({ index, position: pendingLoad.position, duration: track.durationMs, lyric: null, preview: false, level: null,
      resolvedVia: null, catalogFileMatch: false, access: null, canSwitchToStableSource: false });
  }
  if (fresh || !navigator.mediaSession?.metadata) updateMediaSession(track);
  const unblockMode: PlayUnblockMode = stableSourceTrackId === track.id ? 'force_off'
    : getSettings().preferUnblock === true ? 'force_on' : 'auto';
  set({ loading: true, unblockMode, canSwitchToStableSource: false,
    activeMiningEq: null, miningDetail: null, mining: mining ? 'resolving' : 'idle', ...(clearSource ? { level: null, access: null, resolvedVia: null, catalogFileMatch: false, preview: false } : {}) });

  try {
    // Coalesce same-tick changes before starting either request.
    await Promise.resolve();
    // A new cloud ticket retires the old stream. Give its audible tail time
    // to finish before aborting a transfer the decoder is still reading.
    if (drainCloud) await silenced;
    if (token !== loadToken || signal.aborted) return;
    const requestedQuality = opts.offlineEntry?.quality ?? getSettings().quality;
    const allowOffline = !opts.remote && !opts.bypassOffline && stableSourceTrackId !== track.id;
    if ((fresh || !get().lyric) && navigator.onLine) {
      // Let the playback request enter the upstream queue first, but keep
      // lyrics usable while a slow recording is still being prepared.
      if (mining) setTimeout(() => {
        if (!signal.aborted && token === loadToken) loadLyric(track.id, token, signal);
      }, 250);
      else loadLyric(track.id, token, signal);
    }
    let playback: PlaybackLoad;
    if (mining && (navigator.onLine || (listeningCopy?.readyUrl && opts.resumeCloud?.url === listeningCopy.path))) {
      const cloud = opts.resumeCloud?.trackId === track.id ? opts.resumeCloud :
        await miningPlayback(track.id, true, signal, unblockMode);
      playback = { source: cloud, local: cloud.local };
    } else {
      playback = await loadPlayback(track.id, requestedQuality, unblockMode, signal, allowOffline, opts.offlineEntry);
      if (mining && playback.local?.rendition !== 'mining') throw Error('这首歌还没有可用的 Mining 离线缓存。');
    }
    const { source: src, local, cache } = playback;
    if (token !== loadToken) return;
    if (!src.url) throw new ApiError('没有可用的播放地址', 0, 0);
    if (mining && !local) prepareCopy(src as CloudPlayback);
    else discardCopy();
    await silenced;
    if (token !== loadToken || !pendingLoad) return;
    if (!mining && pendingLoad.position > 0 && audio.readyState !== undefined) {
      await waitForMedia(audio, src.url, signal, true);
      if (signal.aborted || token !== loadToken || !pendingLoad) return;
    }
    const temporary = opts.resumeCloud && listeningCopy?.path === src.url ? listeningCopy.readyUrl : undefined;
    const cold = !temporary && mining && 'growing' in src && src.growing === true && sessionFlac.test(src.url);
    const iosSession = mining && sessionFlac.test(src.url) && isIOS();
    const needsResume = pendingLoad.position > 0;
    let mediaUrl = '';
    while (pendingLoad) {
      const cursor = pendingLoad;
      const target = Math.min(cursor.position, src.durationMs ?? Infinity);
      cursor.position = target;
      const revision = new AbortController();
      cursor.seekController = revision;
      const cancelSeek = () => revision.abort();
      signal.addEventListener('abort', cancelSeek, { once: true });
      const seeking = revision.signal;
      try {
        if (mining) {
          if (cold && target > 0 && 'seekPreparation' in src && src.seekPreparation) {
            await waitForRenderedPosition(src.url, target, src.durationMs!, seeking);
          }
          const bufferDeadline = performance.now() + 7000;
          // iOS probes bytes 0-1 and needs a numeric total. The WAV view
          // already has a final length while the FLAC is still growing.
          const indexed = sessionFlac.test(src.url) && (target > 0 || (cold && (iosSession || legacyHarmonyTransport())));
          const url = temporary ?? (indexed ? seekableUrl(src) : listeningCopy?.mediaUrl ?? src.url);
          const preload = async () => {
            if (url !== mediaUrl) {
              try {
                // Safari can defer canplay until play() on a metadata-only preload.
                await waitForMedia(audio, url, seeking, iosSession || (indexed && target > 0));
                mediaUrl = url;
              } catch (error) {
                if (!iosSession || seeking.aborted || temporary) throw error;
                // Try the other finite view of this exact authorized render once.
                const alternate = url.endsWith('.wav') ? src.url + '?indexed=1' : src.url.replace(/\.flac$/, '.wav');
                await waitForMedia(audio, alternate, seeking, true);
                mediaUrl = alternate;
              }
            }
            if (!temporary && client === 'windows' && target === 0 && intendedPlaying && sessionFlac.test(src.url)) {
              await bufferWindowsMining(audio, seeking, bufferDeadline);
            }
          };
          // WebView2 may stop preloading before the upstream deficit is
          // covered. Let the cloud build the rest while the decoder primes.
          const reserve = cold && target === 0 && intendedPlaying && 'bufferPreparation' in src && src.bufferPreparation;
          await Promise.all([preload(), reserve && waitForRenderedPosition(src.url, 0, src.durationMs!, seeking)]);
        }
        if (mining || audio.readyState !== undefined && needsResume) await alignDecoder(audio, target, seeking);
      } catch (error) {
        if (!revision.signal.aborted || signal.aborted) {
          revision.abort();
          throw error;
        }
      } finally {
        signal.removeEventListener('abort', cancelSeek);
      }
      if (signal.aborted || token !== loadToken || !pendingLoad) return;
      if (cursor.position === target && !revision.signal.aborted) break;
    }
    if (!pendingLoad) return;
    const at = pendingLoad.position;
    pendingLoad = null;
    loaded = { id: track.id, cursor: at, mining: mining || local?.rendition === 'mining', cloudSource: mining && !local ? src as Awaited<ReturnType<typeof music.miningSource>> : undefined, publicMining: mining && src.audience === 'public', quality: requestedQuality, expiresAt: local ? Infinity : expiryOf(src), local,
      outputRecorded: previousOutput, cache: cache ? { quality: requestedQuality, source: cache, mode: unblockMode } : undefined };
    listeningCopy?.setPaused(!intendedPlaying, at);
    if (!mining && (!needsResume || audio.readyState === undefined)) audio.src = src.url;
    if (mining) set({ duration: local?.durationMs ?? src.durationMs!, mining: 'ready', activeMiningEq: true });
    if (local?.rendition === 'mining') set({ duration: local.durationMs, mining: 'ready', activeMiningEq: true });
    const alignRemote = () => {
      if (!remoteTarget || token !== loadToken) return;
      const target = remoteTarget;
      const elapsed = target.playing ? Math.max(0, performance.now() - target.receivedAt) : 0;
      const duration = audioDuration();
      const position = Math.min(duration || Infinity, target.positionMs + elapsed);
      if (loaded) loaded.cursor = position;
      audio.currentTime = position / 1000;
      set({ position });
      if (!target.playing) audio.pause();
    };
    if (remoteTarget) audio.addEventListener('loadedmetadata', alignRemote, { once: true });
    // 暂停状态下不会触发 timeupdate，进度条的位置要自己同步一下
    if (at || opts.resumeAt != null || opts.startAt != null || mining || opts.offlineEntry) {
      if (Math.abs(audio.currentTime * 1000 - at) > 25) audio.currentTime = at / 1000;
      set({ position: at });
    }
    const sourceLevel = src.levelInferred ? null : src.level ?? null;
    set({ preview: src.preview, level: sourceLevel, resolvedVia: src.resolvedVia ?? null,
      catalogFileMatch: src.catalogFileMatch === true && src.trackId === track.id, access: src.access ?? null });
    trace?.('source-selected', at);
    const qualityNotice = `${track.id}:${requestedQuality}:${sourceLevel ?? 'unknown'}`;
    if (fresh && src.preview) toast(src.restrictionReason && /[一-鿿]/.test(src.restrictionReason)
      ? src.restrictionReason : '这首只能试听片段。');
    else if (sourceLevel && sourceLevel !== requestedQuality && qualityNotice !== lastQualityNotice) {
      toast(`本曲实际以「${getPlayQualityLabel(sourceLevel)}」音质播放。`);
    }
    lastQualityNotice = qualityNotice;
    if (remoteTarget) alignRemote();
    const active = loaded;
    const starting = intendedPlaying ? softPlay() : Promise.resolve();
    await starting.catch(() => {
      if (token === loadToken && audio.paused) set({ playing: false });
    });
    if (token !== loadToken || active !== loaded) return;
    if (remoteTarget) alignRemote();
    set({ loading: false, canSwitchToStableSource: (!!local && navigator.onLine)
      || (src.resolvedVia === 'unblock' && src.access === 'free' && !src.preview) });
  } catch (e) {
    if (token !== loadToken) return;
    if (signal.aborted || (e as Error).name === 'AbortError') return;
    const position = pendingLoad?.position ?? get().position;
    if (mining) {
      stopMining(position, (e as Error).message || '本曲的 Mining 音频暂不可用，请重试。');
      return;
    }
    if (e instanceof ApiError && (e.code === 2002 || e.status === 429)) {
      retryNotBefore = Date.now() + Math.max(1, e.retryAfterSeconds ?? 30) * 1000;
    }
    const skipped = (opts.skipped ?? 0) + 1;
    const songUnavailable = e instanceof ApiError && [3001, 3002].includes(e.code);
    if (fresh) leave('failed', track);
    if (songUnavailable && fresh && canAutoAdvance() && !opts.remote && skipped < Math.min(queue.length, 3)) {
      trace?.('unavailable-auto-skip');
      toast(`《${track.name}》暂时放不了：${(e as Error).message}`, { tone: 'error' });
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
    .then(async lyric => {
      if (token !== loadToken) return;
      set({ lyric });
      if (process.env.NEXT_PUBLIC_HARMONY_DEVICE_LIBRARY === '1' ||
          lyric.lines.filter(line => line.timeMs > 0 && !sourceWords(line) && !/[:：]/.test(line.text)).length < 3) return;
      const enriched = await music.lyric(id, signal, true).catch(() => null);
      if (enriched && token === loadToken && enriched.lines.some((line, i) => sourceWords(line) && !sourceWords(lyric.lines[i]))) {
        set({ lyric: enriched });
        window.dispatchEvent(new CustomEvent('mining-lyric-timeline', { detail: enriched }));
      }
    })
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
    toast((e as Error).message, { tone: 'error' });
  }
}

export function addNext(track: Track) {
  const { queue } = get();
  const cur = currentTrack();
  // 唱机空着，没有「下一首」可排：直接放上去
  if (!cur) return playTrack(track);
  const q = queue.filter((t) => t.id === cur.id || t.id !== track.id);
  const at = q.findIndex((t) => t.id === cur.id) + 1;
  q.splice(at, 0, track);
  if (track.id !== cur.id) upNext.add(track.id);
  set({ queue: q, index: at - 1 });
  toast(`《${track.name}》会在下一首播放。`);
  emit('queue');
}

const remember = () => { const id = currentTrack()?.id; if (id) history.push(id); };

/** 上一首听过、现在还在队列里的那一格 */
function lastHeard(): number | undefined {
  while (history.length) {
    const id = history.pop();
    const i = get().queue.findIndex((t) => t.id === id);
    if (i >= 0) return i;
  }
}

export function jumpTo(i: number, startAt?: number) {
  if (i !== get().index) leave(i < get().index ? 'back' : 'jump');
  remember();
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
  // A finished listening copy outlives the transfer URL, not the selection
  // or grant. Resume at the decoder's actual pause point (after fade-out).
  const resumeCloud = copyToOpen();
  if (audio.paused && resumeCloud) {
    return void resolveAndPlay(s.index, { resumeAt: audioTime(), resumeCloud, remote: !!remoteTarget });
  }
  // 暂停太久地址可能过期，先续签
  if (expiringSoon() && !listeningCopy?.readyUrl) {
    const position = audioTime();
    return void resolveAndPlay(s.index, { resumeAt: position, autoplay: true, remote: !!remoteTarget });
  }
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
  trace?.(auto ? 'natural-next' : 'next');
  if (auto && mode === 'order' && index === queue.length - 1) {
    if (listeningCopy && loaded) {
      releaseCloudSource();
      loaded.expiresAt = 0;
    }
    set({ playing: false });
    emit('playback');
    writeJSON(cursorKey, {});
    notify({ type: 'end' });
    return;
  }
  if (!auto) leave('skip');
  remember();
  step = { index: nextIndex(index), dir: 1, at: performance.now() };
  void resolveAndPlay(step.index);
  emit('playback');
}

export function prev() {
  const { queue, index, mode } = get();
  if (!queue.length) return;
  if (audioTime() > 4000) {
    seek(0);
    return;
  }
  const back = mode === 'shuffle' ? lastHeard() : undefined;
  leave('back');
  step = { index: back ?? (index - 1 + queue.length) % queue.length, dir: -1, at: performance.now() };
  void resolveAndPlay(step.index);
  emit('playback');
}

export function seek(ms: number) {
  const track = currentTrack();
  if (!track || !Number.isFinite(ms)) return;
  const position = Math.min(audioDuration() || Infinity, Math.max(0, ms));
  trace?.('seek-request', position);
  if (pendingLoad?.id === track.id) {
    if (pendingLoad.position !== position) {
      pendingLoad.position = position;
      pendingLoad.seekController?.abort();
    }
  }
  else if (loaded?.id === track.id) {
    repairedClock = false;
    loaded.cursor = position;
    if (loaded.mining && needsIndexedMedia(audio, position / 1000)) {
      void resolveAndPlay(get().index, { resumeAt: position, autoplay: intendedPlaying, resumeCloud: loaded.cloudSource });
    } else audio.currentTime = position / 1000;
  }
  else {
    // The restored queue can be scrubbed before its first play.
    writeJSON(cursorKey, { id: track.id, ms: position });
  }
  if (remoteTarget) remoteTarget = null;
  set({ position });
  saveCursor(true);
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
  if (!loaded && currentTrack(s)?.id === track.id && s.mining === 'unavailable') {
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
    if (pendingLoad?.id === track.id) {
      pendingLoad.position = remoteTarget.positionMs;
      set({ index: r.index, position: pendingLoad.position });
    } else set({ index: r.index });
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
    trace?.('room-align', r.positionMs);
    if (loaded.mining && needsIndexedMedia(audio, r.positionMs / 1000)) {
      void resolveAndPlay(r.index, { resumeAt: r.positionMs, autoplay: r.playing, remote: true,
        resumeCloud: listeningCopy?.readyUrl ? loaded.cloudSource : undefined });
      return;
    }
    loaded.cursor = r.positionMs;
    audio.currentTime = r.positionMs / 1000;
    set({ position: r.positionMs });
  }
  if (r.playing && !audible()) {
    const resumeCloud = copyToOpen();
    if ((expiringSoon() && !listeningCopy?.readyUrl) || (audio.paused && resumeCloud))
      void resolveAndPlay(r.index, { resumeAt: r.positionMs, autoplay: true, remote: true, resumeCloud });
    else void softPlay().catch(() => toast('浏览器拦下了自动播放，点一下播放键跟上大家。'));
  } else if (!r.playing) softPause();
}

/** dragging：还在拖，先出声但不记进 lastVolume，不然一路拖到 0 记下的是最后那一丁点 */
export function setVolume(v: number, dragging = false) {
  const volume = Math.max(0, Math.min(1, v));
  audio.muted = false;
  set({ volume, muted: false, ...(volume > 0 && !dragging ? { lastVolume: volume } : {}) });
  applyVolume();
}

export function toggleMute() {
  const { volume, lastVolume } = get();
  // 音量拖到了 0：图标也是静音，点一下要能出声。用方向键一格格按到 0 时上一格只有 5%，至少回到听得见的 10%
  if (volume === 0) return setVolume(Math.max(0.1, lastVolume));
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
  clearStallWatch();
  releaseCloudSource();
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
  set({ playing: false, loading: false, mining: 'idle', activeMiningEq: null, level: null, resolvedVia: null, catalogFileMatch: false, access: null,
    canSwitchToStableSource: false, unblockMode: keepSourceChoice ? get().unblockMode : 'auto' });
}

export function removeAt(i: number) {
  const { queue, index } = get();
  const q = queue.filter((_, k) => k !== i);
  if (!q.length) return clearQueue();
  if (!q.some((t) => t.id === queue[i]?.id)) upNext.delete(queue[i]?.id);
  if (i === index) {
    // 暂停着删掉当前这首：下一首放上去等着，不要自己响起来
    const autoplay = isPlaybackIntended();
    unload();
    set({ queue: q, index: Math.min(i, q.length - 1), playing: false, position: 0 });
    void resolveAndPlay(Math.min(i, q.length - 1), { autoplay });
  } else {
    set({ queue: q, index: i < index ? index - 1 : index });
  }
  emit('queue');
}

/** 记下现在的队列，返回一个把它原样接回来的函数（给「清空」之后的撤销用） */
export function restoreQueue() {
  const { queue, index, position } = get();
  const autoplay = isPlaybackIntended();
  return () => {
    if (!queue.length) return;
    set({ queue });
    if (queue[index]) void resolveAndPlay(index, { startAt: position, autoplay });
    emit('queue');
  };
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

// A ready resolver response verifies the file. canplay verifies this device can decode its bytes.
function waitForMedia(el: HTMLAudioElement, url: string, signal: AbortSignal, metadataOnly = false) {
  const event = metadataOnly ? 'loadedmetadata' : 'canplay';
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      el.removeEventListener(event, ready);
      el.removeEventListener('error', failed);
      signal.removeEventListener('abort', aborted);
      if (error) reject(error); else resolve();
    };
    const ready = () => finish();
    const failed = () => finish(new Error('这台设备暂时无法播放本曲的 Mining 音频。'));
    const aborted = () => finish(new DOMException('Aborted', 'AbortError'));
    const timer = setTimeout(failed, url.endsWith('?indexed=1') ? 45_000 : 20_000);
    el.addEventListener(event, ready);
    el.addEventListener('error', failed);
    signal.addEventListener('abort', aborted, { once: true });
    const replacing = !!el.currentSrc;
    el.src = url;
    if (replacing) el.load();
    if (el.readyState >= (metadataOnly ? 1 : 3) && (!replacing || el.currentSrc === el.src)) ready();
  });
}

// A progressive FLAC can emit canplay with a fraction of a second of audio in WebView2.
function bufferWindowsMining(el: HTMLAudioElement, signal: AbortSignal, deadline: number) {
  const started = deadline - 7000;
  const enough = () => {
    const ranges = el.buffered;
    if (!ranges || !intendedPlaying || pendingLoad?.position !== 0) return true;
    // WebView2 may suspend its own preload below eight seconds until play().
    // Once idle, waiting cannot grow this buffer. Keep enough for a short dropout.
    const idle = el.networkState === HTMLMediaElement.NETWORK_IDLE;
    const duration = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : Infinity;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) > 0.05) continue;
      const buffered = ranges.end(i);
      // Start sooner only when delivery has kept up with twice real time.
      // On slow links retain the larger cushion and the original deadline.
      const fast = buffered * 1000 >= 2 * (performance.now() - started);
      const lead = idle ? 2.25 : fast ? 3.5 : 8;
      if (buffered >= Math.min(duration, lead) - 0.05) return true;
    }
    return false;
  };
  if (signal.aborted || performance.now() >= deadline || enough()) return;
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      clearInterval(checkBuffered);
      el.removeEventListener('progress', progress);
      el.removeEventListener('suspend', progress);
      el.removeEventListener('error', fail);
      signal.removeEventListener('abort', cancel);
      if (error) reject(error); else resolve();
    };
    const cancel = () => finish();
    const progress = () => { if (enough()) finish(); };
    const fail = () => finish(new Error('这台设备暂时无法播放本曲的 Mining 音频。'));
    const timer = setTimeout(finish, Math.max(0, deadline - performance.now()));
    // The decoder can extend buffered after the last network progress or suspend event.
    const checkBuffered = setInterval(progress, 100);
    el.addEventListener('progress', progress);
    el.addEventListener('suspend', progress);
    el.addEventListener('error', fail);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

// Native players may initially echo an assigned timestamp and later complete the seek at zero.
async function alignDecoder(el: HTMLAudioElement, positionMs: number, signal: AbortSignal) {
  const landed = () => !el.seeking && Math.abs(el.currentTime * 1000 - positionMs) <= 180;
  if (landed()) return;
  el.currentTime = positionMs / 1000;
  if (landed()) return;
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      el.removeEventListener('seeked', check);
      el.removeEventListener('timeupdate', check);
      signal.removeEventListener('abort', abort);
      if (error) reject(error); else resolve();
    };
    const check = () => { if (landed()) finish(); };
    const abort = () => finish(new DOMException('Aborted', 'AbortError'));
    const timer = setTimeout(() => finish(new Error('播放器未能定位到当前进度。')), 12000);
    el.addEventListener('seeked', check);
    el.addEventListener('timeupdate', check);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort(); else check();
  });
}

function reloadSelection() {
  const s = get();
  if ((!loaded && !pendingLoad && s.mining !== 'unavailable') || !currentTrack(s)) return;
  const autoplay = pendingLoad || s.loading || s.mining === 'unavailable' ? intendedPlaying : audible();
  void resolveAndPlay(s.index, { resumeAt: audioTime(), autoplay });
}

export function setSound(mode: SoundMode) {
  setQuality('hires', mode);
}

export function retrySound() {
  const s = get();
  if (s.mining === 'unavailable') {
    void resolveAndPlay(s.index, { resumeAt: s.position, autoplay: true });
  }
}

/** Switching to a different source preserves the current cursor and pause intent. */
export function setQuality(level: PlayQualityLevel, mode: SoundMode = 'original') {
  const s = get();
  if (mode === 'mining' && !miningAvailable) mode = 'original';
  const upgradeOfficial = mode === 'original' && !!loaded && !s.loading && !s.preview && s.resolvedVia === 'primary' && s.level === 'exhigh'
    && PLAY_QUALITY_LEVELS.indexOf(level) > PLAY_QUALITY_LEVELS.indexOf('exhigh');
  const previous = getSettings();
  if (previous.quality === level && previous.sound === mode && !upgradeOfficial && !(mode === 'mining' && loaded?.local)) {
    updateSettings({ quality: level, sound: mode });
    return;
  }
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
  void resolveAndPlay(s.index, { resumeAt: audioTime(), autoplay: isPlaybackIntended() });
  return true;
}
