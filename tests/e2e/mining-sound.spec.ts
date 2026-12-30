import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { devices, expect, test, type Page } from '@playwright/test';
import { waveHeader } from '../../src/lib/music/mining-stream';
import { captureOutput, graphEvidence, installProbe, mediaState, systemAction, visibility } from './mining-output';

const tracks = ['201', '202'].map((id, i) => ({
  id, name: ['第一段标记', '第二段标记'][i], artists: [{ id: 'a1', name: '测试' }],
  album: { id: 'b1', name: '合成音频' }, durationMs: 10000,
}));
test.use({ serviceWorkers: 'block' });
const fixture = process.env.PLAYWRIGHT_MINING_FIXTURE === '1';
const asset = /\/mining\/[01]-[0-9a-f]{64}\.wav$/;

function probeWav(webAudio: boolean, clockMarkers = false, baseHz = 400, seconds = 10) {
  const rate = webAudio ? 48000 : 8000;
  const samples = Buffer.alloc(44 + rate * 2 * seconds);
  samples.write('RIFF');
  samples.writeUInt32LE(samples.length - 8, 4);
  samples.write('WAVEfmt ', 8);
  samples.writeUInt32LE(16, 16);
  samples.writeUInt16LE(1, 20);
  samples.writeUInt16LE(1, 22);
  samples.writeUInt32LE(rate, 24);
  samples.writeUInt32LE(rate * 2, 28);
  samples.writeUInt16LE(2, 32);
  samples.writeUInt16LE(16, 34);
  samples.write('data', 36);
  samples.writeUInt32LE(samples.length - 44, 40);
  for (let i = 0; i < rate * seconds; i++) {
    const angle = 2 * Math.PI * i / rate;
    const probe = webAudio && !clockMarkers ? 7000 * Math.sin(7200 * angle) + 2200 * Math.sin(1900 * angle) : 0;
    const hz = clockMarkers ? baseHz + 100 * Math.floor(i / rate) : 440;
    samples.writeInt16LE(Math.round(5000 * Math.sin(hz * angle) + probe), 44 + i * 2);
  }
  return samples;
}

async function prepare(page: Page, settings: Record<string, unknown>, options: { reportedLevel?: string | null; levelInferred?: boolean; trackId?: string; webAudio?: boolean; clockMarkers?: boolean; queueLength?: number; seconds?: number } = {}) {
  const { reportedLevel = 'hires', levelInferred = false, trackId, webAudio = false } = options;
  const catalog = options.queueLength ? Array.from({ length: options.queueLength }, (_, i) => ({
    ...tracks[i % 2], id: String(201 + i), durationMs: (options.seconds ?? 10) * 1000,
  })) : trackId ? [{ ...tracks[0], id: trackId }] : tracks;
  const playlist = { id: 'p1', name: '声场', tracks: catalog };
  const log = { resolver: [] as string[], original: [] as string[], localDSP: [] as string[] };
  await page.context().route('**/*', route => {
    const url = new URL(route.request().url());
    return url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)
      ? route.continue() : route.abort('blockedbyclient');
  });
  await installProbe(page, webAudio);
  await page.addInitScript(s => localStorage.setItem('cph.settings.v2', JSON.stringify({ quality: 'hires', npMode: 'classic', ...s })), settings);
  page.on('request', request => {
    const { pathname, search } = new URL(request.url());
    if (pathname.endsWith('/mining')) log.resolver.push(pathname + search);
    if (pathname.endsWith('/play-url')) log.original.push(pathname);
    if (/\/audio\/mining-(dsp|kernels)/.test(pathname)) log.localDSP.push(pathname);
  });

  // All ordinary catalog/provider traffic is stubbed. Mining descriptors and
  // immutable assets are actually served by the application's Next routes.
  const firstClip = probeWav(webAudio, options.clockMarkers, 400, options.seconds);
  const nextClip = options.clockMarkers ? probeWav(webAudio, true, 1800) : firstClip;
  let ordinaryUrl = '/ordinary-synthetic.wav';
  const sampleRange = (url: string, range?: string) => {
    const samples = url.includes('/track-202/') ? nextClip : firstClip;
    const r = range?.match(/^bytes=(\d+)-(\d*)$/);
    const start = r ? Number(r[1]) : 0;
    const end = r?.[2] ? Math.min(Number(r[2]), samples.length - 1) : samples.length - 1;
    return {
      status: r ? 206 : 200,
      headers: { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1),
        'Access-Control-Allow-Origin': '*', ...(r ? { 'Content-Range': `bytes ${start}-${end}/${samples.length}` } : {}) },
      body: samples.subarray(start, end + 1),
    };
  };
  if (page.context().browser()?.browserType().name() === 'webkit') {
    // WebKit on Windows reads media in a separate process that can bypass page.route.
    const server = createServer((req, res) => {
      if (!/^\/(?:track-20[12]\/)?ordinary-synthetic\.wav$/.test(req.url ?? '')) { res.writeHead(404).end(); return; }
      const { status, headers, body } = sampleRange(req.url!, req.headers.range);
      res.writeHead(status, headers).end(body);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    ordinaryUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + ordinaryUrl;
    page.once('close', () => { server.close(); server.closeAllConnections(); });
  } else {
    await page.route('**/ordinary-synthetic.wav', route =>
      route.fulfill(sampleRange(route.request().url(), route.request().headers().range)));
  }
  await page.route('**/api/**', route => {
    const p = new URL(route.request().url()).pathname;
    const id = p.split('/')[4];
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, data, message: 'ok', traceId: 'e2e' } });
    if (p.endsWith('/mining') || asset.test(p)) return route.fallback();
    if (p.endsWith('/auth/refresh')) return route.fulfill({ status: 401, json: { code: 5203, message: '会话已过期', traceId: 'e2e', retryable: false } });
    if (p.endsWith('/discover/home')) return ok({ blocks: [], searchAssist: { defaultKeyword: '夜', hotKeywords: [], suggestions: [] } });
    if (p.endsWith('/search-assist')) return ok({ defaultKeyword: '夜', hotKeywords: [], suggestions: [] });
    if (p.includes('/playlist/')) return ok(playlist);
    if (p.endsWith('/quality-options')) return ok({ trackId: id, availableLevels: ['standard', 'exhigh', 'lossless', 'hires'], fallbackMap: {} });
    if (p.endsWith('/play-url')) {
      const url = options.clockMarkers ? ordinaryUrl.replace('/ordinary-synthetic', '/track-' + id + '/ordinary-synthetic') : ordinaryUrl;
      return ok({ trackId: id, url, preview: false, ttlSeconds: 600, access: 'free', resolvedVia: 'primary', authorizationScope: 'authorized', ...(reportedLevel ? { level: reportedLevel, levelInferred } : {}) });
    }
    if (p.endsWith('/lyric')) return ok({ trackId: id, lines: [{ timeMs: 0, text: '起点' }, { timeMs: 5000, text: '中点' }] });
    if (p.endsWith('/insight')) return ok({ trackId: id, creators: [], alternatives: [] });
    if (p.includes('/scene/')) return ok({ tags: [], resources: [] });
    if (p.endsWith('/' + id)) return ok(catalog.find(track => track.id === id));
    return route.fulfill({ status: 404, json: { code: 404, message: '未匹配的测试接口', traceId: 'e2e' } });
  });
  return { ...log, ordinaryUrl };
}

