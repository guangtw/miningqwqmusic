import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

// Run from the repository root. Never reuse an existing server with a different catalog.
const directory = mkdtempSync(join(tmpdir(), 'mining-e2e-'));
const catalog = join(directory, 'catalog');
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
  for (let frame = 0; frame < frames; frame++) {
    const t = frame / sampleRate;
    // Each track and each second has a different, known frequency.
    const hz = (trackId === '201' ? 320 : 1520) + Math.floor(t) * 80;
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
  mkdirSync(catalog, { mode: 0o700 });
  for (const [trackId, modes] of [['201', [false, true]], ['202', [false]]]) {
    const input = join(directory, `source-${trackId}.wav`);
    writeFileSync(input, source(trackId));
    for (const eq of modes) {
      const output = join(directory, `prepared-${trackId}-${Number(eq)}.wav`);
      const stdout = run(['ops/scripts/render-mining.mjs', '--input', input, '--output', output, '--eq', eq ? 'on' : 'off'], { encoding: 'utf8', timeout: 120000 });
      const receipt = output + '.json';
      writeFileSync(receipt, stdout);
      run(['ops/scripts/publish-mining-asset.mjs', '--dir', catalog, '--track', trackId, '--rights', 'synthetic', '--audience', 'public', '--wav', output, '--receipt', receipt], { encoding: 'utf8' });
    }
  }
  const port = process.env.PLAYWRIGHT_PORT || '3010';
  run(['node_modules/@playwright/test/cli.js', 'test', 'tests/e2e/mining-sound.spec.ts', ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, PLAYWRIGHT_BASE_URL: `http://127.0.0.1:${port}`, PLAYWRIGHT_ISOLATED: '1', PLAYWRIGHT_WORKERS: process.env.PLAYWRIGHT_WORKERS || '1', MUSIC_SOURCE_MOCK_ENABLED: 'true', MINING_RENDER_DIR: catalog, PLAYWRIGHT_MINING_FIXTURE: '1' },
  });
} finally {
  rmSync(directory, { recursive: true, force: true });
}
