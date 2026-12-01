// Chromium covers the shipped shell, HTMLAudioElement decoder and pointer/keyboard seek.
// The synthetic host here exercises the v1 wire, not WinUI or WebView2.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { chromium } = require('@playwright/test');
const assets = path.join(__dirname, '../src/MiningQwQMusic/Assets');
const styles = path.join(__dirname, '../../../src/frontend/styles');
const site = 'https://echo.miningqwq.cn';
const prefix = '/__mining_offline__/';
const ticket = 'a'.repeat(32);

function tone(seconds) {
  const rate = 16000;
  const dataBytes = seconds * rate * 2;
  const wav = Buffer.alloc(dataBytes + 44);
  wav.write('RIFF'); wav.writeUInt32LE(dataBytes + 36, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(2 * rate, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < rate * seconds; i++) wav.writeInt16LE(Math.round(1024 * Math.sin(i * 2 * Math.PI * 440 / rate)), 44 + i * 2);
  return wav;
}

test('cold shelf plays saved audio, seeks, manages files and returns to the site on reconnect', async t => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking']
  });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1100, height: 800 } });
  const wav = tone(31);
  const base = { name: '合成测试音', artist: '测试艺人', trackId: '1', durationMs: 31000, quality: 'lossless',
    level: 'exhigh', bytes: wav.length, writtenBytes: wav.length, status: 'ready', kind: 'download' };
  const entries = [{ ...base, id: 'download' }, { ...base, id: 'cached', kind: 'cache', trackId: '2' },
    { ...base, id: 'failure', name: '失败任务', status: 'failed', trackId: '3', error: 'interrupted' }];
  const calls = [];
  const mediaRanges = [];
  const foreign = [];
  let online = false;
  let cacheEnabled = false;
  let maxCacheBytes = 512 * 1024 * 1024;
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== site) { foreign.push(url.href); return route.abort(); }
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8',
      body: online ? '<h1>在线站点替身</h1>' : '<main><div><h1>当前离线</h1><p>网络已断开。你仍可以访问已缓存页面，恢复网络后可继续搜索和播放在线音乐。</p></div></main>' });
    if (url.pathname === prefix + 'index.html') return route.fulfill({ path: path.join(assets, 'offline-shell.html'),
      headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; media-src 'self'; base-uri 'none'" } });
    if (url.pathname === prefix + 'offline-shell.js') return route.fulfill({ path: path.join(assets, 'offline-shell.js'), contentType: 'text/javascript; charset=utf-8' });
    for (const name of ['app.css', 'tokens.css', 'refresh.css', 'motion.css']) {
      if (url.pathname === prefix + name) return route.fulfill({ path: path.join(styles, name), contentType: 'text/css' });
    }
    if (url.pathname === prefix + 'media/' + ticket) {
      const range = await route.request().headerValue('range');
      const match = /^bytes=(\d+)-(\d*)$/.exec(range || '');
      const first = match ? Number(match[1]) : 0;
      const last = match?.[2] ? Math.min(wav.length - 1, Number(match[2])) : wav.length - 1;
      const headers = { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', 'Content-Length': String(last - first + 1) };
      if (match) { mediaRanges.push(range); headers['Content-Range'] = 'bytes ' + first + '-' + last + '/' + wav.length; }
      return route.fulfill({ status: match ? 206 : 200, headers, body: wav.subarray(first, last + 1) });
    }
    return route.abort();
  });
  await context.exposeBinding('nativeOffline', (_, message) => {
    const { command, payload } = message;
    calls.push({ command, payload });
    switch (command) {
      case 'capabilities': return { version: 1, cacheEnabled, maxCacheBytes };
      case 'list': return { version: 1, cacheEnabled, maxCacheBytes, entries };
      case 'find': return { ...entries.find(row => row.id === payload.id), url: site + prefix + 'media/' + ticket };
      case 'set-cache': cacheEnabled = payload.enabled; maxCacheBytes = payload.maxBytes; return;
      case 'clear-cache': entries.splice(entries.findIndex(row => row.id === 'cached'), 1); return;
      case 'start': entries.find(row => row.trackId === payload.track.id).status = 'queued'; return;
      case 'remove': entries.splice(entries.findIndex(row => row.id === payload.id), 1); return;
      default: throw new Error('unexpected_command');
    }
  });
  const mockHost = `const channel = new EventTarget();
    channel.postMessage = async message => {
      const result = await window.nativeOffline(message);
      channel.dispatchEvent(new MessageEvent('message', {data:{type:'offline-response', id:message.id, ok:true, result}}));
    };
    window.chrome ??= {};
    window.chrome.webview = channel;`;
  await context.addInitScript({ content: mockHost + '\n' + readFileSync(path.join(assets, 'offline-bridge.js'), 'utf8') });
  const page = await context.newPage();
  page.on('dialog', dialog => dialog.accept());
  const scriptErrors = [];
  page.on('pageerror', error => scriptErrors.push(error.message));
  await page.goto(site + '/', { waitUntil: 'commit' });
  try { await page.locator('#library').waitFor({ timeout: 8000 }); }
  catch (error) { throw new Error([error.message, ...scriptErrors, JSON.stringify(calls)].join('\n')); }
  assert.equal(page.url(), site + prefix + 'index.html');
  assert.match(await page.locator('#rows').innerText(), /极高（所选无损）/);
  await page.getByRole('button', { name: '播放 合成测试音' }).click();
  await page.waitForFunction(() => document.querySelector('audio').currentTime > 0.15 && document.querySelector('audio').duration === 31);
  await page.getByRole('button', { name: '暂停', exact: true }).click();
  const bar = page.getByRole('slider', { name: '播放进度' });
  const bounds = await bar.boundingBox();
  assert.ok(bounds.width > 40);
  await page.mouse.move(bounds.x + 2, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width * 0.7, bounds.y + bounds.height / 2, { steps: 4 });
  await page.mouse.up();
  await page.waitForFunction(() => Math.abs(document.querySelector('audio').currentTime - 21.7) < 0.25);
  await bar.press('ArrowLeft');
  await page.waitForFunction(() => Math.abs(document.querySelector('audio').currentTime - 16.7) < 0.25);
  await page.getByRole('button', { name: '重试 失败任务' }).click();
  await page.getByRole('button', { name: '取消 失败任务' }).click();
  await page.getByRole('tab', { name: /缓存管理/ }).click();
  await page.getByRole('switch', { name: '自动缓存' }).click();
  await page.locator('[aria-checked="true"]#auto-cache').waitFor();
  await page.getByRole('spinbutton').fill('64');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('button', { name: '清空缓存', exact: true }).click();
  await page.getByRole('heading', { name: '还没有播放缓存' }).waitFor();
  assert.equal(cacheEnabled, true);
  assert.equal(maxCacheBytes, 64 * 1024 * 1024);
  assert.deepEqual(entries.map(row => row.id), ['download']);
  assert.deepEqual(calls.find(call => call.command === 'start').payload, {
    track: { id: '3', name: '失败任务', artist: '测试艺人' }, kind: 'download', quality: 'lossless', unmeteredOnly: true });
  assert.ok(mediaRanges.length > 0);
  await page.reload();
  await page.getByRole('button', { name: '播放 合成测试音' }).click();
  await page.waitForFunction(() => document.querySelector('audio').currentTime > 0.15);
  online = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.getByRole('heading', { name: '在线站点替身' }).waitFor();
  assert.deepEqual(foreign, []);
  assert.deepEqual(scriptErrors, []);
  t.diagnostic('decoded ' + wav.length + ' bytes / 31 s WAV; Range: ' + mediaRanges.join(', ') + '; pointer seek 21.7 s, keyboard seek 16.7 s');
});
