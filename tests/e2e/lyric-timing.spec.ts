import { expect, test, type Locator, type Page } from '@playwright/test';
import { openImmersive, stubPlayback } from './playback-fixture';

declare global {
  interface Window { lyricShaderSamples: number[]; lyricMedia?: HTMLMediaElement }
}

const line = {
  timeMs: 1000, text: '快慢停',
  words: [
    { text: '快', startMs: 1200, endMs: 1600 },
    { text: '慢', startMs: 4200, endMs: 8200 },
    { text: '停', startMs: 9000, endMs: 9800 },
  ],
};
const reprise = {
  ...line, timeMs: 11000,
  words: [
    { text: '快', startMs: 11000, endMs: 15000 },
    { text: '慢', startMs: 16000, endMs: 16400 },
    { text: '停', startMs: 18000, endMs: 18800 },
  ],
};
const translatedLines = [{ timeMs: 1000, text: 'First verse' }, { timeMs: 11000, text: 'Reprise' }];

test.use({ serviceWorkers: 'block' });

async function setup(page: Page, replacement = false) {
  await page.addInitScript(() => {
    // The player fades out before the native pause. Observe the WAV element through its real play method.
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      window.lyricMedia = this;
      return play.call(this);
    };
  });
  await stubPlayback(page);
  await page.route('**/api/music/track/*/play-url*', (route) => {
    const id = new URL(route.request().url()).pathname.split('/')[4];
    return route.fulfill({ json: { code: 0, data: {
      trackId: id, url: '/test-audio.wav', ttlSeconds: 600, access: 'free',
      preview: false, resolvedVia: replacement ? 'unblock' : 'primary',
    } } });
  });
  await page.route('**/api/music/track/*/lyric', (route) => {
    const trackId = new URL(route.request().url()).pathname.split('/')[4];
    const data = trackId === '101'
      ? { trackId, lines: [{ timeMs: 0, text: '作词：测试者' }, line, reprise], translatedLines }
      : { trackId, lines: [{ timeMs: 0, text: '逐行开始' }, { timeMs: 5000, text: '逐行继续' }] };
    return route.fulfill({ json: { code: 0, data } });
  });
  await page.goto('/#/playlist/p1');
}

async function openClassic(page: Page) {
  await page.getByRole('button', { name: '放上唱机' }).first().click();
  await page.getByRole('button', { name: '打开正在播放' }).first().click();
  const transport = page.getByRole('contentinfo', { name: '播放控制' });
  await transport.getByRole('button', { name: '暂停' }).click();
  await expect.poll(() => page.evaluate(() => window.lyricMedia?.paused)).toBe(true);
  return transport;
}

/** Use the player's visible seek bar. Pixel rounding varies with viewport width. */
async function scrub(slider: Locator, target: number) {
  await expect(slider).toHaveAttribute('aria-valuemax', '30000');
  const box = await slider.boundingBox();
  if (!box) throw new Error('Seek bar unavailable');
  await slider.click({ position: { x: box.width * target / 30000, y: box.height / 2 } });
  const read = async () => Number(await slider.getAttribute('aria-valuenow'));
  await expect.poll(async () => Math.abs(await read() - target)).toBeLessThan(1 + 30000 / box.width);
  return read();
}

function percentages(row: Locator) {
  return row.locator(':scope > span').evaluateAll((spans) =>
    spans.map((s) => parseFloat((s as HTMLElement).style.getPropertyValue('--p'))));
}

