import { runInNewContext } from 'node:vm';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { buildSync } from 'esbuild';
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
  await expect(panel).toBeHidden();
  await page.reload();
  await page.getByRole('button', { name: '放上唱机' }).first().click();
  await page.getByRole('button', { name: '打开正在播放' }).first().click();
  await expect(nowPlaying.getByRole('button', { name: '沉浸' })).toBeVisible();
  await expect(panel).toBeHidden();
});

test('immersive header follows the HarmonyOS window safe area', async ({ page, isMobile }) => {
  const [layout] = buildSync({
    entryPoints: ['desktop/harmonyos/entry/src/main/ets/pages/WebLayout.ets'],
    loader: { '.ets': 'ts' },
    resolveExtensions: ['.ets'],
    bundle: true,
    write: false,
    format: 'iife',
    globalName: 'harmonyLayout',
  }).outputFiles;
  const initializeShell = () => {
    const shell = window as Window & {
      recordStoreBars?: { getInsets: () => string; setDarkTheme: () => void };
      recordStoreSyncLayout?: () => void;
    };
    const updateInsets = (top: number, right: number, left: number) => {
      shell.recordStoreBars = {
        getInsets: () => JSON.stringify([top, right, 0, left].map(value => value * devicePixelRatio)),
        setDarkTheme: () => undefined,
      };
      shell.recordStoreSyncLayout?.();
    };
    updateInsets(48, 0, 0);
    window.addEventListener('resize', () => {
      if (innerWidth > innerHeight) updateInsets(32, 36, 40);
    });
    // Exercise the in-page fullscreen used when ArkWeb declines browser fullscreen.
    Element.prototype.requestFullscreen = () => Promise.reject(new Error('Fullscreen unavailable'));
  };
  const installLayout: string = runInNewContext(layout.text + '\nharmonyLayout.INSTALL_LAYOUT');
  await page.addInitScript({ content: `(${initializeShell})();\n${installLayout}` });
  await page.goto('/#/playlist/p1');
  const panel = await openImmersive(page);
  await panel.getByRole('button', { name: '暂停' }).click();
  const header = panel.locator('.im-head');
  await expect(header).toHaveCSS('top', '62px');
  if (!isMobile) await expect(panel.locator('.im-title')).toHaveCSS('top', '120px');

  // 顶栏不再放全屏键：双击场景或 F 键进全屏
  await page.keyboard.press('f');
  const exit = header.getByRole('button', { name: '退出全屏' });
  await expect(exit).toBeInViewport();
  await expect(header).toHaveCSS('top', '62px');
  await exit.click();

  await page.setViewportSize({ width: 920, height: 480 });
  await expect(header).toHaveCSS('top', '46px');
  // 安全区（左 40、右 36）再加上和普通唱机页一样的页边 48：两种样子的按钮在同一条线上
  await expect(header).toHaveCSS('left', '88px');
  await expect(header).toHaveCSS('right', '84px');
  await expect(panel.locator('.im-title')).toHaveCSS('top', '104px');
  await expect(header.getByRole('button', { name: '收起' })).toBeInViewport();
});

