import { expect, it } from 'vitest';
import { BANDS, PulseDriver } from '@/src/frontend/immersive/pulse';

const lines = [
  { timeMs: 1000, text: '夜车穿过沉睡的城' },
  { timeMs: 5000, text: '窗外的灯一盏一盏地后退' },
];

function run(driver: PulseDriver, from: number, to: number, playing = true) {
  const onsets: { at: number; s: number }[] = [];
  for (let t = from; t <= to; t += 16) {
    const f = driver.update(0.016, { playing, timeMs: t, lines, active: t >= 5000 ? 1 : t >= 1000 ? 0 : -1 });
    if (f.onset > 0) onsets.push({ at: t, s: f.onset });
  }
  return onsets;
}

it('without a spectrum tap it beats on lyric timing: a strong beat per line start, lighter ones inside', () => {
  const d = new PulseDriver(() => null);
  const onsets = run(d, 0, 4900);
  expect(d.frame.source).toBe('lyric');
  // 第一句开头重拍
  expect(onsets[0].at).toBeGreaterThanOrEqual(1000);
  expect(onsets[0].at).toBeLessThan(1040);
  expect(onsets[0].s).toBeGreaterThan(0.9);
  // 句中每四个字一记轻拍，同一拍不重复触发
  expect(onsets.length).toBeGreaterThan(1);
  expect(onsets.slice(1).every((o) => o.s < 0.6)).toBe(true);
  expect(new Set(onsets.map((o) => o.at)).size).toBe(onsets.length);
  // 下一句开头再来一记重拍
  const next = run(d, 4900, 5200);
  expect(next.some((o) => o.at >= 5000 && o.s > 0.9)).toBe(true);
});

it('seeking back lets the same line beat again', () => {
  const d = new PulseDriver(() => null);
  run(d, 900, 2200);
  const again = run(d, 900, 1200);
  expect(again.some((o) => o.s > 0.9)).toBe(true);
});

it('pausing decays everything back to rest', () => {
  const d = new PulseDriver(() => null);
  run(d, 0, 3000);
  expect(d.frame.level).toBeGreaterThan(0.1);
  run(d, 3000, 9000, false);
  expect(d.frame.source).toBe('idle');
  expect(d.frame.level).toBeLessThan(0.02);
  expect(d.frame.kick).toBeLessThan(0.02);
  expect(Math.max(...d.frame.spectrum)).toBeLessThan(0.02);
});

it('maps a real analyser into 64 log bands and detects a bass onset', () => {
  let loud = false;
  const analyser = {
    frequencyBinCount: 1024,
    minDecibels: -90,
    maxDecibels: -18,
    context: { sampleRate: 48000 },
    getFloatFrequencyData(out: Float32Array) {
      for (let i = 0; i < out.length; i++) out[i] = i < 8 && loud ? -20 : -85;
    },
  } as unknown as AnalyserNode;
  const d = new PulseDriver(() => analyser);
  let onset = 0;
  for (let i = 0; i < 60; i++) d.update(0.016, { playing: true, timeMs: i * 16, lines: [], active: -1 });
  loud = true;
  for (let i = 0; i < 6; i++) onset = Math.max(onset, d.update(0.016, { playing: true, timeMs: 1000 + i * 16, lines: [], active: -1 }).onset);
  expect(d.frame.source).toBe('spectrum');
  expect(d.frame.spectrum).toHaveLength(BANDS);
  expect(onset).toBeGreaterThan(0.4);
  expect(d.frame.bass).toBeGreaterThan(d.frame.high);
});
