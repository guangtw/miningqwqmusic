import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { devices, expect, test, type Page } from '@playwright/test';
import { captureOutput, graphEvidence, installProbe, mediaState, systemAction, visibility } from './mining-output';

const tracks = ['201', '202'].map((id, i) => ({
  id, name: ['第一段标记', '第二段标记'][i], artists: [{ id: 'a1', name: '测试' }],
  album: { id: 'b1', name: '合成音频' }, durationMs: 10000,
}));
test.use({ serviceWorkers: 'block' });
const fixture = process.env.PLAYWRIGHT_MINING_FIXTURE === '1';
const asset = /\/mining\/[01]-[0-9a-f]{64}\.wav$/;

function probeWav(webAudio: boolean) {
  const rate = webAudio ? 48000 : 8000;
  const samples = Buffer.alloc(44 + rate * 2 * 10);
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
  for (let i = 0; i < rate * 10; i++) {
    const angle = 2 * Math.PI * i / rate;
    const probe = webAudio ? 7000 * Math.sin(7200 * angle) + 2200 * Math.sin(1900 * angle) : 0;
    samples.writeInt16LE(Math.round(5000 * Math.sin(440 * angle) + probe), 44 + i * 2);
  }
  return samples;
}

async function prepare(page: Page, settings: Record<string, unknown>, options: { reportedLevel?: string | null; levelInferred?: boolean; trackId?: string; webAudio?: boolean } = {}) {
  const { reportedLevel = 'hires', levelInferred = false, trackId, webAudio = false } = options;
  const catalog = trackId ? [{ ...tracks[0], id: trackId }] : tracks;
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
  const samples = probeWav(webAudio);
  let ordinaryUrl = '/ordinary-synthetic.wav';
  const sampleRange = (range?: string) => {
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
      if (req.url !== '/ordinary-synthetic.wav') { res.writeHead(404).end(); return; }
      const { status, headers, body } = sampleRange(req.headers.range);
      res.writeHead(status, headers).end(body);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    ordinaryUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + ordinaryUrl;
    page.once('close', () => { server.close(); server.closeAllConnections(); });
  } else {
    await page.route('**/ordinary-synthetic.wav', route => route.fulfill(sampleRange(route.request().headers().range)));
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
    if (p.endsWith('/play-url')) return ok({ trackId: id, url: ordinaryUrl, preview: false, ttlSeconds: 600, access: 'free', ...(reportedLevel ? { level: reportedLevel, levelInferred } : {}) });
    if (p.endsWith('/lyric')) return ok({ trackId: id, lines: [{ timeMs: 0, text: '起点' }, { timeMs: 5000, text: '中点' }] });
    if (p.endsWith('/insight')) return ok({ trackId: id, creators: [], alternatives: [] });
    if (p.includes('/scene/')) return ok({ tags: [], resources: [] });
    if (p.endsWith('/' + id)) return ok(catalog.find(track => track.id === id));
    return route.fulfill({ status: 404, json: { code: 404, message: '未匹配的测试接口', traceId: 'e2e' } });
  });
  return { ...log, ordinaryUrl };
}

