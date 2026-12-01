/**
 * Mining 本机声场的 Web Audio 图。
 *
 * 移植自 docs/mining-spatial/frozen（用户选定的 Live-Room-Bass-AB · B 路）。
 * 节点、系数、时间常数都照冻结源码逐项保留；和冻结版的差别只有产品接入需要的几处：
 * - Worklet 模块由引擎统一加载一次（public/audio/mining-dsp.worklet.js，就是三份冻结 Worklet 原文拼接），
 *   这里的构建函数都是同步的；
 * - 智能 EQ 四路、中央低频、居中咬字的控制信号先过一只 GainNode（eq 量）再进滤波器增益，
 *   EQ 开关就是把这只增益缓变到 0 或 1。为 1 时与冻结版逐样本相同；
 * - 原声 + EQ 是一条独立支路：原始 M/S 直接进同一套智能 EQ 和中央低频/咬字，空间项全关，
 *   入口延时与 Mining 支路的卷积固有延时对齐，两路由冻结的 aligned-comparison 做 35 ms 淡变；
 * - 输出不直接连 destination，由引擎接主增益。
 *
 * 卷积核不随代码分发，由 kernels.ts 在运行时加载并校验哈希。
 */

export type KernelBank = Record<string, string[]>;
export type Gains = [number, number];

/** 冻结版智能 EQ 的四路曲线 */
const curves = [
  { bus: 'side', type: 'peaking', hz: 330, q: 0.82 },
  { bus: 'mid', type: 'peaking', hz: 2450, q: 0.85 },
  { bus: 'mid', type: 'peaking', hz: 7200, q: 1.4 },
  { bus: 'side', type: 'highshelf', hz: 8900, q: 0.7 },
] as const;

const gainNode = (ctx: BaseAudioContext, value: number) => {
  const node = ctx.createGain();
  node.gain.value = value;
  return node;
};

/** 一只控制量缩放器：detector 输出 → 这里 → 滤波器 gain。value 就是 EQ 开关的量 */
const controlScale = (ctx: BaseAudioContext, value: number) => {
  const node = ctx.createGain();
  node.gain.value = value;
  node.channelCount = 1;
  node.channelCountMode = 'explicit';
  return node;
};

export interface TonalStage {
  mid: AudioNode;
  side: AudioNode;
  detector: AudioWorkletNode;
  controls: GainNode[];
  select(value: number): void;
  reset(): void;
}

/** frozen/smart-eq.js · buildTonalStage */
export function buildTonalStage(ctx: BaseAudioContext, mid: AudioNode, side: AudioNode, eq: number): TonalStage {
  const buses: Record<'mid' | 'side', AudioNode> = { mid, side };
  const filters = curves.map((spec) => {
    const node = ctx.createBiquadFilter();
    node.type = spec.type;
    node.frequency.value = Math.min(spec.hz, 0.45 * ctx.sampleRate);
    node.Q.value = spec.q;
    node.gain.value = 0;
    try { node.gain.automationRate = 'k-rate'; } catch { /* 老浏览器没有 automationRate */ }
    buses[spec.bus].connect(node);
    buses[spec.bus] = node;
    return node;
  });
  let mode = 0;
  const detector = new AudioWorkletNode(ctx, 'chorus-eq-compare', {
    numberOfInputs: 2, numberOfOutputs: 4, outputChannelCount: [1, 1, 1, 1],
    channelCount: 1, channelCountMode: 'explicit', parameterData: { versionMix: mode },
  });
  mid.connect(detector, 0, 0);
  side.connect(detector, 0, 1);
  const controls = filters.map((b, i) => {
    const c = controlScale(ctx, eq);
    detector.connect(c, i);
    c.connect(b.gain);
    return c;
  });
  return {
    mid: buses.mid, side: buses.side, detector, controls,
    select(value) {
      mode = value;
      const p = detector.parameters.get('versionMix')!, time = ctx.currentTime;
      if (time === 0) { p.setValueAtTime(mode, time); return; }
      p.setTargetAtTime(mode, time, 0.009);
    },
    reset() { detector.port.postMessage({ enable: true }); },
  };
}

export interface RoomContour {
  join: ChannelMergerNode;
  ambience: GainNode;
  detector: AudioWorkletNode;
  controls: GainNode[];
  reset(): void;
  width(value: number, when: number): void;
}