async function play(page: Page, trace = false) {
  await page.goto(trace ? '/?playbackTrace=1#/playlist/p1' : '/#/playlist/p1');
  const start = page.getByRole('button', { name: '放上唱机' }).first();
  await start.evaluate(el => el.addEventListener('click', () => Reflect.set(window, 'clickAt', performance.now()), { once: true, capture: true }));
  await start.click();
}
const quality = (page: Page, mobile: boolean) => page.locator(mobile ? '.np-quality .q-chip' : 'footer.player .q-chip').first();
const transport = (page: Page) => page.locator('footer.player .play-btn');
const panel = (page: Page) => page.getByRole('dialog', { name: '音质' });
const slider = (page: Page) => page.locator('footer.player').getByRole('slider', { name: '播放进度' });

async function controls(page: Page, mobile: boolean) {
  if (mobile) await page.getByRole('button', { name: '打开正在播放' }).first().click();
}
async function expectPlaying(page: Page, pattern: RegExp) {
  await expect.poll(async () => {
    const state = await mediaState(page);
    return state && !state.paused && pattern.test(state.url) && state.time > 0;
  }, { timeout: 15000 }).toBe(true);
}

test('cold ordinary playback survives throttled fade timers @mobile-dry-clock', async ({ page, isMobile }, info) => {
  test.skip(!isMobile);
  const log = await prepare(page, { quality: 'exhigh', sound: 'original', eq: false }, { webAudio: true, clockMarkers: true });
  await page.addInitScript(() => {
    const schedule = window.setTimeout.bind(window);
    const play = HTMLMediaElement.prototype.play;
    let armed = false;
    const hide = () => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    HTMLMediaElement.prototype.play = function () {
      if (!armed) { armed = true; schedule(hide, 650); }
      return play.call(this);
    };
    Reflect.set(window, 'setTimeout', (fn: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (armed && ms === 16 && typeof fn === 'function' && fn.name === 'tick') {
        hide();
        return schedule(fn, 60000, ...args);
      }
      return schedule(fn, ms, ...args);
    });
  });
  await play(page, true);
  await expectPlaying(page, /ordinary-synthetic.wav$/);
  await expect.poll(async () => (await mediaState(page))!.time).toBeGreaterThan(1);
  const volume = await page.evaluate(() => Reflect.get(window, 'playedMedia').volume);
  expect(volume).toBeCloseTo(1, 2);
  expect((await graphEvidence(page)).contexts).toBe(0);
  const first = await mediaState(page);
  const wall = performance.now();
  const pcm = await captureOutput(page, 3.2);
  expect(pcm.markers.every(m => m.rms > .01)).toBe(true);
  // Each second has a unique tone. Exclude windows straddling a tone change.
  const interior = pcm.markers.filter(m => m.mediaTime % 1 > .3 && m.mediaTime % 1 < .8);
  const seconds = [...new Set(interior.map(m => Math.floor(m.mediaTime)))];
  expect(seconds.length).toBeGreaterThanOrEqual(3);
  expect(seconds).toEqual(seconds.map((_, i) => seconds[0] + i));
  for (const m of interior) expect(Math.abs(m.hz - (400 + 100 * Math.floor(m.mediaTime)))).toBeLessThan(20);
  expect(Math.abs(pcm.wallSeconds - pcm.outputSeconds)).toBeLessThan(.35);
  await page.waitForTimeout(700);
  const last = await mediaState(page);
  const wallMs = performance.now() - wall;
  const mediaMs = (last!.time - first!.time) * 1000;
  expect(Math.abs(mediaMs - wallMs)).toBeLessThan(350);
  await expect.poll(() => log.original.length, { timeout: 14000 }).toBe(2);
  await expectPlaying(page, /track-202\/ordinary-synthetic.wav$/);
  await expect.poll(async () => (await mediaState(page))!.time).toBeLessThan(3);
  const nextPcm = await captureOutput(page, .4);
  expect(nextPcm.markers.every(m => m.rms > .01 && m.hz > 1750)).toBe(true);
  await visibility(page, false);
  expect((await mediaState(page))!.paused).toBe(false);
  const snapshot = await page.evaluate(() => Reflect.get(window, 'miningPlaybackTrace')());
  const rows = JSON.parse(snapshot).rows as { event: string; queueIndex: number; mediaMs: number }[];
  expect(rows.filter(row => row.event === 'source-selected').map(row => row.queueIndex)).toEqual([0, 1]);
  expect(rows.filter(row => row.event === 'ended')).toHaveLength(1);
  expect(rows.some(row => row.event === 'natural-next')).toBe(true);
  expect(rows.some(row => ['error', 'seek-request', 'unavailable-auto-skip'].includes(row.event))).toBe(false);
  expect(snapshot).not.toContain('ordinary-synthetic');
  await info.attach('ordinary-timeline', { contentType: 'application/json',
    body: JSON.stringify({ environment: 'desktop Chromium, emulated visibility', rows,
      wallMs: Math.round(wallMs), mediaMs: Math.round(mediaMs), pcm: pcm.markers, nextPcm: nextPcm.markers }) });
});

test('background before the play promise settles keeps the ordinary decoder audible', async ({ page, isMobile }) => {
  test.skip(!isMobile);
  await prepare(page, { quality: 'exhigh', sound: 'original', eq: false }, { webAudio: true });
  await page.addInitScript(() => {
    const original = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      const playing = original.call(this);
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
      // Delay only the page callback. The browser continues decoding the real fixture.
      return playing.then(() => new Promise<void>(resolve => {
        Reflect.set(window, 'releasePlayCallback', resolve);
      }));
    };
  });
  await play(page);
  await expectPlaying(page, /ordinary-synthetic.wav$/);
  const volume = await page.evaluate(() => Reflect.get(window, 'playedMedia').volume);
  expect(volume).toBeCloseTo(1, 2);
  expect((await captureOutput(page, .5)).markers.every(m => m.rms > .01)).toBe(true);
  await page.evaluate(() => Reflect.get(window, 'releasePlayCallback')());
});

