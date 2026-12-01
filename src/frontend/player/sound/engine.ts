import { createStore } from '../../lib/store';
import { buildSoundGraph, type Gains, type SoundGraph } from './graph';
import { loadKernels, type KernelState } from './kernels';

/**
 * 本机音效引擎：一只 AudioContext、一张声场图、一只主增益。
 *
 * 只接「处理用」的那个 <audio>（crossOrigin=anonymous，CORS 通过才会出声）。
 * 直通用的 <audio> 永远不进 Web Audio：MediaElementSource 一旦建上就拆不掉，
 * 跨域没授权时会输出静音，所以直通元素必须保持干净，任何一步失败都回到它。
 */

export const WORKLET_URL = '/audio/mining-dsp.worklet.js';
/** 冻结试听里两路共用的主输出增益，给声场和均衡留余量；纯原声（两项都关）时回到 1 */
export const PROCESSED_MASTER = 0.70;

export type DspFailure = 'unsupported' | 'worklet' | 'cors' | 'suspended' | 'error';

export interface SoundState {
  /** off：直通；starting：在接处理链；on：处理链在出声 */
  dsp: 'off' | 'starting' | 'on';
  /** 最近一次没能用上处理链的原因；回到直通时保留，换歌重试成功后清掉 */
  failure: DspFailure | null;
  kernels: KernelState['status'] | 'idle' | 'loading';
  /** 处理链当前实际在走的：Mining 支路、智能均衡 */
  mining: boolean;
  eq: boolean;
  /** 中央低频、居中咬字的实时增益（dB），调试和展示用 */
  contour: Gains | null;
}

export const soundStore = createStore<SoundState>({
  dsp: 'off', failure: null, kernels: 'idle', mining: false, eq: false, contour: null,
});

type Ctor = typeof AudioContext;
const AudioContextCtor = (): Ctor | null =>
  typeof window === 'undefined' ? null
    : (window.AudioContext ?? (window as unknown as { webkitAudioContext?: Ctor }).webkitAudioContext ?? null);

/** 浏览器有没有跑处理链的能力（不含 CORS 和自动播放，那两个要到真放的时候才知道） */
export function dspSupported(): boolean {
  return !!AudioContextCtor() && typeof AudioWorkletNode !== 'undefined';
}

let ctx: AudioContext | null = null;
let graph: SoundGraph | null = null;
let master: GainNode | null = null;
let bound: HTMLMediaElement | null = null;
let building: Promise<boolean> | null = null;
let targets = { mining: false, eq: false };

function ensureContext(Ctx = AudioContextCtor()) {
  if (ctx || !Ctx) return;
  try {
    ctx = new Ctx({ latencyHint: 'playback' });
  } catch {
    ctx = null;
  }
}

/**
 * iOS / 部分安卓 WebView 只允许在用户手势的调用栈里把 AudioContext 唤醒。
 * 播放器取地址要等网络，等回来手势早过期了，所以每次点按时（只要用户开着本机处理）先把 context 唤醒备着。
 */
let primed = false;
export function primeOnGesture(wanted: () => boolean) {
  if (primed || typeof document === 'undefined') return;
  primed = true;
  const wake = () => {
    if (!wanted() || !dspSupported()) return;
    ensureContext();
    if (!ctx || ctx.state === 'running') return;
    void ctx.resume().catch(() => {});
    // 唤醒了却没用上（这一下点的不是播放，或者这首走了直通）：过一会儿再挂起，别空转耗电
    setTimeout(() => {
      if (ctx && ctx.state === 'running' && soundStore.get().dsp === 'off' && !building) void ctx.suspend().catch(() => {});
    }, 8000);
  };
  for (const type of ['pointerup', 'keydown', 'touchend']) document.addEventListener(type, wake, { capture: true, passive: true });
}

/** 提前取核：选中 Mining 时调用，让面板尽早知道 Mining 在这台设备上能不能用 */
export function prefetchKernels() {
  if (soundStore.get().kernels !== 'idle') return;
  soundStore.set({ kernels: 'loading' });
  void loadKernels().then((k) => soundStore.set({ kernels: k.status }));
}

export const miningAvailable = () => soundStore.get().kernels === 'ready';

/**
 * 把处理元素接进处理链。第一次调用建 AudioContext、加载 Worklet、取核、建图；之后复用。
 * 需要在用户手势里调用（至少是同一轮事件里），不然 resume 不了。
 */
