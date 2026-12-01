const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');

const source = readFileSync(path.join(__dirname, '../src/MiningQwQMusic/Assets/offline-bridge.js'), 'utf8');
function boot(origin = 'https://echo.miningqwq.cn', inFrame = false, options = {}) {
  const messages = [];
  const host = new EventTarget();
  host.postMessage = (message) => messages.push(message);
  const page = new EventTarget();
  page.top = inFrame ? {} : page;
  page.chrome = { webview: host };
  const navigation = [];
  const document = { readyState: options.readyState || 'complete', querySelector: () => options.title };
  vm.runInNewContext(source, {
    window: page, document, location: { origin, pathname: options.pathname || '/', replace: next => navigation.push(next) },
    crypto: { randomUUID }, Event, clearTimeout, setTimeout,
    addEventListener: page.addEventListener.bind(page)
  });
  function respond(message) { host.dispatchEvent(Object.assign(new Event('message'), { data: message })); }
  return { page, messages, respond, navigation, document };
}
const flush = () => new Promise(resolve => setImmediate(resolve));
const caps = { version: 1, cacheEnabled: false, maxCacheBytes: 536870912 };
test('main-frame origin and a native capabilities acknowledgement are both required', async () => {
  for (const [origin, frame] of [['http://echo.miningqwq.cn', false], ['https://echo.miningqwq.cn:444', false], ['https://echo.miningqwq.cn', true]]) {
    const { messages, page } = boot(origin, frame);
    assert.equal(messages.length, 0);
    assert.equal(page.MiningOffline, undefined);
  }
  const { page, respond, messages } = boot();
  assert.equal(page.MiningOffline, undefined);
  assert.equal(messages[0].command, 'capabilities');
  respond({ type: 'offline-response', id: messages[0].id, ok: true, result: { version: 1 } });
  await flush();
  assert.equal(page.MiningOffline, undefined);
  page.dispatchEvent(new Event('mining-offline-probe'));
  const ready = new Promise(resolve => page.addEventListener('mining-offline-ready', resolve, { once: true }));
  respond({ type: 'offline-response', id: messages[1].id, ok: true, result: caps });
  await ready;
  assert.equal(page.MiningOffline.version, 1);
  const first = page.MiningOffline.request('list');
  const second = page.MiningOffline.request('find', { id: 'entry' });
  const [list, find] = messages.slice(-2);
  respond({ type: 'command', id: list.id, ok: true, result: 0 });
  respond({ type: 'offline-response', id: find.id, ok: false, error: 'file_missing' });
  await assert.rejects(second, /file_missing/);
  respond({ type: 'offline-response', id: list.id, ok: true, result: { ...caps, entries: [] } });
  assert.equal((await first).entries.length, 0);
  const count = messages.length;
  await assert.rejects(page.MiningOffline.request('fetch-url', {}), /unsupported_command/);
  assert.equal(messages.length, count);
  const unfinished = page.MiningOffline.request('list');
  page.dispatchEvent(new Event('pagehide'));
  await assert.rejects(unfinished, /interrupted/);
});

test('only the shipped PWA fallback opens the saved shelf once DOM and handshake are both ready', async () => {
  const exact = { textContent: '当前离线', nextElementSibling: { tagName: 'P', textContent: '网络已断开。你仍可以访问已缓存页面，恢复网络后可继续搜索和播放在线音乐。' } };
  for (const [title, pathname, readyState, expected] of [
    [exact, '/', 'loading', true],
    [exact, '/offline', 'complete', true],
    [exact, '/__mining_offline__/index.html', 'complete', false],
    [{ ...exact, textContent: '暂时无法打开' }, '/', 'complete', false],
    [{ ...exact, nextElementSibling: { tagName: 'P', textContent: '其他页面' } }, '/', 'complete', false],
  ]) {
    const { page, messages, respond, navigation, document } = boot(undefined, false, { title, pathname, readyState });
    assert.deepEqual(navigation, []);
    respond({ type: 'offline-response', id: messages[0].id, ok: true, result: caps });
    await flush();
    if (readyState === 'loading') {
      assert.deepEqual(navigation, []);
      document.readyState = 'interactive';
      page.dispatchEvent(new Event('DOMContentLoaded'));
    }
    assert.deepEqual(navigation, expected ? ['/__mining_offline__/index.html'] : []);
  }
});
