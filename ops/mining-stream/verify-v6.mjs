// Exercise the actual model, renderer and linked limiter. The level/length
// smoke test alone cannot detect a pumping mix or an added reflection.
const rate = 48000;
const tone = i => Math.sin(2 * Math.PI * 1000 * i / rate);

// Compare the exact PCM delivered after a seek with uninterrupted playback.
// Start on the same 211200-frame boundary used by the session spool.
export function verifyV6Seek(render) {
  const origin = 211200, history = 8 * rate, keep = 2 * rate + 37;
  const input = Buffer.alloc((origin + history + keep) * 8);
  let random = 71;
  for (let i = 0; i < input.length / 8; i++) {
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
    const phase = Math.min(1, (i % 19997) / 6329);
    const kick = .39 * (1 - Math.cos(2 * Math.PI * phase)) * Math.sin(.008 * i);
    const mid = .14 * tone(i) + kick;
    const side = .12 * (random / 2 ** 32 - .5);
    input.writeFloatLE(mid + side, 8 * i);
    input.writeFloatLE(mid - side, 8 * i + 4);
  }
  const full = render(input), partial = render(input.subarray(origin * 8));
  const tail = full.subarray((origin + history) * 6);
  if (tail.length !== keep * 6 || !tail.some(value => value) ||
      !tail.equals(partial.subarray(history * 6))) throw Error('Mining seek differs from continuous PCM');
  return history;
}

export function verifyV6Continuity(render) {
  // A single limit at one input level misses both over-compensation on
  // quiet songs and repeated limiting on loud masters. Keep separate gates.
  const normal = measure(render, .18, .55, .72);
  const light = measure(render, .23, .28, .60);
  const hot = measure(render, .16, .83, .80);
  // The swing test is invariant to a fixed output trim. Also anchor the
  // absolute gain of the sustained tone at each calibrated input level.
  const centerGainDb = [light.gainDb, normal.gainDb, hot.gainDb];
  const referenceDb = [-.55, -.38, -1.21];
  if (centerGainDb.some((db, i) => Math.abs(db - referenceDb[i]) > .3)) {
    throw Error('Unexpected Mining center gain: ' + centerGainDb.join(', ') + ' dB');
  }
  return {
    centerGainDb,
    edgePeakDb: measureEdges(render),
    swingDb: normal.swingDb, lightDb: light.swingDb, hotDb: hot.swingDb,
    earlyDb: Math.max(normal.earlyDb, light.earlyDb, hot.earlyDb),
    middleDb: Math.max(normal.middleDb, light.middleDb, hot.middleDb),
    lateDb: Math.max(normal.lateDb, light.lateDb, hot.lateDb),
    endDb: Math.max(normal.endDb, light.endDb, hot.endDb),
  };
}

// Start and end on a hot bass crest. Reconstruct across the actual file
// boundaries, where the missing samples must be zero even during a flush.
function measureEdges(render) {
  const frames = 2 * rate;
  const input = Buffer.alloc(frames * 8);
  for (let i = 0; i < frames; i++) {
    const bass = 1.15 * Math.cos(174 * Math.PI * i / rate);
    const side = .55 * Math.cos(8053 * Math.PI * i / rate);
    input.writeFloatLE(bass + side, i * 8);
    input.writeFloatLE(bass - side, i * 8 + 4);
  }
  const out = render(input);
  if (out.length !== frames * 6) throw Error('Unexpected Mining edge probe length');
  let peak = 0, first = 0;
  for (const start of [0, frames - 16]) {
    for (let t = start; t < start + 16; t += 1 / 8) {
      let left = 0, right = 0;
      // 8x Hann-windowed sinc interpolation; omit the zero-padded terms.
      for (let i = Math.max(0, Math.ceil(t - 96)); i < frames && i <= t + 96; i++) {
        const x = Math.PI * (t - i);
        const w = x === 0 ? 1 : Math.sin(x) / x * (.5 + .5 * Math.cos(x / 96));
        left += w * out.readIntLE(i * 6, 3);
        right += w * out.readIntLE(i * 6 + 3, 3);
      }
      const value = Math.max(Math.abs(left), Math.abs(right)) / 8388608;
      peak = Math.max(peak, value);
      if (t < 1) first = Math.max(first, value);
    }
  }
  const db = 20 * Math.log10(peak);
  // Endpoint extension varies by resampler. Check the guard's 15% margin
  // on the first fractional interval independently of the overall peak.
  if (db > -1 || db < -3 || 1.15 * first > 10 ** (-1 / 20)) {
    throw Error('Unexpected Mining edge peak: ' + db + ' dBTP, first interval ' + first);
  }
  return db;
}

function measure(render, center, bass, limit) {
  const frames = 6 * rate;
  const input = Buffer.alloc(frames * 8);
  // A constant center tone under a 140 ms kick every half second.
  for (let i = 0; i < 5 * rate; i++) {
    const phase = Math.min(1, (i % (rate / 2)) / (rate * .14));
    const kick = .5 * bass * (1 - Math.cos(2 * Math.PI * phase)) * Math.sin(2 * Math.PI * 60 * i / rate);
    const value = center * tone(i) + kick;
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
  const gainDb = 10 * Math.log10(envelope.reduce((sum, v) => sum + v * v, 0) /
    (envelope.length * center * center));
  const swingDb = 20 * Math.log10(Math.max(...envelope) / min);
  if (min < .06 || swingDb > limit) throw Error('Unstable Mining center tone at ' + bass + ': ' + swingDb + ' dB');
  function power(start, end) {
    let sum = 0;
    for (let i = start; i < end; i++) sum += sample(i, 0) ** 2 + sample(i, 1) ** 2;
    return sum / (2 * (end - start));
  }
  let earlyDb = -160, middleDb = -160, lateDb = -160, endDb = -160;
  for (const stop of [5.25 * rate, 5.75 * rate]) {
    const reference = power(stop - .2 * rate, stop);
    if (reference < 1e-5) throw Error('Missing Mining stereo burst');
    const relative = (from, to) => 10 * Math.log10(power(stop + from * 48, stop + to * 48) / reference);
    earlyDb = Math.max(earlyDb, relative(5, 20));
    middleDb = Math.max(middleDb, relative(20, 40));
    lateDb = Math.max(lateDb, relative(40, 80));
    endDb = Math.max(endDb, relative(80, 240));
  }
  if (earlyDb > -40 || middleDb > -55 || lateDb > -65 || endDb > -65) {
    throw Error('Unexpected Mining tail: ' + [earlyDb, middleDb, lateDb, endDb].join(', ') + ' dB');
  }
  return { swingDb, gainDb, earlyDb, middleDb, lateDb, endDb };
}
