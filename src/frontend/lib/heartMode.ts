import { ApiError, music, type SimilarTracks, type Track } from '../api';
import { buildHeartbeatBatch, selectHeartbeatSeeds } from '@/src/lib/music/heartbeat';
import { authStore, libraryStore } from './account';
import { listenStore } from './listen';
import { motionEnabled } from './settings';
import { readJSON, writeJSON } from './storage';
import { createStore } from './store';
import { toast } from './toast';
import {
  advanceOnEnd,
  appendToQueue,
  currentTrack,
  isUpNext,
  next,
  onQueueEvent,
  playerStore,
  replaceQueue,
  setMode,
  toggle,
  type PlayMode,
} from '../player/player';

// 心动模式：从用户选的一首歌出发，在唱片架的熟歌之间穿插相似的新歌。
// 只往队尾补歌；手动「下一首播放」的歌照常排在前面。退出时接回原来的队列。
// 选歌函数和接口见 src/lib/music/heartbeat.ts、docs/heartbeat-claude-handoff.md。

/** 队列里每首歌的来历：起点、唱片架上的熟歌，或因为某颗种子发现的新歌 */
export type HeartOrigin =
  | { kind: 'start' }
  | { kind: 'favorite' }
  | { kind: 'discovery'; seedId: string; seedName: string };

export interface HeartState {
  /** on：在补歌；drained：种子用完了，队列放完这一轮就结束 */
  phase: 'off' | 'on' | 'drained';
  startName: string;
  origins: Record<string, HeartOrigin>;
  /** 正在取候选 */
  filling: boolean;
}

interface Session {
  userId: string | null;
  /** 开启前的队列，退出时接回去 */
  saved: { queue: Track[]; index: number; mode: PlayMode };
  /** 用户选的起点：始终当第一颗种子 */
  anchor: Track;
  /** 从歌单进来时，与这张歌单重合的收藏优先当种子 */
  context: string[];
  tried: string[];
  /** 本轮主动切掉的、音源失败的：都不再排进来 */
  skipped: Track[];
  failed: Track[];
  /** 同一次限流最多自动补查一次；连续失败就只放现有队列。 */
  backoff?: { until: number; blocked: boolean };
  phase: 'on' | 'drained';
  origins: Record<string, HeartOrigin>;
}

const KEY = 'cph.heartbeat.v1';
/** 当前这首之后至少留几首，少于这个数就补 */
const LOOKAHEAD = 2;
/** 一次补歌最多换几轮种子（每轮最多两颗），全空就等下一次换歌再说，不连续请求 */
const ROUNDS = 3;
const COOLDOWN_FALLBACK_S = 30;

export const heartStore = createStore<HeartState>({ phase: 'off', startName: '', origins: {}, filling: false });

let session: Session | null = null;
/** 会话代号：关掉、重开、换账号、进一起听都会加一，迟到的响应据此丢弃 */
let generation = 0;
let controller: AbortController | null = null;
let providerRetryAt = 0;
let coolTimer: ReturnType<typeof setTimeout> | undefined;
/** 顺序播放已经停在队尾，等补到歌就接着放 */
let waitingAtEnd = false;
let filling = false;

const userId = () => authStore.get().user?.id ?? null;
const roomFollower = () => {
  const room = listenStore.get().room;
  return !!room && (room.playbackLeaderUserId ?? room.hostUserId) !== userId();
};

function publish() {
  heartStore.set({
    phase: session?.phase ?? 'off',
    startName: session?.anchor.name ?? '',
    origins: session?.origins ?? {},
    filling,
  });
  if (session) writeJSON(KEY, session);
  else {
    try { localStorage.removeItem(KEY); } catch { /* 存不了就算了 */ }
  }
}

/** 唱片架的收藏（新的在前）；从歌单进来时与歌单重合的排前面 */
function favorites(context: readonly string[] = session?.context ?? []): Track[] {
  const { favorites: map, favoriteOrder } = libraryStore.get();
  const list = favoriteOrder.map((id) => map[id]).filter(Boolean);
  if (!context.length) return list;
  const inContext = new Set(context);
  return [...list.filter((t) => inContext.has(t.id)), ...list.filter((t) => !inContext.has(t.id))];
}

function cancelInFlight() {
  generation += 1;
  controller?.abort();
  controller = null;
  clearTimeout(coolTimer);
  coolTimer = undefined;
  filling = false;
  waitingAtEnd = false;
}

// ---------------- 开启 / 退出 ----------------

export interface StartOptions {
  /** 起点；不给就用正在放的，再没有就用第一首收藏 */
  track?: Track;
  /** 从歌单或专辑进来：这张的曲目 */
  context?: readonly Track[];
}

