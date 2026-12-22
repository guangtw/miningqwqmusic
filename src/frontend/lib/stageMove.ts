import { flushSync } from 'react-dom';
import { uiStore } from '../player/ui';
import { snap } from './motion';
import { motionEnabled } from './settings';

/**
 * 进出沉浸页：唱片散成沙、铺成封面；离开时沙收回来，还是那张唱片。
 *
 * 四种走法是同一件事的正反面，只是唱片所在的地方不同：
 *   open  播放台上的小唱片 → 沙       close  沙 → 播放台上的小唱片
 *   in    唱机上的唱片     → 沙       out    沙 → 唱机上的唱片
 *
 * 不用视图过渡：那要先给整屏拍快照，舞台在快照里是冻住的。这里两边都是活的，
 * 场景自己画沙的来去，也管光从唱片漾开、收回（stage.ts 的 pour / gather），圈外透明、露着底下的页面；
 * 没有 WebGL 时退成整层淡入淡出（immersive.css 的 data-stage-move），
 * 界面状态在按下的那一刻就已经换好，随时可以再按回去。
 */
export type StageMove = 'open' | 'close' | 'in' | 'out';

/** 屏幕上的一张唱片（CSS 像素）：圆心、直径，和它此刻转到的角度（顺时针弧度） */
export interface Disc {
  x: number;
  y: number;
  d: number;
  turn(): number;
}

export interface StageHandle {
  /** 从这张唱片散开，铺成封面 */
  pour(from: Disc | null): void;
  /** 收拢成这张唱片，ms 毫秒内收完 */
  gather(to: Disc | null, ms: number): void;
  /** 收完了，停表 */
  rest(): void;
}

/** 控件、播放台的淡入淡出（immersive.css）都落在这个时长里面 */
const MS: Record<StageMove, number> = { open: 940, in: 940, close: 720, out: 720 };

let handle: StageHandle | null = null;
let waiting: { from: Disc | null; until: number } | null = null;
let current: { kind: StageMove; timer: ReturnType<typeof setTimeout>; done?: () => void } | null = null;

/** 舞台搭好时登记。面板先开了、舞台后到的，补上那一段散开 */
export function registerStage(h: StageHandle) {
  handle = h;
  if (waiting && performance.now() < waiting.until) h.pour(waiting.from);
  waiting = null;
  return () => {
    if (handle === h) handle = null;
  };
}

function discOf(selector: string): Disc | null {
  const el = document.querySelector(selector);
  const r = el?.getBoundingClientRect();
  if (!r?.width || r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) return null;
  const face = el?.querySelector('.vinyl-disc');
  let last = 0;
  const turn = () => {
    const m = face?.isConnected ? /^matrix\(([^,]+),([^,]+)/.exec(getComputedStyle(face).transform) : null;
    if (m) last = Math.atan2(+m[2], +m[1]);
    return last;
  };
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, d: r.width, turn };
}
const miniDisc = () => discOf('.player .mini-vinyl');
const deckDisc = () => discOf('.nowplaying .deck-slot:not(.leaving) .deck-vinyl');

/**
 * 播放台的淡入淡出。写在样式表里不行：它自己的开场动画还占着透明度，过渡不会起跑，
 * 换一个动画名又会让开场动画重放一遍
 */
let bar: Animation[] = [];
function fadeBar(show: boolean, delay = 0) {
  bar.forEach((a) => a.cancel());
  const frames = show ? [{ opacity: 0 }, { opacity: 1 }] : [{ opacity: 1 }, { opacity: 0 }];
  bar = [...document.querySelectorAll('.player, .player-skin, .dock')].map((el) =>
    el.animate(frames, { duration: show ? 320 : 200, delay, easing: 'cubic-bezier(0.4, 0, 0.2, 1)', fill: 'backwards' }));
}

/** 正在进出时立刻落到终点（又按了一次、换页了） */
export function endStageMove() {
  const m = current;
  if (!m) return;
  current = null;
  clearTimeout(m.timer);
  window.removeEventListener('hashchange', endStageMove);
  snap(() => {
    delete document.documentElement.dataset.stageMove;
    delete document.documentElement.dataset.stageLive;
    m.done?.();
  });
}

/** 正反是一对：走到一半反悔，就从那一步往回走，不先跳到头再重来 */
const BACK: Record<StageMove, StageMove> = { open: 'close', close: 'open', in: 'out', out: 'in' };

/** 换模式换到一半（两边都还挂着），可以直接往回走，不用重新搭舞台 */
export const midSwap = () => !!handle && (current?.kind === 'in' || current?.kind === 'out');

function begin(kind: StageMove, done?: () => void) {
  if (current && BACK[current.kind] === kind) {
    clearTimeout(current.timer);
    window.removeEventListener('hashchange', endStageMove);
    current = null;
  } else endStageMove();
  document.documentElement.dataset.stageMove = kind;
  if (handle) document.documentElement.dataset.stageLive = '';
  current = { kind, done, timer: setTimeout(endStageMove, MS[kind]) };
  window.addEventListener('hashchange', endStageMove);
}

function pour(from: Disc | null) {
  if (handle) handle.pour(from);
  else waiting = { from, until: performance.now() + 4000 };
}

/** update 里把 nowPlaying 打开 */
export function openStage(update: () => void) {
  if (!motionEnabled()) return snap(update);
  const from = miniDisc();
  begin('open');
  snap(update);
  pour(from);
}

/** update 里把 nowPlaying 关掉 */
export function closeStage(update: () => void) {
  waiting = null;
  if (!motionEnabled()) return snap(update);
  begin('close', () => handle?.rest());
  if (!handle) fadeBar(true);
  snap(update);
  handle?.gather(miniDisc(), MS.close);
}

/** 唱机 → 沉浸。舞台已经在后面搭好；唱机留在底下，等沙铺开盖住了再撤 */
export function swapToStage(update: () => void) {
  if (!motionEnabled()) return flushSync(update);
  const from = deckDisc();
  begin('in', () => uiStore.set({ npSwap: null }));
  fadeBar(false);
  flushSync(() => {
    uiStore.set({ npSwap: 'in' });
    update();
  });
  pour(from);
}

/** 沉浸 → 唱机。唱机先在底下摆好，沙收到它的唱片上 */
export function swapFromStage(update: () => void) {
  waiting = null;
  if (!motionEnabled()) return flushSync(update);
  begin('out', () => uiStore.set({ npSwap: null }));
  fadeBar(true, handle ? 360 : 0);
  flushSync(() => {
    uiStore.set({ npSwap: 'out' });
    update();
  });
  handle?.gather(deckDisc(), MS.out);
}
