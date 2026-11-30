// 沉浸模式的节拍表：鼓点的时间点、力度、强拍，和整首的响度起伏。
//
// 取法按优先级：
// 1. 后端 GET /api/music/track/:id/beats（契约见 docs/beat-map-contract.md）：服务端解码整曲、按首缓存，最准也最省；
// 2. 后端还没部署 / 还在分析时，前端自己算：播放用的 <audio> 地址在第三方 CDN 上、不保证带 CORS，
//    接 AnalyserNode 会被浏览器静音（见 player.ts 淡入淡出那段），所以这里不碰正在放的那一份，
//    另外按 CORS 取一份整曲，离线解码 → 150Hz 低通 → 能量包络 → 找起音峰；
// 3. 都取不到就返回 null，舞台退回到「歌词换行时推一下」的律动。

import { music } from '../api/music';
import { ApiError } from '../api/http';
import type { TrackBeats } from '../api/types';

export interface BeatMap {
  /** 起音时间，毫秒，升序 */
  times: Float32Array;
  /** 对应力度 0~1（相对整首最强的那几下） */
  strength: Float32Array;
  /** 1 = 小节第一拍；没有时按力度挑重音 */
  down?: Uint8Array;
  /** 响度包络 0~1 */
  energy?: { hopMs: number; v: Float32Array };
  bpm?: number | null;
  source: 'server' | 'client';
}

/** 整曲超过这个大小就不取了：手机流量和解码内存都划不来（无损 4 分钟约 30MB） */
const MAX_BYTES = 24 * 1024 * 1024;
/** 只看低频，采样率压到 4kHz 足够，解码和渲染都省 */
const RATE = 4000;
const HOP = 40; // 10ms 一帧
const MAX_CACHE = 24;

const cache = new Map<string, Promise<BeatMap | null>>();
/** 后端没有这个接口（老版本还没部署）：这次会话里不再问 */
let serverMissing = false;

export function beatMapOf(trackId: string, url: string | null, signal?: AbortSignal): Promise<BeatMap | null> {
  const hit = cache.get(trackId);
  if (hit) return hit;
  const job = (async () => {
    const server = await fromServer(trackId, signal);
    if (server) return server;
    signal?.throwIfAborted();
    if (!url || typeof OfflineAudioContext === 'undefined') return null;
    return analyse(url, signal);
  })().catch(() => null);
  cache.set(trackId, job);
  // 被取消的不留在缓存里，下次进沉浸模式重新取
  job.then((m) => {
    if (!m && signal?.aborted) cache.delete(trackId);
  });
  if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value!);
  return job;
}

async function fromServer(trackId: string, signal?: AbortSignal): Promise<BeatMap | null> {
  if (serverMissing) return null;
  let data: TrackBeats;
  try {
    data = await music.beats(trackId, signal);
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    // 路由不存在时 Next 回的是 HTML 404（不是带 code 的 JSON），说明后端还没部署这个接口
    if (e instanceof ApiError && e.status === 404 && e.code === 5000) serverMissing = true;
    return null;
  }
  // pending：这次先自己算，下次进来再问后端
  return data.status === 'ready' ? parseServer(data) : null;
}

/** 后端的列式 JSON → BeatMap（导出给单测用）。数据不合契约时返回 null，交给前端自己算 */
export function parseServer(data: Extract<TrackBeats, { status: 'ready' }>): BeatMap | null {
  const { t, s, down } = data.beats ?? ({} as never);
  if (!Array.isArray(t) || !Array.isArray(s) || t.length !== s.length || t.length < 8) return null;
  const times = new Float32Array(t);
  for (let i = 1; i < times.length; i++) if (!(times[i] >= times[i - 1])) return null;
  const map: BeatMap = {
    times,
    strength: new Float32Array(s.map((v) => Math.min(1, Math.max(0, Number(v) || 0)))),
    bpm: data.bpm,
    source: 'server',
  };
  if (Array.isArray(down) && down.length === t.length) map.down = new Uint8Array(down.map((v) => (v ? 1 : 0)));
  const e = data.energy;
  if (e && e.hopMs > 0 && Array.isArray(e.v) && e.v.length) map.energy = { hopMs: e.hopMs, v: new Float32Array(e.v.map((v) => Math.min(1, Math.max(0, Number(v) || 0)))) };
  return map;
}