/** frozen/stage-and-contour.js · buildRoomContour */
export function buildRoomContour(
  ctx: BaseAudioContext, tonal: TonalStage, originalMid: AudioNode, originalSide: AudioNode, alignedSide: AudioNode,
  eq: number, onGains?: (g: Gains) => void,
): RoomContour {
  function filter(input: AudioNode, type: BiquadFilterType, hz: number, q: number) {
    const node = ctx.createBiquadFilter(); node.type = type; node.frequency.value = hz; node.Q.value = q;
    if (type === 'peaking') { node.gain.value = 0; try { node.gain.automationRate = 'k-rate'; } catch { /* 同上 */ } }
    input.connect(node); return node;
  }
  function firstOrder(input: AudioNode, hz: number, high: boolean) {
    const k = Math.tan(Math.PI * hz / ctx.sampleRate), d = 1 + k;
    const b = high ? [1 / d, -1 / d] : [k / d, k / d];
    const node = ctx.createIIRFilter(b, [1, (k - 1) / d]); input.connect(node); return node;
  }
  function scaled(input: AudioNode, destination: AudioNode, level: number) {
    const amp = ctx.createGain(); amp.gain.value = level; input.connect(amp); amp.connect(destination);
  }
  const bass = filter(tonal.mid, 'peaking', 77, 0.93);
  const presence = filter(bass, 'peaking', 1860, 0.94);
  // Derive every additional spatial cue strictly from the input difference channel.
  const band = firstOrder(firstOrder(alignedSide, 390, true), 6100, false);
  const ambience = ctx.createGain();
  // Pin the association of three Float32 terms. Chromium may otherwise sum
  // three inputs in different orders between processes.
  const early = ctx.createGain();
  scaled(band, early, 0.16);
  early.connect(ambience);
  for (const [seconds, amount] of [[0.0113, 0.069], [0.0187, -0.042]]) {
    const delay = ctx.createDelay(0.04); delay.delayTime.value = seconds;
    band.connect(delay); scaled(delay, seconds === 0.0113 ? early : ambience, amount);
  }
  const side = ctx.createGain(); tonal.side.connect(side); ambience.connect(side);
  const left = ctx.createGain(), right = ctx.createGain(), join = ctx.createChannelMerger(2);
  presence.connect(left); presence.connect(right); side.connect(left); scaled(side, right, -1);
  left.connect(join, 0, 0); right.connect(join, 0, 1);

  const detector = new AudioWorkletNode(ctx, 'bass-contour', {
    numberOfInputs: 5, numberOfOutputs: 2, outputChannelCount: [1, 1], channelCount: 1, channelCountMode: 'explicit',
  });
  const lowBand = filter(tonal.mid, 'bandpass', 77, 0.85);
  filter(lowBand, 'lowpass', 150, -3.01).connect(detector, 0, 0);
  tonal.mid.connect(detector, 0, 1);
  filter(originalMid, 'bandpass', 1800, 0.83).connect(detector, 0, 2);
  filter(originalSide, 'bandpass', 1800, 0.83).connect(detector, 0, 3);
  filter(originalMid, 'highpass', 5700, Math.SQRT1_2).connect(detector, 0, 4);
  const controls = [bass, presence].map((b, i) => {
    const c = controlScale(ctx, eq);
    detector.connect(c, i);
    c.connect(b.gain);
    return c;
  });
  detector.port.onmessage = (e) => onGains?.(e.data as Gains);
  return {
    join, ambience, detector, controls,
    reset() { detector.port.postMessage(0); },
    width(value, when) { ambience.gain.setTargetAtTime(1.10 - 0.28 * value, when, 1.1); },
  };
}

/** 把 bank 里最接近当前采样率的那组核解出来，冻结版的线性插值重采样原样保留 */
export function kernelsFor(bank: KernelBank, rate: number) {
  const rates = Object.keys(bank).map(Number);
  const reference = rates.reduce((a, b) => (Math.abs(a - rate) < Math.abs(b - rate) ? a : b));
  const filters = bank[String(reference)].map(
    (text) => new Float32Array(Uint8Array.from(atob(text), (c) => c.charCodeAt(0)).buffer),
  );
  return { reference, filters };
}

export interface SoundGraph {
  /** 立体声输入：接 MediaElementSource */
  input: GainNode;
  /** 立体声输出：已按模式混好，接主增益 */
  output: AudioNode;
  /** 有核才有 Mining 支路 */
  mining: boolean;
  /** Mining 支路的固有延时（秒），原声支路已按它对齐 */
  latency: number;
  /** 0 = 原声支路，1 = Mining 支路；35 ms 样本级淡变 */
  route(value: number): void;
  /** 智能 EQ 与中央低频/咬字的量，0..1，缓变 */
  eq(value: number): void;
  /** 换歌、跳进度后让检测器从头听 */
  reset(): void;
  /** Offline renders drive the same width controller at exact source-frame boundaries. */
  scheduleWidth(input: AudioBuffer): void;
  start(isPlaying: () => boolean): void;
  stop(): void;
  dispose(): void;
}

