// 系统返回：安卓返回键（window.__qwqBack，见 lib/systemBack.ts）和浏览器后退（老版安卓壳、iOS 侧滑）都要一层一层退，
// 不会一下退出，也不会在一级页面之间来回绕
import { expect, test, type Page } from '@playwright/test';

const cover = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="#1d3f73"/><rect y="120" width="200" height="80" fill="#e9a23b"/></svg>');
const tracks = [101, 102].map((id, i) => ({ id: String(id), name: ['夜间列车', '晨光唱片'][i], artists: [{ id: 'a1', name: '测试艺人' }], album: { id: 'b1', name: '城市夜曲', coverUrl: cover }, durationMs: 30000, coverUrl: cover }));
const playlist = { id: 'p1', name: '本期精选', coverUrl: cover, description: '精选', tracks };
const lines = ['夜车穿过沉睡的城', '窗外的灯一盏一盏地后退', '我把耳机调到最大声', '好像这样就能听见你'].map((text, i) => ({ timeMs: 300 + i * 2500, text }));

/** 30 秒 120 BPM 的底鼓 */
function wav() {
  const rate = 8000;
  const n = rate * 30;
  const out = Buffer.alloc(44 + n * 2);
  out.write('RIFF'); out.writeUInt32LE(36 + n * 2, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
  out.writeUInt32LE(rate, 24); out.writeUInt32LE(rate * 2, 28); out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34); out.write('data', 36); out.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const tb = (i / rate) % 0.5;
    const v = Math.sin(2 * Math.PI * (45 + 70 * Math.exp(-tb * 30)) * tb) * Math.exp(-tb * 9) * 0.8;
    out.writeInt16LE(Math.round(v * 30000), 44 + i * 2);
  }
  return out;
}

type Beats = Record<string, unknown> | null;
async function backend(page: Page, { cors = true, beats = null as Beats } = {}) {
  const body = wav();
  await page.route('**/test-audio.wav', (route) => {
    // 节拍分析那一份是 fetch（CORS）；cors=false 时模拟 CDN 不给跨域
    if (!cors && route.request().resourceType() === 'fetch') return route.abort();
    const range = route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/);
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Number(range[2]) : body.length - 1;
    return route.fulfill({ status: range ? 206 : 200, contentType: 'audio/wav',
      headers: { 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*', ...(range ? { 'Content-Range': `bytes ${start}-${end}/${body.length}` } : {}) },
      body: body.subarray(start, end + 1) });
  });
  await page.route('**/api/**', (route) => {
    const p = new URL(route.request().url()).pathname;
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, data, message: 'ok', traceId: 'e2e' } });
    if (p.endsWith('/auth/refresh')) return route.fulfill({ status: 401, json: { code: 5203, message: '会话已过期', traceId: 'e2e', retryable: false } });
    if (p.endsWith('/discover/home')) return ok({ blocks: [], searchAssist: { defaultKeyword: '夜', hotKeywords: [], suggestions: [] } });
    if (p.endsWith('/search-assist')) return ok({ defaultKeyword: '夜', hotKeywords: [], suggestions: [] });
    if (p.includes('/playlist/')) return ok(playlist);
    if (p.endsWith('/quality-options')) return ok({ trackId: p.split('/')[4], availableLevels: ['standard', 'exhigh'], fallbackMap: {} });
    if (p.endsWith('/play-url')) return ok({ trackId: p.split('/')[4], url: '/test-audio.wav', preview: false, ttlSeconds: 600, access: 'free' });
    if (p.endsWith('/lyric')) return ok({ trackId: p.split('/')[4], lines });
    // 节拍表接口（docs/beat-map-contract.md）：默认像还没部署那样回 Next 的 HTML 404
    if (p.endsWith('/beats')) return beats ? ok({ trackId: p.split('/')[4], ...beats }) : route.fulfill({ status: 404, contentType: 'text/html', body: '<!doctype html><h1>404</h1>' });
    if (p.endsWith('/insight')) return ok({ trackId: p.split('/')[4], creators: [], alternatives: [] });
    if (p.includes('/track/')) return ok(tracks[0]);
    if (p.includes('/scene/')) return ok({ tags: [], resources: [] });
    return route.fulfill({ status: 404, json: { code: 404, message: '未匹配的测试接口', traceId: 'e2e' } });
  });
}

async function openStage(page: Page) {
  await page.goto('/#/playlist/p1');
  await page.getByRole('button', { name: '放上唱机' }).first().click();
  await page.getByRole('button', { name: '打开正在播放' }).first().click();
  const stage = page.locator('.nowplaying.open .immersive');
  await expect(stage).toBeVisible();
  return stage;
}


/** 先等应用挂好（路由开始监听 hashchange），再换页 */
async function home(page: Page, then?: string) {
  await page.goto('/#/');
  await expect(page.locator('.main')).toBeVisible();
  if (then) await page.evaluate((h) => (location.hash = h), then);
}
const back = (page: Page) => page.evaluate(() => (window as unknown as { __qwqBack: () => string }).__qwqBack());
const hash = (page: Page) => page.evaluate(() => location.hash || '#/');

test.beforeEach(async ({ page }) => {
  await backend(page);
});