export function attach(el: HTMLMediaElement): Promise<boolean> {
  if (graph && bound === el) return Promise.resolve(true);
  if (building) return building;
  const Ctx = AudioContextCtor();
  if (!Ctx || typeof AudioWorkletNode === 'undefined') {
    soundStore.set({ failure: 'unsupported' });
    return Promise.resolve(false);
  }
  soundStore.set({ dsp: 'starting' });
  building = (async () => {
    try {
      ensureContext(Ctx);
      if (!ctx) throw new Error('no context');
      // 先 resume：手势还在的时候要，等 Worklet 加载完手势可能就过期了
      void ctx.resume().catch(() => {});
      await ctx.audioWorklet.addModule(WORKLET_URL);
    } catch {
      soundStore.set({ dsp: 'off', failure: 'worklet' });
      return false;
    }
    try {
      if (soundStore.get().kernels === 'idle') prefetchKernels();
      const k = await loadKernels();
      soundStore.set({ kernels: k.status });
      if (!ctx) throw new Error('no context');
      graph = buildSoundGraph(ctx, k.bank, {
        route: targets.mining ? 1 : 0,
        eq: targets.eq ? 1 : 0,
        onContour: (g) => soundStore.set({ contour: g }),
      });
      master = ctx.createGain();
      master.gain.value = targets.mining || targets.eq ? PROCESSED_MASTER : 1;
      graph.output.connect(master);
      master.connect(ctx.destination);
      const source = ctx.createMediaElementSource(el);
      source.connect(graph.input);
      bound = el;
      return true;
    } catch {
      graph?.dispose();
      graph = null;
      soundStore.set({ dsp: 'off', failure: 'error' });
      return false;
    }
  })().finally(() => { building = null; });
  return building;
}

/**
 * 让 AudioContext 跑起来。自动播放限制下（没有手势）会停在 suspended：
 * 这时处理元素在放也听不见，调用方必须回到直通元素。
 */
export async function resume(): Promise<boolean> {
  if (!ctx) return false;
  if (ctx.state === 'running') return true;
  try {
    await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 600))]);
  } catch { /* 下面按 state 判断 */ }
  return (ctx.state as AudioContextState) === 'running';
}

/** 处理链在出声了（处理元素真的开始播放、context 在跑）由播放器调用 */
export function markRunning(isPlaying: () => boolean) {
  graph?.start(isPlaying);
  soundStore.set({ dsp: 'on', failure: null, mining: targets.mining && !!graph?.mining, eq: targets.eq });
}

/**
 * 播放器回到直通元素时调用：处理链停表，context 挂起省电。
 * failure：给了就记下原因；null 清掉（用户本来就没开处理）；不给保留上一次的原因。
 */
export function markBypassed(failure?: DspFailure | null) {
  graph?.stop();
  if (ctx && ctx.state === 'running') void ctx.suspend().catch(() => {});
  soundStore.set({ dsp: 'off', mining: false, eq: false, contour: null, ...(failure !== undefined ? { failure } : {}) });
}

/**
 * 设定模式。处理链已在出声时：Mining/原声支路 35 ms 对齐淡变，均衡控制量和主增益缓变，不重取音源。
 * 两项都关时处理链等于原声（主增益回 1、控制量归零），下一首开始改走直通。
 */
export function setTargets(next: { mining: boolean; eq: boolean }) {
  targets = next;
  if (!graph || !ctx || !master) return;
  graph.route(next.mining ? 1 : 0);
  graph.eq(next.eq ? 1 : 0);
  const g = next.mining || next.eq ? PROCESSED_MASTER : 1;
  const t = ctx.currentTime;
  master.gain.cancelScheduledValues(t);
  if (ctx.state !== 'running') master.gain.setValueAtTime(g, t);
  else master.gain.setTargetAtTime(g, t, 0.03);
  if (soundStore.get().dsp === 'on') soundStore.set({ mining: next.mining && graph.mining, eq: next.eq });
}

/** 换歌、跳进度：检测器从头听，免得上一首的包络带进来 */
export function resetDetectors() {
  graph?.reset();
}

export const isBound = (el: HTMLMediaElement) => bound === el && !!graph;

/**
 * 只读的频谱分接，给沉浸页的粒子律动用。挂在主增益后面、不接扬声器，不改变出声的路线；
 * 只有处理链真在出声时才给（直通元素不进 Web Audio，拿不到频谱）。
 */
let tap: AnalyserNode | null = null;
export function spectrumTap(): AnalyserNode | null {
  if (!ctx || !master || soundStore.get().dsp !== 'on') return null;
  if (!tap) {
    tap = ctx.createAnalyser();
    tap.fftSize = 2048;
    tap.smoothingTimeConstant = 0.55;
    tap.minDecibels = -90;
    tap.maxDecibels = -18;
    master.connect(tap);
  }
  return tap;
}
export const graphHasMining = () => !!graph?.mining;
