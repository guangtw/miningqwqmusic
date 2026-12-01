import { expect, type Page } from '@playwright/test';

const cover = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="#1d3f73"/><rect y="120" width="200" height="80" fill="#e9a23b"/></svg>');
const tracks = [101, 102].map((id, i) => ({ id: String(id), name: ['夜间列车', '晨光唱片'][i], artists: [{ id: 'a1', name: '测试艺人' }], album: { id: 'b1', name: '城市夜曲', coverUrl: cover }, durationMs: 30000, coverUrl: cover }));
const playlist = { id: 'p1', name: '本期精选', coverUrl: cover, description: '精选', tracks };
const lines = ['夜车穿过沉睡的城', '窗外的灯一盏一盏地后退', '我把耳机调到最大声', '好像这样就能听见你'].map((text, i) => ({ timeMs: 300 + i * 2500, text }));

/** 30 秒测试音频，供浏览器真实解码和推进播放时间。 */
export function wav() {
  const rate = 8000;
  const n = rate * 30;
  const out = Buffer.alloc(44 + n * 2);
  out.write('RIFF'); out.writeUInt32LE(36 + n * 2, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
  out.writeUInt32LE(rate, 24); out.writeUInt32LE(rate * 2, 28); out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34); out.write('data', 36); out.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) out.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 220 * i / rate) * 2000), 44 + i * 2);
  return out;
}

export async function stubPlayback(page: Page) {
  const body = wav();
  await page.route('**/test-audio.wav', (route) => {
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
    if (p.endsWith('/insight')) return ok({ trackId: p.split('/')[4], creators: [], alternatives: [] });
    if (p.includes('/track/')) return ok(tracks[0]);
    if (p.includes('/scene/')) return ok({ tags: [], resources: [] });
    return route.fulfill({ status: 404, json: { code: 404, message: '未匹配的测试接口', traceId: 'e2e' } });
  });
}

export async function openImmersive(page: Page) {
  await page.getByRole('button', { name: '放上唱机' }).first().click();
  await page.getByRole('button', { name: '打开正在播放' }).first().click();
  const classic = page.getByRole('region', { name: '正在播放' });
  await classic.getByRole('button', { name: '沉浸', exact: true }).click();
  const panel = page.getByRole('region', { name: '沉浸播放' });
  await expect(panel).toBeVisible();
  return panel;
}