test('tabs do not pile up: Back from any tab goes home once, then hands over to the shell', async ({ page }, info) => {
  test.skip(info.project.name !== 'chromium-mobile', '底栏只在手机上');
  await home(page);
  const dock = page.locator('.dock');
  for (const key of ['charts', 'radio', 'library']) {
    await dock.locator(`a[data-key="${key}"]`).click();
    await expect.poll(() => hash(page)).toBe(`#/${key}`);
  }
  expect(await back(page)).toBe('handled');
  await expect.poll(() => hash(page)).toMatch(/^#\/?$/);
  expect(await back(page)).toBe('exit');
  // 浏览器自己的历史也是干净的：首页之前没有一串一级页面
  expect(await page.evaluate(() => history.length)).toBeLessThanOrEqual(3);
});

test('a detail page steps back to where it was opened from; opened directly, it goes home', async ({ page }) => {
  await home(page, '#/playlist/p1');
  await expect(page.getByRole('button', { name: '放上唱机' }).first()).toBeVisible();
  expect(await back(page)).toBe('handled');
  await expect.poll(() => hash(page)).toMatch(/^#\/?$/);

  await page.goto('/#/playlist/p1');
  await expect(page.getByRole('button', { name: '放上唱机' }).first()).toBeVisible();
  expect(await back(page)).toBe('handled');
  await expect.poll(() => hash(page)).toMatch(/^#\/?$/);
  expect(await back(page)).toBe('exit');
});

test('searching again replaces the search, so Back leaves search instead of replaying every query', async ({ page }) => {
  await home(page, '#/search');
  const box = page.locator('.search-box input');
  for (const q of ['夜', '晨光']) {
    await box.fill(q);
    await box.press('Enter');
    await expect.poll(() => hash(page)).toContain(encodeURIComponent(q));
    // 换页过渡结束、输入框按新的路由回填之后再输下一个词
    await expect(box).toHaveValue(q);
    await page.waitForTimeout(400);
  }
  expect(await back(page)).toBe('handled');
  await expect.poll(() => hash(page)).toMatch(/^#\/?$/);
});

test('Back closes what is on top first: queue sheet, then fullscreen, then the stage, then the page', async ({ page }, info) => {
  const touch = info.project.name === 'chromium-mobile';
  await page.goto('/#/playlist/p1');
  await page.getByRole('button', { name: '放上唱机' }).first().click();
  await page.getByRole('button', { name: '打开正在播放' }).first().click();
  const stage = page.locator('.nowplaying.open .immersive');
  await expect(stage).toBeVisible();
  await page.waitForTimeout(600);
  if (!touch) await page.mouse.move(700, 420);
  else if (!(await page.locator('.immersive.ui').count())) await stage.locator('.im-hit').tap({ position: { x: 30, y: 600 } });
  await expect(page.locator('.immersive.ui')).toHaveCount(1);
  await stage.getByRole('button', { name: '播放队列' }).click();
  const queue = page.locator('aside.drawer[aria-label="播放队列"]');
  await expect(queue).toHaveAttribute('data-state', 'open');
  expect(await back(page)).toBe('handled');
  await expect(queue).toHaveCount(0);
  await expect(stage).toBeVisible();

  // 全屏是一层
  await page.keyboard.press('f');
  await expect(stage).toHaveClass(/\bbare\b/);
  expect(await back(page)).toBe('handled');
  await expect(stage).not.toHaveClass(/\bbare\b/);
  await expect(page.locator('.nowplaying.open .immersive')).toBeVisible();

  expect(await back(page)).toBe('handled');
  await expect(page.locator('.nowplaying.open')).toHaveCount(0);
  await expect.poll(() => hash(page)).toBe('#/playlist/p1');
  expect(await back(page)).toBe('handled');
  await expect.poll(() => hash(page)).toMatch(/^#\/?$/);
});

test('plain browser Back (older Android shell, iOS swipe) also peels layers and closes open sheets', async ({ page }) => {
  await home(page, '#/playlist/p1');
  await page.getByRole('button', { name: '放上唱机' }).first().click();
  await page.getByRole('button', { name: '打开正在播放' }).first().click();
  const stage = page.locator('.nowplaying.open .immersive');
  await expect(stage).toBeVisible();
  await page.keyboard.press('f');
  await expect(stage).toHaveClass(/\bbare\b/);
  await page.goBack();
  await expect(stage).not.toHaveClass(/\bbare\b/);
  await expect(page.locator('.nowplaying.open .immersive')).toBeVisible();
  await page.goBack();
  await expect(page.locator('.nowplaying.open')).toHaveCount(0);
  await expect.poll(() => hash(page)).toBe('#/playlist/p1');
});

test.describe('iPhone home-screen app', () => {
  // 加到主屏幕后 iOS 不给网页侧滑返回：模拟 standalone 的 iPhone，从左边缘往右拉
  test.use({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1', hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('a swipe in from the left edge goes back one layer', async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { get: () => true }));
    await home(page, '#/playlist/p1');
    await expect(page.getByRole('button', { name: '放上唱机' }).first()).toBeVisible();
    await expect(page.locator('.edge-back')).toHaveCount(1);
    const swipe = (fromX: number, toX: number) =>
      page.evaluate(
        ([a, b]) => {
          const at = (x: number) => new Touch({ identifier: 1, target: document.body, clientX: x, clientY: 400 });
          const fire = (type: string, x: number) =>
            document.body.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: type === 'touchend' ? [] : [at(x)], changedTouches: [at(x)] }));
          fire('touchstart', a);
          for (let i = 1; i <= 8; i++) fire('touchmove', a + ((b - a) * i) / 8);
          fire('touchend', b);
        },
        [fromX, toX],
      );
    // 不从边缘起手的不算
    await swipe(120, 260);
    await page.waitForTimeout(300);
    expect(await hash(page)).toBe('#/playlist/p1');
    await swipe(4, 150);
    await expect.poll(() => hash(page)).toMatch(/^#\/?$/);
  });
});
