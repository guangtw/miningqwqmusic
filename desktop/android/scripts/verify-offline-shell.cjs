// Run from a checkout with npm ci and Playwright Chromium installed.
// CHROMIUM_PATH may point to a system Chromium. No site or CDN traffic is needed.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const { chromium } = require('playwright');

const assets = join(__dirname, '../app/src/main/assets');
const shell = readFileSync(join(assets, 'android-shell.js'), 'utf8');
const offlinePage = readFileSync(join(assets, 'android-offline.html'), 'utf8');
const origin = 'https://echo.miningqwq.cn';
const entryPath = '/__android/offline';
const mediaPath = '/__android/audio/';
const MiB = 1024 * 1024;

// A synthetic mono PCM recording. Chromium uses its own WAV decoder and media clock.
function makeTone() {
  const rate = 8000;
  const samples = rate * 12;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(2000 * Math.sin(2 * Math.PI * i * 440 / rate)), 44 + 2 * i);
  return wav;
}

const wave = makeTone();
const source = {
  url: 'https://m1.music.126.net/synthetic-test-only',
  mime: 'audio/wav', durationMs: 12000, bytes: wave.length, level: 'higher',
  md5: createHash('md5').update(wave).digest('hex'),
};
function entry(n, kind, status) {
  return {
    id: '00000000-0000-4000-8000-' + String(n).padStart(12, '0'), trackId: String(n),
    kind, status, quality: 'lossless', level: 'higher', name: '测试录音 ' + n, artist: '离线测试',
    durationMs: 12000, mime: 'audio/wav', bytes: wave.length,
    writtenBytes: status === 'ready' ? wave.length : status === 'transferring' ? 96022 : 0,
    error: status === 'failed' ? 'interrupted' : undefined, createdAt: n, lastUsedAt: n,
  };
}

