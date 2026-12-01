// 本机声场：Hi-Res / Mining 两个入口 + 独立智能均衡（player/sound/*，docs/mining-spatial/README.md）
// DSP 数值本身由 docs/mining-spatial/port-check.mjs 对照冻结源码验；这里验真浏览器里的接线、回退和界面。
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type Page } from '@playwright/test';

const cover = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="#2a2a2a"/><rect y="120" width="200" height="80" fill="#c99e52"/></svg>');
const tracks = [201, 202].map((id, i) => ({ id: String(id), name: ['声场测试', '第二首'][i], artists: [{ id: 'a1', name: '测试艺人' }], album: { id: 'b1', name: '测试专辑', coverUrl: cover }, durationMs: 20000, coverUrl: cover }));
const playlist = { id: 'p1', name: '声场', coverUrl: cover, description: '', tracks };
const CDN = 'https://cdn.audio.test';

/** 20 秒立体声：左右不对称，有低频有人声频段 */
function wav(seconds = 20) {
  const rate = 22050, n = rate * seconds;
  const out = Buffer.alloc(44 + n * 4);
  out.write('RIFF'); out.writeUInt32LE(36 + n * 4, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(2, 22);
  out.writeUInt32LE(rate, 24); out.writeUInt32LE(rate * 4, 28); out.writeUInt16LE(4, 32);
  out.writeUInt16LE(16, 34); out.write('data', 36); out.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const mid = 0.3 * Math.sin(2 * Math.PI * 70 * t) * Math.exp(-((t % 0.5) * 8)) + 0.12 * Math.sin(2 * Math.PI * 1860 * t);
    const side = 0.08 * Math.sin(2 * Math.PI * 520 * t);
    out.writeInt16LE(Math.round((mid + side) * 30000), 44 + i * 4);
    out.writeInt16LE(Math.round((mid - side) * 30000), 46 + i * 4);
  }
  return out;
}

/**
 * 不给 CORS 的 CDN 要用真服务器模拟：Playwright 的 route.fulfill 会自动补上跨域头。
 * 页面在 127.0.0.1，这里用 localhost，算跨源。
 */
let bare: Server;
let bareOrigin = '';
test.beforeAll(async () => {
  const normal = wav();
  const long = wav(75);
  bare = createServer((req, res) => {
    const race = req.url?.startsWith('/race/');
    const body = race ? long : normal;
    const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Number(range[2]) : body.length - 1;
    res.writeHead(range ? 206 : 200, { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
      ...(race ? { 'Access-Control-Allow-Origin': '*' } : {}),
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${body.length}` } : {}) });
    res.end(body.subarray(start, end + 1));
  });
  await new Promise<void>((ok) => bare.listen(0, '127.0.0.1', ok));
  bareOrigin = `http://localhost:${(bare.address() as AddressInfo).port}`;
});
test.afterAll(() => new Promise<void>((ok) => bare.close(() => ok())));

async function backend(page: Page, { cors = true, level = 'hires' as string | null, levelInferred = false, realMedia = false } = {}) {
  const body = wav();
  const origin = realMedia ? bareOrigin + '/race' : cors ? CDN : bareOrigin;
  await page.route(`${CDN}/**`, (route) => {
    const range = route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/);
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Number(range[2]) : body.length - 1;
    return route.fulfill({ status: range ? 206 : 200, contentType: 'audio/wav',
      headers: { 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*', ...(range ? { 'Content-Range': `bytes ${start}-${end}/${body.length}` } : {}) },
      body: body.subarray(start, end + 1) });
  });
  const requested: string[] = [];
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, data, message: 'ok', traceId: 'e2e' } });
    if (p.endsWith('/auth/refresh')) return route.fulfill({ status: 401, json: { code: 5203, message: '会话已过期', traceId: 'e2e', retryable: false } });
    if (p.endsWith('/discover/home')) return ok({ blocks: [], searchAssist: { defaultKeyword: '夜', hotKeywords: [], suggestions: [] } });
    if (p.endsWith('/search-assist')) return ok({ defaultKeyword: '夜', hotKeywords: [], suggestions: [] });
    if (p.includes('/playlist/')) return ok(playlist);
    if (p.endsWith('/quality-options')) return ok({ trackId: p.split('/')[4], availableLevels: ['standard', 'exhigh', 'lossless', 'hires'], fallbackMap: {} });
    if (p.endsWith('/play-url')) {
      requested.push(url.searchParams.get('level') ?? '');
      return ok({ trackId: p.split('/')[4], url: `${origin}/${p.split('/')[4]}.wav`, preview: false, ttlSeconds: 600, access: 'free', ...(level ? { level } : {}), ...(levelInferred ? { levelInferred: true } : {}) });
    }
    if (p.endsWith('/lyric')) return ok({ trackId: p.split('/')[4], lines: [] });
    if (p.endsWith('/beats')) return route.fulfill({ status: 404, contentType: 'text/html', body: '<!doctype html><h1>404</h1>' });
    if (p.endsWith('/insight')) return ok({ trackId: p.split('/')[4], creators: [], alternatives: [] });
    if (p.includes('/track/')) return ok(tracks[0]);
    if (p.includes('/scene/')) return ok({ tags: [], resources: [] });
    return route.fulfill({ status: 404, json: { code: 404, message: '未匹配的测试接口', traceId: 'e2e' } });
  });
  return requested;
}

