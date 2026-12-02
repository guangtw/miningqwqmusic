import { memberBridge, type MemberCursor } from './memberBridge';
import * as sound from './sound/engine';
import { createAudio } from './createAudio';
import { createPlaybackTrace } from './playbackTrace';
import { ApiError, coverOf, music, type Track, type TrackLyric } from '../api';
import { api, catalogPlayback, miningAvailable, mobilePlayback } from '../config/site';
import { authStore, pushRecent } from '../lib/account';
import type { OfflineAudioSource, PlayQualityLevel, PlaySource, PlayUnblockMode } from '../api/types';
import {
  recordAudibleCache, findOfflineAudio, hasOfflineAudio, offlineEntryTrack,
  removeOfflineAudio, supportsOfflineAudio, type OfflineEntry, type OfflinePlayback,
} from '../lib/offlineAudio';
import { getSettings, updateSettings, type SoundMode } from '../lib/settings';
import { readJSON, writeJSON } from '../lib/storage';
import { createStore } from '../lib/store';
import { detectVisitor } from '../lib/clientDownloads';
import { toast } from '../lib/toast';
import { getPlayQualityLabel, isPlayQualityLevel, PLAY_QUALITY_LEVELS } from '@/src/lib/play-quality';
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
  miningDetail: string | null;
  /** EQ variant actually loaded in the decoder. null for ordinary audio. */
  activeMiningEq: boolean | null;
  /** EQ observed on the native output while the shell owns playback. */
  nativeEq: boolean | null;
  nativeLevel: PlayQualityLevel | null;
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
  mining: 'idle', miningDetail: null,
  activeMiningEq: null, nativeEq: null, nativeLevel: null,
  level: null,
  unblockMode: 'auto',
  resolvedVia: null, catalogFileMatch: false,
  access: null,
  canSwitchToStableSource: false,
});

// Mining and ordinary passthrough use plain decoders. Only eqAudio is ever bound to Web Audio.
let audio = Object.assign(createAudio(), { miningTransportOwner: true });
let eqAudio: HTMLAudioElement | null = null;
let eqMetadata = false;
let eqCursor: { position: number; advanced: boolean } | null = null;
let pendingEqStart: object | null = null;
let preparation: AbortController | null = null;
const eqDeniedSources = new Set<string>();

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
      // 振幅走平方曲线，听感上接近匀速
      gain = from + (to - from) * (to > from ? t * t : 1 - (1 - t) * (1 - t));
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
  pendingEqStart = null;
  if (!audible()) return;
  if (!canFade || loaded?.mining || preparation) return audio.pause();
  pausing = true;
  set({ playing: false });
  void fadeTo(0, FADE_OUT_MS).then((done) => {
    if (!done) return;
    pausing = false;
    audio.pause();
  });
}

/** Mining starts at the user's volume even when a background tab suspends JS timers. */
async function softPlay(): Promise<void> {
  if (audio !== eqAudio) return playDecoder();
  const request = {};
  const token = loadToken;
  pendingEqStart = request;
  const running = await sound.resume();
  if (pendingEqStart !== request || token !== loadToken || audio !== eqAudio) return;
  pendingEqStart = null;
  if (!running) return bypassEq('suspended');
  await playDecoder();
  if (audio === eqAudio && token === loadToken && audible()) {
    sound.markRunning();
    if (liveMiningSelected() && loaded?.liveAllowed) {
      set({ mining: 'ready', activeMiningEq: getSettings().eq, miningDetail: null });
      recordOutput();
    }
  }
}

