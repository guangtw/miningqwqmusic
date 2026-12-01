// node desktop/harmonyos/offline/build.cjs
// With Playwright Chromium installed (or CHROMIUM_PATH set):
// node --test desktop/harmonyos/tests/offline-integration-browser.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium, expect } = require('@playwright/test');
const { createKits, createTransport, loadArkModules } = require('./offline-integration-host.cjs');
const site = 'https://echo.miningqwq.cn';
const rawfile = path.resolve(__dirname, '../entry/src/main/resources/rawfile/saved.html');

class ResourceResponse {
  setResponseCode(value) { this.status = value; }
  setReasonMessage() {}
  setResponseMimeType(value) { this.mime = value; }
  setResponseEncoding(value) { this.encoding = value; }
  setResponseHeader(value) {
    this.headers = Object.fromEntries(value.map(({ headerKey, headerValue }) => [headerKey, headerValue]));
  }
  setResponseData(value) { this.data = value; }
  fulfill(route) {
    const headers = { ...this.headers, 'Content-Type': this.mime + (this.encoding ? '; charset=' + this.encoding : '') };
    let body;
    if (typeof this.data === 'number') {
      try { body = fs.readFileSync(this.data); } finally { fs.closeSync(this.data); }
    } else body = Buffer.from(this.data);
    return route.fulfill({ status: this.status, headers, body });
  }
}

function arkRequest(request, page) {
  return { getRequestUrl: () => request.url(), getRequestMethod: () => request.method(),
    isMainFrame: () => request.isNavigationRequest() && request.frame() === page.mainFrame(),
    getRequestHeader: () => Object.entries(request.headers()).map(([headerKey, headerValue]) => ({ headerKey, headerValue })) };
}

// Raw messages cross the Playwright process boundary. Both the application
// receiver and its code on the native side use a real browser MessageChannel.
async function browserController(page) {
  let current;
  let next = 0;
  const errors = [];
  await page.exposeBinding('__hostToArk', ({ frame }, key, raw) => {
    if (frame === page.mainFrame() && key === current?.key) return current.receive(raw);
  });
  return {
    errors,
    getUrl: () => page.url(),
    runJavaScript: source => page.evaluate(source),
    createWebMessagePorts() {
      const key = ++next;
      current = { key };
      const native = {
        onMessageEvent(receive) { current.receive = receive; },
        postMessageEvent(raw) {
          page.evaluate(({ raw, key }) => {
            if (window.__testHostPort?.key === key) window.__testHostPort.port.postMessage(raw);
          }, { raw, key }).catch(e => errors.push(e.message));
        },
        close() { if (current?.key === key) current = undefined; },
      };
      return [native, { key, close() {} }];
    },
    postMessage(label, ports, origin) {
      page.evaluate(({ label, key, origin }) => {
        const pair = new MessageChannel();
        pair.port1.onmessage = message => window.__hostToArk(key, message.data);
        window.__testHostPort = { key, port: pair.port1 };
        window.postMessage(label, origin, [pair.port2]);
      }, { label, key: ports[0].key, origin }).catch(e => errors.push(e.message));
    },
  };
}

