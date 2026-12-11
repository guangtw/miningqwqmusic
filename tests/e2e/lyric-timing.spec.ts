import { expect, test, type Locator, type Page } from '@playwright/test';
import { openImmersive, stubPlayback, wav } from './playback-fixture';

declare global {
  interface Window { lyricShaderSamples: { original: number[]; translation: number[] }; lyricMedia?: HTMLMediaElement }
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

async function setup(page: Page, source: 'primary' | 'replacement' | 'catalog-match' | 'mining-match' = 'primary') {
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
      preview: false, resolvedVia: source === 'primary' ? 'primary' : 'unblock',
      ...(source === 'catalog-match' ? { catalogFileMatch: true } : {}),
    } } });
  });
  if (source === 'mining-match') {
    await page.addInitScript(() => {
      localStorage.setItem('cph.settings.v2', JSON.stringify({ quality: 'hires', sound: 'mining' }));
    });
    await page.route('**/api/music/track/*/mining?*', (route) => {
      const endpoint = new URL(route.request().url()).pathname;
      return route.fulfill({ json: { code: 0, data: {
        trackId: endpoint.split('/')[4], url: endpoint + '/session-' + 'a'.repeat(64) + '.flac',
        eq: true, audience: 'playback-authorized', preview: false,
        frames: 1440000, sampleRate: 48000, durationMs: 30000, renderVersion: 'mining-session-flac-v1',
        resolvedVia: 'unblock', catalogFileMatch: true,
      } } });
    });
    const body = wav();
    await page.route('**/api/music/track/*/mining/session-*.flac*', route => {
      const start = Number(/^bytes=(\d+)-/.exec(route.request().headers().range ?? '')?.[1] ?? 0);
      return route.fulfill({ status: 206, body: body.subarray(start), contentType: 'audio/wav',
        headers: { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${body.length - 1}/${body.length}` } });
    });
  }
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
  await expect.poll(() => active.locator('small span').evaluate(el =>
    parseFloat(getComputedStyle(el).getPropertyValue('--p')))).toBeCloseTo((1 + (hold - 4200) / 4000) * 100 / 3, 0);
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
  await expect(active.locator(':scope > span')).toHaveText(['逐', '行', '开', '始']);
  await transport.getByRole('button', { name: '暂停' }).click();
  await expect.poll(() => page.evaluate(() => window.lyricMedia?.paused)).toBe(true);
  const at = await scrub(slider, 850);
  // This recording has only line times. Its four estimated syllables each span 375 ms.
  await expect.poll(async () => (await percentages(active)).slice(0, 2)).toEqual([100, 100]);
  await expect.poll(async () => (await percentages(active))[2]).toBeCloseTo((at - 750) / 375 * 100, 0);
  await expect.poll(async () => (await percentages(active))[3]).toBe(0);
});

test('opening mid-song and seeking across verses place the current line on the first frame', async ({ page, isMobile }) => {
  await setup(page);
  const lines = Array.from({ length: 60 }, (_, i) => ({ timeMs: i * 500, text: `测试歌词 ${i}` }));
  await page.route('**/api/music/track/*/lyric', route => route.fulfill({ json: {
    code: 0, data: { trackId: '101', lines },
  } }));
  const transport = await openClassic(page);
  const panel = page.getByRole('region', { name: '正在播放' });
  const slider = transport.getByRole('slider', { name: '播放进度' });
  await panel.getByRole('button', { name: '收起' }).click();
  await expect(panel).toBeHidden();
  const at = 17250;
  await page.evaluate(async ms => {
    const media = window.lyricMedia!;
    const sought = new Promise<void>(resolve => media.addEventListener('seeked', () => resolve(), { once: true }));
    media.currentTime = ms / 1000;
    await sought;
  }, at);

  // Sample the first visible frame after a panel opens, focus changes, or a new line becomes active.
  const watchPlacement = async (index: number, fullScreen = false) => {
    await page.evaluate(({ index, peek, fullScreen }) => {
      const section = document.querySelector<HTMLElement>('.nowplaying')!;
      delete section.dataset.placementError;
      const observer = new MutationObserver(() => {
        if (!section.classList.contains('open') || (fullScreen && !section.classList.contains('np-focus'))) return;
        const box = section.querySelector<HTMLElement>('.lyrics');
        const row = box?.children[index] as HTMLElement | undefined;
        if (!box || !row?.classList.contains('active')) return;
        observer.disconnect();
        requestAnimationFrame(() => {
          const target = peek ? row.offsetTop : row.offsetTop - box.clientHeight * 0.42 + row.offsetHeight / 2;
          section.dataset.placementError = String(Math.abs(box.scrollTop - target));
        });
      });
      observer.observe(section, { attributes: true, childList: true, subtree: true });
    }, { index, peek: isMobile && !fullScreen, fullScreen });
  };
  const checkPlacement = () => expect.poll(async () =>
    Number(await panel.getAttribute('data-placement-error') ?? Infinity)).toBeLessThan(2);

  const current = Math.floor(at / 500);
  await watchPlacement(current);
  await page.getByRole('button', { name: '打开正在播放' }).first().click();
  await checkPlacement();
  if (isMobile) {
    await watchPlacement(current, true);
    await panel.locator('.lyric-line.active').click();
    await checkPlacement();
  }
  await watchPlacement(14, isMobile);
  await scrub(slider, 7250);
  await checkPlacement();
});

// Read the composited glyph pixels. A moving CSS variable alone cannot prove the highlight is visible.
async function glyphPixels(page: Page, glyph: Locator) {
  const rect = await glyph.boundingBox();
  if (!rect) throw Error('Missing lyric glyph');
  const png = await page.screenshot({ clip: rect, scale: 'css' });
  return page.evaluate(async data => {
    const image = new Image();
    image.src = 'data:image/png;base64,' + data;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(image, 0, 0);
    return Array.from(ctx.getImageData(0, 0, image.width, image.height).data);
  }, png.toString('base64'));
}

test('the ordinary player visibly paints the current word on a catalog-matched fallback recording', async ({ page }) => {
  await setup(page, 'catalog-match');
  const transport = await openClassic(page);
  const slider = transport.getByRole('slider', { name: '播放进度' });
  const row = page.locator('.lyric-line.active');
  const words = row.locator(':scope > span');
  await scrub(slider, 3200);
  await expect.poll(() => percentages(row)).toEqual([100, 0, 0]);
  await expect(words.nth(1)).toBeInViewport();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  // Let the row settle before comparing the same screen coordinates at two paused cursors.
  await page.waitForTimeout(750);
  const before = await glyphPixels(page, words.nth(1));
  const control = await glyphPixels(page, words.nth(0));
  await scrub(slider, 8500);
  await expect.poll(() => percentages(row)).toEqual([100, 100, 0]);
  const after = await glyphPixels(page, words.nth(1));
  const unchanged = await glyphPixels(page, words.nth(0));
  const changedPixels = (a: number[], b: number[]) => {
    expect(b.length).toEqual(a.length);
    let count = 0;
    for (let i = 0; i < a.length; i += 4) {
      if (Math.max(...[0, 1, 2].map(channel => Math.abs(a[i + channel] - b[i + channel]))) > 18) count++;
    }
    return count;
  };
  expect(changedPixels(before, after)).toBeGreaterThan(8 + changedPixels(control, unchanged));
});

test('Mining plays the catalog word timeline on its rendered audio clock', async ({ page }) => {
  await setup(page, 'mining-match');
  const transport = await openClassic(page);
  await expect.poll(() => page.evaluate(() => window.lyricMedia?.currentSrc)).toContain('/mining/session-');
  const slider = transport.getByRole('slider', { name: '播放进度' });
  const row = page.locator('.lyric-line.active');
  await scrub(slider, 3200);
  await expect.poll(() => percentages(row)).toEqual([100, 0, 0]);
  const at = await scrub(slider, 6200);
  await expect.poll(async () => (await percentages(row))[1]).toBeCloseTo((at - 4200) / 40, 1);
});

test('a replacement audio source keeps lyrics at line level', async ({ page }) => {
  await setup(page, 'replacement');
  const transport = await openClassic(page);
  await scrub(transport.getByRole('slider', { name: '播放进度' }), 6200);
  const active = page.locator('.lyric-line.active');
  await expect(active).toContainText('快慢停');
  await expect(active.locator(':scope > span')).toHaveCount(1);
  await expect.poll(() => percentages(active)).toEqual([100]);
  const at = await scrub(transport.getByRole('slider', { name: '播放进度' }), 1700);
  await expect.poll(async () => (await percentages(active))[0]).toBeCloseTo((at - 1000) / 1370 * 100, 0);
  await expect(active.locator('small')).toHaveText('First verse');
  await expect(active.locator('.lyric-time')).toHaveCount(0);
  await scrub(transport.getByRole('slider', { name: '播放进度' }), 13000);
  await expect(active.locator('small')).toHaveText('Reprise');
  await expect.poll(() => percentages(active)).toEqual([100]);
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
  const at = await scrub(stage.getByRole('slider'), 13000);
  await expect.poll(() => percentages(current)).toEqual([Number(((at - 11000) / 40).toFixed(1)), 0, 0]);
  await expect(current).toContainText('快慢停');
  await expect(current.locator('small')).toHaveText('Reprise');
  await expect(current).toBeInViewport();
  await scrub(stage.getByRole('slider'), 3000);
  await expect(current.locator('small')).toHaveText('First verse');
  await expect.poll(() => percentages(current)).toEqual([100, 0, 0]);
  await expect.poll(() => current.locator('small span').evaluate(el =>
    parseFloat(getComputedStyle(el).getPropertyValue('--p')))).toBeCloseTo(100 / 3, 0);
  await stage.getByRole('button', { name: '下一首' }).click();
  await expect(current).toHaveText('逐行开始');
});

test('the 3D shader receives sung glyph positions from the audio timeline', async ({ page, isMobile }) => {
  await page.setViewportSize(isMobile ? { width: 390, height: 640 } : { width: 922, height: 620 });
  // Observe the uniforms actually sent to WebGL. The adjacent line also draws, with progress 0.
  await page.addInitScript(() => {
    const samples = window.lyricShaderSamples = { original: [] as number[], translation: [] as number[] };
    if (!window.WebGL2RenderingContext) return;
    const proto = WebGL2RenderingContext.prototype;
    const progress = new WeakMap<WebGLUniformLocation, number[]>();
    const locate = proto.getUniformLocation;
    proto.getUniformLocation = function (program, name) {
      const location = locate.call(this, program, name);
      if (location && name === 'uProgress') progress.set(location, samples.original);
      if (location && name === 'uTranslationProgress') progress.set(location, samples.translation);
      return location;
    };
    const write = proto.uniform1f;
    proto.uniform1f = function (location, value) {
      const values = location && progress.get(location);
      if (values) {
        if (values.length === 128) values.shift();
        values.push(value);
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
    await page.evaluate(() => {
      window.lyricShaderSamples.original.length = 0;
      window.lyricShaderSamples.translation.length = 0;
    });
    const ms = await scrub(slider, t);
    const expected = t < 4200 ? 1 : t < 8200 ? 1 + (ms - 4200) / 4000 : 2 + (ms - 9000) / 800;
    await expect.poll(() => page.evaluate((want) =>
      window.lyricShaderSamples.original.some((v) => Math.abs(v - want) < 0.015) &&
      window.lyricShaderSamples.translation.some((v) => Math.abs(v - want * 11 / 3) < 0.06), expected)).toBe(true);
  }
});