async function run() {
  const download = entry(1, 'download', 'ready');
  const cache = entry(2, 'cache', 'ready');
  const active = entry(3, 'download', 'transferring');
  const failed = entry(4, 'download', 'failed');
  let rows = [download, cache, active, failed];
  const settings = { version: 1, cacheEnabled: false, maxCacheBytes: 512 * MiB };
  const commands = [];
  const blocked = [];
  const ranges = [];
  const errors = [];
  let badFind = false;
  let eligible = false;
  let retryQueries = 0;
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined, headless: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
    // Deny every request except the bundled page, the fake home, the synthetic audio and the one
    // metadata endpoint. None of these routes ever reaches the network.
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin === origin) {
        if (url.pathname === entryPath) return route.fulfill({ contentType: 'text/html; charset=utf-8', body: offlinePage });
        if (url.pathname === '/') return route.fulfill({ body: '<main>在线站点夹具</main>', contentType: 'text/html' });
        if (url.pathname === '/api/music/track/4/download-url') {
          assert.equal(url.searchParams.get('level'), failed.quality);
          assert.equal(url.searchParams.get('offline'), 'android');
          retryQueries++;
          return route.fulfill({ json: { code: 0, data: { trackId: failed.trackId, sourceTrackId: failed.trackId, level: source.level,
            preview: !eligible, offline: eligible ? source : undefined } } });
        }
        if ([download, cache].some(row => url.pathname === mediaPath + row.id)) {
          const header = route.request().headers().range;
          if (!header) return route.fulfill({ contentType: 'audio/wav', body: wave });
          const match = /^bytes=(\d+)-(\d*)$/.exec(header);
          assert.ok(match, 'expected one valid media range');
          const start = Number(match[1]);
          const end = match[2] ? Math.min(Number(match[2]), wave.length - 1) : wave.length - 1;
          assert.ok(start <= end && start >= 0);
          ranges.push(header);
          return route.fulfill({ status: 206, headers: {
            'Content-Type': 'audio/wav', 'Content-Range': 'bytes ' + start + '-' + end + '/' + wave.length,
            'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store',
          }, body: wave.subarray(start, end + 1) });
        }
      }
      blocked.push(url.origin + url.pathname);
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    page.on('pageerror', error => errors.push(error.message));
    await page.exposeFunction('fixtureCommand', async message => {
      const command = message.type;
      if (!command.startsWith('offline-')) return;
      commands.push(message);
      switch (command) {
        case 'offline-capabilities': return { ...settings };
        case 'offline-list': return { ...settings, entries: rows };
        case 'offline-find': {
          const row = rows.find(item => item.id === message.id && item.trackId === message.trackId &&
            item.quality === message.quality && item.status === 'ready');
          return row ? { ...row, url: badFind ? 'https://invalid.example/test.wav' : origin + mediaPath + row.id } : {};
        }
        case 'offline-remove':
          rows = rows.filter(item => item.id !== message.id);
          return {};
        case 'offline-clear-cache':
          rows = rows.filter(item => item.kind !== 'cache');
          return {};
        case 'offline-set-cache':
          settings.cacheEnabled = message.enabled;
          settings.maxCacheBytes = message.maxBytes;
          return { ...settings };
        case 'offline-start':
          assert.equal(message.kind, 'download');
          assert.equal(message.quality, failed.quality);
          assert.equal(String(message.track.id), failed.trackId);
          assert.deepEqual(message.source, source);
          assert.equal(message.unmeteredOnly, true);
          failed.status = 'queued';
          return failed;
        default: throw new Error('Unexpected bridge command ' + command);
      }
    });
    function installFixture() {
      window.MiningAndroid = {
        async postMessage(message) {
          const request = JSON.parse(message);
          try {
            const data = await window.fixtureCommand(request);
            if (request.ack) this.onmessage({ data: JSON.stringify({ ack: request.ack, ok: true, data }) });
          } catch (error) {
            if (request.ack) this.onmessage({ data: JSON.stringify({ ack: request.ack, ok: false, error: 'invalid_request' }) });
            throw error;
          }
        },
      };
    }
    const row = item => page.locator('li[data-entry-id="' + item.id + '"]');
    const action = (item, name) => row(item).locator('button[data-action="' + name + '"]');
    async function confirm() { await page.locator('#confirm-action').click(); }

    // First visit lacks WebView's document-start injection; only expose supported UI after ACK.
    await page.goto(origin + entryPath);
    assert.equal(await page.locator('#library').isVisible(), false);
    await page.evaluate(installFixture);
    await page.evaluate(shell);
    await page.locator('#library').waitFor();
    assert.equal(commands[0].type, 'offline-capabilities');
    assert.ok(commands.some(item => item.type === 'offline-list'));
    assert.match(await row(download).innerText(), /较高/);
    assert.match(await row(download).innerText(), /无损/);
    assert.match(await row(active).innerText(), /50%|50 %/);
    assert.equal(await action(active, 'play').count(), 0);
    assert.equal(await page.locator('#downloads li[data-entry-id]').count(), 3);
    console.log('PASS deferred bridge handshake, separate lists, requested/actual quality and native progress');

    badFind = true;
    await action(download, 'play').click();
    await page.getByRole('status').filter({ hasText: '本地文件已不存在' }).waitFor();
    assert.equal(await page.locator('#player').getAttribute('src'), null);
    // The second click is also a round trip through the real JS bridge.
    assert.ok(commands.some(item => item.type === 'offline-find'));
    badFind = false;
    await action(download, 'play').click();
    await page.waitForFunction(() => {
      const audio = document.querySelector('#player');
      if (audio.paused || audio.currentTime <= 0.05 || Math.abs(audio.duration - 12) >= 0.01) return false;
      document.querySelector('#toggle').click();
      return audio.paused;
    });
    const slider = page.getByRole('slider', { name: '播放进度' });
    await slider.press('Home');
    const before = 0;
    await slider.press('ArrowRight');
    await page.waitForFunction(start => document.querySelector('#player').currentTime >= start + 4.8, before);
    const sought = await page.locator('#player').evaluate(audio => audio.currentTime);
    assert.ok(sought < before + 6);
    // Exercise the same pointer capture and release used to drag the thumb on a phone.
    await slider.scrollIntoViewIfNeeded();
    const box = await slider.boundingBox();
    await page.mouse.move(box.x + box.width * 0.45, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.65, box.y + box.height / 2, { steps: 4 });
    await page.mouse.up();
    await page.waitForFunction(() => {
      const time = document.querySelector('#player').currentTime;
      return time > 7.6 && time < 8.2;
    });
    const dragged = await page.locator('#player').evaluate(audio => audio.currentTime);
    assert.ok(ranges.length > 0);
    await page.locator('#toggle').click();
    await page.evaluate(() => window.dispatchEvent(new Event('mining-offline-online')));
    await page.waitForFunction(start => document.querySelector('#player').currentTime > start + 0.2, dragged);
    assert.equal(new URL(page.url()).pathname, entryPath);
    console.log('PASS synthetic WAV decoded (12 s), seeked to ' + sought.toFixed(2) + ' s, pointer dragged to ' + dragged.toFixed(2) + ' s; ' + ranges.join(', ') + '; playback survived reconnect');

    await action(active, 'remove').click();
    await confirm();
    await row(active).waitFor({ state: 'detached' });
    await Promise.all([
      page.waitForResponse(response => response.url().includes('/download-url')),
      action(failed, 'retry').click(),
    ]);
    await page.getByRole('status').filter({ hasText: '这首歌没有可保存的完整音源' }).waitFor();
    assert.equal(commands.some(item => item.type === 'offline-start'), false);
    eligible = true;
    await action(failed, 'retry').click();
    await action(failed, 'retry').waitFor({ state: 'detached' });
    assert.equal(retryQueries, 2);
    assert.equal(commands.filter(item => item.type === 'offline-start').length, 1);
    console.log('PASS cancel, refused preview, retry resolves verified download metadata again');

    await page.locator('#tab-cache').click();
    await row(cache).waitFor();
    assert.equal(await page.locator('#cache li[data-entry-id]').count(), 1);
    await page.locator('#cache-enabled').click();
    await page.locator('#cache-limit').fill('256');
    await page.locator('#save-cache').click();
    await confirm();
    await page.getByRole('status').filter({ hasText: '缓存上限已保存' }).waitFor();
    assert.equal(settings.maxCacheBytes, 256 * MiB);
    assert.equal(settings.cacheEnabled, true);
    await page.locator('#clear-cache').click();
    await confirm();
    await row(cache).waitFor({ state: 'detached' });
    await page.locator('#tab-downloads').click();
    await row(download).waitFor();
    assert.ok(rows.some(item => item.id === download.id));
    console.log('PASS cache budget, enable, clear independent of saved downloads');

    // Fresh document, persistent fake native index. This is browser coverage, not a device restart.
    await page.addInitScript({ content: '(' + installFixture.toString() + ')();\n' + shell });
    await page.reload();
    await row(download).waitFor();
    await action(download, 'remove').click();
    await page.locator('#cancel-action').click();
    assert.ok(await row(download).isVisible());
    await action(download, 'remove').click();
    await confirm();
    await row(download).waitFor({ state: 'detached' });
    assert.equal(rows.some(item => item.id === download.id), false);
    await page.evaluate(() => window.dispatchEvent(new Event('mining-offline-online')));
    await page.waitForURL(origin + '/');
    // The EQ decoder calls play() before promotion. A lock-screen seek and status
    // must still go to the old owner until the site commits its handoff.
    const clocks = await page.evaluate(async uri => {
      navigator.mediaSession.setActionHandler('play', () => {});
      const main = Object.assign(new Audio(uri), { miningTransportOwner: true, muted: true });
      const probe = Object.assign(new Audio(uri), { miningTransportOwner: false, muted: true });
      const reports = [];
      const send = window.MiningAndroid.postMessage.bind(window.MiningAndroid);
      window.MiningAndroid.postMessage = data => {
        const report = JSON.parse(data);
        if (report.type === 'playback') reports.push(report);
        return send(data);
      };
      const seek = async (owner, target) => {
        const done = new Promise(resolve => owner.addEventListener('seeked', resolve, { once: true }));
        window.dispatchEvent(new CustomEvent('android-media-command', { detail: { action: 'seek', position: target } }));
        await Promise.race([done, new Promise((_, reject) => setTimeout(() => reject(Error('Wrong seek target')), 2000))]);
        return reports.at(-1).position;
      };
      await main.play();
      main.pause();
      await probe.play();
      probe.pause();
      const before = [await seek(main, 4000), probe.currentTime];
      main.miningTransportOwner = false;
      probe.miningTransportOwner = true;
      window.dispatchEvent(new CustomEvent('mining-transport-owner', { detail: probe }));
      const after = [await seek(probe, 8000), main.currentTime];
      main.removeAttribute('src'); probe.removeAttribute('src');
      main.load(); probe.load();
      return { before, after };
    }, 'data:audio/wav;base64,' + wave.toString('base64'));
    assert.equal(clocks.before[0], 4000);
    assert.ok(clocks.before[1] < 1);
    assert.deepEqual(clocks.after, [8000, 4]);
    console.log('PASS media seek and position follow the output owner before and after decoder promotion');
    // A native object alone does not enable the page. Reject an incompatible capability response.
    settings.version = 2;
    const priorLists = commands.filter(item => item.type === 'offline-list').length;
    const priorCaps = commands.filter(item => item.type === 'offline-capabilities').length;
    await page.goto(origin + entryPath);
    await page.waitForLoadState('networkidle');
    assert.ok(commands.filter(item => item.type === 'offline-capabilities').length > priorCaps);
    assert.equal(await page.locator('#library').isVisible(), false);
    assert.equal(commands.filter(item => item.type === 'offline-list').length, priorLists);
    console.log('PASS incompatible native capability response keeps offline controls hidden');
    assert.deepEqual(blocked, []);
    assert.deepEqual(errors, []);
    console.log('PASS fresh offline document recovered library; idle reconnect returned home; zero external requests');
    await context.close();
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
