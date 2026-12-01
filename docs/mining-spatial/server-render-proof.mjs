// Non-production, synthetic-only loopback test. No source URLs or listener data.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { build } from 'esbuild';

const path = (p) => fileURLToPath(new URL(p, import.meta.url));
const kernels = readFileSync(path('../../public/audio/mining-kernels.json'));
const worklet = readFileSync(path('../../public/audio/mining-dsp.worklet.js'));
const hashes = JSON.parse(readFileSync(path('sha256.json')));
assert.equal(createHash('sha256').update(kernels).digest('hex'), hashes.hashes['kernel-bank']);
const graph = (await build({
  entryPoints: [path('../../src/frontend/player/sound/graph.ts')],
  bundle: true, format: 'iife', globalName: 'Mining', write: false,
})).outputFiles[0].text;
const rate = 48_000;
const seconds = 180;
const frames = rate * seconds;
let renderedPcm;
let flac;
const ranges = [];
const reply = (res, status, type, body) => {
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
};
const server = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/render') return reply(res, 200, 'text/html', '<!doctype html><script src="/graph.js"></script>');
  if (req.method === 'GET' && req.url === '/graph.js') return reply(res, 200, 'text/javascript', graph);
  if (req.method === 'GET' && req.url === '/dsp.js') return reply(res, 200, 'text/javascript', worklet);
  if (req.method === 'GET' && req.url === '/kernels') return reply(res, 200, 'application/json', kernels);
  if (req.method === 'POST' && req.url === '/proof-pcm' && !renderedPcm) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > frames * 8) return reply(res, 413, 'text/plain', '');
      chunks.push(chunk);
    }
    if (size !== frames * 8) return reply(res, 400, 'text/plain', '');
    renderedPcm = Buffer.concat(chunks, size);
    return reply(res, 200, 'text/plain', 'ok');
  }
  if (req.method === 'GET' && req.url === '/listen') {
    return reply(res, 200, 'text/html', '<!doctype html><audio src="/mining.flac" controls preload="metadata"></audio>');
  }
  if ((req.method === 'GET' || req.method === 'HEAD') && req.url === '/mining.flac' && flac) {
    const range = req.headers.range;
    const m = typeof range === 'string' && /^bytes=(\d+)-(\d*)$/.exec(range);
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Math.min(Number(m[2]), flac.length - 1) : flac.length - 1;
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'no-store');
    if ((range && !m) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end) {
      res.setHeader('Content-Range', 'bytes */' + flac.length);
      return reply(res, 416, 'text/plain', '');
    }
    if (m) {
      res.setHeader('Content-Range', `bytes ${start}-${end}/${flac.length}`);
      ranges.push({ start, end });
    }
    res.writeHead(m ? 206 : 200, { 'Content-Type': 'audio/flac', 'Content-Length': end - start + 1 });
    return res.end(req.method === 'HEAD' ? undefined : flac.subarray(start, end + 1));
  }
  return reply(res, 404, 'text/plain', '');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