test('Escape and the on-screen exit close fullscreen before now playing', async ({ page }) => {
  await page.goto('/#/playlist/p1');
  const panel = await openImmersive(page);
  const fullscreen = panel.getByRole('button', { name: '收起' });
  const exit = panel.getByRole('button', { name: '退出全屏' });
  await page.keyboard.press('f');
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
  await expect(menu.getByRole('radio', { name: /Mining 声场/ })).toBeVisible();
  await expect(menu.getByRole('switch', { name: '智能均衡' })).toHaveCount(0);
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

/** 记下 <html> 上走过的每一段进出 */
async function recordMoves(page: Page) {
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as Window & { __moves?: string[] }).__moves = seen;
    new MutationObserver(() => {
      const move = document.documentElement.dataset.stageMove;
      if (move && seen.at(-1) !== move) seen.push(move);
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-stage-move'] });
  });
}
const moves = (page: Page) => page.evaluate(() => (window as Window & { __moves?: string[] }).__moves);
const settled = (page: Page) => expect.poll(() => page.evaluate(() => {
  const root = document.documentElement.dataset;
  return 'stagePending' in root || 'stageMove' in root;
})).toBe(false);

test('the prewarmed full cover stays hidden until the first disc frame', async ({ page }) => {
  await page.goto('/#/playlist/p1');
  await page.getByRole('button', { name: '放上唱机' }).first().click();
  const opener = page.getByRole('button', { name: '打开正在播放' }).first();
  await opener.click();
  await page.locator('.nowplaying.open .np-head').waitFor();
  await page.evaluate(() => {
    const root = document.documentElement;
    new MutationObserver(() => {
      const move = root.dataset.stageMove;
      if (move !== 'in' && move !== 'open') return;
      const canvas = document.querySelector('.im-canvas');
      const visibility = canvas && 'stageLive' in root.dataset ? getComputedStyle(canvas).visibility : 'fallback';
      root.setAttribute('data-test-' + move, visibility);
    }).observe(root, { attributes: true, attributeFilter: ['data-stage-move'] });
  });
  await page.locator('.np-head').getByRole('button', { name: '沉浸' }).click();
  const panel = page.getByRole('region', { name: '沉浸播放' });
  for (const move of ['in', 'open']) {
    if (move === 'open') {
      await panel.getByRole('button', { name: '收起' }).click();
      await settled(page);
      await opener.click();
    }
    await expect(page.locator('html')).toHaveAttribute('data-test-' + move, /hidden|fallback/);
    await settled(page);
    await expect(panel).toBeVisible();
    if (await panel.locator('.im-canvas').count()) await expect(panel.locator('.im-canvas')).toBeVisible();
  }
});

test('the record pours into the stage and gathers back, and a change of mind carries on from there', async ({ page }) => {
  await page.goto('/#/playlist/p1');
  await page.evaluate(() => localStorage.setItem('cph.settings.v2', JSON.stringify({ npMode: 'immersive' })));
  await page.reload();
  await page.getByRole('button', { name: '放上唱机' }).first().click();
  await recordMoves(page);
  const opener = page.getByRole('button', { name: '打开正在播放' }).first();
  const panel = page.getByRole('region', { name: '沉浸播放' });
  await opener.click();
  await expect(panel).toBeVisible();
  await settled(page);
  await expect(page.locator('.player')).toHaveCSS('opacity', '0');

  await panel.getByRole('button', { name: '收起' }).click();
  await settled(page);
  await expect(panel).toBeHidden();
  await expect(page.locator('.player')).toHaveCSS('opacity', '1');
  expect(await moves(page)).toEqual(['open', 'close']);

  // 开到一半又关、关到一半又打开，停在最后按的那一边
  await page.evaluate(async () => {
    const press = async (selector: string) => {
      (document.querySelector(selector) as HTMLElement).click();
      await new Promise((resolve) => setTimeout(resolve, 200));
    };
    await press('.player [aria-label="打开正在播放"]');
    await press('.immersive .im-tools > .im-btn');
    await press('.player [aria-label="打开正在播放"]');
  });
  await settled(page);
  await expect(panel.getByRole('button', { name: '暂停' })).toBeVisible();
  await page.keyboard.press('Escape');
  await settled(page);
  await expect(panel).toBeHidden();
  await expect(opener).toBeVisible();
});

test('the mode switch and close button stay put between the two looks', async ({ page }) => {
  await page.goto('/#/playlist/p1');
  const panel = await openImmersive(page);
  await settled(page);
  const place = async (root: Locator) => {
    const [toggle, close] = await Promise.all([root.locator('.mode-switch').boundingBox(), root.getByRole('button', { name: '收起' }).boundingBox()]);
    return { toggleRight: toggle!.x + toggle!.width, toggleTop: toggle!.y, closeRight: close!.x + close!.width };
  };
  const stage = await place(panel.locator('.im-head'));
  await panel.getByRole('button', { name: '普通' }).click();
  await expect(panel).toBeHidden();
  await settled(page);
  const classic = await place(page.locator('.np-head'));
  for (const key of ['toggleRight', 'toggleTop'] as const) expect(Math.abs(stage[key] - classic[key]), key).toBeLessThanOrEqual(1);
  await expect(page.locator('.player')).toHaveCSS('opacity', '1');
});

test('with reduced motion the stage opens and closes at once', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/#/playlist/p1');
  await recordMoves(page);
  const panel = await openImmersive(page);
  await panel.getByRole('button', { name: '收起' }).click();
  await expect(panel).toBeHidden();
  expect(await moves(page)).toEqual([]);
});
