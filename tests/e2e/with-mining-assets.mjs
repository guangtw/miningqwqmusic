import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

// Run from the repository root. Never reuse an existing server with a different catalog.
const directory = mkdtempSync(join(tmpdir(), 'mining-e2e-'));
const masters = join(directory, 'masters');
const cache = join(directory, 'cache');
const sampleRate = 48000;
const seconds = 10;

function source(trackId) {
  const frames = sampleRate * seconds;
  const data = Buffer.alloc(44 + frames * 4);
  data.write('RIFF');
  data.writeUInt32LE(data.length - 8, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(2, 22);
  data.writeUInt32LE(sampleRate, 24);
  data.writeUInt32LE(sampleRate * 4, 28);
  data.writeUInt16LE(4, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36);
  data.writeUInt32LE(frames * 4, 40);
  const baseHz = { '201': 320, '202': 1520, '204': 560, '205': 650, '206': 780 }[trackId];
  for (let frame = 0; frame < frames; frame++) {
    const t = frame / sampleRate;
    // Each track and each second has a different, known frequency.
    const hz = baseHz + Math.floor(t) * 80;
    const sample = Math.round(7000 * Math.sin(2 * Math.PI * hz * t));
    data.writeInt16LE(sample, 44 + frame * 4);
    data.writeInt16LE(Math.round(sample * 0.8), 46 + frame * 4);
  }
  return data;
}

function run(args, options = {}) {
  const child = spawnSync(process.execPath, args, options);
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(`${args[0]} exited ${child.status ?? child.signal}: ${child.stderr ?? ''}`);
  return child.stdout;
}

try {
  mkdirSync(masters, { mode: 0o700 });
  mkdirSync(cache, { mode: 0o700 });
  const webkit = process.argv.includes('--webkit-cold');
  // Only masters and explicit per-recording grants exist at startup. The UI's
  // request triggers the real server renderer. 204/205 stay cold until the
  // desktop/mobile switch tests select them.
  for (const trackId of webkit ? ['206'] : ['201', '202', '204', '205']) {
    const input = join(directory, trackId + '.wav');
    writeFileSync(input, source(trackId));
    run(['ops/scripts/register-mining-master.mjs', '--dir', masters, '--input', input, '--track', trackId,
      '--rights', 'synthetic', '--audience', 'public', '--license-ref', 'generated-with-mining-assets-test',
      '--cache-seconds', '900', '--valid-until', new Date(Date.now() + 86400000).toISOString()], { encoding: 'utf8' });
  }
  if (readdirSync(cache).length) throw new Error('The on-demand playback test requires a cold render cache');
  const webkitPolicy = join(directory, 'webkit-media.ini');
  if (webkit) writeFileSync(webkitPolicy, '[websettings]\nmedia-playback-requires-user-gesture=true\n');
  const args = process.argv.slice(2).filter(arg => arg !== '--webkit-cold');
  const port = process.env.PLAYWRIGHT_PORT || '3010';
  run(['node_modules/@playwright/test/cli.js', 'test', 'tests/e2e/mining-sound.spec.ts', ...args], {
    stdio: 'inherit',
    env: { ...process.env, NEXT_PUBLIC_MINING_LAB: '1', PLAYWRIGHT_BASE_URL: `http://127.0.0.1:${port}`, PLAYWRIGHT_ISOLATED: '1', PLAYWRIGHT_MINING_WEBKIT_POLICY: webkit ? webkitPolicy : '', PLAYWRIGHT_WORKERS: process.env.PLAYWRIGHT_WORKERS || '1', MUSIC_SOURCE_MOCK_ENABLED: 'true', MINING_RENDER_DIR: '', MINING_MASTER_DIR: masters, MINING_RENDER_CACHE_DIR: cache, PLAYWRIGHT_MINING_FIXTURE: '1' },
  });
} finally {
  rmSync(directory, { recursive: true, force: true });
}
