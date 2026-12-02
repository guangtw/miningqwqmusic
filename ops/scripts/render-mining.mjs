// Render only local, operator-authorized recordings on the server or in the isolated lab.
// Usage: node ops/scripts/render-mining.mjs --input master.wav --output asset.wav --eq on
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, readFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from '@playwright/test';
import { build } from 'esbuild';

const version = 'mining-b-48k-v1';
const rate = 48_000;
const maxFrames = 480 * rate;
const engineVersion = '148.0.7778.96';
const hashes = {
  graph: '4d9160ec7b541d2405ab5cff6566071cf9154298c7d87ad4f7542d6daf0b4e84',
  worklet: '84b6bd51ba21bd73c0ba3269cd737a975befef35d3ebec367bbac36d2ba57b1f',
  kernels: '2c837afa6cd75dc0574f92344847d09112825fe88a5712f3940a8cd799279357',
};
const file = (path) => fileURLToPath(new URL(path, import.meta.url));
const digest = (buffer) => createHash('sha256').update(buffer).digest('hex');

function pcmData(wav) {
  const invalid = () => { throw new Error('Expected a complete 48 kHz stereo PCM16 RIFF/WAVE master'); };
  if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE'
      || wav.readUInt32LE(4) !== wav.length - 8) invalid();
  let format = false, data;
  for (let at = 12; at < wav.length;) {
    if (at + 8 > wav.length) invalid();
    const id = wav.toString('ascii', at, at + 4), size = wav.readUInt32LE(at + 4), start = at + 8;
    at = start + size + (size % 2);
    if (at > wav.length) invalid();
    if (id === 'fmt ') {
      if (format || size < 16 || wav.readUInt16LE(start) !== 1 || wav.readUInt16LE(start + 2) !== 2
          || wav.readUInt32LE(start + 4) !== rate || wav.readUInt32LE(start + 8) !== rate * 4
          || wav.readUInt16LE(start + 12) !== 4 || wav.readUInt16LE(start + 14) !== 16) invalid();
      format = true;
    }
    if (id === 'data') {
      if (data || size === 0 || size % 4 || size > maxFrames * 4) invalid();
      data = wav.subarray(start, start + size);
    }
  }
  if (!format || !data) invalid();
  return data;
}

function pcm24Header(frames) {
  const bytes = frames * 6;
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + bytes, 4); h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 6, 28); h.writeUInt16LE(6, 32);
  h.writeUInt16LE(24, 34); h.write('data', 36); h.writeUInt32LE(bytes, 40);
  return h;
}

