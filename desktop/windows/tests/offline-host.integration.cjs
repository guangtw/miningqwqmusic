// Build the portable host with: dotnet build desktop/windows/tests/Offline.Tests -c Release
// Run this file with node --test. All browser requests are intercepted and all .NET HTTP is synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('@playwright/test');

const site = 'https://echo.miningqwq.cn';
const prefix = '/__mining_offline__/';
const assets = path.join(__dirname, '../src/MiningQwQMusic/Assets');
const styles = path.join(__dirname, '../../../src/frontend/styles');
const dll = path.join(__dirname, 'Offline.Tests/bin/Release/net8.0/Offline.Tests.dll');

function host(mode, directory) {
  const child = spawn(process.env.DOTNET_EXECUTABLE || 'dotnet', [dll, mode, directory],
    { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error('Portable host exit ' + code)));
  });
  let tail = Promise.resolve();
  return {
    request(packet) {
      const reply = tail.then(async () => {
        child.stdin.write(JSON.stringify(packet) + '\n');
        const line = await lines.next();
        assert.equal(line.done, false, 'Portable host did not reply');
        return JSON.parse(line.value);
      });
      tail = reply.catch(() => {});
      return reply;
    },
    async close() {
      await tail;
      child.stdin.end();
      await closed;
    }
  };
}

async function withPlayer(online, directory, run) {
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking'] });
  const native = host(online ? 'browser-online' : 'browser-offline', directory);
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const ranges = [];
    const outside = [];
    const errors = [];
    await context.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== site) { outside.push(url.href); return route.abort(); }
      if (online && url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Fixture</title>' });
      if (url.pathname === prefix + 'index.html') return route.fulfill({
        path: path.join(assets, 'offline-shell.html'),
        headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy':
          "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; media-src 'self'; base-uri 'none'" } });
      if (url.pathname === prefix + 'offline-shell.js')
        return route.fulfill({ path: path.join(assets, 'offline-shell.js'), contentType: 'application/javascript' });
      if (['app.css', 'tokens.css', 'motion.css', 'refresh.css'].includes(url.pathname.slice(prefix.length)) && url.pathname.startsWith(prefix))
        return route.fulfill({ path: path.join(styles, path.basename(url.pathname)), contentType: 'text/css' });
      if (url.pathname.startsWith(prefix + 'media/')) {
        const range = await req.headerValue('range');
        const reply = await native.request({ type: 'media', url: url.href, method: req.method(), range });
        assert.equal(reply.ok, true, reply.error);
        const { status, length, mime, contentRange, bytes } = reply.result;
        ranges.push({ range, status, contentRange });
        const headers = { 'Content-Type': mime, 'Content-Length': String(length), 'Accept-Ranges': 'bytes' };
        if (contentRange) headers['Content-Range'] = contentRange;
        return route.fulfill({ status, headers, body: Buffer.from(bytes, 'base64') });
      }
      return route.abort();
    });
    await context.exposeBinding('nativePost', (_, packet) => native.request(packet));
    const bridge = await fs.readFile(path.join(assets, 'offline-bridge.js'), 'utf8');
    // Stand in only for WebView2's message delivery.
    await context.addInitScript({ content: `const channel = new EventTarget();
      channel.postMessage = async packet => {
        const reply = await window.nativePost(packet);
        channel.dispatchEvent(new MessageEvent('message', {data: {type: 'offline-response', id: packet.id, ...reply}}));
      };
      window.chrome ??= {};
      window.chrome.webview = channel;
      ` + bridge });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(site + (online ? '/' : prefix + 'index.html'));
    await page.waitForFunction(() => window.MiningOffline?.version === 1);
    await run(page, native, ranges);
    assert.deepEqual(outside, []);
    assert.deepEqual(errors, []);
  } finally {
    try { await browser.close(); }
    finally { await native.close(); }
  }
}

test('shipped bridge downloads then fresh browser and native processes play and seek the private file offline', { timeout: 90000 }, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'windows-offline-wire-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await withPlayer(true, directory, async (page, native) => {
    const track = { id: '3100', name: '合成录音', artist: '测试' };
    const id = await page.evaluate(async track => {
      const row = await window.MiningOffline.request('start', { kind: 'download', track, quality: 'lossless', unmeteredOnly: true });
      return row.id;
    }, track);
    await page.waitForFunction(async id => (await window.MiningOffline.request('list')).entries.some(row =>
      row.id === id && row.status === 'ready' && row.quality === 'lossless' && row.level === 'standard'), id);
    assert.deepEqual((await native.request({ type: 'http-counts' })).result, { metadata: 1, total: 2 });
  });
  await withPlayer(false, directory, async (page, native, ranges) => {
    await page.getByRole('button', { name: '播放 合成录音' }).click();
    await page.waitForFunction(() => audio.duration === 12 && audio.currentTime > 0.1);
    await page.getByRole('button', { name: '暂停', exact: true }).click();
    const bar = await page.getByRole('slider', { name: '播放进度' }).boundingBox();
    assert.ok(bar?.width > 40);
    await page.mouse.move(bar.x + 1, bar.y + bar.height / 2);
    await page.mouse.down();
    await page.mouse.move(bar.x + bar.width * 0.75, bar.y + bar.height / 2, { steps: 4 });
    await page.mouse.up();
    await page.waitForFunction(() => Math.abs(audio.currentTime - 9) < 0.2);
    assert.ok(ranges.some(r => r.status === 206 && r.range && r.contentRange.endsWith('/384044')));
    assert.deepEqual((await native.request({ type: 'http-counts' })).result, { metadata: 0, total: 0 });
    t.diagnostic('12 s / 384044 bytes; real 206 ' + ranges[0].contentRange + '; cold pointer seek ' +
      (await page.locator('audio').evaluate(el => el.currentTime.toFixed(2))) + ' s; cold native HTTP = 0');
  });
});