test('Mining gain inspector follows the active session, pause and band selection', async ({ page, isMobile }) => {
  const log = await prepare(page, { sound: 'original' });
  const url = '/api/music/track/201/mining/session-' + 'f'.repeat(64) + '.flac';
  const audio = probeWav(true, true, 400, 16);
  const rows = Array.from({ length: 160 }, (_, i) => {
    const row = Array<number | null>(60).fill(-30);
    row[10] = -30 - i / 10;
    row[40] = -31.3 - i / 10;
    row[46] = -30 + i / 10;
    row[59] = null;
    return row;
  });
  let calls = 0;
  await page.route('**/201/mining?eq=1', route => route.fulfill({ json: { code: 0, data: {
    trackId: '201', url, eq: true, preview: false, frames: 768000, sampleRate: 48000, durationMs: 16000,
    growing: false, audience: 'playback-authorized', renderVersion: 'mining-session-flac-v1',
  } } }));
  await page.route('**' + url + '*', route => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? '');
    const start = Number(range?.[1] ?? 0), end = Math.min(audio.length - 1, Number(range?.[2] || audio.length - 1));
    return route.fulfill({ status: range ? 206 : 200, headers: { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes',
      'Content-Length': String(end - start + 1), ...(range ? { 'Content-Range': `bytes ${start}-${end}/${audio.length}` } : {}) },
      body: audio.subarray(start, end + 1) });
  });
  await page.route('**/*.gains?start=*', route => {
    calls++;
    const start = Number(new URL(route.request().url()).searchParams.get('start'));
    return route.fulfill({ json: { start, rows: rows.slice(start, start + 150), end: start + 150 >= rows.length } });
  });
  await play(page);
  await expectPlaying(page, /ordinary-synthetic.wav$/);
  await controls(page, isMobile);
  await quality(page, isMobile).click();
  await panel(page).getByRole('button', { name: '了解 Mining' }).click();
  const dialog = page.getByRole('dialog', { name: /Mining/ });
  await expect(dialog).toBeVisible();
  expect(calls).toBe(0);
  await dialog.getByRole('button', { name: '启用 Mining' }).click();
  await expectPlaying(page, /session-.*\.flac/);
  const dry = dialog.locator('path.dry');
  const wet = dialog.locator('path.wet');
  await expect(dry).toHaveAttribute('d', /^M/);
  await expect(dialog.getByText('差异放大')).toBeVisible();
  const dryStart = await dry.getAttribute('d');
  await expect(dry).not.toHaveAttribute('d', dryStart!);
  const initial = await wet.getAttribute('d');
  await expect(wet).not.toHaveAttribute('d', initial!);
  await expect(dialog.locator('.gain-value')).toHaveCount(0);
  await dialog.getByRole('button', { name: '暂停' }).click();
  await expect(dialog.getByRole('button', { name: '播放' })).toBeVisible();
  // The button changes on intent. The spectrum follows the audible fade
  // until the decoder actually pauses.
  await expect.poll(async () => (await mediaState(page))?.paused).toBe(true);
  await page.waitForTimeout(120);
  const paused = await wet.getAttribute('d');
  await page.waitForTimeout(250);
  await expect(wet).toHaveAttribute('d', paused!);
  await dialog.getByRole('slider', { name: '查看频段' }).fill('10');
  await expect(dialog.locator('.gain-value')).toContainText('250 Hz');
  await expect(dialog.locator('.gain-value')).toContainText('-1.3 dB');
  const gap = await dialog.locator('.gain-cursor i').evaluateAll(points =>
    points[1].getBoundingClientRect().top - points[0].getBoundingClientRect().top);
  expect(gap).toBeGreaterThan(12);
  expect(calls).toBe(1);
  await page.evaluate(() => { Reflect.get(window, 'playedMedia').currentTime = 8; });
  await dialog.getByRole('slider', { name: '查看频段' }).fill('16');
  await expect(dialog.locator('.gain-value')).toContainText('+8.0 dB');
  await page.route('**/202/mining?eq=1', r => r.fulfill({ status: 404, json: { code: 404 } }));
  await page.locator('footer.player button[aria-label="下一首"]').evaluate(el => (el as HTMLButtonElement).click());
  await expect(dialog.locator('.mining-track')).toContainText('第二段标记');
  await expect(dry).toHaveCount(0);
  await dialog.getByRole('button', { name: '关闭' }).click();
  await expect(dialog).toBeHidden();
  expect(log.localDSP).toEqual([]);
});

test('retired preference resolves to ordinary Hi-Res and the Mining option remains accessible', async ({ page, isMobile }) => {
  const log = await prepare(page, { quality: 'jymaster' });
  await play(page);
  await controls(page, isMobile);
  await quality(page, isMobile).click();
  await expect(panel(page).getByRole('radio', { name: /^Hi-Res/ })).toHaveAttribute('aria-checked', 'true');
  await expect(panel(page).getByRole('radio', { name: /Mining 声场/ })).toHaveCount(1);
  for (const gone of ['杜比全景声', '沉浸环绕声', '高清环绕声', '超清母带']) await expect(panel(page).getByText(gone)).toHaveCount(0);
  expect(log.original).toHaveLength(1);
  expect(log.resolver).toHaveLength(0);
  await expect(panel(page).getByRole('switch', { name: '智能均衡' })).toHaveCount(0);
});

for (const inferred of [false, true]) {
  test(`ordinary playback labels ${inferred ? 'inferred' : 'missing'} source level as unconfirmed`, async ({ page, isMobile }) => {
    await prepare(page, {}, { reportedLevel: inferred ? 'hires' : null, levelInferred: inferred });
    await play(page);
    await controls(page, isMobile);
    await expect(quality(page, isMobile)).toHaveAttribute('aria-label', /源档未确认/);
  });
}

test('unavailable Mining stays silent until the listener chooses ordinary playback', async ({ page, isMobile }) => {
  // Track 203 has no Mining grant even in the opt-in catalog.
  const log = await prepare(page, { sound: 'mining' }, { trackId: '203' });
  await play(page);
  await controls(page, isMobile);
  await quality(page, isMobile).click();
  const mining = panel(page).getByRole('radio', { name: /Mining 声场/ });
  await expect(mining).toHaveAttribute('aria-checked', 'true');
  await expect(panel(page).locator('.q-sound')).toContainText(/不可用|未准备/);
  expect(log.original).toHaveLength(0);
  await panel(page).getByRole('radio', { name: /^Hi-Res/ }).click();
  await expectPlaying(page, /ordinary-synthetic.wav$/);
  expect(log.original).toHaveLength(1);
  expect(log.localDSP).toEqual([]);
});

