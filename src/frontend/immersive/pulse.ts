import type { LyricLine } from '../api/types';

/**
 * 沉浸页的律动源。
 *
 * - spectrum：处理链在出声时，从音效引擎的只读分接拿真实频谱，低频通量做起拍检测；
 * - lyric：直通播放拿不到频谱（CDN 不保证 CORS，直通元素不进 Web Audio），
 *   用歌词时间轴起拍：每句开头一记重拍，句中按估计的逐字时刻轻拍；
 * - idle：暂停或没有可用的时间信息，只剩场景自己的呼吸。
 *
 * 输出都是 0~1 的平滑量，场景只拿它调幅度，不做闪光。
 */

export const BANDS = 64;

export interface PulseFrame {
  source: 'spectrum' | 'lyric' | 'idle';
  /** 总体响度包络 */
  level: number;
  bass: number;
  mid: number;
  high: number;
  /** 起拍包络：起拍时冲到 strength，随后约 0.5 s 落回 */
  kick: number;
  /** 这一帧有新的起拍（给涟漪用），0 表示没有 */
  onset: number;
  /** 对数分布的 64 段频谱，0~1 */
  spectrum: Float32Array;
}

export interface PulseInput {
  playing: boolean;
  timeMs: number;
  lines: LyricLine[];
  active: number;
}

const approach = (cur: number, target: number, dt: number, up: number, down: number) => {
  const tau = target > cur ? up : down;
  return cur + (target - cur) * (1 - Math.exp(-dt / tau));
};

/** 平滑的一维值噪声，给合成频谱一点起伏 */
function vnoise(x: number) {
  const i = Math.floor(x);
  const f = x - i;
  const h = (n: number) => {
    const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
    return s - Math.floor(s);
  };
  const u = f * f * (3 - 2 * f);
  return h(i) * (1 - u) + h(i + 1) * u;
}

export class PulseDriver {
  readonly frame: PulseFrame = {
    source: 'idle', level: 0, bass: 0, mid: 0, high: 0, kick: 0, onset: 0, spectrum: new Float32Array(BANDS),
  };

  private raw: Float32Array<ArrayBuffer> | null = null;
  private binOf: Int32Array | null = null;
  private prevLow = 0;
  private fluxHist: number[] = [];
  private lastOnsetAt = -1e9;
  private clock = 0;
  /** lyric 模式下已经发过拍的（句, 字）位置，防止同一拍重复触发 */
  private lastBeatKey = '';
  private lastLyricTime = -1;

  constructor(private readonly tap: () => AnalyserNode | null) {}

  update(dt: number, input: PulseInput): PulseFrame {
    this.clock += dt;
    const f = this.frame;
    f.onset = 0;
    const analyser = input.playing ? this.tap() : null;
    if (analyser) this.fromSpectrum(analyser, dt);
    else if (input.playing && input.lines.length) this.fromLyrics(dt, input);
    else this.decay(dt, 'idle');
    return f;
  }

  /** 换歌、跳进度时调用：歌词起拍从新位置重新数 */
  reset() {
    this.lastBeatKey = '';
    this.lastLyricTime = -1;
    this.fluxHist.length = 0;
    this.prevLow = 0;
  }

  private decay(dt: number, source: PulseFrame['source']) {
    const f = this.frame;
    f.source = source;
    f.level = approach(f.level, 0, dt, 0.1, 0.9);
    f.bass = approach(f.bass, 0, dt, 0.1, 0.7);
    f.mid = approach(f.mid, 0, dt, 0.1, 0.7);
    f.high = approach(f.high, 0, dt, 0.1, 0.7);
    f.kick = approach(f.kick, 0, dt, 0.05, 0.45);
    for (let i = 0; i < BANDS; i++) f.spectrum[i] = approach(f.spectrum[i], 0, dt, 0.1, 0.6);
  }