async function analyse(url: string, signal?: AbortSignal): Promise<BeatMap | null> {
  const res = await fetch(url, { mode: 'cors', credentials: 'omit', signal });
  if (!res.ok) return null;
  const size = Number(res.headers.get('content-length') || 0);
  if (size > MAX_BYTES) {
    void res.body?.cancel();
    return null;
  }
  const bytes = await res.arrayBuffer();
  if (bytes.byteLength > MAX_BYTES) return null;
  signal?.throwIfAborted();

  // 先按 4kHz 解码（decodeAudioData 会重采样到上下文的采样率），再过一遍低通渲染出来
  const probe = new OfflineAudioContext(1, 1, RATE);
  const decoded = await probe.decodeAudioData(bytes);
  signal?.throwIfAborted();
  const ctx = new OfflineAudioContext(1, decoded.length, RATE);
  const src = ctx.createBufferSource();
  src.buffer = decoded;
  const lp = ctx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.value = 150;
  lp.Q.value = 0.8;
  src.connect(lp).connect(ctx.destination);
  src.start();
  const low = (await ctx.startRendering()).getChannelData(0);
  signal?.throwIfAborted();
  return detect(low, RATE, HOP);
}

/**
 * 起音检测（导出给单测用）：
 * 整流后过一个「快起慢落」的包络跟随器（起 4ms、落 70ms），低频正弦在短窗里按相位忽大忽小的抖动就没了；
 * 再取 20ms 跨度的上升量，在 ±60ms 内是局部最大、且高过前后 400ms 均值的 1.5 倍、并且不小于整首最大上升量的 8% 才算一下。
 * 顺带出一条 250ms 一格的低频响度包络（按整首 95 分位归一），给舞台分辨安静段和高潮段
 */
export function detect(samples: Float32Array, rate: number, hop: number): BeatMap | null {
  const frames = Math.floor(samples.length / hop);
  if (frames < 200) return null;
  const up = 1 - Math.exp(-1 / (0.004 * rate));
  const down = 1 - Math.exp(-1 / (0.07 * rate));
  const env = new Float32Array(frames);
  let e = 0;
  for (let i = 0, f = 0; f < frames; f++) {
    for (const end = (f + 1) * hop; i < end; i++) {
      const x = Math.abs(samples[i]);
      e += (x - e) * (x > e ? up : down);
    }
    env[f] = e;
  }
  const frameMs = (hop / rate) * 1000;
  const span = Math.max(1, Math.round(20 / frameMs));
  const flux = new Float32Array(frames);
  let top = 0;
  for (let f = span; f < frames; f++) {
    flux[f] = Math.max(0, env[f] - env[f - span]);
    if (flux[f] > top) top = flux[f];
  }
  if (top < 1e-3) return null;

  const win = Math.round(400 / frameMs);
  const local = Math.round(60 / frameMs);
  const minGap = Math.round(180 / frameMs);
  // 前缀和求滑动均值
  const sum = new Float64Array(frames + 1);
  for (let f = 0; f < frames; f++) sum[f + 1] = sum[f] + flux[f];
  const times: number[] = [];
  const raw: number[] = [];
  let last = -minGap;
  for (let f = 1; f < frames - 1; f++) {
    const v = flux[f];
    if (v < top * 0.08 || f - last < minGap) continue;
    const lo = Math.max(0, f - win);
    const hi = Math.min(frames, f + win + 1);
    if (v <= ((sum[hi] - sum[lo]) / (hi - lo)) * 1.5) continue;
    let peak = true;
    for (let k = Math.max(0, f - local); k <= Math.min(frames - 1, f + local); k++)
      if (flux[k] > v || (flux[k] === v && k < f)) {
        peak = false;
        break;
      }
    if (!peak) continue;
    last = f;
    // 上升段的中点更接近听到的那一下
    times.push((f - span / 2) * frameMs);
    raw.push(v);
  }
  if (times.length < 8) return null;
  // 力度按整首 90 分位归一，个别爆点不至于把其余的都压成很小
  const sorted = [...raw].sort((a, b) => a - b);
  const ref = sorted[Math.floor(sorted.length * 0.9)] || sorted[sorted.length - 1];
  const strength = new Float32Array(raw.map((v) => Math.min(1, v / ref)));

  const ehop = 250;
  const per = Math.max(1, Math.round(ehop / frameMs));
  const ev = new Float32Array(Math.ceil(frames / per));
  for (let i = 0; i < ev.length; i++) {
    let s = 0;
    const end = Math.min(frames, (i + 1) * per);
    for (let f = i * per; f < end; f++) s += env[f];
    ev[i] = s / Math.max(1, end - i * per);
  }
  const es = [...ev].sort((a, b) => a - b);
  const eref = es[Math.floor(es.length * 0.95)] || 1;
  for (let i = 0; i < ev.length; i++) ev[i] = Math.min(1, ev[i] / eref);
  return { times: new Float32Array(times), strength, energy: { hopMs: ehop, v: ev }, source: 'client' };
}