test('iPhone browser starts cold Mining with finite stereo PCM24 and no native bridge', async ({ page, isMobile }) => {
  test.skip(!isMobile);
  await page.addInitScript(() => Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15' }));
  const log = await prepare(page, { sound: 'mining' }, { webAudio: true });
  const url = '/api/music/track/201/mining/session-' + 'a'.repeat(64) + '.flac';
  const frames = 480000;
  const pcm = Buffer.alloc(44 + frames * 6);
  waveHeader(frames).copy(pcm);
  for (let i = 0; i < frames; i++) {
    const sample = Math.round(2000000 * Math.sin(2 * Math.PI * 440 * i / 48000));
    pcm.writeIntLE(sample, 44 + i * 6, 3);
    pcm.writeIntLE(sample, 47 + i * 6, 3);
  }
  await page.route('**/201/mining?eq=1', route => route.fulfill({ json: { code: 0, data: {
    trackId: '201', url, eq: true, preview: false, frames, sampleRate: 48000, durationMs: 10000,
    growing: true, bufferPreparation: true, audience: 'playback-authorized', renderVersion: 'mining-session-flac-v1',
  } } }));
  await page.route('**' + url + '?buffer=1', route => route.fulfill({ status: 204 }));
  await page.route('**' + url.replace(/\.flac$/, '.wav'), route => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? '');
    const start = Number(range?.[1] ?? 0), end = Math.min(pcm.length - 1, Number(range?.[2] || pcm.length - 1));
    return route.fulfill({ status: range ? 206 : 200, headers: { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes',
      'Content-Length': String(end - start + 1), ...(range ? { 'Content-Range': `bytes ${start}-${end}/${pcm.length}` } : {}) },
      body: pcm.subarray(start, end + 1) });
  });
  await play(page);
  await expectPlaying(page, /session-.*\.wav$/);
  const capture = await captureOutput(page, .45);
  expect(capture.markers.some(m => m.rms > .01 && Math.abs(m.hz - 440) < 35)).toBe(true);
  expect(log.original).toHaveLength(0);
  expect(log.localDSP).toEqual([]);
});

test('dragging a cold track selects the latest uncached position beyond the decoder timeout', async ({ page, isMobile }) => {
  test.setTimeout(60000);
  const log = await prepare(page, { sound: 'mining' }, { queueLength: 2, seconds: 30, clockMarkers: true });
  const url = '/api/music/track/201/mining/session-' + 'e'.repeat(64) + '.flac';
  const pcm = probeWav(true, true, 400, 30);
  let resolveDescriptor!: () => void;
  const descriptor = new Promise<void>(resolve => { resolveDescriptor = resolve; });
  const queries: number[] = [];
  let ready!: () => void;
  const rendered = new Promise<void>(resolve => { ready = resolve; });
  await page.route('**/201/mining?eq=1', async route => {
    await descriptor;
    await route.fulfill({ json: { code: 0, data: { trackId: '201', url, eq: true, preview: false, frames: 1440000,
      durationMs: 30000, sampleRate: 48000, growing: true, seekPreparation: true,
      audience: 'playback-authorized', renderVersion: 'mining-session-flac-v1' } } });
  });
  await page.route('**' + url + '?seekFrame=*', async route => {
    queries.push(Number(new URL(route.request().url()).searchParams.get('seekFrame')));
    await rendered;
    await route.fulfill({ status: 204 }).catch(() => {});
  });
  await page.route('**' + url.replace(/\.flac$/, '.wav'), async route => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? '');
    const start = Number(range?.[1] ?? 0), end = Math.min(pcm.length - 1, Number(range?.[2] || pcm.length - 1));
    await route.fulfill({ status: range ? 206 : 200, headers: { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes',
      'Content-Length': String(end - start + 1), ...(range ? { 'Content-Range': `bytes ${start}-${end}/${pcm.length}` } : {}) },
      body: pcm.subarray(start, end + 1) });
  });
  try {
    await play(page);
    await controls(page, isMobile);
    const bar = slider(page);
    const drag = async (fraction: number) => {
      await bar.click({ trial: true });
      const box = (await bar.boundingBox())!;
      await page.mouse.move(box.x + 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * fraction, box.y + box.height / 2, { steps: 5 });
      await page.mouse.up();
    };
    await drag(.75);
    resolveDescriptor();
    await expect.poll(() => queries.length).toBe(1);
    await drag(.5);
    await expect.poll(() => queries.length).toBe(2);
    expect(queries[1]).toBeLessThan(queries[0]);
    await page.waitForTimeout(12500);
    await expect(bar).toHaveAttribute('aria-valuenow', /^(14|15)\d{3}$/);
    ready();
    await expect.poll(async () => (await mediaState(page))?.time ?? 0).toBeGreaterThan(15);
    expect((await mediaState(page))!.time).toBeLessThan(20);
    expect(log.original).toHaveLength(0);
  } finally { resolveDescriptor(); ready(); }
});

test('a pending full recording preserves the lyric and selected cursor until playback', async ({ page }) => {
  test.skip(process.env.PLAYWRIGHT_MINING_FULL_TRACK !== '1');
  const log = await prepare(page, { sound: 'mining' }, { trackId: '201' });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/201/mining?eq=1', async route => { await gate; await route.fallback(); });
  try {
    await play(page);
    expect(log.original).toHaveLength(0);
    await page.getByRole('button', { name: '打开正在播放' }).first().click();
    const lyric = page.locator('.nowplaying .lyric-line.active');
    await expect(lyric).toContainText('起点');
    await slider(page).press('ArrowRight');
    await expect(lyric).toContainText('中点');
    const position = Number(await slider(page).getAttribute('aria-valuenow')) / 1000;
    release();
    await expectPlaying(page, /\/201\/mining\/1-/);
    expect((await mediaState(page))!.time).toBeGreaterThanOrEqual(position - 0.1);
    await expect(lyric).toContainText('中点');
    await transport(page).click();
    await expect.poll(async () => (await mediaState(page))!.paused).toBe(true);
  } finally {
    release();
  }
});

