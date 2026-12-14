// Build first with node ops/mining-stream/build.mjs. No network or music files.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const dir = process.argv[2] || fileURLToPath(new URL('../../ops/mining-stream/', import.meta.url));
const rate = 48000;
const wave = (i, hz) => Math.sin(2 * Math.PI * i * hz / rate);
function signal(frames, generate) {
  const data = new Float32Array(frames * 2);
  for (let i = 0; i < frames; ++i) {
    const [m, s] = generate(i);
    data[2 * i] = m + s;
    data[2 * i + 1] = m - s;
  }
  return data;
}
function render(input) {
  const frames = input.length / 2;
  const pcm = execFileSync(resolve(dir, 'stage'), [resolve(dir, 'kernels.bin'), String(frames)],
    { input, maxBuffer: frames * 6 + 65536 });
  assert.equal(pcm.length, frames * 6);
  return pcm;
}
const sample = (buf, i) => buf.readIntLE(3 * i, 3) / 8388608;
function analyze(pcm, start = 0) {
  let mid = 0, side = 0, peak = 0, index = 0;
  for (let i = start; i < pcm.length / 6; ++i) {
    const l = sample(pcm, 2 * i), r = sample(pcm, 2 * i + 1);
    mid += (l + r) ** 2;
    side += (l - r) ** 2;
    if (Math.max(Math.abs(l), Math.abs(r)) > peak) {
      peak = Math.max(Math.abs(l), Math.abs(r));
      index = i;
    }
  }
  return { peak, index, mid, side, ratio: 10 * Math.log10(side / mid) };
}

for (const n of [1, 97, 4096, 8311]) {
  assert.equal(analyze(render(new Float32Array(n * 2))).peak, 0);
  for (const t of [0, n - 1]) {
    const pulse = analyze(render(signal(n, i => [i === t ? .3 : 0, 0])));
    assert.equal(pulse.index, t);
    assert.ok(pulse.peak > .15);
  }
}
const center = analyze(render(signal(rate, i => [.16 * wave(i, 700) + .1 * wave(i, 3000), 0])), rate / 2);
assert.ok(center.ratio < -18, 'center leak');
const anti = analyze(render(signal(rate, i => [0, .22 * wave(i, 1500)])), rate / 2);
assert.equal(anti.mid, 0);
assert.ok(anti.peak > .10 && anti.peak < .22);
const mix = analyze(render(signal(rate, i => [.19 * wave(i, 900), .056 * wave(i, 1270)])), rate / 2);
assert.ok(mix.ratio > -8 && mix.ratio < -2, 'moderate-width band');
const bass = analyze(render(signal(rate, i => [.17 * wave(i, 54), .045 * wave(i, 62)])), rate / 2);
assert.ok(bass.ratio < -10 && bass.ratio > -16, 'low-frequency spread');

// An isolated hit must not acquire a second attack ahead of its real one,
// including when it lands between different analysis hops.
for (const offset of [0, 64, 128, 192]) {
  const at = 8192 + offset;
  const impulse = render(signal(16901, i => [i === at ? .48 : 0, 0]));
  assert.equal(analyze(impulse).index, at);
  const pre = analyze(impulse.subarray(0, (at - 96) * 6));
  assert.ok(pre.peak < .0001, 'pre-echo before pulse');
}
for (const pan of [-1, 1]) {
  const oneSide = render(signal(rate, i => {
    const tone = .125 * wave(i, 1250);
    return [tone, tone * pan];
  }));
  let direct = 0, opposite = 0;
  for (let i = rate / 2; i < rate; ++i) {
    direct += sample(oneSide, i * 2 + Number(pan < 0)) ** 2;
    opposite += sample(oneSide, i * 2 + Number(pan > 0)) ** 2;
  }
  assert.ok(direct > opposite * 30, 'hard pan stays on its original side');
}

// The initial attack gets extra definition, but sustained energy settles.
// Ratios are measured on the same note, independent of master level.
function noteAccent(leadIn) {
  const note = render(signal(2 * rate, i => [(i < rate / 2 ? leadIn : .14) * wave(i, 2250), 0]));
  function energyDb(ms) {
    const start = 48 * ms, end = start + 960;
    const { mid, side } = analyze(note.subarray(start * 6, end * 6));
    return 10 * Math.log10(mid + side);
  }
  assert.ok(Math.abs(energyDb(1400) - energyDb(1800)) < .15, 'no sustained modulation');
  return energyDb(500) - energyDb(1800);
}
// From silence the presence EQ is still fading in. A quiet lead-in lets
// that EQ settle, so both onsets need separate measurements.
const coldDb = noteAccent(0), accentDb = noteAccent(.045);
assert.ok(coldDb > .3 && coldDb < 2, 'attack from silence: ' + coldDb);
assert.ok(accentDb > 1.5 && accentDb < 3, 'attack over a bed: ' + accentDb);

// Off-grid hot tone. The interpolated peak falls between the largest samples.
const hot = render(signal(rate, i => [1.7 * Math.sin(Math.PI * (.5 * i + .25)), 0]));
// At 12 kHz adjacent samples are in quadrature. Recover sine amplitude
// independently of the phase rotation introduced by the EQ.
const hotPeak = Math.hypot(sample(hot, rate), sample(hot, rate + 2));
assert.ok(hotPeak > .85 && hotPeak < .89, 'inter-sample peak detector: ' + hotPeak);
const hit = render(signal(17011, i => [i === 4095 || i === 8193 ? 2 : 0, i === 4095 ? 1 : 0]));
assert.ok(analyze(hit).peak <= .871, 'linked peak guard at block boundary');

const phase = 211200, first = 2 * phase, target = first + 24 * rate;
const input = signal(target + rate + 137, i => {
  const pulse = i % 24000;
  const m = .26 * wave(i, 2123) + .16 * wave(i, 6120) + Math.exp(-pulse / 2500) * wave(i, 68);
  const s = .13 * wave(i, 1303) + (.042 + .025 * wave(i, .4)) * wave(i, 9330);
  return [m, s];
});
const whole = render(input).subarray(target * 6);
const seek = render(input.subarray(first * 2)).subarray((target - first) * 6);
assert.equal(seek.length, whole.length);
let maxDelta = 0;
for (let i = 0; i < whole.length; i += 3) {
  maxDelta = Math.max(maxDelta, Math.abs(whole.readIntLE(i, 3) - seek.readIntLE(i, 3)));
}
assert.ok(maxDelta <= 4, 'warmed seek delta in PCM24 steps: ' + maxDelta);
console.log({ centerDb: center.ratio, mixDb: mix.ratio, bassDb: bass.ratio, hotPeak, coldDb, accentDb, maxDelta });
