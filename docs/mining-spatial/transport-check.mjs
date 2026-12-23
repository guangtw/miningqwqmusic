// Run with Node 24 from the repository root after building the worker.
// Real FFmpeg, in-memory synthetic material only. No account or network.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { renderSeekPcm, renderStream, seekableWave, waveHeader } from '../../src/lib/music/mining-stream.ts';

const rate = 48000, frames = 2 * rate;
const ffmpeg = process.env.MINING_FFMPEG || 'ffmpeg';

function fixture(hz, codec) {
  const x = new Float32Array(4 * hz);
  const tone = (f, t) => Math.sin(2 * Math.PI * f * t);
  for (let i = 0; i < 2 * hz; ++i) {
    const t = i / hz;
    x[2*i] = .11 * tone(63, t) + .13 * tone(510, t) + .06 * tone(20021, t);
    x[2*i+1] = .11 * tone(63, t) + .08 * tone(510, t) +
      (hz > 48000 ? .09 * tone(24275, t) : .03 * tone(6300, t));
  }
  const options = {
    wav: ['-c:a', 'pcm_f32le', '-f', 'wav'],
    flac: ['-c:a', 'flac', '-sample_fmt', 's32', '-f', 'flac'],
    mp3: ['-c:a', 'libmp3lame', '-b:a', '256k', '-f', 'mp3'],
    aac: ['-c:a', 'aac', '-b:a', '256k', '-f', 'adts'],
  };
  const bytes = execFileSync(ffmpeg, ['-v', 'error', '-f', 'f32le', '-ar', String(hz),
    '-ac', '2', '-i', 'pipe:0', ...options[codec], 'pipe:1'], { input: x, maxBuffer: 8 << 20 });
  return { bytes, x };
}

// Project a whole second clear of boundary transients.
function level(samples, channel, hz) {
  let real = 0, imag = 0;
  for (let i = 0; i < rate; ++i) {
    const phase = 2 * Math.PI * hz * i / rate;
    const value = samples[rate + 2*i + channel];
    real += value * Math.cos(phase);
    imag += value * Math.sin(phase);
  }
  return 2 * Math.hypot(real, imag) / rate;
}

async function check(hz, codec) {
  const { bytes, x } = fixture(hz, codec);
  const flac = [], raw = [], source = [];
  const signal = AbortSignal.timeout(30000);
  // Exercise the optional decoded spool and non-uniform stream chunking.
  let finish;
  const ready = new Promise(resolve => { finish = resolve; });
  const decoded = {
    async write(b) { source.push(b); },
    finish,
    async *read(stop) {
      await Promise.race([ready, new Promise((_, reject) => stop.addEventListener('abort',
        () => reject(stop.reason), { once: true }))]);
      yield* source;
    },
  };
  await renderStream(new Response(bytes), frames, signal, async b => { flac.push(b); },
    async () => () => {}, async b => { raw.push(b); }, decoded);

  const pcm = Buffer.concat(raw);
  assert.equal(pcm.length, 6 * frames);
  const first = Buffer.concat(flac);
  assert.equal(first.toString('ascii', 0, 4), 'fLaC');
  assert.equal(first.readUInt32BE(22), frames);
  const input = Buffer.concat(source);
  if (codec === 'wav') {
    const samples = new Float32Array(input.buffer, input.byteOffset, input.length / 4);
    assert.equal(samples.length, 2 * frames);
    if (hz === rate) assert.ok(input.equals(Buffer.from(x.buffer)), 'native PCM unchanged');
    assert.ok(Math.abs(level(samples, 0, 20021) / .06 - 1) < .0001, 'high-frequency passband');
    if (hz > rate) assert.ok(level(samples, 1, rate - 24275) < .09e-5, 'alias rejection');
  }
  const expected = Buffer.concat([waveHeader(frames), pcm]);
  // A Range may start inside a sample. Each request owns its own decoder.
  for (const start of [0, 44 + 129733]) {
    const view = seekableWave(frames, signal, async function* () { yield* flac; });
    try {
      assert.equal(view.size, expected.length);
      const actual = Buffer.alloc(view.size - start);
      for (let pos = start; pos < view.size;) {
        const length = Math.min(4093, view.size - pos);
        const { bytesRead } = await view.file.read(actual, pos - start, length, pos);
        assert.ok(bytesRead > 0 && bytesRead <= length);
        pos += bytesRead;
      }
      assert.ok(actual.equals(expected.subarray(start)), 'FLAC and PCM24 WAVE differ');
    } finally {
      await view.close();
    }
  }
  console.log(hz, codec, pcm.length, 'matching PCM bytes, including unaligned Range');
}

for (const sr of [44100, 48000, 88200, 96000, 192000]) await check(sr, 'wav');
for (const codec of ['flac','mp3','aac']) await check(44100, codec);


// Decoder padding must not influence even the last sample of the rendered
// interval. Also test the native seek path with deliberately split frames.
async function durationCheck() {
  const end = 2 * rate - 123;
  const source = new Float32Array(2 * (end + 3000));
  for (let i = 0; i < end + 3000; ++i) {
    source[2*i] = 2 * Math.sin(2 * Math.PI * 67 * i / rate);
    source[2*i+1] = i < end ? .3 * source[2*i] : -1.3;
  }
  const stream = Buffer.from(source.buffer);
  const wanted = stream.subarray(0, 8 * end);
  const stage = 'ops/mining-stream/stage';
  const run = (input, extra = []) => execFileSync(stage, [String(end), ...extra], { input });
  for (const extra of [[], ['--preblended']]) {
    const output = run(wanted, extra);
    assert.equal(output.length, end * 6);
    assert.deepEqual(run(stream, extra), output, 'out-of-range bytes entered DSP');
    const missing = 137;
    const short = wanted.subarray(0, wanted.length - 8 * missing);
    assert.deepEqual(run(short, extra), run(Buffer.concat([short, Buffer.alloc(missing * 8)]), extra),
      'short input must be zero padded');
    if (extra.length) continue;
    const chunks = [];
    await renderSeekPcm(async function* () {
      for (let i = 0; i < stream.length; i += 3171) yield stream.subarray(i, i + 3171);
    }, end, AbortSignal.timeout(30000), async () => () => {}, async b => { chunks.push(b); });
    assert.deepEqual(Buffer.concat(chunks), output);
  }
  const reject = (arg, input) => {
    const r = spawnSync(stage, [String(arg)], { input, maxBuffer: 2 << 20 });
    assert.equal(r.status, 1, 'bad input was not rejected');
  };
  for (const arg of ['3x', '0', '-2', '57600001', '1.1']) reject(arg, Buffer.alloc(8));
  reject(rate, Buffer.alloc(0));
  reject(end, Buffer.alloc((end - rate - 1) * 8));
  reject(end, Buffer.alloc((end + rate + 1) * 8));
  reject(end, wanted.subarray(1));
  for (const q of [NaN, Infinity, -Infinity]) {
    const input = Buffer.from(wanted);
    input.writeFloatLE(q, 12);
    reject(end, input);
  }
  console.log('Duration, odd chunks, short feeds, trailing padding and malformed PCM passed');
}
await durationCheck();