// Uses the independently rendered 276-second stereo fixture from the resource benchmark.
test('full rendered recording supports suffix ranges, seeks and uninterrupted native playback', async ({ page, isMobile }, info) => {
  test.skip(process.env.PLAYWRIGHT_MINING_FULL_TRACK !== '1');
  test.setTimeout(355000);
  const log = await prepare(page, { sound: 'mining' }, { trackId: '201' });
  await play(page);
  await expectPlaying(page, /\/201\/mining\/1-/);
  const initial = (await mediaState(page))!;
  expect(initial.duration).toBe(276);
  const tail = await page.request.get(initial.url, { headers: { Range: 'bytes=-288000' } });
  expect(tail.status()).toBe(206);
  expect(tail.headers()['content-range']).toBe('bytes 79200044-79488043/79488044');
  expect((await tail.body()).length).toBe(288000);
  await controls(page, isMobile);
  const bar = slider(page);
  const rect = (await bar.boundingBox())!;
  await transport(page).click();
  await bar.click({ position: { x: rect.width * 0.993, y: rect.height / 2 } });
  await expect.poll(async () => (await mediaState(page))!.time).toBeGreaterThan(270);
  await expect.poll(async () => (await mediaState(page))!.paused).toBe(true);
  await bar.click({ position: { x: 0, y: rect.height / 2 } });
  await expect.poll(async () => (await mediaState(page))!.time).toBeLessThan(1);
  await transport(page).click();
  const read = () => captureOutput(page, 0.25);
  const head = await read();
  await visibility(page, true);
  await expect.poll(async () => (await mediaState(page))!.time, { timeout: 155000, intervals: [1000] }).toBeGreaterThan(137);
  const middle = await read();
  await visibility(page, false);
  await expect.poll(async () => (await mediaState(page))!.time, { timeout: 155000, intervals: [1000] }).toBeGreaterThan(273);
  const end = await read();
  for (const sample of [head, middle, end]) expect(sample.markers[0].rms).toBeGreaterThan(0.01);
  await expect.poll(async () => (await mediaState(page))!.paused, { timeout: 8000 }).toBe(true);
  expect((await mediaState(page))!.time).toBeCloseTo(276, 1);
  expect(log.original).toHaveLength(0);
  expect(log.resolver).toHaveLength(1);
  await info.attach('full-recording', { contentType: 'application/json', body: JSON.stringify({ head, middle, end }) });
});

