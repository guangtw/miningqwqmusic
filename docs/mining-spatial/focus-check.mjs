// Build ops/mining-stream first. No source recordings or network access.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const dir = process.argv[2] || fileURLToPath(new URL('../../ops/mining-stream/', import.meta.url));
const rate = 48000, frames = 6 * rate;
const input = new Float32Array(frames * 2);
const tone = (i, hz) => Math.sin(2 * Math.PI * i * hz / rate);
for (let i = 0; i < frames; ++i) {
  // Persistent presence tone and diffuse bed. Add a lower partial only
  // in seconds 2-4. Both detector regions must be active to make space.
  const body = i >= 2*rate && i < 4*rate ? .16 * tone(i, 350) : 0;
  const m = body + .093 * tone(i, 2100) + .045 * tone(i, 3150);
  const s = .027 * tone(i, 1910) + .025 * tone(i, 2750) + .028 * tone(i, 660);
  input[2*i] = m + s;
  input[2*i + 1] = m - s;
}
const pcm = execFileSync(resolve(dir, 'stage'), [resolve(dir, 'kernels.bin'), String(frames)],
  { input, maxBuffer: frames * 6 + 65536 });
function read(start, side) {
  let sum = 0;
  for (let i = start * rate; i < (start + .5) * rate; ++i) {
    const x = pcm.readIntLE(6*i, 3) + (side ? -1 : 1) * pcm.readIntLE(6*i + 3, 3);
    sum += (x / 16777216) ** 2;
  }
  return 10 * Math.log10(sum / (rate / 2));
}
const bedDb = read(3.5, true) - read(1.5, true);
const recoveryDb = read(5.5, true) - read(1.5, true);
console.log({ bedDb, recoveryDb });
assert.ok(bedDb < -1 && bedDb > -5, 'limited reduction while both partials are present');
assert.ok(Math.abs(recoveryDb) < .15, 'side level recovers between phrases');

// A richer harmonic center should actually activate the streaming mask.
// The offline path has already received its vocal estimate.
for (let i = 0; i < frames; ++i) {
  let center = 0;
  for (let h = 1; h <= 17; ++h) center += .062 * tone(i, h * 231) / Math.sqrt(h);
  const side = .018 * tone(i, 617) + .016 * tone(i, 1199);
  input[2*i] = center + side;
  input[2*i + 1] = center - side;
}
const run = (...args) => execFileSync(resolve(dir, 'stage'),
  [resolve(dir, 'kernels.bin'), String(frames), ...args], { input, maxBuffer: frames * 6 + 65536 });
const live = run(), offline = run('--preblended');
assert.equal(live.length, frames * 6);
assert.equal(offline.length, live.length);
let delta = 0;
for (let i = rate * 6; i < live.length; i += 3) {
  delta += ((live.readIntLE(i, 3) - offline.readIntLE(i, 3)) / 8388608) ** 2;
}
const changeDb = 10 * Math.log10(delta / (2 * (frames - rate)));
console.log({ changeDb });
assert.ok(changeDb > -60 && changeDb < -8, 'audible, bounded effect of live mask');
