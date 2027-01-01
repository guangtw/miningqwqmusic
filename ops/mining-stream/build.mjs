import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyV6Continuity, verifyV6Seek } from './verify-v6.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
const weights = path.join(dir, 'kernels.bin');
const stage = path.join(dir, 'stage');
const seekHistory = path.join(dir, 'seek-history.bin');
const sha = data => createHash('sha256').update(data).digest('hex');
const compile = (...flags) => execFileSync('g++', ['-std=c++17', '-O3', ...flags, '-o', stage], { stdio: 'inherit' });

if (process.argv.length === 3 && process.argv[2] === '--v6') {
  // Private, versioned research model. Never fetch or publish it with the public source package.
  const expected = 'cd3784c39aaacac406c516fd5a8d8b42a5e9b8562824ba93e6246e7b82e55bc0';
  const model = readFileSync('/usr/local/libexec/mining-cloud/v6/' + expected + '.bin');
  if (sha(model) !== expected) throw Error('Unexpected Mining v6 model');
  writeFileSync(weights, model, { mode: 0o600, flag: 'wx' });
  rmSync(seekHistory, { force: true });
  // Keep finite input/model checks and the same FP semantics as the validation worker.
  compile('-mavx2', '-mfma', '-I' + dir, path.join(dir, 'v6/stage.cpp'));

  // Fail before starting a candidate on incompatible CPUs or an invalid PCM contract.
  const frames = 96037;
  const input = Buffer.alloc(frames * 8);
  for (let i = 0; i < frames; ++i) {
    const level = i < 48000 ? 0.18 : 1.25;
    input.writeFloatLE(level * Math.sin(i * 0.057), i * 8);
    input.writeFloatLE(level * Math.sin(i * 0.063), i * 8 + 4);
  }
  const output = execFileSync(stage, [weights, String(frames)], { input, timeout: 15000 });
  if (output.length !== frames * 6) throw Error('Incorrect Mining v6 output length');
  let peak = 0;
  for (let i = 0; i < output.length; i += 3) peak = Math.max(peak, Math.abs(output.readIntLE(i, 3)) / 8388608);
  if (peak < 0.5 || peak > 0.90) throw Error('Unexpected Mining v6 output level');
  const render = signal => execFileSync(stage, [weights, String(signal.length / 8)], {
    input: signal, maxBuffer: signal.length, timeout: 15000,
  });
  const continuity = verifyV6Continuity(render);
  const history = verifyV6Seek(render);
  const proof = Buffer.alloc(4);
  proof.writeUInt32LE(history);
  writeFileSync(seekHistory, proof, { mode: 0o600, flag: 'wx' });
  console.log('MINING_V6_SEEK_VERIFIED', history);
  console.log('MINING_V6_CONTINUITY_VERIFIED', JSON.stringify(continuity));
  console.log('MINING_V6_VERIFIED', expected, frames, peak);
} else if (process.argv.length === 2) {
  // Preserve the independently buildable public renderer for local development.
  const kernel = readFileSync(path.resolve(dir, '../../public/audio/mining-kernels.json'));
  if (sha(kernel) !== '2c837afa6cd75dc0574f92344847d09112825fe88a5712f3940a8cd799279357') throw Error('Unexpected Mining kernels');
  rmSync(seekHistory, { force: true });
  writeFileSync(weights, Buffer.concat(JSON.parse(kernel)['48000'].map(s => Buffer.from(s, 'base64'))));
  compile('-march=native', '-ffast-math', path.join(dir, 'stage.cpp'));
} else throw Error('Unexpected renderer options');
execFileSync(process.env.MINING_FFMPEG || (existsSync('/usr/local/libexec/mining-cloud/ffmpeg') ? '/usr/local/libexec/mining-cloud/ffmpeg' : 'ffmpeg'), ['-hide_banner', '-version'], { stdio: 'ignore' });