test.describe('rendered catalog', () => {
  test.skip(!fixture, 'Run node tests/e2e/with-mining-assets.mjs to build and serve the isolated synthetic catalog');
  test.setTimeout(60000);

  test('quality menu selects the rendered EQ variant with no Web Audio or original fallback', async ({ page, isMobile }, info) => {
    const log = await prepare(page, {});
    await play(page);
    await expectPlaying(page, /ordinary-synthetic.wav$/);
    await controls(page, isMobile);
    await quality(page, isMobile).click();
    const descriptorTimes: { status: number; elapsedMs: number }[] = [];
    let started = 0;
    page.on('request', request => {
      if (!started && request.url().endsWith('/201/mining?eq=1')) started = performance.now();
    });
    page.on('response', response => {
      if (started && response.url().endsWith('/201/mining?eq=1')) {
        descriptorTimes.push({ status: response.status(), elapsedMs: Math.round(performance.now() - started) });
      }
    });
    await panel(page).getByRole('radio', { name: /Mining 声场/ }).click();
    await expectPlaying(page, /\/201\/mining\/1-/);
    await expect(panel(page).locator('.q-sound')).toContainText(/云端/);
    await expect(panel(page).getByRole('switch', { name: '智能均衡' })).toHaveCount(0);
    expect(log.original).toHaveLength(1);
    expect([...new Set(log.resolver)]).toEqual(['/api/music/track/201/mining?eq=1']);
    expect(log.localDSP).toEqual([]);
    await info.attach('first-selection-descriptors', { contentType: 'application/json', body: JSON.stringify(descriptorTimes) });
  });

  test('cold Mining waits silently and obeys pause and zero seek during preparation', async ({ page, isMobile }, info) => {
    const id = isMobile ? '205' : '204';
    const log = await prepare(page, {}, { trackId: id, webAudio: true });
    const resolver = `**/api/music/track/${id}/mining?eq=1`;
    let release!: () => void;
    const pausedPreparation = new Promise<void>(resolve => { release = resolve; });
    let polls = 0;
    await page.route(resolver, async route => {
      // Permit the product's cold start and real 202 response. Hold the next
      // descriptor until the user's transport actions have completed.
      if (++polls > 1) await pausedPreparation;
      await route.fallback();
    });
    await play(page);
    await expectPlaying(page, /ordinary-synthetic.wav$/);
    await controls(page, isMobile);
    await quality(page, isMobile).click();
    const preparing = page.waitForResponse(r => r.url().includes(`/track/${id}/mining?`) && r.status() === 202);
    await panel(page).getByRole('radio', { name: /Mining 声场/ }).click();
    try {
      const response = await preparing;
      expect((await response.json()).data.state).toBe('preparing');
      await expect(panel(page).locator('.q-sound')).toContainText(/准备|等待/);
      await expect.poll(async () => (await mediaState(page))?.paused ?? true).toBe(true);
      expect(log.original).toHaveLength(1);
      await quality(page, isMobile).click();
      await transport(page).click();
      await expect.poll(async () => (await mediaState(page))!.paused).toBe(true);
      const seek = slider(page);
      await seek.press('ArrowLeft');
      await expect.poll(async () => (await mediaState(page))!.time).toBe(0);
    } finally {
      release();
    }
    await expect(quality(page, isMobile)).toHaveAttribute('aria-label', /Mining/, { timeout: 25000 });
    await expect(transport(page)).toHaveAccessibleName('播放');
    await expect(slider(page)).toHaveAttribute('aria-valuenow', '0');
    await transport(page).click();
    await expectPlaying(page, new RegExp(`/${id}/mining/1-`));
    const active = await mediaState(page);
    expect(active!.duration).toBe(10);
    const miningOutput = await captureOutput(page, 0.45);
    const inside = miningOutput.markers.find(m => m.mediaTime % 1 > 0.25 && m.mediaTime % 1 < 0.85);
    expect(inside).toBeDefined();
    const baseHz = isMobile ? 650 : 560;
    expect(Math.abs(inside!.hz - (baseHz + 80 * Math.floor(inside!.mediaTime)))).toBeLessThan(22);
    const graph = await graphEvidence(page);
    expect(graph).toMatchObject({ contexts: 0, processors: [], activeBound: false });
    expect(log.original).toHaveLength(1);
    expect(log.localDSP).toEqual([]);
    await info.attach('cold-render-handoff', { contentType: 'application/json', body: JSON.stringify({ id, polls, graph, active, marker: inside }) });
  });

  test('cancelling an in-flight quality switch resumes ordinary playback on the shared decoder', async ({ page, isMobile }) => {
    const log = await prepare(page, { eq: true }, { webAudio: true });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const resolver = '**/api/music/track/201/mining?eq=1';
    await page.route(resolver, async route => {
      await gate;
      await route.fallback();
    });
    await play(page);
    await expectPlaying(page, /ordinary-synthetic.wav$/);
    await controls(page, isMobile);
    await quality(page, isMobile).click();
    expect((await graphEvidence(page)).contexts).toBe(0);
    const requested = page.waitForRequest(resolver);
    await panel(page).getByRole('radio', { name: /Mining 声场/ }).click();
    try {
      await requested;
      await expect(panel(page).locator('.q-sound')).toContainText(/从当前进度播放/);
      await panel(page).getByRole('radio', { name: /^Hi-Res/ }).click();
    } finally {
      release();
    }
    await expect(panel(page).locator('.q-sound')).toContainText(/原声/);
    const cursor = (await mediaState(page))!.time;
    await expect.poll(async () => (await mediaState(page))!.time).toBeGreaterThan(cursor + 0.3);
    await expectPlaying(page, /ordinary-synthetic.wav$/);
    expect((await graphEvidence(page)).activeBound).toBe(false);
    expect(log.original).toHaveLength(2);
    expect(log.resolver).toHaveLength(1);
  });

  test('decoded time markers survive pause, zero seek, visibility changes, and background next', async ({ page, isMobile }, info) => {
    const log = await prepare(page, { sound: 'mining', eq: false });
    await play(page);
    await expectPlaying(page, /\/201\/mining\/1-/);
    await controls(page, isMobile);
    const first = (await mediaState(page))!;
    const readyRequestCount = log.resolver.length;
    expect(new URL(first.url).origin).toBe(new URL(page.url()).origin);
    expect(first.duration).toBe(10);
    expect(first.rate).toBe(1);
    const partial = await page.request.get(first.url, { headers: { Range: 'bytes=48000-48015' } });
    expect(partial.status()).toBe(206);
    expect(partial.headers()['content-range']).toBe('bytes 48000-48015/2880044');
    expect((await partial.body()).length).toBe(16);
    const seekBar = slider(page);
    await expect(seekBar).toHaveAttribute('aria-valuemax', '10000');
    await transport(page).click();
    await expect.poll(async () => (await mediaState(page))?.paused).toBe(true);
    await seekBar.press('ArrowRight');
    await expect.poll(async () => (await mediaState(page))!.time).toBeGreaterThanOrEqual(5);
    const rect = (await seekBar.boundingBox())!;
    await seekBar.click({ position: { x: 0, y: rect.height / 2 } });
    await expect.poll(async () => (await mediaState(page))!.time).toBe(0);
    await visibility(page, true);
    await page.waitForTimeout(350);
    expect(await mediaState(page)).toMatchObject({ paused: true, time: 0, url: first.url });
    await systemAction(page, 'play');
    await expectPlaying(page, /\/201\/mining\/1-/);
    const firstOutput = await captureOutput(page, 3.3);
    assertTimingAndMarkers(firstOutput, 320);
    await visibility(page, false);
    expect((await mediaState(page))!.url).toBe(first.url);
    await visibility(page, true);
    expect(log.resolver.length).toBe(readyRequestCount);
    await systemAction(page, 'nexttrack');
    await expectPlaying(page, /\/202\/mining\/1-/);
    const secondOutput = await captureOutput(page, 2.3);
    assertTimingAndMarkers(secondOutput, 1520);
    await visibility(page, false);
    await transport(page).click();
    await expect.poll(async () => (await mediaState(page))?.paused).toBe(true);
    expect([...new Set(log.resolver)]).toEqual(['/api/music/track/201/mining?eq=1', '/api/music/track/202/mining?eq=1']);
    expect(log.original).toEqual([]);
    expect(log.localDSP).toEqual([]);
    await info.attach('decoded-output', { contentType: 'application/json', body: JSON.stringify({ firstPlayingMs: first.firstPlayingMs, firstOutput, secondOutput }) });
  });

  test('a seek lands on the matching lyric and decoded tone, then the native end advances the queue', async ({ page }, info) => {
    const log = await prepare(page, { sound: 'mining', eq: false });
    await play(page);
    await expectPlaying(page, /\/201\/mining\/1-/);
    await page.getByRole('button', { name: '打开正在播放' }).first().click();
    const line = page.locator('.nowplaying .lyric-line.active');
    const bar = slider(page);
    await transport(page).click();
    await expect.poll(async () => (await mediaState(page))?.paused).toBe(true);
    await bar.press('ArrowRight');
    await expect.poll(async () => (await mediaState(page))!.time).toBeGreaterThanOrEqual(5);
    await expect(line).toContainText('中点');
    await transport(page).click();
    const middle = await captureOutput(page, 2.3);
    assertTimingAndMarkers(middle, 320);
    expect(middle.markers[0].mediaTime).toBeGreaterThan(5);
    await expectPlaying(page, /\/202\/mining\/1-/);
    await expect(line).toContainText('起点');
    expect((await mediaState(page))!.time).toBeLessThan(1.5);
    expect([...new Set(log.resolver)]).toEqual(['/api/music/track/201/mining?eq=1', '/api/music/track/202/mining?eq=1']);
    expect(log.original).toEqual([]);
    await info.attach('decoded-seek', { contentType: 'application/json', body: JSON.stringify(middle) });
  });
});

