// node docs/mining-spatial/cloud-render-check.mjs
// Compare the shipped CLI asset, including quantization and latency trim, with the
// archived audition B graph. This test drives its original analyser on the audio clock.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from '@playwright/test';
import { renderMining } from '../../ops/scripts/render-mining.mjs';

const frozen = name => readFile(new URL('./frozen/' + name, import.meta.url), 'utf8');
const rate = 48_000, frames = 104_319; // Partial final render quantum.
const scratch = await mkdtemp(join(tmpdir(), 'mining-parity-'));
let browser;
try {
  const input = join(scratch, 'synthetic.wav');
  const samples = Buffer.alloc(44 + frames * 4);
  samples.write('RIFF'); samples.writeUInt32LE(samples.length - 8, 4); samples.write('WAVEfmt ', 8);
  samples.writeUInt32LE(16, 16); samples.writeUInt16LE(1, 20); samples.writeUInt16LE(2, 22);
  samples.writeUInt32LE(rate, 24); samples.writeUInt32LE(rate * 4, 28); samples.writeUInt16LE(4, 32);
  samples.writeUInt16LE(16, 34); samples.write('data', 36); samples.writeUInt32LE(frames * 4, 40);
  for (let i = 0; i < frames; i++) {
    const t = i / rate, phase = 2 * Math.PI * t;
    const mid = 3500 * Math.sin(phase * 1860) + 5000 * Math.sin(phase * 72) * Math.exp(-(t % .5) * 11);
    const side = (t < 1 ? 50 : 4000) * (Math.sin(phase * 500) + .4 * Math.sin(phase * 8900));
    samples.writeInt16LE(Math.round(mid + side), 44 + 4 * i);
    samples.writeInt16LE(Math.round(mid - side), 46 + 4 * i);
  }
  await writeFile(input, samples);
  const bank = JSON.parse(await readFile(new URL('../../public/audio/mining-kernels.json', import.meta.url)));
  const processors = await Promise.all(['smart-eq.worklet.js', 'contour.worklet.js', 'comparison.worklet.js'].map(frozen));
  // Expose the original analyser, permit its offline suspend and reproduce the
  // frozen comparison's EQ-off switch by disconnecting only its control signals.
  const tonal = (await frozen('smart-eq.js')).replace('filters.forEach((b,i)', 'if(eqOn) filters.forEach((b,i)');
  const stage = (await frozen('stage-and-contour.js'))
    .replace('detector.connect(bass.gain,0);detector.connect(presence.gain,1);', 'if(eqOn){detector.connect(bass.gain,0);detector.connect(presence.gain,1);}')
    .replace("if(audio.paused||ctx.state!=='running')return;", '')
    .replace('return {tonal,contour,comparison,master,start()', 'return {analyse,tonal,contour,comparison,master,start()');
  const reference = ['const audio={paused:false}; let eqOn=true; const bank=' + JSON.stringify({ [rate]: bank[rate] }),
    'const detectorText=' + JSON.stringify(processors.join('\n')), await frozen('comparison.js'), tonal, stage].join(';\n');
  browser = await chromium.launch({ executablePath: process.env.MINING_RENDER_CHROMIUM || undefined });
  const page = await browser.newPage();
  await page.route('https://mining-parity.invalid/**', route => {
    switch (new URL(route.request().url()).pathname) {
      case '/': return route.fulfill({ contentType: 'text/html', body: '<script src="/reference.js"></script>' });
      case '/reference.js': return route.fulfill({ contentType: 'text/javascript', body: reference });
      case '/input': return route.fulfill({ body: samples.subarray(44) });
      default: return route.abort();
    }
  });
  await page.goto('https://mining-parity.invalid');
  const results = [];
  for (const eq of [false, true]) {
    const output = join(scratch, eq + '.wav');
    const receipt = await renderMining({ input, output, eq });
    assert.equal(receipt.frames, frames);
    assert.equal(receipt.latencyFrames, 912);
    const wav = await readFile(output);
    assert.equal(wav.length, 44 + 6 * frames);
    const pathname = '/actual-' + Number(eq);
    await page.route('https://mining-parity.invalid' + pathname, route => route.fulfill({ body: wav.subarray(44) }));
    const result = await page.evaluate(async ({ eq, frames, rate, pathname }) => {
      eqOn = eq;
      const latency = 912;
      const ctx = new OfflineAudioContext(2, frames + latency, rate);
      const raw = new DataView(await (await fetch('/input')).arrayBuffer());
      const input = ctx.createBuffer(2, frames, rate);
      for (let ch = 0; ch < 2; ch++) {
        const x = input.getChannelData(ch);
        for (let i = 0; i < frames; i++) x[i] = raw.getInt16(4 * i + ch * 2, true) / 32768;
      }
      const src = ctx.createBufferSource(); src.buffer = input;
      ctx.createMediaElementSource = () => src;
      const g = buildGraph(ctx, () => {}); g.comparison.select(1);
      await g.comparison.ready;
      const ticks = [];
      for (let at = 19_200; at < frames; at += 19_200) {
        ticks.push(ctx.suspend(at / rate).then(() => { g.analyse(); return ctx.resume(); }));
      }
      src.start();
      const wave = await ctx.startRendering();
      await Promise.all(ticks);
      const out = new Uint8Array(await (await fetch(pathname)).arrayBuffer());
      let maxError = 0;
      for (let ch = 0; ch < 2; ch++) {
        const y = wave.getChannelData(ch);
        for (let i = 0; i < frames; i++) {
          const at = i * 6 + ch * 3;
          const q = ((out[at + 2] << 24) | (out[at + 1] << 16) | (out[at] << 8)) / 2147483648;
          maxError = Math.max(maxError, Math.abs(q - y[i + latency]));
        }
      }
      return { maxError, widthUpdates: ticks.length };
    }, { eq, frames, rate, pathname });
    assert(result.maxError < 1e-6, JSON.stringify(result));
    results.push({ eq, ...result, frames, sha256: receipt.sha256, elapsedMs: receipt.elapsedMs });
  }
  assert.notEqual(results[0].sha256, results[1].sha256);
  const repeat = await renderMining({ input, output: join(scratch, 'repeat.wav'), eq: true });
  assert.equal(repeat.sha256, results[1].sha256);
  console.log(JSON.stringify({ engine: browser.version(), results, repeatSha256: repeat.sha256 }, null, 2));
} finally {
  await browser?.close();
  await rm(scratch, { recursive: true, force: true });
}
