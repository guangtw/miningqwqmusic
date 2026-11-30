import { describe, expect, it } from 'vitest';
import { BeatFollower, beatIndexAt, detect, energyAt, parseServer, type BeatMap } from '../../src/frontend/lib/beats';

const RATE = 4000;
const HOP = 40;

/** 合成一段低频底鼓：bpm 拍速，第 4 拍弱一点；可叠白噪声 */
function kicks(seconds: number, bpm: number, noise = 0) {
  const out = new Float32Array(RATE * seconds);
  const beat = 60 / bpm;
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  for (let i = 0; i < out.length; i++) {
    const t = i / RATE;
    const tb = t % beat;
    const strong = Math.floor(t / beat) % 4 === 3 ? 0.5 : 1;
    out[i] = Math.sin(2 * Math.PI * (45 + 70 * Math.exp(-tb * 30)) * tb) * Math.exp(-tb * 9) * 0.8 * strong + rnd() * noise;
  }
  return out;
}

describe('beat detection', () => {
  it('finds every kick of a steady 120 BPM pattern, on time', () => {
    const map = detect(kicks(20, 120), RATE, HOP)!;
    expect(map).not.toBeNull();
    // 20 秒 40 拍，第一拍前面没有参照可能漏掉
    expect(map.times.length).toBeGreaterThanOrEqual(38);
    expect(map.times.length).toBeLessThanOrEqual(41);
    for (const t of map.times) {
      const off = t % 500;
      expect(Math.min(off, 500 - off)).toBeLessThan(30);
    }
  });

  it('gives the weak beat a lower strength than the downbeats', () => {
    const map = detect(kicks(20, 120), RATE, HOP)!;
    const weak: number[] = [];
    const strong: number[] = [];
    map.times.forEach((t, i) => (Math.round(t / 500) % 4 === 3 ? weak : strong).push(map.strength[i]));
    const avg = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
    expect(avg(weak)).toBeLessThan(avg(strong) * 0.8);
    expect(Math.max(...map.strength)).toBeLessThanOrEqual(1);
  });

  it('still locks on under background noise', () => {
    const map = detect(kicks(20, 96, 0.08), RATE, HOP)!;
    const beat = 625;
    const near = [...map.times].filter((t) => {
      const off = t % beat;
      return Math.min(off, beat - off) < 35;
    });
    expect(near.length / map.times.length).toBeGreaterThan(0.85);
    expect(near.length).toBeGreaterThanOrEqual(28);
  });

  it('returns null for silence or a clip too short to judge', () => {
    expect(detect(new Float32Array(RATE * 10), RATE, HOP)).toBeNull();
    expect(detect(kicks(1, 120), RATE, HOP)).toBeNull();
  });

  it('beatIndexAt finds the first beat at or after a time', () => {
    const map: BeatMap = { times: new Float32Array([100, 600, 1100]), strength: new Float32Array([1, 1, 1]), source: 'client' };
    expect(beatIndexAt(map, 0)).toBe(0);
    expect(beatIndexAt(map, 600)).toBe(1);
    expect(beatIndexAt(map, 601)).toBe(2);
    expect(beatIndexAt(map, 5000)).toBe(3);
  });

  it('detect also returns a normalised loudness envelope', () => {
    const map = detect(kicks(20, 120), RATE, HOP)!;
    expect(map.energy!.hopMs).toBe(250);
    expect(map.energy!.v.length).toBe(80);
    expect(Math.max(...map.energy!.v)).toBeLessThanOrEqual(1);
    expect(energyAt(map, 10000)).toBeGreaterThan(0.3);
  });
});

describe('server beat map (docs/beat-map-contract.md)', () => {
  const ready = (over: Partial<{ t: number[]; s: number[]; down: number[] }> = {}) => ({
    trackId: '1',
    status: 'ready' as const,
    version: 1,
    durationMs: 10000,
    bpm: 120,
    beats: { t: [0, 500, 1000, 1500, 2000, 2500, 3000, 3500, 4000], s: [1, 0.4, 0.6, 0.4, 1, 0.4, 0.6, 0.4, 1], down: [1, 0, 0, 0, 1, 0, 0, 0, 1], ...over },
    energy: { hopMs: 500, v: [0.2, 0.4, 2] },
  });

  it('parses the columnar arrays and clamps values', () => {
    const map = parseServer(ready())!;
    expect(map.source).toBe('server');
    expect(Array.from(map.down!)).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    expect(map.energy!.v[2]).toBe(1);
    expect(energyAt(map, 250)).toBeCloseTo(0.3, 5);
  });

  it('rejects data that breaks the contract so the client can analyse instead', () => {
    expect(parseServer(ready({ s: [1] }))).toBeNull();
    expect(parseServer(ready({ t: [0, 500, 400, 1500, 2000, 2500, 3000, 3500, 4000] }))).toBeNull();
    // down 长度不对就当没有
    expect(parseServer(ready({ down: [1, 0] }))!.down).toBeUndefined();
  });
});

describe('BeatFollower', () => {
  const map = parseServer({
    trackId: '1', status: 'ready', version: 1, durationMs: 4000, bpm: 120,
    beats: { t: [0, 500, 1000, 1500, 2000, 2500, 3000, 3500], s: [1, 0.5, 0.5, 0.5, 1, 0.5, 0.5, 0.5], down: [1, 0, 0, 0, 1, 0, 0, 0] },
  })!;

  it('turns beats into a soft attack-release envelope, with downbeats on their own channel', () => {
    const f = new BeatFollower();
    f.setMap(map);
    f.update(1990, true);
    const hit = f.update(2001, true);
    expect(hit.hit).toEqual({ strength: 1, accent: true });
    // 软起：40ms 时还没到顶，90ms 才到
    expect(f.update(2040, true).kick).toBeLessThan(0.7);
    const peak = f.update(2090, true);
    expect(peak.kick).toBeCloseTo(1, 2);
    expect(peak.accent).toBeGreaterThan(0.9);
    const later = f.update(2200, true);
    expect(later.kick).toBeLessThan(peak.kick);
    expect(later.kick).toBeGreaterThan(0);
    const weak = f.update(2540, true);
    expect(weak.hit).toEqual({ strength: 0.5, accent: false });
  });

  it('does not replay skipped beats after a seek, and stays quiet when paused', () => {
    const f = new BeatFollower();
    f.setMap(map);
    f.update(100, true);
    const after = f.update(3200, true);
    expect(after.hit).toBeNull();
    expect(after.kick).toBe(0);
    expect(f.update(3520, false).kick).toBe(0);
  });
});
