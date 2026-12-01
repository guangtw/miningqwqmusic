import { expect, test } from '@playwright/test';
import { openImmersive, stubPlayback } from './playback-fixture';

test.beforeEach(async ({ page }) => {
  await stubPlayback(page);
});

test('the now-playing page opens with accessible immersive playback controls and lyrics', async ({ page }, info) => {
  if (info.project.name === 'chromium-mobile') await page.setViewportSize({ width: 320, height: 568 });
  await page.goto('/#/playlist/p1');
  const panel = await openImmersive(page);
  await expect(panel.getByRole('heading', { name: '夜间列车' })).toBeInViewport();
  await expect(panel.getByRole('region', { name: '歌词' }).getByText('夜车穿过沉睡的城')).toBeInViewport();
  const slider = panel.getByRole('slider', { name: '播放进度' });
  await expect(slider).toBeInViewport();
  await expect.poll(() => slider.getAttribute('aria-valuenow').then(Number)).toBeGreaterThan(0);
  await expect(panel.getByRole('button', { name: '播放队列' })).toBeInViewport();
  await panel.getByRole('button', { name: '暂停' }).click();
  await expect(panel.getByRole('button', { name: '播放', exact: true })).toBeVisible();
  await slider.press('ArrowRight');
  await expect.poll(() => slider.getAttribute('aria-valuenow').then(Number)).toBeGreaterThan(5000);
  await panel.getByRole('button', { name: '下一首' }).click();
  await expect(panel.getByRole('heading', { name: '晨光唱片' })).toBeVisible();
  // 等新音轨实际开始，避免上一首按键仍读到刚才跳过的 5 秒进度。
  await expect.poll(async () => {
    const position = Number(await slider.getAttribute('aria-valuenow'));
    return position > 0 && position < 3500;
  }).toBe(true);
  await panel.getByRole('button', { name: '上一首' }).click();
  await expect(panel.getByRole('heading', { name: '夜间列车' })).toBeVisible();
});

test('switching to the classic record player persists and preserves playback', async ({ page }) => {
  await page.goto('/#/playlist/p1');
  const panel = await openImmersive(page);
  const slider = panel.getByRole('slider');
  await expect.poll(() => slider.getAttribute('aria-valuenow').then(Number)).toBeGreaterThan(0);
  const before = Number(await slider.getAttribute('aria-valuenow'));

  await panel.getByRole('button', { name: '普通' }).click();
  const nowPlaying = page.getByRole('region', { name: '正在播放' });
  await expect(nowPlaying.getByRole('heading', { name: '夜间列车' })).toBeVisible();
  await expect(panel).toBeHidden();
  await nowPlaying.getByRole('button', { name: '沉浸' }).click();
  await expect(panel.getByRole('button', { name: '暂停' })).toBeVisible();
  await expect.poll(() => slider.getAttribute('aria-valuenow').then(Number)).toBeGreaterThan(before);

  await panel.getByRole('button', { name: '普通' }).click();
  await page.reload();
  await page.getByRole('button', { name: '放上唱机' }).first().click();
  await page.getByRole('button', { name: '打开正在播放' }).first().click();
  await expect(nowPlaying.getByRole('button', { name: '沉浸' })).toBeVisible();
  await expect(panel).toBeHidden();
});

test('Escape and the on-screen exit close fullscreen before now playing', async ({ page }) => {
  await page.goto('/#/playlist/p1');
  const panel = await openImmersive(page);
  const fullscreen = panel.getByRole('button', { name: '全屏', exact: true });
  const exit = panel.getByRole('button', { name: '退出全屏' });
  await fullscreen.click();
  await expect(exit).toBeInViewport();
  await expect(panel.getByRole('slider')).toBeHidden();
  await exit.click();
  await expect(fullscreen).toBeVisible();
  await page.keyboard.press('f');
  await expect(exit).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(fullscreen).toBeVisible();
  await expect(panel.getByRole('slider')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
});

test('the stage quality menu wakes with the controls and opens by pointer', async ({ page, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 568 });
  await page.goto('/#/playlist/p1');
  const stage = await openImmersive(page);
  const chip = stage.getByRole('button', { name: /^音质：/ });
  await expect(chip).toBeInViewport();
  await expect(stage).toHaveClass(/\bidle\b/, { timeout: 10000 });
  if (isMobile) {
    await chip.tap();
    await expect(stage).not.toHaveClass(/\bidle\b/);
    await expect(page.getByRole('dialog', { name: '音质' })).toBeHidden();
    await chip.tap();
  } else {
    await chip.hover();
    await chip.click();
  }
  const menu = page.getByRole('dialog', { name: '音质' });
  await expect(menu.getByRole('switch', { name: '智能均衡' })).toBeVisible();
  await menu.getByRole('switch', { name: '智能均衡' }).click();
  await expect(menu.getByRole('switch', { name: '智能均衡' })).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(stage).toBeVisible();
});

for (const mode of ['classic', 'immersive'] as const) {
  test(`the now-playing entry respects a saved ${mode} preference`, async ({ page }) => {
    await page.addInitScript((npMode) => localStorage.setItem('cph.settings.v2', JSON.stringify({ npMode })), mode);
    await page.goto('/#/playlist/p1');
    await page.getByRole('button', { name: '放上唱机' }).first().click();
    await page.getByRole('button', { name: '打开正在播放' }).first().click();
    const player = page.getByRole('region', { name: '正在播放' });
    await expect(player.getByRole('button', { name: mode === 'classic' ? '沉浸' : '普通', exact: true })).toBeVisible();
  });
}