async function prefs(page: Page, settings: Record<string, unknown>) {
  await page.addInitScript((s) => localStorage.setItem('cph.settings.v2', JSON.stringify({ npMode: 'classic', ...s })), settings);
}

async function play(page: Page) {
  await page.goto('/#/playlist/p1');
  await page.getByRole('button', { name: '放上唱机' }).first().click();
}

async function openPanel(page: Page) {
  await page.locator('footer.player .q-chip').first().click();
  const panel = page.getByRole('dialog', { name: '音质' });
  await expect(panel).toBeVisible();
  return panel;
}

test.beforeEach(({ isMobile }, info) => {
  test.skip(isMobile && !info.tags.includes('@background-playback'), '此用例使用桌面播放台的音质标签');
});

test('Hi-Res and Mining are the two top entries, the old surround and master tiers are gone, and a retired preference comes back as Hi-Res', async ({ page }) => {
  await prefs(page, { quality: 'jymaster' });
  const requested = await backend(page);
  await play(page);
  const panel = await openPanel(page);
  await expect(panel.getByRole('radio', { name: /^Hi-Res/ })).toHaveAttribute('aria-checked', 'true');
  await expect(panel.getByRole('radio', { name: /Mining 声场/ })).toBeVisible();
  for (const gone of ['杜比全景声', '沉浸环绕声', '高清环绕声', '超清母带']) await expect(panel.getByText(gone)).toHaveCount(0);
  expect(requested).toEqual(['hires']);
  await expect(panel.getByRole('switch', { name: '智能均衡' })).toHaveAttribute('aria-checked', 'false');
  await expect(panel.locator('.q-sound')).toContainText('原声');
});

test('smart EQ runs through Web Audio when the CDN allows CORS, and toggling it never refetches the source', async ({ page }) => {
  await prefs(page, { quality: 'hires' });
  const requested = await backend(page);
  await play(page);
  const panel = await openPanel(page);
  await panel.getByRole('switch', { name: '智能均衡' }).click();
  await expect(panel.locator('.q-sound')).toContainText('智能均衡：正在这台设备上处理', { timeout: 10000 });
  await expect(page.locator('.q-chip-dsp')).toHaveText('均衡');
  await panel.getByRole('switch', { name: '智能均衡' }).click();
  await expect(panel.locator('.q-sound')).toContainText('原声');
  expect(requested).toEqual(['hires']);
});