function playDecoder(): Promise<void> {
  if (!canFade || loaded?.mining || liveMiningSelected() || document.hidden) {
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
  offlinePick?: boolean;
  liveAllowed?: boolean;
  memberAllowed?: boolean;
  prepareAfterOriginal?: boolean;
  quality?: PlayQualityLevel;
  awaitingVolume?: boolean;
  outputRecorded?: 'original' | 'processed';
  corsSuspect?: string;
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
export const isPlaybackIntended = () => pendingEqStart !== null || (get().loading ? intendedPlaying : audible());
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
  if (memberBridge()) { ++handoffRevision; void memberBridge()?.stop().catch(() => {}); }
  if (!pendingLoad && loaded?.publicMining) {
    // Entitlement changes can affect the pending variant even if today's active file is public.
    if (preparation) void prepareSelection();
    return;
  }
  if (!pendingLoad && !loaded) return;
  const resumeAt = pendingLoad?.position ?? audio.currentTime * 1000;
  const autoplay = pendingLoad ? intendedPlaying : isPlaybackIntended();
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
export const audioSource = () => loaded ? audio.currentSrc || audio.src || null : null;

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

// An explicit offline-shelf pick is an ordinary recording even with Mining saved as the online preference.
const liveMiningSelected = () => !catalogPlayback && miningSelected() && !loaded?.offlinePick;
function ordinaryEqSelected() {
  return !miningSelected() || (!!loaded?.local && get().mining === 'idle');
}

function discard(el: HTMLAudioElement) {
  el.pause();
  el.removeAttribute('src');
  el.load();
}

function plainAudio() {
  const el = Object.assign(createAudio(), { miningTransportOwner: false });
  el.preload = 'auto';
  wire(el);
  return el;
}

function activate(el: HTMLAudioElement) {
  if (el === audio) return;
  const old = audio;
  const muted = old.muted;
  old.miningTransportOwner = false;
  audio = Object.assign(el, { miningTransportOwner: true });
  if ('MiningAndroid' in window) {
    window.dispatchEvent(new CustomEvent('mining-transport-owner', { detail: el }));
  }
  pendingEqStart = null;
  ++fadeId;
  pausing = false;
  discard(old);
  el.muted = muted;
  if (old === eqAudio) sound.markBypassed();
  applyVolume();
}

const nativeBackground = () => !catalogPlayback && mobilePlayback && document.hidden;
let backgroundGeneration = 0;
const backgroundDetail = '后台正在使用原音续播。';

async function ordinaryDecoder(url: string, spatial = false): Promise<HTMLAudioElement> {
  const plain = () => audio === eqAudio ? plainAudio() : audio;
  if (nativeBackground()) return plain();
  const generation = backgroundGeneration;
  if ((!getSettings().eq && !spatial) || process.env.NEXT_PUBLIC_HARMONY_DEVICE_LIBRARY === '1') return plain();
  if (!sound.dspSupported()) { sound.markBypassed('unsupported'); return plain(); }
  if (eqDeniedSources.has(url)) { sound.markBypassed('cors'); return plain(); }
  if (!eqAudio) {
    eqAudio = plainAudio();
    eqAudio.crossOrigin = 'anonymous';
    if ('miningArkPcm' in window) eqAudio.setAttribute('data-mining-pcm', '1');
  }
  sound.setEq(getSettings().eq, spatial);
  const attached = await sound.attach(eqAudio);
  if (generation !== backgroundGeneration || nativeBackground()) {
    if (audio !== eqAudio && !preparation) sound.markBypassed();
    return plain();
  }
  if (attached && spatial && !sound.spatialAvailable()) {
    sound.markBypassed('kernel');
    return plain();
  }
  if (attached && !spatial && !getSettings().eq && audio !== eqAudio) sound.markBypassed();
  return attached && (spatial || getSettings().eq) ? eqAudio : plain();
}

// ArkWeb only forwards a seek to its new native player after media readiness.
function seekPrepared(el: HTMLMediaElement, seconds: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const target = Math.min(seconds, Number.isFinite(el.duration) ? el.duration : Infinity);
  if (Math.abs(el.currentTime - target) < .05) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      el.removeEventListener('seeked', finish);
      el.removeEventListener('error', finish);
      signal.removeEventListener('abort', finish);
      if (signal.aborted || el.error || el.seeking || Math.abs(el.currentTime - target) > .5) {
        reject(new Error('解码器未完成进度定位。'));
      } else resolve();
    };
    const timer = setTimeout(finish, 20000);
    el.addEventListener('seeked', finish);
    el.addEventListener('error', finish);
    signal.addEventListener('abort', finish, { once: true });
    try { el.currentTime = target; } catch { finish(); return; }
    if (!el.seeking && Math.abs(el.currentTime - target) < .05) finish();
  });
}

let bypassController: AbortController | undefined;
let lastUserSeek: { position: number } | undefined;
async function bypassEq(failure: sound.DspFailure | null) {
  if (audio !== eqAudio || !loaded || loaded.mining) return;
  const url = audio.getAttribute('src');
  if (!url) return;
  const previous = audio;
  const replacement = plainAudio();
  const owner = loaded;
  const start = previous.currentTime;
  const seekAtStart = lastUserSeek;
  bypassController?.abort();
  const controller = bypassController = new AbortController();
  const background = nativeBackground();
  const signal = loadController ? AbortSignal.any([controller.signal, loadController.signal]) : controller.signal;
  try {
    await waitForMedia(replacement, url, signal);
    if (previous !== audio || loaded !== owner || signal.aborted || (background && !document.hidden)) return;
    // A lock-screen seek during preparation supersedes the original handoff verse.
    let acceptedSeek: typeof lastUserSeek;
    do {
      acceptedSeek = lastUserSeek;
      const target = acceptedSeek && acceptedSeek !== seekAtStart
        ? acceptedSeek.position / 1000 : Math.max(start, previous.currentTime);
      await seekPrepared(replacement, target, signal);
    } while (acceptedSeek !== lastUserSeek);
    if (previous !== audio || loaded !== owner || signal.aborted || (background && !document.hidden)) return;
    activate(replacement);
  } catch (error) {
    if (!signal.aborted) throw error;
    return;
  } finally {
    if (bypassController === controller) bypassController = undefined;
    if (audio !== replacement) discard(replacement);
  }
  sound.markBypassed(failure);
  if (liveMiningSelected()) set({ mining: 'unavailable', activeMiningEq: null, miningDetail: background ? backgroundDetail : null });
  if (intendedPlaying) return playDecoder();
}

if (!catalogPlayback) sound.onProcessingFailure(reason => {
  if (document.hidden && handedLoad === loadToken) return;
  if (audio === eqAudio && loaded) void bypassEq(reason)?.catch(() => set({ playing: false }));
});

sound.primeOnGesture(() => process.env.NEXT_PUBLIC_HARMONY_DEVICE_LIBRARY !== '1'
  && (liveMiningSelected() || (ordinaryEqSelected() && !loaded?.mining && getSettings().eq)));