// This function executes in the server's chromium process at a virtual secure origin.
// All URLs are fulfilled in-process. No listener, external fetch or user-supplied JS.
async function renderPage({ bank, frames, rate, eq, worklet }) {
  const pcm = new DataView(await (await fetch('/input.pcm')).arrayBuffer());
  const latency = (atob(bank[rate][0]).length / 4 - 1) / 2;
  if (!Number.isInteger(latency) || latency <= 0) throw new Error('Unexpected kernel alignment');
  const ctx = new OfflineAudioContext(2, frames + latency, rate);
  const moduleURL = URL.createObjectURL(new Blob([worklet], { type: 'text/javascript' }));
  try { await ctx.audioWorklet.addModule(moduleURL); } finally { URL.revokeObjectURL(moduleURL); }
  let processorFailed = false;
  const graph = Mining.buildSoundGraph(ctx, bank, {
    route: 1, eq: Number(eq), onProcessorError() { processorFailed = true; },
  });
  if (!graph.mining || Math.round(graph.latency * rate) !== latency) throw new Error('Mining graph unavailable');
  const input = ctx.createBuffer(2, frames, rate);
  for (let ch = 0; ch < 2; ch++) {
    const target = input.getChannelData(ch);
    for (let i = 0; i < frames; i++) target[i] = pcm.getInt16(4 * i + 2 * ch, true) / 32768;
  }
  graph.scheduleWidth(input);
  const source = ctx.createBufferSource();
  source.buffer = input;
  const master = ctx.createGain();
  master.gain.value = 0.70;
  source.connect(graph.input); graph.output.connect(master); master.connect(ctx.destination);
  source.start();
  // Chromium reports thrown worklet processors via an event while rendering silence.
  const wave = await ctx.startRendering();
  if (processorFailed) throw new Error('Mining worklet failed');
  const left = wave.getChannelData(0), right = wave.getChannelData(1);
  let peak = 0;
  for (let offset = 0; offset < frames;) {
    const count = Math.min(65_536, frames - offset);
    const bytes = new Uint8Array(count * 6);
    for (let i = 0; i < count; i++) {
      for (let ch = 0; ch < 2; ch++) {
        const value = (ch ? right : left)[latency + offset + i];
        if (!Number.isFinite(value) || Math.abs(value) > 1) throw new Error('Nonfinite or clipped Mining output');
        peak = Math.max(peak, Math.abs(value));
        const sample = Math.min(0x7fffff, Math.round(value * 0x800000)), at = i * 6 + ch * 3;
        bytes[at] = sample; bytes[at + 1] = sample >> 8; bytes[at + 2] = sample >> 16;
      }
    }
    await globalThis.appendRenderedPcm(bytes.toBase64());
    offset += count;
  }
  return { latencyFrames: latency, peak };
}

export async function readMiningMaster(input, check = () => {}) {
  const source = await open(input, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  let wav;
  try {
    const stat = await source.stat();
    if (!stat.isFile() || stat.size > maxFrames * 4 + 1024 * 1024) throw new Error('Input exceeds bounded local WAV size');
    wav = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < wav.length) {
      check();
      const { bytesRead } = await source.read(wav, offset, Math.min(1 << 20, wav.length - offset), offset);
      if (!bytesRead) throw new Error('Master truncated during ingest');
      offset += bytesRead;
    }
    const after = await source.stat();
    if (stat.size !== after.size || stat.ctimeMs !== after.ctimeMs) throw new Error('Master changed during ingest');
  } finally { await source.close(); }
  const pcm = pcmData(wav), frames = pcm.length / 4;
  const sourceSha256 = digest(wav);
  return { wav, pcm, frames, sourceSha256 };
}

