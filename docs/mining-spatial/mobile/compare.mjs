// Run in a fresh output directory. Sources, A WAVs, aligned B floats and receipts stay there.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderMining } from '../../../ops/scripts/render-mining.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
if (!process.argv[2]) throw new Error('Specify a new lab output directory');
const dir = path.resolve(process.argv[2]);
await mkdir(dir);
process.env.MINING_RENDER_LOCK_DIR = dir;
const bank = await readFile(path.join(root, 'public/audio/mining-kernels.json'));
assert.equal(createHash('sha256').update(bank).digest('hex'), '2c837afa6cd75dc0574f92344847d09112825fe88a5712f3940a8cd799279357');
const packed = [];
for (const encoded of JSON.parse(bank)['48000']) {
  const data = Buffer.from(encoded, 'base64'), length = Buffer.alloc(4);
  length.writeInt32LE(data.length / 4);
  packed.push(length, data);
}
const kernels = path.join(dir, 'kernels.bin');
await writeFile(kernels, Buffer.concat(packed));
execFileSync('javac', ['-d', dir, path.join(root, 'desktop/android/app/src/debug/java/cn/miningqwq/music/FrozenStage.java'),
  path.join(root, 'docs/mining-spatial/mobile/StageProbe.java')]);

const rate = 48000, frames = rate * 10 + 73;
const paths = [];
for (let song = 0; song < 3; song++) {
  const base = path.join(dir, String(201 + song)), pcm = Buffer.alloc(frames * 4);
  for (let frame = 0; frame < frames; frame++) {
    const t = frame / rate, phase = t * 2 * Math.PI;
    const mid = 2700 * Math.sin(phase * (1860 + 200 * song)) + 3500 * Math.sin(phase * 72) * Math.exp(-(t % .5) * 11);
    const side = (Math.floor(t) % 2 ? 3200 : 400) * (Math.sin(phase * (500 + 100 * song)) + .4 * Math.sin(phase * 8900));
    pcm.writeInt16LE(Math.round(mid + side), frame * 4);
    pcm.writeInt16LE(Math.round(mid - side), frame * 4 + 2);
  }
  await writeFile(base + '.pcm', pcm);
  for (const extension of ['wav', 'flac']) execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error',
    '-f', 's16le', '-ar', String(rate), '-ac', '2', '-i', base + '.pcm', base + '.' + extension]);
  paths.push(base);
}

// A's frozen single worker, measured at its renderer boundary. No HTTP polling or Linux job cache here.
const aStarted = performance.now(), a = [];
for (const base of paths) {
  const waitMs = performance.now() - aStarted;
  const receipt = await renderMining({ input: base + '.wav', output: base + '-A.wav', eq: false });
  a.push({ waitMs, readyMs: performance.now() - aStarted, ...receipt });
}

function runNative(base) {
  return new Promise((resolve, reject) => {
    const child = spawn('java', ['-cp', dir, 'StageProbe', kernels, base + '.pcm', base + '-B.f32'], { windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', s => { stdout += s; });
    child.stderr.on('data', s => { stderr += s; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
  });
}
const native = await Promise.all(paths.map(runNative));
for (const [index, base] of paths.entries()) {
  const rendered = await readFile(base + '-A.wav'), processed = await readFile(base + '-B.f32');
  assert.equal(processed.length, (frames + 912) * 8);
  let maxError = 0, refPower = 0, errorPower = 0, nativePower = 0;
  for (let i = 0; i < frames * 2; i++) {
    const ref = rendered.readIntLE(44 + 3 * i, 3) / 8388608;
    const sample = processed.readFloatLE((i + 912 * 2) * 4);
    maxError = Math.max(maxError, Math.abs(ref - sample));
    refPower += ref * ref;
    nativePower += sample * sample;
    errorPower += (ref - sample) ** 2;
  }
  Object.assign(native[index], { maxError, relativeRms: Math.sqrt(errorPower / refPower),
    levelDeltaDb: 10 * Math.log10(nativePower / refPower) });
}
const result = { rate, frames, eq: false, a, native };
await writeFile(path.join(dir, 'result.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify({ a: a.map(({waitMs, readyMs, bytes}) => ({waitMs, readyMs, bytes})), native }, null, 2));
assert(native.every(track => track.relativeRms < .0001 && Math.abs(track.levelDeltaDb) < .001), 'Native parity failed');
