import { createStore } from '../../lib/store';
import { loadKernels, resetKernelCache } from './kernels';
import { catalogPlayback } from '../../config/site';
import { buildSoundGraph, type SoundGraph } from './graph';

// Only the dedicated processing element may be attached here. A media source
// cannot be disconnected back to native output once createMediaElementSource runs.
export const WORKLET_URL = '/audio/mining-dsp.worklet.js';
/** 冻结试听里两路共用的主输出增益，给声场和均衡留余量；纯原声（两项都关）时回到 1 */
export const PROCESSED_MASTER = 0.70;

export type DspFailure = 'unsupported' | 'worklet' | 'cors' | 'suspended' | 'error' | 'kernel';

export const soundStore = createStore<{
  dsp: 'off' | 'starting' | 'on'; failure: DspFailure | null; eq: boolean;
}>({ dsp: 'off', failure: null, eq: false });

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
let enabled = false;
let spatial = false;
let broken = false;
let source: MediaElementAudioSourceNode | null = null;
let handover: GainNode | null = null;
export function holdOutput(held: boolean) {
  if (handover && ctx) handover.gain.setValueAtTime(held ? 0 : 1, ctx.currentTime);
}
let onFailure: ((reason: DspFailure) => void) | undefined;
export function onProcessingFailure(listener: (reason: DspFailure) => void) { onFailure = listener; }
export function spatialAvailable() { return !!graph?.mining && !broken; }

function ensureContext(Ctx = AudioContextCtor()) {
  if (ctx || !Ctx) return;
  try {
    ctx = new Ctx({ latencyHint: 'playback' });
    ctx.addEventListener('statechange', () => {
      if (ctx?.state !== 'running' && soundStore.get().dsp === 'on') onFailure?.('suspended');
    });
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
  // Run after the picker/play command so a gesture selecting cloud Mining
  // cannot prime an AudioContext using the previous ordinary EQ preference.
  for (const type of ['click', 'keyup']) document.addEventListener(type, wake, { passive: true });
}

// Native catalog playback needs only ordinary EQ. The live alternative also loads the frozen spatial graph.
export function attach(el: HTMLMediaElement): Promise<boolean> {
  if (broken || (spatial && graph && !graph.mining)) {
    source?.disconnect();
    graph?.dispose();
    master?.disconnect();
    handover?.disconnect();
    graph = null; master = null; handover = null; tap = null; broken = false;
    resetKernelCache();
  }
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
      if (!ctx) throw new Error('no context');
      const bank = catalogPlayback ? null : (await loadKernels()).bank;
      graph = buildSoundGraph(ctx, bank, {
        route: Number(spatial), eq: Number(enabled),
        onProcessorError: () => { broken = true; onFailure?.('worklet'); },
      });
      master = ctx.createGain();
      master.gain.value = (enabled || spatial) ? PROCESSED_MASTER : 1;
      graph.output.connect(master);
      handover = ctx.createGain();
      master.connect(handover);
      handover.connect(ctx.destination);
      source ??= ctx.createMediaElementSource(el);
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
export function markRunning() {
  graph?.start(() => !!bound && !bound.paused);
  soundStore.set({ dsp: 'on', failure: null, eq: enabled });
}

// Confirm decoded signal before handing over the user's audible path. This also detects native
// media delegates that advance currentTime while supplying silence to Web Audio.
export async function hasOutput(signal: AbortSignal): Promise<boolean> {
  if (!ctx || !master || ctx.state !== 'running') return false;
  const measured = master;
  const split = ctx.createChannelSplitter(2);
  const meters = [ctx.createAnalyser(), ctx.createAnalyser()];
  const samples = new Float32Array(512);
  measured.connect(split);
  meters.forEach((meter, ch) => { meter.fftSize = samples.length; split.connect(meter, ch); });
  const end = performance.now() + 1800;
  try {
    while (!signal.aborted && ctx.state === 'running' && performance.now() < end) {
      for (const meter of meters) {
        meter.getFloatTimeDomainData(samples);
        if (samples.some(x => Math.abs(x) > .0001)) return true;
      }
      await new Promise(resolve => setTimeout(resolve, 16));
    }
    return false;
  } finally {
    measured.disconnect(split);
    split.disconnect();
    meters.forEach(meter => meter.disconnect());
  }
}

export function markBypassed(failure: DspFailure | null = null) {
  graph?.stop();
  if (ctx && ctx.state === 'running') void ctx.suspend().catch(() => {});
  soundStore.set({ dsp: 'off', failure, eq: false });
}

export function setEq(on: boolean, mining = false) {
  spatial = mining;
  enabled = on;
  if (!graph || !ctx || !master) return;
  graph.route(Number(mining));
  graph.eq(Number(on));
  const gain = on || mining ? PROCESSED_MASTER : 1;
  const t = ctx.currentTime;
  master.gain.cancelScheduledValues(t);
  if (ctx.state !== 'running') master.gain.setValueAtTime(gain, t);
  else master.gain.setTargetAtTime(gain, t, 0.03);
  if (soundStore.get().dsp === 'on') soundStore.set({ eq: on });
}

/** 换歌、跳进度：检测器从头听，免得上一首的包络带进来 */
export function resetDetectors() {
  graph?.reset();
}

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