async function play(page: Page) {
  await page.goto('/#/playlist/p1');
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

test('retired preference resolves to ordinary Hi-Res and the Mining option remains accessible', async ({ page, isMobile }) => {
  const log = await prepare(page, { quality: 'jymaster' });
  await play(page);
  await controls(page, isMobile);
  await quality(page, isMobile).click();
  await expect(panel(page).getByRole('radio', { name: /^Hi-Res/ })).toHaveAttribute('aria-checked', 'true');
  await expect(panel(page).getByRole('radio', { name: /Mining 声场/ })).toBeVisible();
  for (const gone of ['杜比全景声', '沉浸环绕声', '高清环绕声', '超清母带']) await expect(panel(page).getByText(gone)).toHaveCount(0);
  expect(log.original).toHaveLength(1);
  expect(log.resolver).toHaveLength(0);
  await expect(panel(page).getByRole('switch', { name: '智能均衡' })).toHaveAttribute('aria-checked', 'false');
});

for (const inferred of [false, true]) {
  test(`ordinary playback labels ${inferred ? 'inferred' : 'missing'} source level as unconfirmed`, async ({ page, isMobile }) => {
    await prepare(page, {}, { reportedLevel: inferred ? 'hires' : null, levelInferred: inferred });
    await play(page);
    await controls(page, isMobile);
    await expect(quality(page, isMobile)).toHaveAttribute('aria-label', /源档未确认/);
  });
}

test('unavailable cloud Mining keeps ordinary playback audible', async ({ page, isMobile }) => {
  test.skip(process.env.NEXT_PUBLIC_MINING_LIVE_DSP === '1', 'Catalog-specific playback policy');
  // Track 203 has no Mining grant even in the opt-in catalog.
  const log = await prepare(page, { sound: 'mining' }, { trackId: '203' });
  await play(page);
  await controls(page, isMobile);
  await quality(page, isMobile).click();
  const mining = panel(page).getByRole('radio', { name: /Mining 声场/ });
  await expect(mining).toHaveAttribute('aria-checked', 'true');
  await expect(panel(page).locator('.q-sound')).toContainText(/不可用|未准备/);
  await expectPlaying(page, /ordinary-synthetic.wav$/);
  expect(log.original).toHaveLength(1);
  await panel(page).getByRole('radio', { name: /^Hi-Res/ }).click();
  await expect.poll(() => log.original.length).toBe(1);
  expect(log.localDSP).toEqual([]);
});

test('ordinary EQ changes the measured frequency balance and remains audible if Mining is unavailable', async ({ page, isMobile }, info) => {
  const log = await prepare(page, {}, { trackId: '203', webAudio: true });
  await play(page);
  await expectPlaying(page, /ordinary-synthetic.wav$/);
  await controls(page, isMobile);
  await quality(page, isMobile).click();
  const eq = panel(page).getByRole('switch', { name: '智能均衡' });
  await eq.click();
  await expect(panel(page).locator('.q-sound')).toContainText(/本机/);
  // A uniform master/volume change cancels in this two-band ratio.
  await expect.poll(async () => (await graphEvidence(page)).eqDb ?? 0).toBeLessThan(-0.45);
  const measured = await graphEvidence(page);
  expect(measured.activeBound).toBe(true);
  expect(measured.processors).toContain('chorus-eq-compare');
  await eq.click();
  await expect(eq).toHaveAttribute('aria-checked', 'false');
  await expect.poll(async () => {
    const graph = await graphEvidence(page);
    return !graph.activeBound || (graph.eqDb != null && Math.abs(graph.eqDb) < 0.2);
  }).toBe(true);
  const bypassed = await graphEvidence(page);
  await eq.click();
  await expect.poll(async () => (await graphEvidence(page)).eqDb ?? 0).toBeLessThan(-0.45);
  await panel(page).getByRole('radio', { name: /Mining 声场/ }).click();
  const live = process.env.NEXT_PUBLIC_MINING_LIVE_DSP === '1';
  await expect(panel(page).locator('.q-sound')).toContainText(live ? /Mining 声场和智能均衡已启用/ : /不可用/);
  await expectPlaying(page, /ordinary-synthetic.wav$/);
  await expect(quality(page, isMobile)).toHaveAttribute('aria-label', live ? /Mining/ : /Hi-Res/);
  expect((await graphEvidence(page)).activeBound).toBe(true);
  expect(log.original).toHaveLength(1);
  await info.attach('ordinary-eq-response', { contentType: 'application/json', body: JSON.stringify({ measured, bypassed }) });
});

for (const allow of [true, false]) {
  test(`live Mining follows a redirect and ${allow ? 'uses the processed decoder' : 'restores native playback when CORS is denied'}`, async ({ page, isMobile }) => {
    test.skip(process.env.NEXT_PUBLIC_MINING_LIVE_DSP !== '1');
    await prepare(page, { sound: 'mining', eq: false }, { webAudio: true });
    const data = probeWav(true);
    const server = createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { 'Access-Control-Allow-Origin': '*', Location: `http://localhost:${(server.address() as AddressInfo).port}/song.wav` });
        return res.end();
      }
      const start = Number(req.headers.range?.match(/^bytes=(\d+)-/)?.[1] ?? 0);
      res.writeHead(req.headers.range ? 206 : 200, { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes',
        ...(allow ? { 'Access-Control-Allow-Origin': '*' } : {}),
        ...(req.headers.range ? { 'Content-Range': `bytes ${start}-${data.length-1}/${data.length}` } : {}) });
      res.end(data.subarray(start));
    });
    await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/redirect`;
      await page.route('**/play-url?**', route => route.fulfill({ json: { code: 0, data: {
        url, trackId: '201', preview: false, access: 'free', level: 'exhigh', ttlSeconds: 600,
      } } }));
      await play(page);
      await controls(page, isMobile);
      await quality(page, isMobile).click();
      await expect(panel(page).locator('.q-sound')).toContainText(allow ? 'Mining 声场已启用' : '保留当前普通音质');
      await expect.poll(async () => (await mediaState(page))?.time ?? 0).toBeGreaterThan(0.5);
      expect((await graphEvidence(page)).activeBound).toBe(allow);
      if (!allow) expect(await quality(page, isMobile).getAttribute('aria-label')).toContain('极高');
    } finally {
      server.closeAllConnections();
      await new Promise<void>(ok => server.close(() => ok()));
    }
  });
}

test('a pending full recording preserves the ordinary lyric and cursor on handover', async ({ page }) => {
  test.skip(process.env.PLAYWRIGHT_MINING_FULL_TRACK !== '1');
  await prepare(page, { sound: 'mining' }, { trackId: '201' });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/201/mining?eq=0', async route => { await gate; await route.fallback(); });
  try {
    await play(page);
    await expectPlaying(page, /ordinary-synthetic.wav$/);
    await page.getByRole('button', { name: '打开正在播放' }).first().click();
    const lyric = page.locator('.nowplaying .lyric-line.active');
    await expect(lyric).toContainText('起点');
    await slider(page).press('ArrowRight');
    await expect(lyric).toContainText('中点');
    const position = (await mediaState(page))!.time;
    release();
    await expectPlaying(page, /\/201\/mining\/0-/);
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
  await expectPlaying(page, /\/201\/mining\/0-/);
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
      if (!started && request.url().endsWith('/201/mining?eq=0')) started = performance.now();
    });
    page.on('response', response => {
      if (started && response.url().endsWith('/201/mining?eq=0')) {
        descriptorTimes.push({ status: response.status(), elapsedMs: Math.round(performance.now() - started) });
      }
    });
    await panel(page).getByRole('radio', { name: /Mining 声场/ }).click();
    await expectPlaying(page, /\/201\/mining\/0-/);
    await expect(panel(page).locator('.q-sound')).toContainText(/云端/);
    const first = await mediaState(page);
    await panel(page).getByRole('switch', { name: '智能均衡' }).click();
    await expectPlaying(page, /\/201\/mining\/1-/);
    expect((await mediaState(page))!.url).not.toBe(first!.url);
    expect(log.original).toHaveLength(1);
    expect([...new Set(log.resolver)]).toEqual(['/api/music/track/201/mining?eq=0', '/api/music/track/201/mining?eq=1']);
    expect(log.localDSP).toEqual([]);
    await info.attach('first-selection-descriptors', { contentType: 'application/json', body: JSON.stringify(descriptorTimes) });
  });

  test('cold Mining keeps the ordinary decoder audible and obeys pause and zero seek during preparation', async ({ page, isMobile }, info) => {
    const id = isMobile ? '205' : '204';
    const log = await prepare(page, {}, { trackId: id, webAudio: true });
    const resolver = `**/api/music/track/${id}/mining?eq=0`;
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
      await expect(quality(page, isMobile)).toHaveAttribute('aria-label', /Hi-Res/);
      const before = (await mediaState(page))!;
      expect(before.url).toMatch(/ordinary-synthetic.wav$/);
      const ordinaryOutput = await captureOutput(page, 0.35);
      expect(ordinaryOutput.markers.length).toBeGreaterThanOrEqual(3);
      expect(ordinaryOutput.markers.every(m => m.rms > 0.01 && m.hz > 1000)).toBe(true);
      expect((await mediaState(page))!.time).toBeGreaterThan(before.time + 0.2);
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
    await expectPlaying(page, new RegExp(`/${id}/mining/0-`));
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

  test('cancelling an in-flight quality switch leaves the existing ordinary EQ audible', async ({ page, isMobile }) => {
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
    await expect.poll(async () => (await graphEvidence(page)).eqDb ?? 0).toBeLessThan(-0.45);
    const requested = page.waitForRequest(resolver);
    await panel(page).getByRole('radio', { name: /Mining 声场/ }).click();
    try {
      await requested;
      await expect(panel(page).locator('.q-sound')).toContainText(/保留.*智能均衡/);
      await panel(page).getByRole('radio', { name: /^Hi-Res/ }).click();
    } finally {
      release();
    }
    await expect(panel(page).locator('.q-sound')).toContainText(/智能均衡.*本机/);
    const cursor = (await mediaState(page))!.time;
    await expect.poll(async () => (await mediaState(page))!.time).toBeGreaterThan(cursor + 0.3);
    await expectPlaying(page, /ordinary-synthetic.wav$/);
    expect((await graphEvidence(page)).activeBound).toBe(true);
    expect(log.original).toHaveLength(1);
    expect(log.resolver).toHaveLength(1);
  });

  test('decoded time markers survive pause, zero seek, visibility changes, and background next', async ({ page, isMobile }, info) => {
    const log = await prepare(page, { sound: 'mining', eq: false });
    await play(page);
    await expectPlaying(page, /\/201\/mining\/0-/);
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
    await expectPlaying(page, /\/201\/mining\/0-/);
    const firstOutput = await captureOutput(page, 3.3);
    assertTimingAndMarkers(firstOutput, 320);
    await visibility(page, false);
    expect((await mediaState(page))!.url).toBe(first.url);
    await visibility(page, true);
    expect(log.resolver.length).toBe(readyRequestCount);
    await systemAction(page, 'nexttrack');
    await expectPlaying(page, /\/202\/mining\/0-/);
    const secondOutput = await captureOutput(page, 2.3);
    assertTimingAndMarkers(secondOutput, 1520);
    await visibility(page, false);
    await transport(page).click();
    await expect.poll(async () => (await mediaState(page))?.paused).toBe(true);
    expect([...new Set(log.resolver)]).toEqual(['/api/music/track/201/mining?eq=0', '/api/music/track/202/mining?eq=0']);
    expect(log.original).toEqual([]);
    expect(log.localDSP).toEqual([]);
    await info.attach('decoded-output', { contentType: 'application/json', body: JSON.stringify({ firstPlayingMs: first.firstPlayingMs, firstOutput, secondOutput }) });
  });

  test('a seek lands on the matching lyric and decoded tone, then the native end advances the queue', async ({ page }, info) => {
    const log = await prepare(page, { sound: 'mining', eq: false });
    await play(page);
    await expectPlaying(page, /\/201\/mining\/0-/);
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
    await expectPlaying(page, /\/202\/mining\/0-/);
    await expect(line).toContainText('起点');
    expect((await mediaState(page))!.time).toBeLessThan(1.5);
    expect([...new Set(log.resolver)]).toEqual(['/api/music/track/201/mining?eq=0', '/api/music/track/202/mining?eq=0']);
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
  const endpoint = '/api/music/track/206/mining?eq=0';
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
      const ticks = observed.filter(e => e.type === 'advancing' && e.url?.includes('/206/mining/0-') && !e.muted && e.volume! > 0);
      return ticks.length > 1 && ticks[ticks.length - 1].time! - ticks[0].time! > 0.45;
    }, { timeout: 35000 }).toBe(true);
  } finally {
    await info.attach('webkit-cold-tap', { contentType: 'application/json', body: JSON.stringify({ responses, observed }) });
  }
  expect(responses[0]).toBe(202);
  expect(responses.at(-1)).toBe(200);
  expect(observed.filter(e => e.type === 'tap')).toHaveLength(1);
  const tap = observed.find(e => e.type === 'tap')!;
  const delivered = observed.find(e => e.type === 'promise' && e.result === 'fulfilled' && e.url?.includes('/206/mining/0-'));
  expect(delivered).toBeDefined();
  expect(delivered!.at - tap.at).toBeGreaterThan(6000);
  expect(delivered!.activation).toBe(false);
  const invocation = observed.find(e => e.type === 'play' && e.url === delivered!.url);
  expect(invocation?.activation).toBe(false);
  expect(observed.some(e => e.type === 'advancing' && e.url?.includes('ordinary-synthetic.wav') && !e.muted && e.volume! > 0)).toBe(true);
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
