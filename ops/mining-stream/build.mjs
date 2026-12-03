import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const kernel = readFileSync(path.resolve(dir, '../../public/audio/mining-kernels.json'));
if (createHash('sha256').update(kernel).digest('hex') !== '2c837afa6cd75dc0574f92344847d09112825fe88a5712f3940a8cd799279357') throw Error('Unexpected Mining kernels');
writeFileSync(path.join(dir, 'kernels.bin'), Buffer.concat(JSON.parse(kernel)['48000'].map(s => Buffer.from(s, 'base64'))));
execFileSync('g++', ['-std=c++17', '-O3', '-march=native', '-ffast-math', '-I',
  path.resolve(dir, '../../desktop/harmonyos/entry/src/main/cpp'), path.join(dir, 'stage.cpp'), '-o', path.join(dir, 'stage')], { stdio: 'inherit' });
execFileSync(process.env.MINING_FFMPEG || (existsSync('/usr/local/libexec/mining-cloud/ffmpeg') ? '/usr/local/libexec/mining-cloud/ffmpeg' : 'ffmpeg'), ['-hide_banner', '-version'], { stdio: 'ignore' });