/** 第一个时间 >= t 的下标 */
export function beatIndexAt(map: BeatMap, t: number): number {
  let lo = 0;
  let hi = map.times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (map.times[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function energyAt(map: BeatMap | null, t: number): number | null {
  const e = map?.energy;
  if (!e) return null;
  const x = t / e.hopMs;
  const i = Math.max(0, Math.min(e.v.length - 1, Math.floor(x)));
  const j = Math.min(e.v.length - 1, i + 1);
  return e.v[i] + (e.v[j] - e.v[i]) * Math.min(1, Math.max(0, x - i));
}

export interface BeatFrame {
  /** 鼓点包络 0~1 */
  kick: number;
  /** 强拍包络 0~1 */
  accent: number;
  /** 这一帧刚到的那一下（没有为 null） */
  hit: { strength: number; accent: boolean } | null;
}

interface Pulse {
  at: number;
  amp: number;
  accent: boolean;
  release: number;
}

/**
 * 节拍跟随：按播放时间把节拍表里到点的那几下变成「起 - 停 - 落」的包络（思路参考 Mineradio 的 beat camera：
 * 每一下有自己的起音、保持、释放时间，重的那下落得慢）。强拍单独一条包络，舞台拿它做镜头推近和整圈波。
 * 跳播（拖进度、换歌）时重新对齐，不会把跳过的鼓点一口气补放。
 */
export class BeatFollower {
  private idx = 0;
  private lastT = -1;
  private pulses: Pulse[] = [];
  private map: BeatMap | null = null;
  /** 没有强拍信息时：滑动地估一下「这一下比最近的都重」 */
  private recent = 0.5;

  setMap(map: BeatMap | null) {
    this.map = map;
    this.lastT = -1;
    this.pulses = [];
  }

  /** 外部推一下（比如没有节拍表时歌词换句） */
  push(t: number, strength: number, accent: boolean) {
    this.pulses.push({ at: t, amp: strength, accent, release: 450 + strength * 300 });
    if (this.pulses.length > 6) this.pulses.shift();
  }

  /** t：播放时间（毫秒） */
  update(t: number, playing: boolean): BeatFrame {
    const map = this.map;
    const jumped = this.lastT < 0 || t < this.lastT - 60 || t > this.lastT + 1200;
    let hit: BeatFrame['hit'] = null;
    if (jumped) {
      this.pulses = [];
      if (map) this.idx = beatIndexAt(map, t);
    }
    if (map) {
      while (this.idx < map.times.length && map.times[this.idx] <= t) {
        const i = this.idx++;
        if (!playing) continue;
        const s = map.strength[i];
        const accent = map.down ? map.down[i] === 1 && s > 0.3 : s > Math.max(0.82, this.recent * 1.25);
        this.recent = this.recent * 0.85 + s * 0.15;
        // 重的那下（强拍、力度大）落得慢一点，轻的一闪就过
        this.push(map.times[i], s, accent);
        if (!hit || s > hit.strength) hit = { strength: s, accent };
      }
    }
    this.lastT = t;
    let kick = 0;
    let accent = 0;
    // 软起、长落：起 90ms（缓入缓出，不是一下跳满），落 0.45~0.75s。舞台那边再过一道弹簧，看不出「一闪」
    const ATTACK = 90;
    this.pulses = this.pulses.filter((p) => {
      const age = t - p.at;
      if (age < 0) return true;
      let v: number;
      if (age < ATTACK) {
        const a = age / ATTACK;
        v = a * a * (3 - 2 * a);
      } else {
        const r = (age - ATTACK) / p.release;
        if (r >= 1) return false;
        v = (1 - r) * (1 - r) * (1 + 2 * r);
      }
      kick = Math.max(kick, v * p.amp);
      if (p.accent) accent = Math.max(accent, v * Math.min(1, p.amp + 0.2));
      return true;
    });
    if (!playing) {
      kick = 0;
      accent = 0;
    }
    return { kick, accent, hit };
  }
}