export function startHeartbeat(opts: StartOptions = {}) {
  if (roomFollower()) return void toast('一起听时由带放的人控制队列，心动模式先不开。');
  const context = (opts.context ?? []).map((t) => t.id);
  const favs = favorites(context);
  const playing = currentTrack();
  const fromContext = opts.context?.find((t) => t.id in libraryStore.get().favorites) ?? opts.context?.[0];
  const start = opts.track ?? (opts.context ? (opts.context.some((t) => t.id === playing?.id) ? playing : fromContext) : playing) ?? favs[0];
  if (!start) return void toast('先挑一首歌或收藏几首，再开心动模式。');

  const p = playerStore.get();
  // 再次开启（换了起点）时，原来的队列还是最初那一条
  const saved = session?.saved ?? { queue: p.queue, index: p.index, mode: p.mode };
  cancelInFlight();

  // 手动插进来、还没轮到的「下一首」跟着带过去
  const manual: Track[] = [];
  for (let i = p.index + 1; i < p.queue.length && isUpNext(p.queue[i].id); i++) {
    if (p.queue[i].id !== start.id) manual.push(p.queue[i]);
  }
  session = {
    userId: userId(),
    saved,
    anchor: start,
    context,
    tried: [],
    skipped: [],
    failed: [],
    phase: 'on',
    origins: { [start.id]: { kind: 'start' } },
  };
  setMode('order');
  const continuing = playing?.id === start.id;
  replaceQueue([start, ...manual], 0, { autoplay: true });
  if (continuing && !p.playing && !p.loading) toggle();
  // 有动效时由 HeartBurst 在页面中央亮出字标；关了动效才用提示条
  if (!motionEnabled()) toast(`心动模式：从《${start.name}》出发。`);
  publish();
  void refill();
}

/** 退出：取消在途请求；restore 时接回原队列，正在放的这首不打断 */
export function stopHeartbeat(opts: { restore?: boolean; quiet?: boolean } = {}) {
  if (!session) return;
  const { saved } = session;
  session = null;
  cancelInFlight();
  if (opts.restore !== false) {
    const cur = currentTrack();
    const at = cur ? saved.queue.findIndex((t) => t.id === cur.id) : -1;
    if (at >= 0) replaceQueue(saved.queue, at);
    else if (cur) {
      // 正在放的是发现的新歌：插在原来那首后面，放完就接着原队列往下走
      const pos = Math.min(Math.max(saved.index + 1, 0), saved.queue.length);
      replaceQueue([...saved.queue.slice(0, pos), cur, ...saved.queue.slice(pos)], pos);
    } else replaceQueue(saved.queue, Math.min(saved.index, saved.queue.length - 1));
    setMode(saved.mode);
    if (!opts.quiet) toast('已退出心动模式，接着放原来的队列。');
  }
  publish();
}

export const heartbeatOn = () => !!session;

// ---------------- 补歌 ----------------

const isBusy = (e: unknown) =>
  e instanceof ApiError && (e.status === 429 || e.status === 503 || e.code === 2002 || e.code === 2003);

/** 队列有余量时不急着补。同一轮等待只有一个定时器；退出后旧回调不再生效。 */
function wakeAfter(s: Session, ms: number) {
  if (coolTimer !== undefined) return;
  coolTimer = setTimeout(() => {
    coolTimer = undefined;
    if (session === s) void refill();
  }, Math.min(ms + 50, 2_147_483_647));
}

function excluded(s: Session): Track[] {
  return [...playerStore.get().queue, ...s.skipped, ...s.failed];
}