let browser;
try {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.SPATIAL_EXECUTABLE ? { executablePath: process.env.SPATIAL_EXECUTABLE } : {}),
    args: ['--autoplay-policy=no-user-gesture-required'],
  });
  const render = await browser.newPage();
  await render.goto(origin + '/render');
  const metrics = await render.evaluate(async ({ rate, frames }) => {
    const started = performance.now();
    const kernels = await (await fetch('/kernels')).json();
    const ctx = new OfflineAudioContext(2, frames + rate / 10, rate);
    await ctx.audioWorklet.addModule('/dsp.js');
    const g = Mining.buildSoundGraph(ctx, kernels, { route: 1, eq: 1 });
    const synth = ctx.createBuffer(2, frames, rate);
    const l = synth.getChannelData(0), r = synth.getChannelData(1);
    for (let i = 0; i < frames; i++) {
      const t = i / rate;
      const beat = (0.11 + 0.09 * Math.sin(t * 0.7)) * Math.sin(2 * Math.PI * 62 * t) * Math.exp(-(t % 0.5) * 9);
      const center = 0.12 * Math.sin(2 * Math.PI * 1860 * t) * (0.6 + 0.4 * Math.sin(2 * Math.PI * 3 * t));
      const side = 0.08 * Math.sin(2 * Math.PI * 520 * t + 1.1);
      l[i] = beat + center + side; r[i] = beat + center - 0.6 * side;
    }
    const source = ctx.createBufferSource(); source.buffer = synth;
    const master = ctx.createGain(); master.gain.value = 0.70;
    source.connect(g.input); g.output.connect(master); master.connect(ctx.destination);
    source.start();
    const wave = await ctx.startRendering();
    const shift = Math.round(g.latency * rate);
    // Export exactly the input frame count, compensating the graph's fixed delay.
    const x = wave.getChannelData(0), y = wave.getChannelData(1);
    const payload = new Float32Array(frames * 2);
    let peak = 0, maxDifference = 0, nonFinite = 0;
    for (let i = 0; i < frames; i++) {
      const a = x[i + shift], b = y[i + shift];
      if (!Number.isFinite(a) || !Number.isFinite(b)) nonFinite++;
      payload[2 * i] = a; payload[2 * i + 1] = b;
      peak = Math.max(peak, Math.abs(a), Math.abs(b));
      maxDifference = Math.max(maxDifference, Math.abs(a - l[i]), Math.abs(b - r[i]));
    }
    const renderMs = performance.now() - started;
    if (!(await fetch('/proof-pcm', { method: 'POST', body: payload })).ok) throw Error('PCM handoff');
    return { mining: g.mining, shift, peak, maxDifference, nonFinite, renderMs };
  }, { rate, frames });
  await render.close();
  assert(metrics.mining && metrics.shift > 0 && metrics.nonFinite === 0 && metrics.peak < 1 && metrics.maxDifference > 0.01);
  const startEncode = performance.now();
  // A seekable output lets FFmpeg write the exact frame count into STREAMINFO.
  const tmp = mkdtempSync(join(tmpdir(), 'echo-mining-proof-'));
  let codec;
  try {
    const file = join(tmp, 'track.flac');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'f32le', '-ar', String(rate), '-ac', '2', '-i', 'pipe:0',
      '-c:a', 'flac', '-sample_fmt', 's32', '-bits_per_raw_sample', '24', file], { input: renderedPcm });
    flac = readFileSync(file);
    codec = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0',
      '-show_entries', 'stream=codec_name,sample_rate,channels,bits_per_raw_sample,duration_ts', '-of', 'json', file],
    { encoding: 'utf8' })).streams[0];
    assert.equal(codec.codec_name, 'flac');
    assert.equal(Number(codec.bits_per_raw_sample), 24);
    assert.equal(Number(codec.duration_ts), frames);
    assert.equal(Number(codec.sample_rate), rate);
    assert.equal(codec.channels, 2);
  } finally { rmSync(tmp, { recursive: true }); }
  const encodeMs = performance.now() - startEncode;
  const decoded = execFileSync('ffmpeg', ['-v', 'error', '-f', 'flac', '-i', 'pipe:0', '-ar', String(rate),
    '-ac', '2', '-f', 'f32le', 'pipe:1'], { input: flac, maxBuffer: renderedPcm.length + 65_536 });
  assert.equal(decoded.length, renderedPcm.length);
  let codecMaxError = 0;
  const a = new Float32Array(renderedPcm.buffer, renderedPcm.byteOffset, frames * 2);
  const b = new Float32Array(decoded.buffer, decoded.byteOffset, frames * 2);
  for (let i = 0; i < a.length; i++) codecMaxError = Math.max(codecMaxError, Math.abs(a[i] - b[i]));
  assert(codecMaxError < 2.5e-7, String(codecMaxError));
  const chunk = await fetch(origin + '/mining.flac', { headers: { Range: 'bytes=128-511' } });
  assert.equal(chunk.status, 206);
  assert.equal(chunk.headers.get('content-range'), `bytes 128-511/${flac.length}`);
  assert.deepEqual(Buffer.from(await chunk.arrayBuffer()), flac.subarray(128, 512));
  const results = [];
  for (const profile of [{ name: 'desktop', mobile: false }, { name: 'mobile-emulation', mobile: true }]) {
    const context = await browser.newContext({ isMobile: profile.mobile, hasTouch: profile.mobile,
      viewport: profile.mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 } });
    const tab = await context.newPage();
    await tab.addInitScript(() => {
      for (const api of ['AudioContext', 'webkitAudioContext', 'OfflineAudioContext', 'AudioWorkletNode']) {
        Object.defineProperty(window, api, { value: undefined, configurable: false });
      }
    });
    await tab.goto(origin + '/listen');
    const result = await tab.locator('audio').evaluate(async (el) => {
      if (el.readyState === 0) await new Promise((ok, fail) => {
        el.addEventListener('loadedmetadata', ok, { once: true });
        el.addEventListener('error', fail, { once: true });
      });
      const seek = (at) => new Promise((ok, fail) => {
        el.addEventListener('seeked', ok, { once: true });
        el.addEventListener('error', fail, { once: true });
        el.currentTime = at;
      });
      await seek(130.25);
      const firstSeek = el.currentTime;
      await el.play();
      const started = performance.now();
      await new Promise(r => setTimeout(r, 1500));
      const clockRatio = (el.currentTime - firstSeek) / ((performance.now() - started) / 1000);
      el.pause();
      await seek(0);
      return { duration: el.duration, firstSeek, clockRatio, rate: el.playbackRate, paused: el.paused,
        zeroSeek: el.currentTime, dspAvailable: Boolean(window.AudioContext || window.AudioWorkletNode) };
    }, undefined, { timeout: 12_000 });
    assert(Number.isFinite(result.duration) && Math.abs(result.duration - seconds) < 0.015 && Math.abs(result.firstSeek - 130.25) < 0.05, JSON.stringify(result));
    assert(result.clockRatio > 0.80 && result.clockRatio < 1.15 && result.rate === 1 && result.zeroSeek < 0.01 && result.paused && !result.dspAvailable, JSON.stringify(result));
    results.push({ profile: profile.name, ...result });
    await context.close();
  }
  console.log(JSON.stringify({ commitGraph: 'repository graph; fixed initial width; Smart EQ on',
    engine: browser.version(), sourceSeconds: seconds, rate, codec: 'FLAC 24-bit stereo', metrics,
    encodeMs, bytes: flac.length, codecMaxError, http206: ranges.length, clients: results }, null, 2));
} finally {
  await browser?.close();
  server.close();
}