test('fresh iPhone tab starts audible Mining after a single tap and cold preparation @webkit-cold', async ({ browserName, browser, baseURL, page }, info) => {
  test.skip(browserName !== 'webkit' || !fixture, 'Run node tests/e2e/with-mining-assets.mjs --webkit-cold');
  test.setTimeout(60000);
  // A separate untouched context must explicitly reject audible autoplay.
  // All media operations originate in the document (Playwright evaluation
  // may itself confer user activation on some engines).
  const control = await browser.newContext({ baseURL, ...devices['iPhone 13'], serviceWorkers: 'block' });
  try {
    const other = await control.newPage();
    const { ordinaryUrl } = await prepare(other, {});
    let withoutGesture = '';
    other.on('console', message => {
      if (message.text().startsWith('mining-policy:')) withoutGesture = message.text().slice('mining-policy:'.length);
    });
    await other.route('**/webkit-policy-check', route => route.fulfill({ contentType: 'text/html', body: `
      <script>window.onload = () => setTimeout(() => {
        const media = new Audio(${JSON.stringify(ordinaryUrl)});
        media.play().then(() => console.info('mining-policy:fulfilled'), e => console.info('mining-policy:' + e.name));
      }, 100);</script>` }));
    await other.goto('/webkit-policy-check');
    await expect.poll(() => withoutGesture).toBe('NotAllowedError');
  } finally {
    await control.close();
  }

  type Evidence = { type: string; url?: string; result?: string; time?: number; muted?: boolean; volume?: number; at: number; activation?: boolean };
  const observed: Evidence[] = [];
  const responses: number[] = [];
  await prepare(page, { sound: 'mining', eq: false }, { trackId: '206', webAudio: true });
  // Console events need no callback into the page. In WebKit, resolving an
  // exposed Playwright binding can itself transiently activate the document.
  page.on('console', message => {
    const prefix = 'mining-cold:';
    if (message.text().startsWith(prefix)) observed.push(JSON.parse(message.text().slice(prefix.length)));
  });
  await page.addInitScript(() => {
    const emit = (event: Omit<Evidence, 'at'>) => console.info('mining-cold:' + JSON.stringify({
      ...event, at: performance.now(), activation: navigator.userActivation?.isActive,
    }));
    document.addEventListener('click', e => { if (e.isTrusted) emit({ type: 'tap' }); }, true);
    const original = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      const url = this.currentSrc || this.src;
      emit({ type: 'play', url });
      const result = original.call(this);
      result.then(() => emit({ type: 'promise', result: 'fulfilled', url }), e => emit({ type: 'promise', result: e.name, url }));
      this.addEventListener('timeupdate', () => {
        if (!this.paused && this.currentTime > 0) {
          emit({ type: 'advancing', url: this.currentSrc, time: this.currentTime, muted: this.muted, volume: this.volume });
        }
      });
      return result;
    };
  });
  const endpoint = '/api/music/track/206/mining?eq=1';
  page.on('response', r => { if (r.url().endsWith(endpoint)) responses.push(r.status()); });
  let count = 0;
  await page.route('**' + endpoint, async route => {
    // Simulate a longer song's cold preparation without letting an unrelated
    // operation re-activate this document in the interval after the tap.
    if (++count === 2) await new Promise(resolve => setTimeout(resolve, 7000));
    await route.fallback();
  });
  await page.goto('/#/playlist/p1');
  const button = page.getByRole('button', { name: '放上唱机' }).first();
  await expect(button).toBeVisible();
  expect(observed).toEqual([]);
  await button.tap();
  try {
    await expect.poll(() => {
      const ticks = observed.filter(e => e.type === 'advancing' && e.url?.includes('/206/mining/1-') && !e.muted && e.volume! > 0);
      return ticks.length > 1 && ticks[ticks.length - 1].time! - ticks[0].time! > 0.45;
    }, { timeout: 35000 }).toBe(true);
  } finally {
    await info.attach('webkit-cold-tap', { contentType: 'application/json', body: JSON.stringify({ responses, observed }) });
  }
  expect(responses[0]).toBe(202);
  expect(responses.at(-1)).toBe(200);
  expect(observed.filter(e => e.type === 'tap')).toHaveLength(1);
  const tap = observed.find(e => e.type === 'tap')!;
  const delivered = observed.find(e => e.type === 'promise' && e.result === 'fulfilled' && e.url?.includes('/206/mining/1-'));
  expect(delivered).toBeDefined();
  expect(delivered!.at - tap.at).toBeGreaterThan(6000);
  expect(delivered!.activation).toBe(false);
  const invocation = observed.find(e => e.type === 'play' && e.url === delivered!.url);
  expect(invocation?.activation).toBe(false);
  expect(observed.some(e => e.type === 'advancing' && e.url?.includes('ordinary-synthetic.wav') && !e.muted && e.volume! > 0)).toBe(false);
  // Only inspect the graph after collecting the autonomous playback evidence.
  expect(await graphEvidence(page)).toMatchObject({ contexts: 0, processors: [], activeBound: false });
});

function assertTimingAndMarkers(capture: Awaited<ReturnType<typeof captureOutput>>, firstHz: number) {
  expect(Math.abs(capture.mediaSeconds - capture.outputSeconds)).toBeLessThan(0.35);
  expect(Math.abs(capture.wallSeconds - capture.outputSeconds)).toBeLessThan(0.4);
  // Ignore 200ms either side of transitions (100ms analysis window + decoder
  // buffering). The sequence and spacing are measured on actual decoded PCM.
  const markers = capture.markers.filter(({ mediaTime }) => mediaTime % 1 > 0.25 && mediaTime % 1 < 0.8);
  expect(markers.length).toBeGreaterThanOrEqual(9);
  expect(new Set(markers.map(({ mediaTime }) => Math.floor(mediaTime))).size).toBeGreaterThanOrEqual(2);
  for (const { mediaTime, hz, rms, peak, maxStep } of markers) {
    expect(rms).toBeGreaterThan(0.005);
    expect(peak).toBeLessThan(0.9);
    // For a pure sine the maximum adjacent sample difference is bounded by
    // 2πf/sampleRate times its peak. Allow resampling and EQ transients.
    expect(maxStep).toBeLessThan(peak * (2 * Math.PI * hz / 44100 + 0.08));
    expect(Math.abs(hz - (firstHz + Math.floor(mediaTime) * 80))).toBeLessThan(22);
  }
}