/** 当前这首之后不够 LOOKAHEAD 首就补一批。并发的调用合成一次 */
export async function refill(): Promise<void> {
  const s = session;
  if (!s || s.phase !== 'on' || filling || roomFollower()) return;
  const { queue, index } = playerStore.get();
  if (queue.length - 1 - index >= LOOKAHEAD) return;
  if (s.backoff?.blocked) return;
  const waitLeft = Math.max(providerRetryAt, s.backoff?.until ?? 0) - Date.now();
  if (waitLeft > 0) return wakeAfter(s, waitLeft);

  const epoch = ++generation;
  controller = new AbortController();
  const signal = controller.signal;
  filling = true;
  publish();
  let added = 0;
  try {
    for (let round = 0; round < ROUNDS && !added; round++) {
      const favs = favorites();
      const seeds = selectHeartbeatSeeds(s.anchor, favs, new Set(s.tried));
      const results = await Promise.allSettled(seeds.map((seed) => music.similar(seed.id, signal)));
      if (epoch !== generation || session !== s) return;
      if (roomFollower()) return stopHeartbeat({ restore: false });
      const groups: SimilarTracks[] = [];
      let busy: ApiError | null = null;
      results.forEach((r, i) => {
        if (r.status === 'fulfilled') {
          groups.push(r.value);
          s.tried.push(seeds[i].id);
        } else if (isBusy(r.reason)) busy ??= r.reason as ApiError;
        // 别的错（无效种子、上游数据异常）：这颗种子本轮不再试
        else s.tried.push(seeds[i].id);
      });
      const picks = buildHeartbeatBatch(groups, favs, excluded(s));
      if (picks.length) {
        const names = new Map(seeds.map((t) => [t.id, t.name]));
        for (const pick of picks) {
          s.origins[pick.track.id] = pick.kind === 'favorite'
            ? { kind: 'favorite' }
            : { kind: 'discovery', seedId: pick.seedId, seedName: names.get(pick.seedId) ?? '' };
        }
        appendToQueue(picks.map((p) => p.track));
        added = picks.length;
      }
      if (busy) {
        const wait = Math.max(1, (busy as ApiError).retryAfterSeconds ?? COOLDOWN_FALLBACK_S) * 1000;
        providerRetryAt = Date.now() + wait;
        const retrying = !!s.backoff;
        s.backoff = { until: providerRetryAt, blocked: retrying };
        if (!retrying) {
          wakeAfter(s, wait);
          if (!added) toast(`推荐服务有点忙，${Math.ceil(wait / 1000)} 秒后再试一次。`);
        }
        break;
      }
      delete s.backoff;
      if (!seeds.length && !picks.length) {
        s.phase = 'drained';
        break;
      }
    }
  } finally {
    if (epoch === generation) {
      filling = false;
      controller = null;
    }
  }
  if (session !== s) return;
  publish();
  if (added && waitingAtEnd) {
    waitingAtEnd = false;
    next(true);
  } else if (s.backoff?.blocked && waitingAtEnd) resumeSavedQueue();
  else if (s.phase === 'drained' && waitingAtEnd) finishRound();
  else if (added) void refill();
}

// 上游仍然繁忙不等于候选听完了。自然播到队尾时，把控制权还给原队列。
function resumeSavedQueue() {
  stopHeartbeat({ quiet: true });
  const { queue, index, mode } = playerStore.get();
  if (index >= 0 && (index + 1 < queue.length || mode !== 'order')) advanceOnEnd();
}

function finishRound() {
  stopHeartbeat({ restore: false });
  toast('这一轮心动模式听完了，可以换首歌再开一轮。');
}

// ---------------- 跟着播放器走 ----------------

onQueueEvent((e) => {
  const s = session;
  if (!s) return;
  if (e.type === 'replace') return stopHeartbeat({ restore: false });
  if (e.type === 'end') {
    if (s.backoff?.blocked) return resumeSavedQueue();
    if (s.phase === 'drained' || roomFollower()) return finishRound();
    waitingAtEnd = true;
    return void refill();
  }
  // 只有主动切掉的算「不想听」；音源失败只是本轮避开，不连带歌手
  if (e.reason === 'skip' && s.origins[e.track.id]?.kind === 'discovery') s.skipped.push(e.track);
  else if (e.reason === 'failed' && !s.failed.some((t) => t.id === e.track.id)) s.failed.push(e.track);
  else return;
  publish();
});

let lastIndex = playerStore.get().index;
let lastQueue = playerStore.get().queue;
playerStore.subscribe(() => {
  const { index, queue } = playerStore.get();
  if (index === lastIndex && queue === lastQueue) return;
  lastIndex = index;
  lastQueue = queue;
  if (session) queueMicrotask(() => void refill());
});

authStore.subscribe(() => {
  const { status } = authStore.get();
  if (status === 'checking' || !session || session.userId === userId()) return;
  // 换了账号：收藏换了一批，旧请求作废，接回原队列
  stopHeartbeat({ quiet: true });
});

let lastRoom = listenStore.get().room;
listenStore.subscribe(() => {
  const room = listenStore.get().room;
  const entered = !!room && (!lastRoom || room.id !== lastRoom.id);
  lastRoom = room;
  if (!session || !room) return;
  // 房间没换也可能易主。立刻丢弃在途补歌，但不改新控制者的队列。
  if (roomFollower()) return stopHeartbeat({ restore: false });
  if (!entered) return;
  cancelInFlight();
  void refill();
});

// 刷新页面后接着这一轮：同一账号、队列里还有这一轮的歌才算数
{
  const restored = readJSON<Session | null>(KEY, null);
  const queue = playerStore.get().queue;
  const sameUser = restored?.userId === userId() || authStore.get().status === 'checking';
  if (restored?.anchor && sameUser && queue.some((t) => t.id in (restored.origins ?? {}))) {
    session = restored;
    publish();
    if (restored.backoff && !restored.backoff.blocked) queueMicrotask(() => void refill());
  } else if (restored) publish();
}