test('classic lyrics hold through rests and follow both seeks on unequal repeated phrases', async ({ page }) => {
  await setup(page);
  const transport = await openClassic(page);
  const classic = page.getByRole('region', { name: '正在播放' });
  await expect(classic.getByText('测试者', { exact: false })).toBeVisible();
  const slider = transport.getByRole('slider', { name: '播放进度' });
  const active = classic.locator('.lyric-line.active');
  const attack = await scrub(slider, 1400);
  await expect.poll(async () => (await percentages(active))[0]).toBeCloseTo((attack - 1200) / 4, 0);
  await scrub(slider, 2000);
  await expect.poll(() => percentages(active)).toEqual([100, 0, 0]);
  await scrub(slider, 3800);
  await expect.poll(() => percentages(active)).toEqual([100, 0, 0]);
  const hold = await scrub(slider, 6200);
  await expect.poll(async () => (await percentages(active))[1]).toBeCloseTo((hold - 4200) / 40, 0);
  await expect(active.locator('small')).toHaveText('First verse');
  const later = await scrub(slider, 13000);
  await expect(active.locator('small')).toHaveText('Reprise');
  await expect.poll(async () => (await percentages(active))[0]).toBeCloseTo((later - 11000) / 40, 0);
  await scrub(slider, 2500);
  await expect.poll(() => percentages(active)).toEqual([100, 0, 0]);

  // Resume inside the long note: the fill must advance with actual WAV playback, then freeze on pause.
  await scrub(slider, 4900);
  await transport.getByRole('button', { name: '播放', exact: true }).click();
  await expect.poll(async () => (await percentages(active))[1]).toBeGreaterThan(23);
  await transport.getByRole('button', { name: '暂停' }).click();
  await expect(transport.getByRole('button', { name: '播放', exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.lyricMedia?.paused)).toBe(true);
  const atPause = await page.evaluate(() => window.lyricMedia!.currentTime * 1000);
  await expect.poll(async () => (await percentages(active))[1]).toBeCloseTo((atPause - 4200) / 40, 0);
  const paused = await percentages(active);
  await page.waitForTimeout(350);
  expect(await percentages(active)).toEqual(paused);

  await transport.getByRole('button', { name: '下一首' }).click();
  await expect(classic.getByRole('heading', { name: '晨光唱片' })).toBeVisible();
  await expect(active).toHaveText('逐行开始');
  await expect(classic.getByText('First verse')).toHaveCount(0);
  await expect(active.locator(':scope > span')).toHaveCount(1);
  await expect(active.locator(':scope > span')).toHaveCSS('--p', '100%');
});

test('a replacement audio source keeps lyrics at line level', async ({ page }) => {
  await setup(page, true);
  const transport = await openClassic(page);
  await scrub(transport.getByRole('slider', { name: '播放进度' }), 6200);
  const active = page.locator('.lyric-line.active');
  await expect(active).toContainText('快慢停');
  await expect(active.locator(':scope > span')).toHaveCount(1);
  await expect(active.locator(':scope > span')).toHaveCSS('--p', '100%');
  await expect(active.locator('small')).toHaveText('First verse');
});

test('immersive text stays readable and seeks to the correct refrain without WebGL', async ({ page }) => {
  await page.addInitScript(() => {
    HTMLCanvasElement.prototype.getContext = new Proxy(HTMLCanvasElement.prototype.getContext, {
      apply(target, canvas, args) {
        if (String(args[0]).includes('webgl')) return null;
        return Reflect.apply(target, canvas, args);
      },
    });
  });
  await setup(page);
  const stage = await openImmersive(page);
  await expect(stage).toHaveClass(/gl-off/);
  await stage.getByRole('button', { name: '暂停' }).click();
  await expect.poll(() => page.evaluate(() => window.lyricMedia?.paused)).toBe(true);
  const current = stage.getByRole('region', { name: '歌词' }).locator('[aria-current=true]');
  await scrub(stage.getByRole('slider'), 13000);
  await expect(current).toContainText('快慢停');
  await expect(current.locator('small')).toHaveText('Reprise');
  await expect(current).toBeInViewport();
  await scrub(stage.getByRole('slider'), 3000);
  await expect(current.locator('small')).toHaveText('First verse');
  await stage.getByRole('button', { name: '下一首' }).click();
  await expect(current).toHaveText('逐行开始');
});

test('the 3D shader receives sung glyph positions from the audio timeline', async ({ page, isMobile }) => {
  await page.setViewportSize(isMobile ? { width: 390, height: 640 } : { width: 922, height: 620 });
  // Observe the uniforms actually sent to WebGL. The adjacent line also draws, with progress 0.
  await page.addInitScript(() => {
    const samples: number[] = [];
    window.lyricShaderSamples = samples;
    if (!window.WebGL2RenderingContext) return;
    const proto = WebGL2RenderingContext.prototype;
    const progress = new WeakSet<WebGLUniformLocation>();
    const locate = proto.getUniformLocation;
    proto.getUniformLocation = function (program, name) {
      const location = locate.call(this, program, name);
      if (location && name === 'uProgress') progress.add(location);
      return location;
    };
    const write = proto.uniform1f;
    proto.uniform1f = function (location, value) {
      if (location && progress.has(location)) {
        if (samples.length === 128) samples.shift();
        samples.push(value);
      }
      write.call(this, location, value);
    };
  });
  await setup(page);
  const hasWebGL = await page.evaluate(() => {
    const probe = document.createElement('canvas').getContext('webgl2');
    probe?.getExtension('WEBGL_lose_context')?.loseContext();
    return !!probe;
  });
  test.skip(!hasWebGL, 'Requires WebGL2');
  const stage = await openImmersive(page);
  await expect(stage).toHaveClass(/gl-on/);
  await stage.getByRole('button', { name: '暂停' }).click();
  await expect.poll(() => page.evaluate(() => window.lyricMedia?.paused)).toBe(true);
  const slider = stage.getByRole('slider');
  for (const t of [3300, 6200, 9500, 6300]) {
    await page.evaluate(() => { window.lyricShaderSamples.length = 0; });
    const ms = await scrub(slider, t);
    const expected = t < 4200 ? 1 : t < 8200 ? 1 + (ms - 4200) / 4000 : 2 + (ms - 9000) / 800;
    await expect.poll(() => page.evaluate((want) =>
      window.lyricShaderSamples.some((v) => Math.abs(v - want) < 0.015), expected)).toBe(true);
  }
});