/**
 * 整张图：Mining 支路（冻结 buildGraph 的 B 路）+ 原声支路 + 对齐淡变器。
 * bank 为 null 时只建原声支路。
 */
export function buildSoundGraph(
  ctx: BaseAudioContext,
  bank: KernelBank | null,
  opts: { route: number; eq: number; onContour?: (g: Gains) => void; onProcessorError?: () => void },
): SoundGraph {
  const rate = ctx.sampleRate;
  const nodes: AudioNode[] = [];
  const keep = <T extends AudioNode>(n: T) => { nodes.push(n); return n; };
  function route(from: AudioNode, dest: AudioNode, scale = 1, channel = 0) {
    const level = keep(gainNode(ctx, scale)); from.connect(level, channel, 0); level.connect(dest);
  }
  const stereo = keep(gainNode(ctx, 1));
  stereo.channelCount = 2; stereo.channelCountMode = 'explicit'; stereo.channelInterpretation = 'speakers';

  let latency = 0;
  let miningOut: AudioNode | null = null;
  const miningControls: GainNode[] = [];
  const resets: (() => void)[] = [];
  let analyse: ((isPlaying: () => boolean) => void) | null = null;
  let scheduleWidth: (input: AudioBuffer) => void = () => {};

  if (bank) {
    // ---- Mining 支路：frozen/stage-and-contour.js · buildGraph ----
    const { reference, filters } = kernelsFor(bank, rate);
    const convolver = (h: Float32Array) => {
      let samples: Float32Array<ArrayBuffer> = h as Float32Array<ArrayBuffer>;
      if (rate !== reference) {
        samples = new Float32Array(Math.round((h.length - 1) * rate / reference) + 1);
        for (let i = 0; i < samples.length; i++) {
          const pos = i * reference / rate, lo = Math.floor(pos), f = pos - lo;
          samples[i] = ((h[lo] || 0) * (1 - f) + (h[lo + 1] || 0) * f) * reference / rate;
        }
      }
      const buffer = ctx.createBuffer(1, samples.length, rate);
      buffer.copyToChannel(samples, 0);
      const node = keep(ctx.createConvolver()); node.normalize = false; node.buffer = buffer;
      return node;
    };
    const mid = keep(gainNode(ctx, 1)), side = keep(gainNode(ctx, 1));
    const splitter = keep(ctx.createChannelSplitter(2)); stereo.connect(splitter);
    route(splitter, mid, 0.5, 0); route(splitter, mid, 0.5, 1);
    route(splitter, side, 0.5, 0); route(splitter, side, -0.5, 1);

    const center = convolver(filters[0]), centerSides = convolver(filters[1]);
    mid.connect(center); mid.connect(centerSides);
    const sideOut = keep(gainNode(ctx, 1)), sideResponse = keep(gainNode(ctx, 0.40)), directSide = keep(ctx.createDelay(0.1));
    latency = (center.buffer!.length - 1) / (2 * rate);
    directSide.delayTime.value = latency;
    const alignedSides = keep(gainNode(ctx, 1));
    side.connect(directSide); directSide.connect(alignedSides); centerSides.connect(alignedSides);
    alignedSides.connect(sideOut); sideResponse.connect(sideOut);
    const stageSide = convolver(filters[2]); side.connect(stageSide); stageSide.connect(sideResponse);
    const tonal = buildTonalStage(ctx, center, sideOut, opts.eq);
    tonal.select(1);
    const contour = buildRoomContour(ctx, tonal, mid, side, directSide, opts.eq, opts.onContour);
    miningControls.push(...tonal.controls, ...contour.controls);
    resets.push(() => { tonal.reset(); contour.reset(); });
    miningOut = contour.join;
    nodes.push(tonal.detector, contour.detector, contour.join, contour.ambience);

    const ma = keep(ctx.createAnalyser()), sa = keep(ctx.createAnalyser());
    ma.fftSize = sa.fftSize = 2048; mid.connect(ma); side.connect(sa);
    const mb = new Float32Array(ma.fftSize), sb = new Float32Array(sa.fftSize);
    const adjustWidth = (me: number, se: number, when: number) => {
      if (me + se < 0.00015) return;
      const width = Math.max(0, Math.min(1, (se / (se + me) - 0.1) / 0.3));
      sideResponse.gain.setTargetAtTime(0.53 - 0.22 * width, when, 2);
      contour.width(width, when);
    };
    scheduleWidth = (input) => {
      const left = input.getChannelData(0), right = input.getChannelData(1);
      const step = Math.round(rate * 0.4);
      for (let end = step; end < input.length; end += step) {
        let me = 0, se = 0;
        for (let i = end - ma.fftSize; i < end; i++) {
          const m = (left[i] + right[i]) / 2, s = (left[i] - right[i]) / 2;
          me += m * m;
          se += s * s;
        }
        adjustWidth(me, se, end / rate);
      }
    };
    analyse = (isPlaying) => {
      if (!isPlaying() || ctx.state !== 'running') return;
      ma.getFloatTimeDomainData(mb); sa.getFloatTimeDomainData(sb);
      let me = 0, se = 0; for (let i = 0; i < mb.length; i++) { me += mb[i] * mb[i]; se += sb[i] * sb[i]; }
      adjustWidth(me, se, ctx.currentTime);
    };
  }

  // ---- 原声支路：原始 M/S → 智能 EQ → 中央低频/咬字，空间项全关；入口延时对齐 Mining 支路 ----
  const rawIn = keep(ctx.createDelay(0.1));
  rawIn.delayTime.value = latency;
  stereo.connect(rawIn);
  const rawSplit = keep(ctx.createChannelSplitter(2));
  rawIn.connect(rawSplit);
  const m = keep(gainNode(ctx, 1)), s = keep(gainNode(ctx, 1));
  route(rawSplit, m, 0.5, 0); route(rawSplit, m, 0.5, 1);
  route(rawSplit, s, 0.5, 0); route(rawSplit, s, -0.5, 1);
  const rawTonal = buildTonalStage(ctx, m, s, opts.eq);
  rawTonal.select(1);
  const rawContour = buildRoomContour(ctx, rawTonal, m, s, s, opts.eq);
  rawContour.ambience.gain.value = 0;
  const rawControls = [...rawTonal.controls, ...rawContour.controls];
  resets.push(() => { rawTonal.reset(); rawContour.reset(); });
  nodes.push(rawTonal.detector, rawContour.detector, rawContour.join, rawContour.ambience);

  // ---- 对齐淡变：frozen/comparison.js 的 aligned-comparison，A=原声支路，B=Mining 支路 ----
  const mixer = new AudioWorkletNode(ctx, 'aligned-comparison', {
    numberOfInputs: 2, numberOfOutputs: 2, outputChannelCount: [2, 2], channelCount: 2, channelCountMode: 'explicit',
    processorOptions: { delayFrames: 0 }, parameterData: { blend: miningOut ? opts.route : 0 },
  });
  nodes.push(mixer);
  rawContour.join.connect(mixer, 0, 0);
  if (miningOut) miningOut.connect(mixer, 0, 1);
  if (opts.onProcessorError) {
    for (const node of nodes) {
      if (node instanceof AudioWorkletNode) node.addEventListener('processorerror', opts.onProcessorError);
    }
  }
  const output = keep(gainNode(ctx, 1));
  mixer.connect(output, 0);

  let transition = { start: 0, end: 0, from: miningOut ? opts.route : 0, to: miningOut ? opts.route : 0 };
  let timer: ReturnType<typeof setInterval> | 0 = 0;
  let eqTarget = opts.eq;

  return {
    input: stereo,
    output,
    mining: !!miningOut,
    latency,
    route(value) {
      // frozen/comparison.js · select：从当前实际混合量起 35 ms 线性淡到目标，连续快速反切也不跳
      const v = miningOut ? value : 0;
      const p = mixer.parameters.get('blend')!, t = ctx.currentTime;
      const last = transition;
      const now = t >= last.end ? last.to : last.from + (last.to - last.from) * (t - last.start) / (last.end - last.start);
      p.cancelScheduledValues(t);
      if (ctx.state !== 'running') { p.setValueAtTime(v, t); transition = { start: t, end: t, from: v, to: v }; return; }
      p.setValueAtTime(now, t); p.linearRampToValueAtTime(v, t + 0.035);
      transition = { start: t, end: t + 0.035, from: now, to: v };
    },
    eq(value) {
      if (value === eqTarget) return;
      eqTarget = value;
      const t = ctx.currentTime;
      for (const c of [...miningControls, ...rawControls]) {
        c.gain.cancelScheduledValues(t);
        if (ctx.state !== 'running') c.gain.setValueAtTime(value, t);
        else c.gain.setTargetAtTime(value, t, 0.06);
      }
    },
    reset() { resets.forEach((fn) => fn()); },
    scheduleWidth,
    start(isPlaying) { if (analyse && !timer) timer = setInterval(() => analyse!(isPlaying), 400); },
    stop() { if (timer) clearInterval(timer); timer = 0; },
    dispose() {
      if (timer) clearInterval(timer); timer = 0;
      for (const n of nodes) { try { n.disconnect(); } catch { /* 已断开 */ } }
      for (const n of nodes) if (n instanceof AudioWorkletNode) { n.port.onmessage = null; n.port.close(); }
    },
  };
}