test('generated shelf decodes and seeks a file saved through the online bridge, clears cache and returns to the site', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harmony-browser-bridge-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  let page = await context.newPage();
  let controller = await browserController(page);
  global.WebResourceResponse = ResourceResponse;
  t.after(() => { delete global.WebResourceResponse; });
  const kits = createKits();
  const transport = createTransport(kits);
  const load = loadArkModules(kits);
  const { OfflineChannel, SAVED_PAGE } = load('./OfflineChannel');
  const { OfflineService } = load('./OfflineService');
  const { OfflineStore } = load('./OfflineStore');
  const { OfflineMedia } = load('./OfflineMedia');
  const { savedResponse } = load('./OfflineDocument');
  const fixture = transport.add('501', { durationMs: 20000 });
  const saved = fs.readFileSync(rawfile);
  let store, service, media, channel, cold, returning;
  function boot(isCold) {
    channel?.reset();
    service?.close();
    cold = isCold;
    store = new OfflineStore(directory);
    service = new OfflineService(store, site);
    media = new OfflineMedia(site, store);
    channel = new OfflineChannel(controller, service, media, cold, () => {
      // ArkUI recreates the online Web on reconnect. This adapter only replaces
      // that top-level Web lifecycle and the ArkWeb callbacks.
      returning = (async () => {
        boot(false);
        await page.goto(site + '/');
        await channel.connect();
      })();
    });
  }
  t.after(() => { channel?.reset(); service?.close(); });

  const mediaLoads = [], offlineDocumentLoads = [], unexpected = [];
  let failedOnlineLoads = 0;
  await context.route('**/*', async route => {
    const req = route.request();
    const request = arkRequest(req, page);
    const resource = media.intercept(request);
    if (resource) {
      mediaLoads.push({ status: resource.status, size: Number(resource.headers['Content-Length']) });
      return resource.fulfill(route);
    }
    if (cold) {
      const response = savedResponse(request, saved);
      if (response?.status === 200) offlineDocumentLoads.push(req.url());
      if (!response || response.status >= 400) unexpected.push(req.url());
      return response ? response.fulfill(route) : route.abort();
    }
    if (req.url() === site + '/') {
      if (transport.network.online) return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<meta charset="utf-8"><title>Online fixture</title><main>唱片行联调站点</main>' });
      failedOnlineLoads++;
      return route.abort('internetdisconnected');
    }
    unexpected.push(req.url());
    return route.abort();
  });

  boot(false);
  await page.goto(site + '/');
  await channel.connect();
  await page.waitForFunction(() => window.MiningOffline?.version === 1);
  const ids = await page.evaluate(async source => {
    const { request } = window.MiningOffline;
    const track = { id: '501', name: '合成唱片', artist: 'PCM fixture' };
    const common = { quality: 'lossless', track, source, unmeteredOnly: true };
    await request('set-cache', { enabled: true, maxBytes: 64 * 1024 * 1024 });
    const download = await request('start', { ...common, kind: 'download' });
    const cache = await request('start', { ...common, kind: 'cache' });
    return [download.id, cache.id];
  }, fixture.source);
  await expect.poll(() => page.evaluate(async () => {
    const { entries } = await window.MiningOffline.request('list');
    return entries.filter(row => row.status === 'ready').map(row => row.id).sort();
  })).toEqual(ids.sort());

  const previousCalls = transport.calls.length;
  transport.network.online = false;
  await context.setOffline(true);
  await assert.rejects(page.reload(), /ERR_INTERNET_DISCONNECTED/);
  assert.equal(failedOnlineLoads, 1);
  // The ArkUI surface is keyed by online/cold mode and creates a new Web.
  channel.reset();
  await page.close();
  page = await context.newPage();
  controller = await browserController(page);
  boot(true);
  await page.goto(SAVED_PAGE);
  await channel.connect();
  const track = page.getByRole('article').filter({ hasText: '合成唱片' });
  await expect(track).toContainText('极高 · 所选 无损');
  await track.getByRole('button', { name: '播放 合成唱片' }).click();
  const audio = page.locator('audio');
  await expect.poll(() => audio.evaluate(el => el.duration)).toBe(20);
  await expect.poll(() => audio.evaluate(el => el.currentTime)).toBeGreaterThan(0);
  await page.getByRole('button', { name: '暂停', exact: true }).click();
  const slider = page.getByRole('slider', { name: '播放进度' });
  const bounds = await slider.boundingBox();
  assert.ok(bounds);
  await page.mouse.click(bounds.x + bounds.width * .65, bounds.y + bounds.height / 2);
  await expect.poll(() => audio.evaluate(el => el.currentTime)).toBeGreaterThan(11);
  const position = await audio.evaluate(el => el.currentTime);
  await page.getByRole('button', { name: '缓存管理' }).click();
  await page.getByRole('button', { name: '清空播放缓存' }).click();
  await expect(page.getByText('还没有播放缓存')).toBeVisible();
  await page.getByRole('button', { name: '下载管理' }).click();
  await expect(track).toContainText('可离线播放');
  assert.equal(store.list().entries.length, 1);
  await track.getByRole('button', { name: '删除' }).click();
  await expect(page.getByText('还没有下载')).toBeVisible();
  assert.equal(store.list().entries.length, 0);
  assert.deepEqual(offlineDocumentLoads, [SAVED_PAGE]);
  assert.ok(mediaLoads.some(row => (row.status === 200 || row.status === 206) && row.size === fixture.body.length));
  assert.equal(transport.calls.length, previousCalls);

  transport.network.online = true;
  await context.setOffline(false);
  await page.getByRole('button', { name: '返回唱片行' }).click();
  await expect(page.getByText('唱片行联调站点')).toBeVisible();
  await returning;
  await page.waitForFunction(() => window.MiningOffline?.version === 1);
  assert.equal(page.url(), site + '/');
  assert.deepEqual(unexpected, []);
  assert.deepEqual(controller.errors.filter(msg => !msg.includes('Execution context was destroyed')), []);
  t.diagnostic('WAV duration 20s, paused seek ' + position.toFixed(2) + 's, media ' + JSON.stringify(mediaLoads) +
    ', cold RCP calls ' + (transport.calls.length - previousCalls) + ', unexpected routes ' + unexpected.length);
});
