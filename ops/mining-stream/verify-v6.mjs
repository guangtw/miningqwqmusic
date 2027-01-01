// Exercise the actual model, renderer and linked limiter. The level/length
// smoke test alone cannot detect a pumping mix or an added reflection.
const rate = 48000;
const tone = i => Math.sin(2 * Math.PI * 1000 * i / rate);

export function verifyV6Continuity(render) {
  const frames = 6 * rate;
  const input = Buffer.alloc(frames * 8);
  // A constant center tone under a 140 ms kick every half second.
  for (let i = 0; i < 5 * rate; i++) {
    const phase = Math.min(1, (i % (rate / 2)) / (rate * .14));
    const kick = .275 * (1 - Math.cos(2 * Math.PI * phase)) * Math.sin(2 * Math.PI * 60 * i / rate);
    const value = .18 * tone(i) + kick;
    input.writeFloatLE(value, i * 8);
    input.writeFloatLE(value, i * 8 + 4);
  }
  // Two stereo bursts ending in digital silence. Independent channels
  // activate spatial processing that a centered impulse would bypass.
  let state = 53;
  for (let i = 5 * rate; i < frames; i++) {
    if (i % (rate / 2) >= rate / 4) continue;
    for (let ch = 0; ch < 2; ch++) {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      input.writeFloatLE(.28 * (state / 2 ** 32 - .5), i * 8 + ch * 4);
    }
  }
  const out = render(input);
  if (out.length !== 6 * frames) throw Error('Unexpected continuity probe length');
  const sample = (i, ch) => out.readIntLE(6 * i + 3 * ch, 3) / 8388608;
  // Project the center signal onto 1 kHz in 20 ms Hann windows. Measure
  // only the steady tone, so variations in kick energy do not count.
  const envelope = [];
  const size = rate / 50;
  const window = Array.from({ length: size }, (_, i) => 1 - Math.cos(2 * Math.PI * i / (size - 1)));
  for (let start = rate; start < 4 * rate; start += size) {
    let re = 0, im = 0;
    for (let j = 0; j < size; j++) {
      const mid = .5 * (sample(start + j, 0) + sample(start + j, 1)) * window[j];
      re += mid * tone(j);
      im += mid * tone(j + 12);
    }
    envelope.push(2 * Math.hypot(re, im) / (size - 1));
  }
  const min = Math.min(...envelope);
  const swingDb = 20 * Math.log10(Math.max(...envelope) / min);
  if (min < .06 || swingDb > 1.1) throw Error('Unstable Mining center tone: ' + swingDb + ' dB');
  function power(start, end) {
    let sum = 0;
    for (let i = start; i < end; i++) sum += sample(i, 0) ** 2 + sample(i, 1) ** 2;
    return sum / (2 * (end - start));
  }
  let earlyDb = -160, lateDb = -160;
  for (const stop of [5.25 * rate, 5.75 * rate]) {
    const reference = power(stop - .2 * rate, stop);
    if (reference < 1e-5) throw Error('Missing Mining stereo burst');
    const relative = (from, to) => 10 * Math.log10(power(stop + from * 48, stop + to * 48) / reference);
    earlyDb = Math.max(earlyDb, relative(5, 20));
    lateDb = Math.max(lateDb, relative(40, 80));
  }
  if (earlyDb > -40 || lateDb > -65) throw Error('Unexpected Mining tail: ' + earlyDb + ', ' + lateDb + ' dB');
  return { swingDb, earlyDb, lateDb };
}
