// 系统返回：安卓返回键（window.__qwqBack，见 lib/systemBack.ts）和浏览器后退（老版安卓壳、iOS 侧滑）都要一层一层退，
// 不会一下退出，也不会在一级页面之间来回绕
import { expect, test, type Page } from '@playwright/test';
import { openImmersive, stubPlayback } from './playback-fixture';

/** 先等应用挂好（路由开始监听 hashchange），再换页 */
async function home(page: Page, then?: string) {
  await page.goto('/#/');
  await expect(page.locator('.main')).toBeVisible();
  if (then) await page.evaluate((h) => (location.hash = h), then);
}
const back = (page: Page) => page.evaluate(() => (window as unknown as { __qwqBack: () => string }).__qwqBack());
const hash = (page: Page) => page.evaluate(() => location.hash || '#/');

test.beforeEach(async ({ page }) => {
  await stubPlayback(page);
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

test('Back closes what is on top first: queue, fullscreen, now playing, then the page', async ({ page }) => {
  await home(page, '#/playlist/p1');
  const panel = await openImmersive(page);
  const progress = panel.getByRole('slider', { name: '播放进度' });
  const elapsed = () => progress.getAttribute('aria-valuenow').then(Number);
  await expect.poll(elapsed).toBeGreaterThan(0);
  const before = await elapsed();

  await panel.getByRole('button', { name: '播放队列' }).click();
  const queue = page.getByRole('complementary', { name: '播放队列' });
  await expect(queue).toHaveAttribute('data-state', 'open');
  expect(await back(page)).toBe('handled');
  await expect(queue).toHaveCount(0);
  await expect(panel).toBeVisible();

  await page.keyboard.press('f');
  await expect(panel.getByRole('button', { name: '退出全屏' })).toBeVisible();
  expect(await back(page)).toBe('handled');
  await expect(panel.getByRole('button', { name: '退出全屏' })).toBeHidden();
  await expect(panel.getByRole('button', { name: '收起' })).toBeVisible();
  await expect(panel.getByRole('heading', { name: '夜间列车' })).toBeVisible();
  await expect(panel.getByRole('button', { name: '暂停' })).toBeVisible();
  await expect.poll(elapsed).toBeGreaterThan(before);

  expect(await back(page)).toBe('handled');
  await expect(panel).toBeHidden();
  await expect.poll(() => hash(page)).toBe('#/playlist/p1');
  await page.getByRole('button', { name: '打开正在播放' }).click();
  await expect(panel.getByRole('button', { name: '暂停' })).toBeVisible();
  await expect.poll(elapsed).toBeGreaterThan(before);
  expect(await back(page)).toBe('handled');
  await expect(panel).toBeHidden();
  expect(await back(page)).toBe('handled');
  await expect.poll(() => hash(page)).toMatch(/^#\/?$/);
});

test('immersive and classic are peers: switching never adds a Back step, and the choice is remembered', async ({ page }) => {
  await home(page, '#/playlist/p1');
  const panel = await openImmersive(page);
  // 沉浸页里进出一次全屏，再切到普通：切换本身不占返回记录
  await page.keyboard.press('f');
  await expect(panel.getByRole('button', { name: '退出全屏' })).toBeVisible();
  await page.keyboard.press('Escape');
  await panel.getByRole('button', { name: '普通', exact: true }).click();
  const classic = page.getByRole('region', { name: '正在播放' });
  await expect(classic.getByRole('button', { name: '沉浸', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await expect(classic.getByRole('button', { name: '普通', exact: true })).toHaveAttribute('aria-pressed', 'true');
  // 返回一次就收起正在播放页，不会退回沉浸
  expect(await back(page)).toBe('handled');
  await expect(classic).toBeHidden();
  await expect(panel).toHaveCount(0);
  await expect.poll(() => hash(page)).toBe('#/playlist/p1');
  // 偏好记住了：重新打开还是普通
  await page.getByRole('button', { name: '打开正在播放' }).click();
  await expect(classic.getByRole('button', { name: '普通', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(panel).toHaveCount(0);
});

test('plain browser Back leaves fullscreen before closing now playing', async ({ page }) => {
  await page.addInitScript(() => {
    // WebView 拒绝原生全屏时，页内全屏也要有自己的返回记录。
    Element.prototype.requestFullscreen = () => Promise.reject(new Error('Fullscreen unavailable'));
  });
  await home(page, '#/playlist/p1');
  const panel = await openImmersive(page);
  await page.keyboard.press('f');
  await expect(panel.getByRole('button', { name: '退出全屏' })).toBeVisible();
  await page.goBack();
  await expect(panel.getByRole('button', { name: '退出全屏' })).toBeHidden();
  await expect(panel.getByRole('button', { name: '收起' })).toBeVisible();
  await page.goBack();
  await expect(panel).toBeHidden();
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
