import { expect, test, type Page } from '@playwright/test';
import { captureOutput, installProbe, mediaState, systemAction, visibility } from './mining-output';

const tracks = ['201', '202'].map((id, i) => ({
  id, name: ['第一段标记', '第二段标记'][i], artists: [{ id: 'a1', name: '测试' }],
  album: { id: 'b1', name: '合成音频' }, durationMs: 10000,
}));
test.use({ serviceWorkers: 'block' });
const fixture = process.env.PLAYWRIGHT_MINING_FIXTURE === '1';
const asset = /\/mining\/[01]-[0-9a-f]{64}\.wav$/;

async function prepare(page: Page, settings: Record<string, unknown>, options: { reportedLevel?: string | null; levelInferred?: boolean; missingTrack?: boolean } = {}) {
  const { reportedLevel = 'hires', levelInferred = false, missingTrack = false } = options;
  const catalog = missingTrack ? [{ ...tracks[0], id: '203' }] : tracks;
  const playlist = { id: 'p1', name: '声场', tracks: catalog };
  const log = { resolver: [] as string[], original: [] as string[], localDSP: [] as string[] };
  await page.context().route('**/*', route => {
    const url = new URL(route.request().url());
    return url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)
      ? route.continue() : route.abort('blockedbyclient');
  });
  await installProbe(page);
  await page.addInitScript(s => localStorage.setItem('cph.settings.v2', JSON.stringify({ quality: 'hires', npMode: 'classic', ...s })), settings);
  page.on('request', request => {
    const { pathname, search } = new URL(request.url());
    if (pathname.endsWith('/mining')) log.resolver.push(pathname + search);
    if (pathname.endsWith('/play-url')) log.original.push(pathname);
    if (/\/audio\/mining-(dsp|kernels)/.test(pathname)) log.localDSP.push(pathname);
  });

  // All ordinary catalog/provider traffic is stubbed. Mining descriptors and
  // immutable assets are actually served by the application's Next routes.
  const samples = Buffer.alloc(44 + 8000 * 2 * 10);
  samples.write('RIFF');
  samples.writeUInt32LE(samples.length - 8, 4);
  samples.write('WAVEfmt ', 8);
  samples.writeUInt32LE(16, 16);
  samples.writeUInt16LE(1, 20);
  samples.writeUInt16LE(1, 22);
  samples.writeUInt32LE(8000, 24);
  samples.writeUInt32LE(16000, 28);
  samples.writeUInt16LE(2, 32);
  samples.writeUInt16LE(16, 34);
  samples.write('data', 36);
  samples.writeUInt32LE(samples.length - 44, 40);
  await page.route('**/ordinary-synthetic.wav', route => route.fulfill({ contentType: 'audio/wav', body: samples }));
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
    if (p.endsWith('/play-url')) return ok({ trackId: id, url: '/ordinary-synthetic.wav', preview: false, ttlSeconds: 600, access: 'free', ...(reportedLevel ? { level: reportedLevel, levelInferred } : {}) });
    if (p.endsWith('/lyric')) return ok({ trackId: id, lines: [{ timeMs: 0, text: '起点' }, { timeMs: 5000, text: '中点' }] });
    if (p.endsWith('/insight')) return ok({ trackId: id, creators: [], alternatives: [] });
    if (p.includes('/scene/')) return ok({ tags: [], resources: [] });
    if (p.endsWith('/' + id)) return ok(catalog.find(track => track.id === id));
    return route.fulfill({ status: 404, json: { code: 404, message: '未匹配的测试接口', traceId: 'e2e' } });
  });
  return log;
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

test('unavailable Mining stays selected and silent until an explicit ordinary quality choice', async ({ page, isMobile }) => {
  // Track 203 has no Mining grant even in the opt-in catalog.
  const log = await prepare(page, { sound: 'mining' }, { missingTrack: true });
  await play(page);
  await controls(page, isMobile);
  await quality(page, isMobile).click();
  const mining = panel(page).getByRole('radio', { name: /Mining 声场/ });
  await expect(mining).toHaveAttribute('aria-checked', 'true');
  await expect(panel(page).locator('.q-sound')).toContainText(/不可用|未准备/);
  expect((await mediaState(page))?.paused ?? true).toBe(true);
  expect(log.original).toHaveLength(0);
  await panel(page).getByRole('radio', { name: /^Hi-Res/ }).click();
  await expect.poll(() => log.original.length).toBe(1);
  expect(log.localDSP).toEqual([]);
});

test.describe('rendered catalog', () => {
  test.skip(!fixture, 'Run node tests/e2e/with-mining-assets.mjs to build and serve the isolated synthetic catalog');
  test.setTimeout(60000);

  test('quality menu selects the prepared EQ variant with no Web Audio or original fallback', async ({ page, isMobile }) => {
    const log = await prepare(page, {});
    await play(page);
    await expectPlaying(page, /ordinary-synthetic.wav$/);
    await controls(page, isMobile);
    await quality(page, isMobile).click();
    await panel(page).getByRole('radio', { name: /Mining 声场/ }).click();
    await expectPlaying(page, /\/201\/mining\/0-/);
    await expect(panel(page).locator('.q-sound')).toContainText(/云端/);
    const first = await mediaState(page);
    await panel(page).getByRole('switch', { name: '智能均衡' }).click();
    await expectPlaying(page, /\/201\/mining\/1-/);
    expect((await mediaState(page))!.url).not.toBe(first!.url);
    expect(log.original).toHaveLength(1);
    expect(log.resolver).toEqual(['/api/music/track/201/mining?eq=0', '/api/music/track/201/mining?eq=1']);
    expect(log.localDSP).toEqual([]);
  });

  test('decoded time markers survive pause, zero seek, visibility changes, and background next', async ({ page, isMobile }, info) => {
    const log = await prepare(page, { sound: 'mining', eq: false });
    await play(page);
    await expectPlaying(page, /\/201\/mining\/0-/);
    await controls(page, isMobile);
    const first = (await mediaState(page))!;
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
    await systemAction(page, 'nexttrack');
    await expectPlaying(page, /\/202\/mining\/0-/);
    const secondOutput = await captureOutput(page, 2.3);
    assertTimingAndMarkers(secondOutput, 1520);
    await visibility(page, false);
    await transport(page).click();
    await expect.poll(async () => (await mediaState(page))?.paused).toBe(true);
    expect(log.resolver).toEqual(['/api/music/track/201/mining?eq=0', '/api/music/track/202/mining?eq=0']);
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
    expect(log.resolver).toEqual(['/api/music/track/201/mining?eq=0', '/api/music/track/202/mining?eq=0']);
    expect(log.original).toEqual([]);
    await info.attach('decoded-seek', { contentType: 'application/json', body: JSON.stringify(middle) });
  });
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