for (const serviceWorkers of ['allow', 'block'] as const) test.describe('current-track listening copy ' + serviceWorkers, () => {
  test.use({ serviceWorkers });
  test('survives a long pause offline and releases the Blob on skip', async ({ page, context }) => {
    test.skip(process.env.PLAYWRIGHT_PRODUCTION !== '1');
    const log = await prepare(page, { sound: 'mining', eq: true }, { webAudio: true });
    const path = '/api/music/track/201/mining/session-' + 'c'.repeat(64) + '.flac';
    const flac = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=550:sample_rate=48000:duration=30',
      '-ac', '2', '-c:a', 'flac', '-f', 'flac', 'pipe:1']);
    flac.writeUInt32BE(1440000, 22);
    let gets = 0;
    const serve = (route: import('@playwright/test').Route) => {
      const get = route.request().method() === 'GET';
      if (get) gets++;
      return route.fulfill({ status: 200, headers: { 'Content-Type': 'audio/flac', 'Content-Length': String(flac.length) },
        body: get ? flac : undefined });
    };
    await context.route('**' + path, serve);
    await page.route('**' + path, serve);
    await page.route('**/201/mining?eq=1', route => route.fulfill({ json: { code: 0, data: {
      trackId: '201', eq: true, url: path, audience: 'playback-authorized', preview: false, frames: 1440000,
      sampleRate: 48000, durationMs: 30000, growing: true, transientBuffer: true,
      expiresAt: new Date(Date.now() + 60000).toISOString(), renderVersion: 'mining-session-flac-v1',
    } } }));
    await page.goto('/#/playlist/p1');
    if (serviceWorkers === 'allow') await page.waitForFunction(() => navigator.serviceWorker?.controller);
    await page.evaluate(() => {
      const create = URL.createObjectURL;
      URL.createObjectURL = data => {
        const url = create(data);
        if (data instanceof Blob && data.type === 'audio/flac') Reflect.set(window, 'listeningUrl', url);
        return url;
      };
      const original = URL.revokeObjectURL;
      URL.revokeObjectURL = url => { Reflect.set(window, 'releasedUrl', url); original(url); };
      navigator.serviceWorker.addEventListener('message', e => {
        if (e.data?.type === 'mining-buffer') Reflect.set(window, 'copyState', e.data.state);
      });
    });
    await page.getByRole('button', { name: '放上唱机' }).first().click();
    await expectPlaying(page, serviceWorkers === 'allow' ? /\.flac\?listen=1/ : /\.flac$/);
    if (serviceWorkers === 'allow')
      await expect.poll(() => page.evaluate(() => Reflect.get(window, 'copyState'))).toBe('ready');
    await expect.poll(async () => (await mediaState(page))?.time ?? 0).toBeGreaterThan(1);
    await systemAction(page, 'pause');
    await expect.poll(async () => (await mediaState(page))?.paused).toBe(true);
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'listeningUrl'))).toMatch(/^blob:/);
    const at = (await mediaState(page))!.time;
    await page.evaluate(() => { const now = Date.now; Date.now = () => now() + 30 * 60_000; });
    await context.setOffline(true);
    await systemAction(page, 'play');
    await expectPlaying(page, /^blob:/);
    const resumed = (await mediaState(page))!;
    expect(resumed.time).toBeGreaterThanOrEqual(at - .1);
    expect(resumed.time).toBeLessThan(at + 1.5);
    expect(gets).toBe(serviceWorkers === 'allow' ? 1 : 2);
    expect(log.resolver).toHaveLength(1);
    await context.setOffline(false);
    await systemAction(page, 'nexttrack');
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'releasedUrl'))).toBe(resumed.url);
  });
});

for (const shell of ['legacy Harmony', 'Harmony', 'Android']) {
  test(shell + ' uses the web media URL across background, seek and foreground without native DSP', async ({ page, isMobile }) => {
    test.skip(!isMobile);
    test.setTimeout(55000);
    const log = await prepare(page, { sound: 'mining', eq: false }, { webAudio: true, seconds: 30 });
    const url = '/api/music/track/201/mining/session-' + 'a'.repeat(64) + '.flac';
    const wave = url.replace(/\.flac$/, '.wav');
    let completed = shell === 'Android', waveRequests = 0;
    const transports: (string | undefined)[] = [];
    await page.route('**/201/mining?eq=1', route => {
      transports.push(route.request().headers()['x-mining-transport']);
      return route.fulfill({ json: { code: 0, data: {
      trackId: '201', eq: true, url, audience: 'playback-authorized', preview: false, frames: 1440000,
      sampleRate: 48000, durationMs: 30000, growing: !completed, renderVersion: 'mining-session-flac-v1',
    } } }); });
    const flac = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=550:sample_rate=48000:duration=30',
      '-ac', '2', '-c:a', 'flac', '-f', 'flac', 'pipe:1']);
    flac.writeUInt32BE(1440000, 22);
    const pcm = probeWav(true, true, 550, 30);
    const serve = (bytes: Buffer, type: string) => (route: import('@playwright/test').Route) => {
      if (route.request().method() === 'HEAD') completed = true;
      if (type === 'audio/wav') waveRequests++;
      const requested = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? '');
      const start = Number(requested?.[1] ?? 0), end = Math.min(bytes.length - 1, Number(requested?.[2] || bytes.length - 1));
      return route.fulfill({ status: requested ? 206 : 200, headers: {
        'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1),
        ...(requested ? { 'Content-Range': `bytes ${start}-${end}/${bytes.length}` } : {}),
      }, body: bytes.subarray(start, end + 1) });
    };
    await page.route('**' + url + '*', serve(flac, 'audio/flac'));
    await page.route('**' + wave, serve(pcm, 'audio/wav'));
    await page.addInitScript(shell => {
      // Progressive FLAC can expose an empty seekable range until the final byte count is known.
      const descriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'seekable')!;
      if (shell === 'legacy Harmony') Object.defineProperty(HTMLMediaElement.prototype, 'seekable', {
        ...descriptor, get(this: HTMLMediaElement) {
          if (/session-.*\.flac$/.test(this.src)) return { length: 0 };
          return descriptor.get!.call(this);
        },
      });
      Reflect.set(window, shell === 'Android' ? 'MiningAndroid' : 'recordStoreMedia', {});
      if (shell === 'Harmony') Reflect.set(window, 'miningUsesWebAudioElement', true);
      Reflect.set(window, 'MiningMemberQueue', { version: 1, wetCache: true, start() { throw Error('Unexpected native queue'); },
        take() { throw Error('Unexpected native takeover'); }, stop() {} });
    }, shell);
    await play(page);
    await expectPlaying(page, shell === 'legacy Harmony' ? /session-.*\.wav$/ : /session-.*\.flac$/);
    expect(transports).toEqual([shell === 'legacy Harmony' ? 'wave' : undefined]);
    expect(log.original).toHaveLength(0);
    await visibility(page, true);
    await systemAction(page, 'seekto', 5);
    await visibility(page, false);
    await expect.poll(async () => (await mediaState(page))?.time ?? 0).toBeGreaterThan(5);
    if (shell === 'legacy Harmony') {
      await expect.poll(() => waveRequests).toBeGreaterThan(0);
      await expect.poll(async () => (await mediaState(page))?.url).toContain(wave);
      await expect.poll(async () => (await mediaState(page))?.time ?? 0, { timeout: 35000 }).toBeGreaterThan(26);
      expect((await mediaState(page))?.url).toContain(wave);
      const capture = await captureOutput(page, 0.6);
      const marker = capture.markers.find(m => m.mediaTime % 1 > 0.2 && m.mediaTime % 1 < 0.8);
      expect(marker).toBeDefined();
      expect(Math.abs(marker!.hz - (550 + 100 * Math.floor(marker!.mediaTime)))).toBeLessThan(35);
      expect(log.original).toHaveLength(0);
    } else expect((await mediaState(page))?.url).toContain(url);
    expect((await graphEvidence(page)).contexts).toBe(0);
    expect(log.localDSP).toEqual([]);
  });
}
