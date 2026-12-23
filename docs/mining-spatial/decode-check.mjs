// Local integration probe for the browser's file decoder. No site, API,
// speakers, device, Bluetooth, native media mixer or network is involved.
import assert from 'node:assert/strict';
import { chromium, webkit, devices } from '@playwright/test';
import { renderStream, waveHeader } from '../../src/lib/music/mining-stream.ts';

const frames = 96000;
const rate = 48000;
function fixture() {
  const input = Buffer.alloc(frames * 6);
  let rng = 9001;
  for (let i = 0; i < frames; ++i) {
    const time = i / rate;
    const tone = hz => Math.sin(2 * Math.PI * hz * time);
    const noise = () => ((rng = Math.imul(1664525, rng) + 1013904223 >>> 0) / 2 ** 32 - 0.5);
    const mono = .21 * tone(182) + .12 * tone(364) + .08 * tone(910);
    const bass = .39 * tone(73) * Math.exp(-8 * (time % .5));
    const air = .04 * tone(16581);
    const pan = .5 + .45 * tone(.5);
    const scale = (time < 1.5 ? .84 : .00036) * 8388608;
    const left = mono + bass + air + .15 * noise() + .175 * pan * tone(3291);
    const right = mono + bass - air + .09 * noise() + .175 * (1 - pan) * tone(3291);
    input.writeIntLE(Math.round(left * scale), i * 6, 3);
    input.writeIntLE(Math.round(right * scale), i * 6 + 3, 3);
  }
  return Buffer.concat([waveHeader(frames), input]);
}

async function files() {
  const flac = [], pcm = [];
  await renderStream(new Response(fixture()), frames, AbortSignal.timeout(60000),
    async bytes => { flac.push(bytes); }, async () => () => {}, async bytes => { pcm.push(bytes); });
  const wave = Buffer.concat([waveHeader(frames), ...pcm]);
  return { wave: wave.toString('base64'), flac: Buffer.concat(flac).toString('base64') };
}

const data = await files();
const name = process.argv[2] || 'chromium';
assert.ok(['chromium', 'webkit'].includes(name));
const executablePath = name === 'chromium' ? process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE : undefined;
const browser = await (name === 'chromium' ? chromium : webkit).launch({ executablePath });
try {
  const page = await browser.newPage({
    ...name === 'webkit' ? { ...devices['iPhone 13'], deviceScaleFactor: 1 } : {},
    serviceWorkers: 'block',
  });
  await page.route('**/*', route => route.abort());
  const report = await page.evaluate(async ({ data, frames, rate }) => {
    const buf = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
    const ref = buf(data.wave);
    const results = [];
    for (const target of [rate, 44100, 96000]) {
      const offline = new OfflineAudioContext(2, target, target);
      const decoded = {};
      for (const [format, bytes] of Object.entries(data)) {
        const file = await offline.decodeAudioData(buf(bytes).buffer);
        if (file.numberOfChannels !== 2 || file.sampleRate !== target ||
            Math.abs(file.length - frames * target / rate) > 1) throw Error('Format or duration mismatch');
        const values = [file.getChannelData(0), file.getChannelData(1)];
        let difference = 0, max = 0, error = 0, peak = 0;
        for (let i = 0; i < file.length; ++i) for (let ch = 0; ch < 2; ++ch) {
          const s = values[ch][i];
          if (!Number.isFinite(s)) throw Error('Invalid sample');
          peak = Math.max(peak, Math.abs(s));
          if (target === rate) {
            const pos = 44 + i * 6 + ch * 3;
            const expected = (ref[pos] << 8 | ref[pos + 1] << 16 | ref[pos + 2] << 24) / 2 ** 31;
            const delta = (s - expected) * 8388608;
            difference += delta !== 0 ? 1 : 0;
            max = Math.max(max, Math.abs(delta));
            error += delta ** 2;
          }
        }
        decoded[format] = { values, length: file.length };
        results.push({ target, format, peak, length: file.length, ...(target === rate ?
          { different: difference, maxSteps: max, rmsSteps: Math.sqrt(error / (2 * file.length)) } : {}) });
      }
      const { wave, flac } = decoded;
      let maxSteps = 0, sum = 0;
      const length = Math.min(wave.length, flac.length);
      for (let i = 0; i < length; ++i) for (let ch = 0; ch < 2; ++ch) {
        const delta = (wave.values[ch][i] - flac.values[ch][i]) * 8388608;
        maxSteps = Math.max(maxSteps, Math.abs(delta));
        sum += delta * delta;
      }
      results.push({ target, format: 'wave-flac', length, maxSteps, rmsSteps: Math.sqrt(sum / (2 * length)) });
    }
    return results;
  }, { data, frames, rate });
  console.log(JSON.stringify({ engine: name, version: browser.version(), report }, null, 2));
  for (const r of report) {
    if (r.target === rate) assert.equal(r.length, frames);
    if (r.maxSteps != null) assert.ok(r.maxSteps <= 2, JSON.stringify(r));
  }
} finally {
  await browser.close();
}