test('the shipped kernel drives live Mining output across EQ changes and tracks', async ({ page }) => {
  await prefs(page, { quality: 'hires', sound: 'mining', eq: true });
  const requested = await backend(page);
  await page.addInitScript(() => {
    const connect = AudioNode.prototype.connect;
    // Tap the existing final output. Keep the real destination connected throughout.
    AudioNode.prototype.connect = function (...args: unknown[]) {
      if (args[0] === this.context.destination) {
        const analyser = this.context.createAnalyser();
        Reflect.apply(connect, this, [analyser]);
        Reflect.set(window, 'miningOutput', analyser);
      }
      return Reflect.apply(connect, this, args);
    };
  });
  const kernelResponse = page.waitForResponse(res => new URL(res.url()).pathname === '/audio/mining-kernels.json');
  await play(page);
  expect((await kernelResponse).ok()).toBe(true);
  const panel = await openPanel(page);
  const status = panel.locator('.q-sound');
  const eq = panel.getByRole('switch', { name: '智能均衡' });
  const checkOutput = async () => {
    await expect.poll(() => page.evaluate(() => {
      const analyser = Reflect.get(window, 'miningOutput') as AnalyserNode | undefined;
      if (!analyser) return 0;
      const samples = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(samples);
      return Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);
    })).toBeGreaterThan(0.01);
  };

  await expect(status).toContainText('Mining 声场 + 智能均衡');
  await checkOutput();
  await eq.click();
  await expect(status).toContainText('Mining 声场：正在这台设备上处理');
  await checkOutput();
  await eq.click();
  await expect(status).toContainText('Mining 声场 + 智能均衡');
  expect(requested).toEqual(['hires']);

  const nextAudio = page.waitForResponse(res => new URL(res.url()).pathname === '/202.wav');
  await panel.press('Escape');
  await page.locator('footer.player').getByRole('button', { name: '下一首' }).click();
  expect((await nextAudio).ok()).toBe(true);
  await expect(page.locator('footer.player')).toContainText('第二首');
  await expect((await openPanel(page)).locator('.q-sound')).toContainText('Mining 声场 + 智能均衡');
  await checkOutput();
  expect(requested).toEqual(['hires', 'hires']);
});

test('Mining without its kernel says so plainly and keeps playing the Hi-Res source', async ({ page }) => {
  await page.route('**/audio/mining-kernels.json', route => route.fulfill({ status: 404 }));
  await prefs(page, { quality: 'hires', sound: 'mining', eq: false });
  const requested = await backend(page);
  await play(page);
  const panel = await openPanel(page);
  await expect(panel.getByRole('radio', { name: /Mining 声场/ })).toHaveAttribute('aria-checked', 'true');
  await expect(panel.getByRole('radio', { name: /Mining 声场/ })).toContainText('这台设备暂不可用');
  await expect(panel.locator('.q-sound')).toContainText('Mining 声场暂不可用', { timeout: 10000 });
  expect(requested).toEqual(['hires']);
});

test('a CDN without CORS falls back to the passthrough player and keeps playing', async ({ page }) => {
  await prefs(page, { quality: 'hires', sound: 'mining', eq: true });
  const requested = await backend(page, { cors: false });
  await page.addInitScript(() => {
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      Reflect.set(window, 'lastPlayedMedia', this);
      return play.call(this);
    };
  });
  await play(page);
  const panel = await openPanel(page);
  await expect(panel.locator('.q-sound')).toContainText('这首的音源不允许本机处理，按原声播放', { timeout: 10000 });
  await expect(page.locator('.q-chip-dsp')).toHaveCount(0);
  await expect(page.locator('footer.player').getByRole('button', { name: '暂停' })).toBeVisible();
  await expect.poll(() => page.evaluate((expectedSrc) => {
    const media = Reflect.get(window, 'lastPlayedMedia') as HTMLMediaElement | undefined;
    return media?.currentSrc === expectedSrc && media.crossOrigin === null && !media.paused
      ? media.currentTime
      : 0;
  }, bareOrigin + '/201.wav')).toBeGreaterThan(0.25);
  expect(requested).toEqual(['hires']);
});

test('a playback response without a level is shown as unconfirmed, not as the requested tier', async ({ page }) => {
  await prefs(page, { quality: 'hires' });
  await backend(page, { level: null });
  await play(page);
  await expect(page.locator('footer.player .q-chip')).toHaveAttribute('aria-label', /源档未确认/, { timeout: 10000 });
});

test('a populated but inferred source level is shown as unconfirmed', async ({ page }) => {
  await prefs(page, { quality: 'hires' });
  await backend(page, { level: 'hires', levelInferred: true });
  await play(page);
  await expect(page.locator('footer.player .q-chip')).toHaveAttribute('aria-label', /源档未确认/, { timeout: 10000 });
});


async function observeProcessing(page: Page) {
  await page.addInitScript(() => {
    const bind = AudioContext.prototype.createMediaElementSource;
    AudioContext.prototype.createMediaElementSource = function (media) {
      Reflect.set(window, 'raceWet', media);
      Reflect.set(window, 'raceContext', this);
      return bind.call(this, media);
    };
    const playMedia = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      Reflect.set(window, 'raceLastPlayed', this);
      return playMedia.call(this);
    };
  });
}