// ---- <audio> 事件 ----
/** 换歌时上一首还在淡出：它的进度和播完不能算到新歌头上 */
const outgoing = () => !loaded || loaded.id !== currentTrack()?.id;
function syncPosition() {
  if (!outgoing() && !(mobilePlayback && document.hidden)) set({ position: audio.currentTime * 1000 });
}
export function advanceOnEnd() {
  if (outgoing() || (document.hidden && handedLoad === loadToken)) return;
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
function recordOutput() {
  const track = currentTrack();
  if (!track || !loaded || loaded.id !== track.id || remoteTarget || audio.paused || !('MiningOffline' in window)) return;
  loaded.awaitingVolume = audio.muted || audio.volume === 0;
  if (loaded.awaitingVolume) return;
  const processed = loaded.mining || (audio === eqAudio && liveMiningSelected() && get().mining === 'ready');
  const version = processed ? 'processed' : 'original';
  if (loaded.outputRecorded === version) return;
  loaded.outputRecorded = version;
  // No processed-file sink yet. Revoke the old original cache once wet output takes over.
  void recordAudibleCache(track, processed ? undefined : loaded.local, processed ? undefined : loaded.cache).catch(() => {});
}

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
  on('timeupdate', () => {
    if (loaded?.prepareAfterOriginal && !el.paused && !el.seeking && el.currentTime > 0) {
      loaded.prepareAfterOriginal = false;
      if (liveMiningSelected()) void applyLiveSound();
    }
    // A stalled ordinary Web Audio element can roll its media clock backwards.
    if (el === eqAudio && !el.paused && !el.seeking && el.readyState >= 3) {
      if (!eqCursor || el.currentTime > eqCursor.position) {
        eqCursor = { position: el.currentTime, advanced: !!eqCursor };
      }
    }
    syncPosition();
  });
  on('seeking', () => { if (el === eqAudio) { eqCursor = null; sound.resetDetectors(); } });
  on('loadedmetadata', () => { if (el === eqAudio) eqMetadata = true; });
  on('durationchange', () => {
    if (Number.isFinite(audio.duration)) set({ duration: audio.duration * 1000 });
  });
  on('play', () => { if (!androidClient) set({ playing: !audio.paused }); });
  on('volumechange', () => { if (loaded?.awaitingVolume) recordOutput(); });
  on('pause', () => {
    if (audio.paused) {
      if (loaded) loaded.awaitingVolume = false;
      set({ playing: false, loading: false });
    }
  });
  on('waiting', () => {
    if (loaded) loaded.awaitingVolume = false;
    if (!audio.paused) set({ loading: true });
  });
  on('playing', () => {
    if (audio.paused) return;
    set({ loading: false, playing: !pausing });
    const t = currentTrack();
    recordOutput();
    if (t && !recentPushed) {
      recentPushed = true;
      pushRecent(t);
    }
    if (mobilePlayback && document.hidden) handoffMemberQueue();
  });
  on('ended', advanceOnEnd);
  on('error', () => {
    if (!audio.getAttribute('src')) return;
    const at = audio.currentTime * 1000;
    if (loaded?.mining) {
      const position = Number.isFinite(at) ? at : get().position;
      toast('Mining 音频加载失败，正在恢复本曲原音质。');
      void resolveAndPlay(get().index, { resumeAt: position, autoplay: intendedPlaying,
        remote: !!remoteTarget, forceOriginal: true, miningFallback: 'Mining 音频解码失败。' });
      return;
    }
    if (preparation && catalogPlayback && miningSelected()) {
      // The previous rendition itself failed. Freshly resolve the selected track;
      // its failed ordinary decoder must not be renewed as a hidden Mining fallback.
      const play = intendedPlaying;
      unload();
      void resolveAndPlay(get().index, { resumeAt: at, autoplay: play, remote: !!remoteTarget });
      return;
    }
    if (audio === eqAudio && !eqMetadata) {
      const url = audio.getAttribute('src')!;
      eqDeniedSources.clear();
      eqDeniedSources.add(url);
      if (loaded) loaded.corsSuspect = url;
      void bypassEq('cors')?.catch(() => set({ playing: false }));
      return;
    }
    if (loaded?.corsSuspect) {
      // If the direct decoder also fails, the URL itself may have expired.
      eqDeniedSources.delete(loaded.corsSuspect);
      loaded.corsSuspect = undefined;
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
let handoffRevision = 0;
let handedLoad = -1;
let attemptedHiddenLoad = -1;
let takingRevision = -1;
async function restoreMemberQueue() {
  const bridge = memberBridge();
  if (!bridge || document.hidden || !get().queue.length) return;
  // take() consumes the native cursor. A second notification must not take it twice.
  if (takingRevision === handoffRevision) return;
  const revision = ++handoffRevision;
  const token = loadToken;
  takingRevision = revision;
  let cursor: MemberCursor;
  try {
    cursor = await bridge.take();
  } finally {
    if (takingRevision === revision) takingRevision = -1;
  }
  if (revision !== handoffRevision || token !== loadToken) return;
  const wasHanded = handedLoad === token;
  handedLoad = -1;
  if (!cursor.id) {
    if (wasHanded && intendedPlaying && audio.paused) await softPlay();
  } else {
    const q = get().queue;
    if (get().mode === 'shuffle' && Array.isArray(cursor.history)) {
      history.splice(0, history.length, ...cursor.history.slice(-2048).filter(i => Number.isInteger(i) && i >= 0 && i < q.length));
    }
    const index = q[cursor.index]?.id === cursor.id ? cursor.index : q.findIndex(t => t.id === cursor.id);
    if (index < 0 || !Number.isFinite(cursor.position) || cursor.position < 0) return;
    if (wasHanded && index === get().index && loaded?.id === cursor.id && !expiringSoon() &&
        audio.readyState >= 1 && audio.getAttribute('src')) {
      if (liveMiningSelected() && cursor.route && cursor.route !== 'mining') {
        set({ mining: 'unavailable', activeMiningEq: null, miningDetail: backgroundDetail });
      }
      intendedPlaying = cursor.playing;
      // On a quick return the first native block may still be preparing
      // while the outgoing page has kept playing past its submitted position.
      const position = cursor.route === 'pending' && !audio.paused && cursor.playing
        ? Math.max(cursor.position, audio.currentTime * 1000) : cursor.position;
      audio.currentTime = position / 1000;
      set({ position, playing: false, loading: cursor.playing });
      if (cursor.playing) await softPlay();
      else audio.pause();
      if (audio !== eqAudio && (liveMiningSelected() || getSettings().eq)) await applyLiveSound();
      return;
    }
    await resolveAndPlay(index, { startAt: cursor.position, autoplay: cursor.playing, nativeResume: true });
  }
}
function handoffMemberQueue(): boolean {
  const bridge = memberBridge();
  const s = get();
  if (attemptedHiddenLoad === loadToken || !bridge || !loaded?.memberAllowed || loaded.offlinePick ||
      !audible() || !intendedPlaying || remoteTarget || !canAutoAdvance() || (s.mode === 'shuffle' && !bridge.shuffle) ||
      s.queue.length > (bridge.maxTracks ?? 200) || (getSettings().eq && !bridge.soundOptions) || (miningSelected() && !(bridge.wetCache === true && liveMiningSelected() && !loaded.mining)) || !loaded.quality) return false;
  const revision = ++handoffRevision;
  const token = loadToken;
  attemptedHiddenLoad = token;
  handedLoad = token;
  cancelPreparation();
  pendingEqStart = null;
  const position = audio.currentTime * 1000;
  const seekAtStart = lastUserSeek;
  if (bridge.soundOptions) {
    Reflect.set(window, 'miningNativeOutput', (request: number, route: string, level?: string) => {
      if (request !== revision || revision !== handoffRevision || !document.hidden) return;
      const wet = route === 'mining';
      set({ nativeEq: route === 'eq' || (wet && getSettings().eq), nativeLevel: isPlayQualityLevel(level) ? level : null,
        ...(liveMiningSelected() ? { mining: wet ? 'ready' : 'unavailable',
          activeMiningEq: wet ? getSettings().eq : null, miningDetail: wet ? null : backgroundDetail } : {}) });
    });
  }
  if (bridge.preparedHandoff) {
    // The trusted shell calls this only after its replacement AVPlayer is prepared.
    let finished = false;
    Reflect.set(window, 'miningFinishHandoff', (request: number) => {
      if (finished || request !== revision || handoffRevision !== revision || loadToken !== token || !document.hidden) return -1;
      finished = true;
      const cursor = audio.currentTime * 1000;
      audio.pause();
      if (lastUserSeek && seekAtStart !== lastUserSeek) return lastUserSeek.position;
      return Number.isFinite(cursor) ? Math.max(cursor, position) : position;
    });
  }
  const starting = bridge.start({ tracks: s.queue.map(t => ({ id: t.id, title: t.name.slice(0, 256), durationMs: Math.max(0, Math.round(t.durationMs || 0)),
    ...(bridge.trackMetadata ? { artist: t.artists.map(a => a.name).join(' / ').slice(0, 192),
      album: t.album?.name?.slice(0, 192) ?? '', cover: (coverOf(t) ?? '').replace(/^http:\/\//i, 'https://').slice(0, 1024) } : {}) })),
    ...(bridge.shuffle && s.mode === 'shuffle' ? { history: history.slice(-2048).filter(i => i >= 0 && i < s.queue.length) } : {}),
    index: s.index, position, repeat: s.mode, quality: s.level ?? loaded.quality, mode: s.unblockMode,
    ...(bridge.soundOptions ? { eq: getSettings().eq } : {}),
    volume: s.muted ? 0 : s.volume, ...(bridge.preparedHandoff || bridge.soundOptions ? { handoff: revision } : {}),
    ...(bridge.wetCache === true && liveMiningSelected() ? { mining: true } : {}) });
  // Keep the outgoing decoder audible during the native authorization and source lookup.
  // A foreground return or a user action can supersede this request before it acknowledges.
  void starting.then(() => {
    if (!bridge.preparedHandoff && token === loadToken && revision === handoffRevision && document.hidden) audio.pause();
  }).catch(() => {
    if (token !== loadToken || revision !== handoffRevision) return;
    handedLoad = -1;
    if (!intendedPlaying) return;
    if (audio.ended) { advanceOnEnd(); return; }
    if (nativeBackground() && audio === eqAudio) {
      void bypassEq('suspended')?.catch(() => set({ playing: false }));
    } else void softPlay().catch(() => set({ playing: false }));
  });
  return true;
}
window.addEventListener('mining-offline-ready', () => {
  if (mobilePlayback && document.hidden) handoffMemberQueue();
  else void restoreMemberQueue().catch(() => {});
});
wire(audio);
if (mobilePlayback) document.addEventListener('visibilitychange', () => {
  syncPosition();
  // The decoder may already be running while the callback that starts fade-in is suspended.
  if (document.hidden && loaded && intendedPlaying && !pausing && gain < 1) {
    ++fadeId;
    gain = 1;
    applyVolume();
  }
  if (!document.hidden) {
    set({ nativeEq: null, nativeLevel: null });
    attemptedHiddenLoad = -1;
    bypassController?.abort();
  }
  if (memberBridge()) {
    if (!document.hidden) {
      void restoreMemberQueue().catch(() => {});
      if (handedLoad !== loadToken && loaded && audio !== eqAudio && (liveMiningSelected() || getSettings().eq)) {
        void applyLiveSound();
      }
    } else if (handedLoad === loadToken || handoffMemberQueue()) return;
  }
  if (!nativeBackground()) return;
  ++backgroundGeneration;
  cancelPreparation();
  if (!loaded || loaded.mining) return;
  loaded.prepareAfterOriginal = false;
  const current = loaded;
  void bypassEq('suspended')?.catch(() => {
    if (loaded === current && audio.paused) set({ playing: false });
  });
  if (audio !== eqAudio && liveMiningSelected()) set({ mining: 'unavailable', activeMiningEq: null, miningDetail: backgroundDetail });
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

type PendingMining = {
  controller: AbortController;
  source: ReturnType<typeof music.miningSource>;
  deadline: number;
};

// A warm descriptor can use the native asset immediately. On a cold/slow
// lookup, start ordinary playback independently after at most 120 ms.
type StartupSource = { playback: PlaybackLoad; mining: boolean; pending?: PendingMining };
async function firstMiningSource(trackId: string, eq: boolean, signal: AbortSignal,
  ordinary: (signal: AbortSignal) => Promise<PlaybackLoad>): Promise<StartupSource> {
  const controller = new AbortController();
  const pending: PendingMining = { controller, deadline: Date.now() + 45_000,
    source: music.miningSource(trackId, eq, AbortSignal.any([controller.signal, signal])) };
  const cloud = pending.source.then(source => ({ playback: { source }, mining: true }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const warm = await Promise.race([cloud.catch(() => null),
      new Promise<null>(ok => { timer = setTimeout(() => ok(null), 120); })]);
    if (warm) return warm;
  } finally { clearTimeout(timer); }
  signal.throwIfAborted();
  const direct = new AbortController();
  const original = ordinary(AbortSignal.any([direct.signal, signal]));
  try {
    const first = await Promise.any([cloud,
      original.then(playback => ({ playback, mining: false, pending }))]);
    if (first.mining) direct.abort();
    return first;
  } catch {
    // Both lookups failed. Apply the ordinary source error/rights policy.
    return { playback: await original, mining: false };
  }
}

/** 取播放地址并装进 <audio>；resumeAt 用于续签后从原位置继续 */
async function resolveAndPlay(
  index: number,
  opts: {
    autoplay?: boolean; resumeAt?: number; startAt?: number; skipped?: number; remote?: boolean;
    miningFallback?: string; bypassOffline?: boolean; forceOriginal?: boolean; offlineEntry?: OfflineEntry; nativeResume?: boolean;
  } = {},
): Promise<void> {
  const { queue } = get();
  const track = queue[index];
  if (!track) return;
  cancelPreparation();
  // An explicit pick from the offline shelf plays that saved original rendition.
  const spatial = !opts.offlineEntry && !opts.forceOriginal && !catalogPlayback && miningSelected();
  let mining = !opts.offlineEntry && !opts.forceOriginal && catalogPlayback && miningSelected();
  const renewingQuality = spatial && opts.resumeAt != null && loaded?.id === track.id ? loaded.quality : undefined;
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
  const clearSource = mining || loaded?.mining || pendingLoad?.mining;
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
    set({ index, position: pendingLoad.position, duration: track.durationMs, lyric: null, preview: false, level: null,
      resolvedVia: null, catalogFileMatch: false, access: null, canSwitchToStableSource: false });
    updateMediaSession(track);
  }
  const unblockMode: PlayUnblockMode = stableSourceTrackId === track.id ? 'force_off'
    : getSettings().preferUnblock === true ? 'force_on' : 'auto';
  set({ loading: true, unblockMode, canSwitchToStableSource: false,
    activeMiningEq: null, nativeEq: null, nativeLevel: null, miningDetail: opts.miningFallback ?? null, mining: opts.miningFallback ? 'unavailable' : mining || spatial ? 'resolving' : 'idle', ...(clearSource ? { level: null, access: null, resolvedVia: null, catalogFileMatch: false, preview: false } : {}) });

  try {
    // Coalesce same-tick changes before starting either request.
    await Promise.resolve();
    if (token !== loadToken || signal.aborted) return;
    const requestedQuality = opts.offlineEntry?.quality ?? renewingQuality ?? getSettings().quality;
    const allowOffline = !opts.remote && !opts.bypassOffline && stableSourceTrackId !== track.id;
    if ((fresh || !get().lyric) && navigator.onLine) loadLyric(track.id, token, signal);
    let pendingMining: PendingMining | undefined;
    const ordinary = (requestSignal: AbortSignal) => loadPlayback(track.id, requestedQuality, unblockMode, requestSignal,
      !mining && allowOffline, opts.offlineEntry);
    let playback: PlaybackLoad;
    const preloadCursor = opts.nativeResume && pendingLoad.position > 0;
    if (mining) {
      mining = false; // Both lookups failing is an ordinary source failure, with no second request.
      const first = await firstMiningSource(track.id, getSettings().eq, signal,
        requestSignal => loadPlayback(track.id, requestedQuality, unblockMode, requestSignal, allowOffline));
      mining = first.mining;
      playback = first.playback;
      pendingMining = first.pending;
    } else playback = await ordinary(signal);
    const { source: src, local, cache } = playback;
    if (token !== loadToken) return;
    if (!src.url) throw new ApiError('没有可用的播放地址', 0, 0);
    await silenced;
    if (token !== loadToken || !pendingLoad) return;
    // A cold local graph must never sit between the play gesture and ordinary playback.
    const decoder = mining || spatial ? (audio === eqAudio ? plainAudio() : audio) : await ordinaryDecoder(src.url);
    if (token !== loadToken || !pendingLoad) {
      if (decoder === eqAudio && audio !== eqAudio && miningSelected()) sound.markBypassed();
      return;
    }
    activate(decoder);
    if (audio === eqAudio) { eqMetadata = false; eqCursor = null; if (fresh) sound.resetDetectors(); }
    if (mining || preloadCursor) {
      await waitForMedia(audio, src.url, signal);
      if (signal.aborted || token !== loadToken || !pendingLoad) return;
    }
    if (preloadCursor) {
      let target: number;
      do {
        target = pendingLoad.position;
        await seekPrepared(audio, target / 1000, signal);
        if (signal.aborted || token !== loadToken || !pendingLoad) return;
      } while (pendingLoad.position !== target);
    }
    const at = pendingLoad.position;
    pendingLoad = null;
    loaded = { id: track.id, mining, offlinePick: !!opts.offlineEntry || !!opts.forceOriginal, publicMining: mining && src.audience === 'public', quality: requestedQuality, expiresAt: mining || local ? Infinity : expiryOf(src), local,
      prepareAfterOriginal: spatial && !nativeBackground(),
      memberAllowed: src.trackId === track.id && src.authorizationScope === 'authorized' && src.preview === false &&
        !src.restrictionReason && !!src.access && (src.resolvedVia === 'primary' || src.resolvedVia === 'unblock'),
      liveAllowed: !local && src.trackId === track.id && src.authorizationScope === 'authorized' &&
        src.preview === false && !src.restrictionReason && !!src.access &&
        (src.resolvedVia === 'primary' || src.resolvedVia === 'unblock'),
      cache: cache ? { quality: requestedQuality, source: cache, mode: unblockMode } : undefined };
    if (spatial && nativeBackground()) set({ mining: 'unavailable', activeMiningEq: null, miningDetail: backgroundDetail });
    if (!mining && !preloadCursor) audio.src = src.url;
    if (mining) set({ duration: src.durationMs!, mining: 'ready', activeMiningEq: getSettings().eq });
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
      if (!preloadCursor) audio.currentTime = at / 1000;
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
    if (pendingMining) void prepareSelection(pendingMining);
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
      toast((e as Error).message || 'Mining 暂不可用，正在恢复本曲原音质。');
      await resolveAndPlay(index, { ...opts, resumeAt: position, autoplay: intendedPlaying,
        forceOriginal: true, miningFallback: (e as Error).message || 'Mining 成品暂不可用。' });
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
  if (audible() || pendingEqStart) { intendedPlaying = false; return softPause(); }
  intendedPlaying = true;
  // 暂停太久地址可能过期，先续签
  if (expiringSoon()) {
    const position = audio === eqAudio && audio.readyState < 3 && !audio.seeking && eqCursor?.advanced
      ? Math.max(audio.currentTime, eqCursor.position) : audio.currentTime;
    return void resolveAndPlay(s.index, { resumeAt: position * 1000, autoplay: true, remote: !!remoteTarget });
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
  trace?.('seek-request', position);
  if (audio === eqAudio) eqCursor = null;
  if (pendingLoad?.id === track.id) pendingLoad.position = position;
  else if (loaded?.id === track.id) audio.currentTime = position / 1000;
  else return;
  lastUserSeek = { position };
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
    trace?.('room-align', r.positionMs);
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
  cancelPreparation();
  pendingEqStart = null;
  if (audio === eqAudio) sound.markBypassed();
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
  set({ playing: false, loading: false, mining: 'idle', activeMiningEq: null, nativeEq: null, nativeLevel: null, level: null, resolvedVia: null, catalogFileMatch: false, access: null,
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

function cancelPreparation() {
  preparation?.abort();
  if (preparation && !catalogPlayback) {
    if (eqAudio && eqAudio !== audio && eqAudio.getAttribute('src')) discard(eqAudio);
    sound.holdOutput(false);
  }
  preparation = null;
}

// A ready resolver response verifies the file. canplay verifies this device can decode its bytes.
function waitForMedia(el: HTMLAudioElement, url: string, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      el.removeEventListener('canplay', ready);
      el.removeEventListener('error', failed);
      signal.removeEventListener('abort', aborted);
      if (error) reject(error); else resolve();
    };
    const ready = () => finish();
    const failed = () => finish(new Error('这台设备暂时无法播放本曲的 Mining 音频。'));
    const aborted = () => finish(new DOMException('Aborted', 'AbortError'));
    const timer = setTimeout(failed, 20_000);
    el.addEventListener('canplay', ready);
    el.addEventListener('error', failed);
    signal.addEventListener('abort', aborted, { once: true });
    el.src = url;
    if (el.readyState >= 3) ready();
  });
}

// Some platforms accept canplay but reject a second play() outside the user gesture.
// Prove startup while muted; the previous decoder stays in control if it fails.
function confirmStart(el: HTMLAudioElement, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: unknown) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', aborted);
      if (error) reject(error); else resolve();
    };
    const aborted = () => finish(new DOMException('Aborted', 'AbortError'));
    const timer = setTimeout(() => finish(new Error('启动 Mining 音频超时。')), 20_000);
    signal.addEventListener('abort', aborted, { once: true });
    el.muted = true;
    el.play().then(() => finish(), finish);
  });
}

async function prepareSelection(pending?: PendingMining) {
  const previous = loaded;
  if (!previous || previous.id !== currentTrack()?.id) return;
  cancelPreparation();
  const eq = getSettings().eq;
  const canSwitchToStableSource = get().canSwitchToStableSource;
  if (previous.mining && get().activeMiningEq === eq) { set({ mining: 'ready' }); return; }
  const controller = pending?.controller ?? new AbortController();
  const deadline = pending?.deadline ?? Date.now() + 45_000;
  const timeout = setTimeout(() => controller.abort(new Error('Mining 准备超过 45 秒。')), Math.max(0, deadline - Date.now()));
  preparation = controller;
  const { signal } = controller;
  let candidate: HTMLAudioElement | null = null;
  set({ mining: 'resolving', miningDetail: null, canSwitchToStableSource: false });
  try {
    const source = await (pending?.source ?? music.miningSource(previous.id, eq, signal));
    if (signal.aborted) return;
    candidate = plainAudio();
    await waitForMedia(candidate, source.url, signal);
    if (signal.aborted || previous !== loaded || previous.id !== currentTrack()?.id) return;
    const positionNow = () => Math.min(source.durationMs, audio.currentTime * 1000);
    candidate.currentTime = positionNow() / 1000;
    const starting = isPlaybackIntended();
    if (starting) await confirmStart(candidate, signal);
    if (signal.aborted || previous !== loaded || previous.id !== currentTrack()?.id) return;
    // Respect a pause or a zero seek made during candidate startup too.
    const play = starting && intendedPlaying && !pausing;
    const position = positionNow();
    if (!play) candidate.pause();
    if (Math.abs(candidate.currentTime * 1000 - position) > 10 || position === 0) candidate.currentTime = position / 1000;
    gain = 1;
    activate(candidate);
    candidate = null;
    loaded = { id: previous.id, mining: true, publicMining: source.audience === 'public', expiresAt: Infinity };
    intendedPlaying = play;
    if (play) recordOutput();
    set({ position, duration: source.durationMs, mining: 'ready', activeMiningEq: eq, level: null,
      preview: false, resolvedVia: null, catalogFileMatch: false, access: null, playing: play && !audio.paused, loading: false, canSwitchToStableSource: false });
  } catch (e) {
    if (preparation === controller && loaded === previous && (!signal.aborted || signal.reason?.message === 'Mining 准备超过 45 秒。')) {
      const message = (signal.reason?.message ?? (e as Error).message) || '本曲的 Mining 云端音频暂不可用。';
      set({ mining: 'unavailable', miningDetail: message, canSwitchToStableSource });
      toast(message);
    }
  } finally {
    clearTimeout(timeout);
    if (candidate) discard(candidate);
    if (preparation === controller) preparation = null;
  }
}

async function applyOrdinaryEq() {
  const previous = loaded;
  if (!previous || previous.mining || pendingLoad || !ordinaryEqSelected()) return;
  const on = getSettings().eq;
  sound.setEq(on);
  if (!on || audio === eqAudio) return;
  if (expiringSoon()) {
    return resolveAndPlay(get().index, { resumeAt: audioTime(), autoplay: isPlaybackIntended(), remote: !!remoteTarget, forceOriginal: true });
  }
  const url = audio.getAttribute('src');
  if (!url) return;
  const decoder = await ordinaryDecoder(url);
  if (decoder === audio || previous !== loaded || !ordinaryEqSelected() || !getSettings().eq || decoder !== eqAudio) {
    if (decoder === eqAudio && audio !== eqAudio && miningSelected()) sound.markBypassed();
    return;
  }
  const position = audio.currentTime;
  const play = isPlaybackIntended();
  activate(decoder);
  eqMetadata = false;
  eqCursor = null;
  sound.resetDetectors();
  audio.src = url;
  audio.currentTime = position;
  intendedPlaying = play;
  if (play) await softPlay().catch(() => { if (decoder === audio) set({ playing: false }); });
}

// Prepare the same authorized URL while the current decoder continues to play.
async function applyLiveSound() {
  bypassController?.abort();
  cancelPreparation();
  const previous = loaded;
  if (!previous || pendingLoad) return;
  previous.prepareAfterOriginal = false;
  const spatial = liveMiningSelected();
  const eq = getSettings().eq;
  if (nativeBackground()) {
    if (spatial) set({ mining: 'unavailable', activeMiningEq: null, miningDetail: backgroundDetail });
    return;
  }
  const url = audio.getAttribute('src');
  if (!url) return;
  if (spatial && 'recordStoreMedia' in window && !('miningArkPcm' in window)) {
    set({ mining: 'unavailable', miningDetail: '此鸿蒙客户端需要更新才能处理声场。', activeMiningEq: null });
    return;
  }
  if (spatial && !previous.liveAllowed) {
    set({ mining: 'unavailable', miningDetail: '此播放源未确认会员完整播放资格。', activeMiningEq: null });
    return;
  }
  if (expiringSoon() && (spatial || eq)) {
    return resolveAndPlay(get().index, { resumeAt: audioTime(), autoplay: isPlaybackIntended(), remote: !!remoteTarget });
  }
  if (!eq && !spatial && audio === eqAudio) {
    set({ mining: 'idle', activeMiningEq: null, miningDetail: null });
    return bypassEq(null);
  }
  if (audio === eqAudio) {
    if (spatial && !sound.spatialAvailable()) return bypassEq('kernel');
    sound.setEq(eq, spatial);
    const ready = spatial && sound.soundStore.get().dsp === 'on';
    set({ mining: spatial ? (ready ? 'ready' : 'resolving') : 'idle', activeMiningEq: ready ? eq : null });
    recordOutput();
    return;
  }
  set({ mining: spatial ? 'resolving' : 'idle', activeMiningEq: null, miningDetail: null });
  if (!eq && !spatial) return;
  const controller = new AbortController();
  preparation = controller;
  const { signal } = controller;
  let candidate: HTMLAudioElement | undefined;
  try {
    const decoder = await ordinaryDecoder(url, spatial);
    if (signal.aborted || loaded !== previous) return;
    if (decoder !== eqAudio) {
      if (spatial) set({ mining: 'unavailable' });
      return;
    }
    candidate = decoder;
    sound.holdOutput(true);
    candidate.muted = true;
    await waitForMedia(candidate, url, signal);
    if (signal.aborted || loaded !== previous) return;
    if (!await sound.resume()) throw new Error('suspended');
    if (signal.aborted || loaded !== previous) return;
    candidate.currentTime = audio.currentTime;
    if (isPlaybackIntended()) {
      await confirmStart(candidate, signal);
      if (signal.aborted || loaded !== previous) return;
      // A previous track can leave this reusable decoder faded to zero. Probe at
      // unity behind the closed output gate, then activate() restores user volume.
      candidate.volume = 1;
      candidate.muted = false;
      if (spatial && !await sound.hasOutput(signal)) throw new Error('no-pcm');
    } else if (spatial) {
      // A paused decoder cannot prove PCM. Keep its exact cursor and verify on the next play.
      previous.prepareAfterOriginal = true;
      return;
    }
    if (signal.aborted || loaded !== previous) return;
    const play = intendedPlaying && !pausing;
    const position = audio.currentTime;
    if (!play) candidate.pause();
    if (Math.abs(candidate.currentTime - position) > 0.12) candidate.currentTime = position;
    eqCursor = null;
    eqMetadata = true;
    gain = 1;
    sound.resetDetectors();
    activate(candidate);
    sound.holdOutput(false);
    if (play && audio.paused) await softPlay();
    else if (play) sound.markRunning();
    if (!signal.aborted && loaded === previous && audio === candidate) {
      set({ position: position * 1000, playing: play && !audio.paused, loading: false,
        mining: spatial ? (play ? 'ready' : 'resolving') : 'idle', activeMiningEq: spatial && play ? eq : null });
      recordOutput();
    }
  } catch (e) {
    if (!signal.aborted && loaded === previous) {
      const failure = (e as Error).message === 'suspended' ? 'suspended' : candidate?.error ? 'cors' : 'error';
      if (audio === eqAudio) await bypassEq(failure);
      else sound.markBypassed(failure);
      if (spatial) set({ mining: 'unavailable', activeMiningEq: null });
    }
  } finally {
    if (preparation === controller) {
      if (candidate && candidate !== audio) discard(candidate);
      sound.holdOutput(false);
      preparation = null;
    }
  }
}

function reloadSelection() {
  const s = get();
  if ((!loaded && !pendingLoad && s.mining !== 'unavailable') || !currentTrack(s)) return;
  if (miningSelected() && loaded && loaded.id === currentTrack(s)?.id) return void (catalogPlayback ? prepareSelection() : applyLiveSound());
  const autoplay = pendingLoad || s.loading ? intendedPlaying : audible();
  void resolveAndPlay(s.index, { resumeAt: audioTime(), autoplay });
}

export function setSound(mode: SoundMode) {
  setQuality('hires', mode);
}

export function setEq(on: boolean) {
  if (getSettings().eq === on) return;
  updateSettings({ eq: on });
  if (!catalogPlayback) {
    if (loaded) void applyLiveSound();
    else if (pendingLoad) reloadSelection();
    return;
  }
  if (ordinaryEqSelected()) void applyOrdinaryEq();
  else reloadSelection();
}

export function retrySound() {
  const s = get();
  if (!catalogPlayback && loaded) { eqDeniedSources.clear(); return void applyLiveSound(); }
  if (ordinaryEqSelected()) return void applyOrdinaryEq();
  if (s.mining === 'unavailable') {
    if (loaded && loaded.id === currentTrack()?.id) return void prepareSelection();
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
    // An explicit Hi-Res pick also supersedes a saved Mining choice awaiting the shell handshake.
    updateSettings({ quality: level, sound: mode });
    return;
  }
  updateSettings({ quality: level, sound: mode, ...(upgradeOfficial ? { preferUnblock: true } : {}) });
  if (upgradeOfficial) stableSourceTrackId = null;
  if (!upgradeOfficial && mode === 'original' && previous.sound === 'mining' && loaded
    && !loaded.mining && loaded.quality === level && loaded.id === currentTrack()?.id) {
    cancelPreparation();
    set({ mining: 'idle', canSwitchToStableSource: (!!loaded.local && navigator.onLine)
      || (s.resolvedVia === 'unblock' && s.access === 'free' && !s.preview) });
    void (catalogPlayback ? applyOrdinaryEq() : applyLiveSound());
    return;
  }
  reloadSelection();
}

/** 展示层主动调用：本曲临时改走官方；切歌后仍沿用持久解灰偏好。 */
export function switchToStableSource(expectedTrackId?: string): boolean {
  const s = get();
  const track = currentTrack(s);
  if (!loaded || !track || (expectedTrackId != null && expectedTrackId !== track.id) || s.loading || !s.canSwitchToStableSource) return false;
  stableSourceTrackId = track.id;
  void resolveAndPlay(s.index, { resumeAt: audio.currentTime * 1000, autoplay: s.playing });
  return true;
}
