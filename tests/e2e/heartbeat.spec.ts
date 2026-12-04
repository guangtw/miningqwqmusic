// 心动模式（lib/heartMode.ts）：开启、听到发现曲、退出接回原队列；限流时不连续重试
import { expect, test, type Page } from '@playwright/test';

const swatch = (a: string, b: string) => 'data:image/svg+xml,' + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="${a}"/><circle cx="100" cy="100" r="58" fill="${b}"/></svg>`);
const song = (id: string, name: string, artist: string, colors: [string, string]) => {
  const coverUrl = swatch(...colors);
  return { id, name, artists: [{ id: `ar${id}`, name: artist }], album: { id: `al${id}`, name: `${name} EP`, coverUrl }, durationMs: 30000, coverUrl };
};
const tracks = [
  song('101', '夜间列车', '城南旧事', ['#1d3f73', '#e9a23b']),
  song('102', '晨光唱片', '城南旧事', ['#3a2a4d', '#f1c6a8']),
  song('103', '雨后电台', '白日梦', ['#20453c', '#d9e4c8']),
];
const playlist = { id: 'p1', name: '本期精选', coverUrl: tracks[0].coverUrl, description: '精选', tracks };
const favorite = song('201', '旧日航线', '城南旧事', ['#6b2737', '#f6d6b8']);
const similar: Record<string, ReturnType<typeof song>[]> = {
  '101': [song('301', '海边的唱机', '晚潮', ['#0f3b57', '#9fd3e6']), song('302', '霓虹慢车', '夜行者', ['#2b1d3f', '#ff7aa2'])],
  '201': [song('303', '远方来信', '纸飞机', ['#4a3b1f', '#f0d48a'])],
};

function wav() {
  const rate = 8000, n = rate * 30;
  const out = Buffer.alloc(44 + n * 2);
  out.write('RIFF'); out.writeUInt32LE(36 + n * 2, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
  out.writeUInt32LE(rate, 24); out.writeUInt32LE(rate * 2, 28); out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34); out.write('data', 36); out.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) out.writeInt16LE(Math.round(Math.sin(i / 9) * 3000), 44 + i * 2);
  return out;
}

async function backend(page: Page, opts: { busy?: number; noFavorites?: boolean } = {}) {
  const calls: string[] = [];
  /** 前几次相似曲请求回 503 */
  let busy = opts.busy ?? 0;
  const body = wav();
  await page.route('**/test-audio.wav', (route) => route.fulfill({ status: 200, contentType: 'audio/wav', body }));
  await page.route('**/api/**', (route) => {
    const p = new URL(route.request().url()).pathname;
    const id = p.split('/')[4];
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, data, message: 'ok', traceId: 'e2e' } });
    if (p.endsWith('/auth/refresh')) return route.fulfill({ status: 401, json: { code: 5203, message: '会话已过期', traceId: 'e2e', retryable: false } });
    if (p.endsWith('/discover/home')) return ok({ blocks: [], searchAssist: { defaultKeyword: '夜', hotKeywords: [], suggestions: [] } });
    if (p.endsWith('/search-assist')) return ok({ defaultKeyword: '夜', hotKeywords: [], suggestions: [] });
    if (p.includes('/playlist/')) return ok(playlist);
    if (p.endsWith('/similar')) {
      calls.push(id);
      if (busy > 0) {
        busy -= 1;
        return route.fulfill({ status: 503, headers: { 'Retry-After': '3' }, json: { code: 2003, message: '音乐服务有点忙', traceId: 'e2e', retryable: true } });
      }
      return ok({ seedId: id, tracks: similar[id] ?? [] });
    }
    if (p.endsWith('/quality-options')) return ok({ trackId: id, availableLevels: ['standard', 'exhigh'], fallbackMap: {} });
    if (p.endsWith('/play-url')) return ok({ trackId: id, url: '/test-audio.wav', preview: false, ttlSeconds: 600, access: 'free' });
    if (p.endsWith('/lyric')) return ok({ trackId: id, lines: [] });
    if (p.endsWith('/beats')) return route.fulfill({ status: 404, contentType: 'text/html', body: '<!doctype html><h1>404</h1>' });
    if (p.endsWith('/insight')) return ok({ trackId: id, creators: [], alternatives: [] });
    if (p.includes('/scene/')) return ok({ tags: [], resources: [] });
    return route.fulfill({ status: 404, json: { code: 404, message: '未匹配的测试接口', traceId: 'e2e' } });
  });
  await page.addInitScript((fav) => {
    if (sessionStorage.getItem('hb-seeded')) return;
    sessionStorage.setItem('hb-seeded', '1');
    localStorage.setItem('cph.library', JSON.stringify({ favorites: fav ? { [fav.id]: fav } : {}, favoriteOrder: fav ? [fav.id] : [], recent: [], revision: 0 }));
    localStorage.setItem('cph.settings.v2', JSON.stringify({ npMode: 'classic' }));
  }, opts.noFavorites ? null : favorite);
  return calls;
}

const queueIds = (page: Page) => page.evaluate(() => (JSON.parse(localStorage.getItem('cph.player.v2') || '{}').queue ?? []).map((t: { id: string }) => t.id));

test('turns on from the playing song, mixes discoveries and restores the queue on exit', async ({ page }) => {
  const calls = await backend(page);
  await page.goto('/#/playlist/p1');
  await page.getByRole('button', { name: '放上唱机' }).first().click();
  await expect.poll(() => queueIds(page)).toEqual(['101', '102', '103']);

  await page.getByRole('button', { name: '心动' }).first().click();
  // 开启动效：涟漪 + 字标
  await expect(page.locator('.hb-layer.hb-in')).toBeVisible();
  await expect(page.locator('.hb-title')).toHaveText('心动模式');
  await expect(page.locator('.hb-sub')).toHaveText('从《夜间列车》出发');
  // 手机底栏收起时模式键不显示，打开唱机才看得见
  await expect(page.locator('.t-heart')).toHaveCount(1);
  // 正在放的不换、熟歌穿插、发现曲在队尾
  await expect.poll(() => queueIds(page)).toEqual(['101', '301', '201', '303']);
  expect(calls.slice(0, 2)).toEqual(['101', '201']);
  await expect(page.locator('.hb-layer')).toHaveCount(0, { timeout: 4000 });

  // 手机上播放队列在唱机页里，先打开唱机
  await page.getByRole('button', { name: '打开正在播放' }).first().click();
  await expect(page.locator('.np-heart-note')).toHaveText('心动起点');
  await page.getByRole('button', { name: /播放队列/ }).click();
  const drawer = page.getByRole('complementary', { name: '播放队列' });
  await expect(drawer.locator('.hb-bar')).toContainText('从《夜间列车》出发');
  await expect(drawer.locator('.q-item').nth(1)).toContainText('和《夜间列车》相似');
  await expect(drawer.locator('.q-item').nth(2)).toContainText('来自收藏');
  await expect(drawer.locator('.q-item').nth(3)).toContainText('和《旧日航线》相似');
  await drawer.getByRole('button', { name: '关闭' }).click();

  await page.getByRole('button', { name: '下一首' }).first().click();
  await expect(page.locator('.np-heart-note')).toHaveText('和《夜间列车》相似');
  await page.getByRole('button', { name: '沉浸', exact: true }).click();
  const immersion = page.getByRole('region', { name: '沉浸播放' });
  await expect(immersion.locator('.heart-note')).toHaveText('和《夜间列车》相似');
  await expect(immersion.getByRole('button', { name: '暂停' })).toBeAttached();
  await immersion.getByRole('button', { name: '普通', exact: true }).click();
  await expect(page.locator('.np-heart-note')).toHaveText('和《夜间列车》相似');
  await page.locator('.np-heart').click();
  await expect(page.locator('.t-heart')).toHaveCount(0);
  // 正在放的发现曲插在原来那首后面，接着放原队列
  await expect.poll(() => queueIds(page)).toEqual(['101', '301', '102', '103']);
  await expect(page.locator('.np-heart-note')).toHaveCount(0);
});

test('waits for Retry-After when the recommender is busy, then asks once', async ({ page }) => {
  const calls = await backend(page, { busy: 2 });
  await page.goto('/#/playlist/p1');
  await page.getByRole('button', { name: '放上唱机' }).first().click();
  await expect.poll(() => queueIds(page)).toEqual(['101', '102', '103']);
  await page.getByRole('button', { name: '心动' }).first().click();
  // 两颗种子都被限流：先排上一首收藏，有歌可听
  await expect.poll(() => queueIds(page)).toEqual(['101', '201']);
  expect(calls).toEqual(['101', '201']);
  // 冷却期内不再去要
  await page.waitForTimeout(2000);
  expect(calls).toHaveLength(2);
  // Retry-After 到点只再试一次，补上发现曲
  await expect.poll(() => queueIds(page), { timeout: 6000 }).toEqual(['101', '201', '301', '303']);
  await page.waitForTimeout(1000);
  expect(calls).toEqual(['101', '201', '101', '201']);
});

test('a listener with no favorites can exit after two busy responses without losing the playing song', async ({ page }) => {
  const calls = await backend(page, { busy: Infinity, noFavorites: true });
  await page.goto('/#/playlist/p1');
  await page.getByRole('button', { name: '放上唱机' }).first().click();
  await expect.poll(() => queueIds(page)).toEqual(['101', '102', '103']);
  await page.getByRole('button', { name: '心动' }).first().click();
  await expect.poll(() => calls.length, { timeout: 7000 }).toBe(2);
  await page.waitForTimeout(3550);
  expect(calls).toEqual(['101', '101']);
  await expect.poll(() => queueIds(page)).toEqual(['101']);
  await page.getByRole('button', { name: '打开正在播放' }).first().click();
  await page.locator('.np-heart').click();
  await expect.poll(() => queueIds(page)).toEqual(['101', '102', '103']);
  await expect(page.locator('.t-heart')).toHaveCount(0);
});