const transport = (page: Page) => page.locator('footer.player .play-btn');
const seekBar = (page: Page) => page.locator('footer.player').getByRole('slider', { name: '播放进度' });
const wetMedia = (page: Page) => page.evaluate(() => {
  const media = Reflect.get(window, 'raceWet') as HTMLMediaElement | undefined;
  return media?.readyState ? { paused: media.paused, position: media.currentTime } : null;
});

test('background playback handover retains the user pause and zero seek', { tag: '@background-playback' }, async ({ page, isMobile }) => {
  await prefs(page, { quality: 'hires', sound: 'original' });
  const requested = await backend(page, { realMedia: true });
  await observeProcessing(page);
  let releaseGraph!: () => void;
  const graph = new Promise<void>((resolve) => { releaseGraph = resolve; });
  await page.route('**/audio/mining-kernels.json', async route => {
    await graph;
    await route.continue();
  });

  await play(page);
  await expect(transport(page)).toHaveAccessibleName('暂停');
  if (isMobile) await page.getByRole('button', { name: '打开正在播放' }).click();
  const slider = seekBar(page);
  await expect(slider).toHaveAttribute('aria-valuemax', '75000');
  const bounds = (await slider.boundingBox())!;
  await slider.click({ position: { x: Math.round(bounds.width * 40 / 75), y: bounds.height / 2 } });
  await expect.poll(async () => Number(await slider.getAttribute('aria-valuenow'))).toBeGreaterThan(35000);

  const graphRequest = page.waitForRequest('**/audio/mining-kernels.json');
  const quality = isMobile ? page.locator('.np-quality .q-chip') : page.locator('footer.player .q-chip');
  await quality.first().click();
  const panel = page.getByRole('dialog', { name: '音质' });
  await panel.getByRole('radio', { name: /Mining 声场/ }).click();
  await graphRequest;
  await quality.first().click();
  await expect(panel).toBeHidden();
  await transport(page).click();
  await expect(transport(page)).toHaveAccessibleName('播放');
  await expect.poll(() => page.evaluate(() => {
    const media = Reflect.get(window, 'raceLastPlayed') as HTMLMediaElement;
    return media.paused;
  })).toBe(true);
  await slider.click({ position: { x: 0, y: bounds.height / 2 } });
  await expect(slider).toHaveAttribute('aria-valuenow', '0');
  releaseGraph();

  await expect.poll(() => page.evaluate(() => {
    const media = Reflect.get(window, 'raceWet') as HTMLMediaElement | undefined;
    return media?.getAttribute('src') ? { paused: media.paused, position: media.currentTime } : null;
  })).toEqual({ paused: true, position: 0 });
  await expect(transport(page)).toHaveAccessibleName('播放');
  await transport(page).click();
  await expect.poll(async () => (await wetMedia(page))?.paused).toBe(false);
  expect(requested).toEqual(['hires']);
});

test('background playback pause cancels a suspended AudioContext retry', { tag: '@background-playback' }, async ({ page }) => {
  await prefs(page, { quality: 'hires', sound: 'mining' });
  const requested = await backend(page, { realMedia: true });
  await observeProcessing(page);
  await play(page);
  await expect.poll(async () => (await wetMedia(page))?.paused).toBe(false);
  await transport(page).click();
  await expect.poll(async () => (await wetMedia(page))?.paused).toBe(true);

  await page.evaluate(async () => {
    const context = Reflect.get(window, 'raceContext') as AudioContext;
    await context.suspend();
    const fail: Array<() => void> = [];
    Reflect.set(window, 'raceResumeFailures', fail);
    context.resume = () => new Promise<void>((_, reject) => {
      fail.push(() => reject(new DOMException('Test suspension', 'NotAllowedError')));
    });
  });
  // DOM clicks exercise the player button without gesture pre-warming the context.
  await transport(page).dispatchEvent('click');
  await transport(page).dispatchEvent('click');
  const resumes = await page.evaluate(async () => {
    const fail = Reflect.get(window, 'raceResumeFailures') as Array<() => void>;
    for (const reject of fail) reject();
    await new Promise(requestAnimationFrame);
    return fail.length;
  });
  expect(resumes).toBe(1);
  expect(await page.evaluate(() => Reflect.get(window, 'raceLastPlayed') === Reflect.get(window, 'raceWet'))).toBe(true);
  await expect(transport(page)).toHaveAccessibleName('播放');
  expect(requested).toEqual(['hires']);
});
