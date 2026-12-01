// Run node desktop/harmonyos/offline/build.cjs before this test. The bridge is a fixture.
// Chromium decodes a generated PCM WAV and seeks in the production rawfile page.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium, expect } = require('@playwright/test');
const rawfile = path.resolve(__dirname, '../entry/src/main/resources/rawfile/saved.html');
const pageUrl = 'https://offline.invalid/saved.html';
const mediaPrefix = 'https://echo.miningqwq.cn/__mining_offline_media/';

function tone() {
  const rate = 8000;
  const frames = 20 * rate;
  const bytes = Buffer.alloc(44 + frames * 2);
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24); bytes.writeUInt32LE(rate * 2, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36);
  bytes.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) bytes.writeInt16LE(Math.round(2000 * Math.sin(2 * Math.PI * 440 * i / rate)), 44 + i * 2);
  return bytes;
}

test('packaged saved.html gates the shelf, plays and seeks a validated file, and manages records', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, offline: true });
  const audio = tone();
  const page = await context.newPage();
  const unexpected = [], mediaRequests = [];
  await context.route('**/*', async route => {
    const request = route.request();
    if (request.url() === pageUrl) return route.fulfill({ path: rawfile, contentType: 'text/html; charset=utf-8' });
    if (request.url() !== mediaPrefix + 'track1') {
      unexpected.push(request.url()); return route.abort();
    }
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers().range || '');
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Number(range[2]) : audio.length - 1;
    mediaRequests.push({ start, end });
    const headers = { 'content-type': 'audio/wav', 'accept-ranges': 'bytes' };
    if (range) headers['content-range'] = 'bytes ' + start + '-' + end + '/' + audio.length;
    return route.fulfill({ status: range ? 206 : 200, headers, body: audio.subarray(start, end + 1) });
  });
  await page.addInitScript(({ mediaPrefix, bytes }) => {
    const base = { trackId: '1234', name: '合成音频', artist: '本地测试', quality: 'lossless', level: 'exhigh',
      durationMs: 20000, bytes, writtenBytes: bytes, status: 'ready', kind: 'download' };
    const initial = [
      { ...base, id: 'd1' }, { ...base, kind: 'cache', id: 'c1' },
      { ...base, id: 'd2', trackId: '2222', name: '队列测试', writtenBytes: 100, status: 'transferring' },
      { ...base, id: 'd3', trackId: '3333', name: '重试测试', writtenBytes: 0, status: 'failed', error: 'interrupted' },
    ];
    const state = JSON.parse(localStorage.getItem('fixture') || 'null') ||
      { version: 1, cacheEnabled: false, maxCacheBytes: 512 * 1024 * 1024, entries: initial };
    window.fixture = state; window.calls = [];
    window.recordStoreMedia = {
      metadataChanged: value => { window.card = JSON.parse(value); },
      webPlayback: (playing, position, duration) => { window.transport = { playing, position, duration }; },
    };
    window.harmonyOfflineSite = { reconnect: () => window.calls.push(['reconnect']) };
    const bridge = { version: 1, async request(command, payload) {
      window.calls.push([command, payload]);
      let result;
      if (command === 'capabilities' || command === 'list') result = state;
      else if (command === 'find') {
        const row = state.entries.find(r => r.id === payload.id && r.trackId === payload.trackId && r.quality === payload.quality);
        result = row && { ...row, url: mediaPrefix + 'track1' };
      } else if (command === 'remove') state.entries = state.entries.filter(row => row.id !== payload.id);
      else if (command === 'clear-cache') state.entries = state.entries.filter(row => row.kind !== 'cache');
      else if (command === 'start') {
        const row = state.entries.find(row => row.trackId === payload.track.id && row.status === 'failed');
        if (!row || payload.source || !payload.unmeteredOnly) throw Error('unsupported_source');
        row.status = 'queued';
      } else if (command === 'set-cache') {
        state.cacheEnabled = payload.enabled; state.maxCacheBytes = payload.maxBytes;
      } else throw Error('unsupported_client');
      localStorage.setItem('fixture', JSON.stringify(state));
      return structuredClone(result);
    } };
    // Old ArkWeb versions inject after the first paint.
    setTimeout(() => { if (!location.hash) window.MiningOffline = bridge; }, 100);
  }, { mediaPrefix, bytes: audio.length });
  await page.goto(pageUrl + '#unsupported');
  await expect(page.getByText('离线曲库暂不可用。')).toBeVisible();
  await expect(page.getByRole('button', { name: '下载管理' })).toHaveCount(0);
  await page.goto(pageUrl); await page.reload();
  const track = page.getByRole('article').filter({ hasText: '合成音频' });
  await expect(track).toContainText('极高 · 所选 无损');
  await track.getByRole('button', { name: '播放 合成音频' }).click();
  const slider = page.getByRole('slider', { name: '播放进度' });
  await expect(slider).toBeVisible();
  await expect.poll(() => page.locator('audio').evaluate(el => el.duration)).toBe(20);
  await expect.poll(() => page.locator('audio').evaluate(el => el.currentTime)).toBeGreaterThan(0);
  await page.getByRole('button', { name: '暂停', exact: true }).click();
  const box = await slider.boundingBox();
  await page.mouse.click(box.x + box.width * 0.6, box.y + box.height / 2);
  await expect.poll(() => page.locator('audio').evaluate(el => el.currentTime)).toBeGreaterThan(11);
  await page.evaluate(() => { window.echoMusicCommand('seekto', 3); window.echoMusicCommand('play'); });
  await expect.poll(() => page.locator('audio').evaluate(el => !el.paused && el.currentTime >= 3 && el.currentTime < 8)).toBe(true);
  await page.evaluate(() => window.echoMusicCommand('pause'));
  await expect.poll(() => page.locator('audio').evaluate(el => el.paused)).toBe(true);
  await expect.poll(() => page.evaluate(() => window.card)).toEqual({ title: '合成音频', artist: '本地测试', album: '', cover: '', lyric: '' });
  await expect.poll(() => page.evaluate(() => window.transport?.duration)).toBe(20000);
  await expect.poll(() => page.evaluate(() => window.transport?.playing)).toBe(false);
  const partial = page.getByRole('article').filter({ hasText: '队列测试' });
  await expect(partial.getByRole('progressbar')).toHaveAttribute('value', '100');
  await page.evaluate(() => { window.fixture.entries.find(row => row.id === 'd2').writtenBytes = 12000; });
  await expect(partial.getByRole('progressbar')).toHaveAttribute('value', '12000');
  await partial.getByRole('button', { name: '取消' }).click(); await expect(partial).toHaveCount(0);
  const failed = page.getByRole('article').filter({ hasText: '重试测试' });
  await failed.getByRole('button', { name: '重试' }).click(); await expect(failed).toContainText('排队中');
  await page.getByRole('button', { name: '缓存管理' }).click();
  const toggle = page.getByRole('switch', { name: '自动缓存' });
  await toggle.click(); await expect(toggle).toHaveAttribute('aria-checked', 'true');
  const limit = page.getByLabel('容量上限（MiB）');
  await limit.fill('64'); await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.fixture.maxCacheBytes)).toBe(64 * 1024 * 1024);
  await page.getByRole('button', { name: '清空播放缓存' }).click();
  await expect(page.getByText('还没有播放缓存')).toBeVisible();
  await page.reload(); await expect(track).toBeVisible();
  await track.getByRole('button', { name: '播放 合成音频' }).click();
  await expect.poll(() => page.locator('audio').evaluate(el => el.duration)).toBe(20);
  await track.getByRole('button', { name: '删除' }).click(); await expect(track).toHaveCount(0);
  await expect(page.locator('audio')).not.toHaveAttribute('src', /.+/);
  await expect(page.getByRole('link', { name: '更改网站地址' })).toHaveAttribute('href', '/.well-known/mining-harmony-connection-settings');
  await page.getByRole('button', { name: '返回唱片行' }).click();
  assert.ok(await page.evaluate(() => window.calls.some(([command]) => command === 'reconnect')));
  assert.ok(mediaRequests.length > 0);
  assert.deepEqual(unexpected, []);
});