// One bounded job per OS user on this worker. A killed worker's lock deliberately
// stays for operator inspection. SIGINT/SIGTERM and the deadline clean it up.
export async function renderMining({ input, output, eq, expectedSourceSha256, expectedFrames, signal = new AbortController().signal }) {
  if (typeof eq !== 'boolean' || !input || !output) throw new Error('Specify input, output and EQ');
  const started = performance.now();
  const lockPath = join(process.env.MINING_RENDER_LOCK_DIR || tmpdir(), 'mining-render-' + (process.getuid?.() ?? 'worker') + '.lock');
  const lock = await open(lockPath, 'wx', 0o600).catch((e) => {
    if (e.code === 'EEXIST') throw new Error('Mining renderer busy (lock: ' + lockPath + ')');
    throw e;
  });
  let browser, destination, temporary;
  const cancel = () => { void browser?.close().catch(() => {}); };
  const timeout = AbortSignal.timeout(180_000);
  for (const s of [signal, timeout]) s.addEventListener('abort', cancel, { once: true });
  const check = () => { signal.throwIfAborted(); timeout.throwIfAborted(); };
  try {
    check();
    await lock.writeFile(String(process.pid));
    const { pcm, frames, sourceSha256 } = await readMiningMaster(input, check);
    if ((expectedSourceSha256 !== undefined && sourceSha256 !== expectedSourceSha256)
        || (expectedFrames !== undefined && frames !== expectedFrames)) throw new Error('Master does not match source grant');
    const path = file('../../src/frontend/player/sound/graph.ts');
    const [graphSource, worklet, bankBytes] = await Promise.all([
      readFile(path), readFile(file('../../public/audio/mining-dsp.worklet.js')), readFile(file('../../public/audio/mining-kernels.json')),
    ]);
    if (digest(graphSource) !== hashes.graph || digest(worklet) !== hashes.worklet || digest(bankBytes) !== hashes.kernels) {
      throw new Error('DSP fingerprint changed; review and version renderer before ingest');
    }
    const graph = (await build({ stdin: { contents: graphSource.toString(), loader: 'ts' },
      format: 'iife', globalName: 'Mining', write: false })).outputFiles[0].text;
    const bank = JSON.parse(bankBytes);
    check();
    browser = await chromium.launch({ executablePath: process.env.MINING_RENDER_CHROMIUM || undefined, timeout: 20_000 });
    check();
    if (browser.version() !== engineVersion) throw new Error('Renderer requires Chromium ' + engineVersion);
    const page = await browser.newPage({ serviceWorkers: 'block' });
    const origin = 'https://mining-render.invalid';
    await page.route('**/*', (route) => {
      switch (route.request().url()) {
        case origin + '/': return route.fulfill({ contentType: 'text/html', body: '<!doctype html><script src="/graph.js"></script>' });
        case origin + '/graph.js': return route.fulfill({ contentType: 'text/javascript', body: graph });
        case origin + '/input.pcm': return route.fulfill({ contentType: 'application/octet-stream', body: pcm });
        default: return route.abort('blockedbyclient');
      }
    });
    temporary = output + '.' + randomUUID() + '.partial';
    destination = await open(temporary, 'wx', 0o600);
    const header = pcm24Header(frames), hash = createHash('sha256').update(header);
    await destination.writeFile(header);
    let bytes = 44;
    await page.exposeFunction('appendRenderedPcm', async (encoded) => {
      check();
      const chunk = Buffer.from(encoded, 'base64');
      if (!chunk.length || chunk.length > 65_536 * 6 || bytes + chunk.length > frames * 6 + 44) throw new Error('Invalid PCM output size');
      await destination.writeFile(chunk);
      hash.update(chunk); bytes += chunk.length;
    });
    await page.goto(origin);
    const metrics = await page.evaluate(renderPage, { bank: { [rate]: bank[rate] }, frames, rate, eq, worklet: worklet.toString() });
    if (bytes !== frames * 6 + 44) throw new Error('Incomplete PCM output');
    await destination.sync();
    await destination.close(); destination = undefined;
    check();
    await link(temporary, output); // Atomic, refuses to replace a published file.
    return { version, eq, frames, bytes, sha256: hash.digest('hex'), sourceSha256, sampleRate: rate,
      channels: 2, bitsPerSample: 24, ...metrics, engineVersion, hashes, elapsedMs: Math.round(performance.now() - started) };
  } finally {
    for (const s of [signal, timeout]) s.removeEventListener('abort', cancel);
    try {
      await browser?.close();
    } finally {
      await destination?.close();
      if (temporary) await unlink(temporary).catch((e) => { if (e.code !== 'ENOENT') throw e; });
      await lock.close();
      await unlink(lockPath);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController();
  for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => controller.abort(new Error(name)));
  if (process.send) process.once('disconnect', () => controller.abort(new Error('Job owner exited')));
  try {
    const { values } = parseArgs({ options: { input: { type: 'string' }, output: { type: 'string' }, eq: { type: 'string' },
      'source-sha256': { type: 'string' }, frames: { type: 'string' } } });
    if (!['on', 'off'].includes(values.eq)) throw new Error('Specify --eq on or --eq off');
    console.log(JSON.stringify(await renderMining({ ...values, eq: values.eq === 'on', expectedSourceSha256: values['source-sha256'],
      expectedFrames: values.frames === undefined ? undefined : Number(values.frames), signal: controller.signal })));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  } finally {
    if (process.connected) process.disconnect();
  }
}