  private fromSpectrum(a: AnalyserNode, dt: number) {
    const f = this.frame;
    f.source = 'spectrum';
    if (!this.raw || this.raw.length !== a.frequencyBinCount) {
      this.raw = new Float32Array(a.frequencyBinCount);
      this.binOf = new Int32Array(BANDS + 1);
      const nyquist = a.context.sampleRate / 2;
      const lo = Math.log(32);
      const hi = Math.log(16000);
      for (let b = 0; b <= BANDS; b++) {
        const hz = Math.exp(lo + ((hi - lo) * b) / BANDS);
        this.binOf[b] = Math.min(this.raw.length - 1, Math.max(1, Math.round((hz / nyquist) * this.raw.length)));
      }
    }
    a.getFloatFrequencyData(this.raw);
    const raw = this.raw;
    const binOf = this.binOf!;
    const span = a.maxDecibels - a.minDecibels;
    let low = 0;
    let bass = 0;
    let mid = 0;
    let high = 0;
    for (let b = 0; b < BANDS; b++) {
      let peak = a.minDecibels;
      const end = Math.max(binOf[b] + 1, binOf[b + 1]);
      for (let k = binOf[b]; k < end; k++) peak = Math.max(peak, raw[k]);
      // 高频天然弱，按频段抬一点，免得外圈永远不动
      const tilt = (b / BANDS) * 9;
      const v = Math.min(1, Math.max(0, (peak + tilt - a.minDecibels) / span));
      f.spectrum[b] = approach(f.spectrum[b], v, dt, 0.035, 0.22);
      if (b < 12) bass += v;
      else if (b < 40) mid += v;
      else high += v;
      if (b < 18) low += v;
    }
    bass /= 12;
    mid /= 28;
    high /= 24;
    f.bass = approach(f.bass, bass, dt, 0.04, 0.25);
    f.mid = approach(f.mid, mid, dt, 0.05, 0.3);
    f.high = approach(f.high, high, dt, 0.05, 0.3);
    f.level = approach(f.level, bass * 0.5 + mid * 0.35 + high * 0.15, dt, 0.08, 0.5);

    // 低频通量 + 自适应阈值起拍
    const flux = Math.max(0, low - this.prevLow);
    this.prevLow = low;
    const hist = this.fluxHist;
    hist.push(flux);
    if (hist.length > 50) hist.shift();
    const mean = hist.reduce((s, x) => s + x, 0) / hist.length;
    const sd = Math.sqrt(hist.reduce((s, x) => s + (x - mean) ** 2, 0) / hist.length);
    if (hist.length > 12 && flux > mean + 1.6 * sd && flux > 0.35 && this.clock - this.lastOnsetAt > 0.24) {
      this.lastOnsetAt = this.clock;
      const s = Math.min(1, 0.45 + flux / 3);
      f.onset = s;
      f.kick = Math.max(f.kick, s);
    }
    f.kick = approach(f.kick, 0, dt, 0.05, 0.42);
  }

  private fromLyrics(dt: number, { timeMs, lines, active }: PulseInput) {
    const f = this.frame;
    f.source = 'lyric';
    // 往回跳了：允许同一句重新起拍
    if (timeMs < this.lastLyricTime - 400) this.lastBeatKey = '';
    this.lastLyricTime = timeMs;
    const line = lines[active];
    let energy = 0.18;
    if (line) {
      const nextAt = lines[active + 1]?.timeMs ?? line.timeMs + 6000;
      const chars = Math.max(1, [...line.text].length);
      const sung = chars * 290 + 500;
      const span = Math.max(400, Math.min(nextAt - line.timeMs, sung));
      const per = span / chars;
      const into = timeMs - line.timeMs;
      const k = Math.floor(into / per);
      const singing = into >= 0 && into < span;
      energy = singing ? 0.62 : 0.3;
      const key = `${active}:${singing ? Math.min(k, chars - 1) : 'tail'}`;
      if (singing && key !== this.lastBeatKey) {
        this.lastBeatKey = key;
        const s = k === 0 ? 0.95 : k % 4 === 0 ? 0.5 : 0.26;
        f.onset = k === 0 || k % 4 === 0 ? s : 0;
        f.kick = Math.max(f.kick, s);
      }
    }
    const t = this.clock;
    f.kick = approach(f.kick, 0, dt, 0.05, 0.5);
    const swell = energy * (0.75 + 0.25 * Math.sin(t * 1.7));
    f.bass = approach(f.bass, swell * 0.7 + f.kick * 0.35, dt, 0.05, 0.35);
    f.mid = approach(f.mid, swell * 0.6, dt, 0.1, 0.4);
    f.high = approach(f.high, swell * 0.35 + f.kick * 0.15, dt, 0.1, 0.4);
    f.level = approach(f.level, swell, dt, 0.1, 0.6);
    for (let b = 0; b < BANDS; b++) {
      const x = b / BANDS;
      // 粗略的音乐频谱形状：低频高、往上滚降，再叠一点缓慢的噪声起伏
      const shape = 0.85 * Math.exp(-x * 2.4) + 0.12;
      const n = 0.55 + 0.45 * vnoise(b * 0.35 + t * 1.3);
      const v = Math.min(1, shape * n * (f.level * 1.1 + (b < 10 ? f.kick * 0.5 : f.kick * 0.15)));
      f.spectrum[b] = approach(f.spectrum[b], v, dt, 0.05, 0.25);
    }
  }
}
