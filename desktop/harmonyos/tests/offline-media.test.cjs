// Linux adapter test. The browser decodes a synthetic PCM file while the ArkWeb
// request/response objects and CoreFileKit methods are represented by host adapters.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const crypto = require('node:crypto');
const { transformSync } = require('esbuild');

class WebResponse {
  setResponseHeader(headers) {
    this.headers = Object.fromEntries(headers.map(h => [h.headerKey.toLowerCase(), h.headerValue]));
  }
  setResponseCode(code) { this.code = code; }
  setReasonMessage() {}
  setResponseEncoding() {}
  setResponseMimeType(mime) { this.mime = mime; }
  setResponseData(data) { this.data = data; }
}

const kits = {
  './PlaybackLog': { PlaybackLog: { event() {}, progress() {} } },
  '@kit.BasicServicesKit': { deviceInfo: { sdkApiVersion: 21 } },
  '@kit.ArkTS': { util: { generateRandomUUID: crypto.randomUUID } },
  '@kit.CoreFileKit': { fileIo: {
    readSync(fd, buffer, options) {
      return fs.readSync(fd, Buffer.from(buffer), 0, options.length, options.offset);
    },
    closeSync(file) { fs.closeSync(file.fd); }
  } }
};
function loadEts(relative, extraKits = {}) {
  const code = fs.readFileSync(path.join(__dirname, '../entry/src/main/ets', relative), 'utf8');
  const context = { module: { exports: {} }, WebResourceResponse: WebResponse, ArrayBuffer,
    require: name => (extraKits[name] ?? kits[name]) || assert.fail('unexpected import ' + name) };
  vm.runInNewContext(transformSync(code, { format: 'cjs', loader: 'ts' }).code, context);
  return context.module.exports;
}
const { OfflineMedia } = loadEts('offline/OfflineMedia.ets');

function request(url, method = 'GET', range = '', main = false) {
  return { getRequestUrl: () => url, isMainFrame: () => main,
    getRequestMethod: () => method,
    getRequestHeader: () => range ? [{ headerKey: 'Range', headerValue: range }] : [] };
}

function fixture(t, content) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harmony-offline-media-'));
  t.after(() => fs.rmSync(directory, { force: true, recursive: true }));
  const file = path.join(directory, 'sample');
  fs.writeFileSync(file, content);
  return { file, openReady(id) {
    if (id !== 'demo' || !fs.existsSync(file)) return;
    return { file: { fd: fs.openSync(file, 'r') }, bytes: content.length, mime: 'audio/wav' };
  } };
}

test('document grants and range response, including truncation and deletion', t => {
  const sample = Buffer.from('0123456789');
  const store = fixture(t, sample);
  const media = new OfflineMedia('https://example.test', store);
  const url = media.issue('demo');
  assert.match(url, /^https:\/\/example\.test\/__mining_offline_media\/[a-f0-9-]{36}$/);
  assert.equal(media.intercept(request(url.replace('.test', '.invalid'))), null);
  assert.equal(media.intercept(request(url + '?id=demo')).code, 404);
  assert.equal(media.intercept(request(url, 'GET', '', true)).code, 404);
  assert.equal(media.intercept(request(url, 'POST')).code, 405);
  for (const invalid of ['bytes=10-', 'bytes=-0', 'bytes=7-3', 'bytes=1-2,4-5', 'bytes=9007199254740992-']) {
    const rejected = media.intercept(request(url, 'GET', invalid));
    assert.equal(rejected.code, 416);
    assert.equal(rejected.headers['content-range'], 'bytes */10');
  }
  for (const [range, expected] of [['bytes=2-4', '234'], ['bytes=-3', '789'], ['bytes=8-15', '89']]) {
    const partial = media.intercept(request(url, 'GET', range));
    assert.equal(partial.code, 206);
    assert.equal(Number(partial.headers['content-length']), expected.length);
    assert.equal(Buffer.from(partial.data).toString(), expected);
  }
  const head = media.intercept(request(url, 'HEAD'));
  assert.equal(head.code, 200);
  assert.equal(head.data, '');
  const full = media.intercept(request(url));
  assert.equal(full.code, 200);
  assert.deepEqual(fs.readFileSync(full.data), sample);
  fs.closeSync(full.data); // Web owns a complete-response fd.
  fs.truncateSync(store.file, 2);
  assert.equal(media.intercept(request(url, 'GET', 'bytes=2-4')).code, 404);
  media.reset();
  assert.equal(media.intercept(request(url)).code, 404);
  const next = media.issue('demo');
  assert.notEqual(url, next);
  fs.unlinkSync(store.file);
  assert.equal(media.intercept(request(next)).code, 404);
});

test('AVPlayer fd lifecycle and seconds-to-ms seek after preparation', async () => {
  let finishCreation;
  const closed = [];
  const updates = [];
  const callbacks = new Map();
  const seeks = [];
  const player = {
    on(event, fn) { callbacks.set(event, fn); },
    async prepare() {}, setVolume() {}, seek(ms) { seeks.push(ms); },
    async release() {}, state: 'idle', duration: 20000
  };
  const { NativeAudio } = loadEts('player/NativeAudio.ets', {
    '@kit.ArkWeb': { webview: { NetworkState: { LOADING: 0, IDLE: 1 }, ReadyState: { HAVE_ENOUGH_DATA: 4 } } },
    '@kit.AudioKit': { audio: { StreamUsage: { STREAM_USAGE_MUSIC: 1 } } },
    '@kit.MediaKit': { media: { SeekMode: { SEEK_CLOSEST: 2 }, BufferingInfoType: { BUFFERING_START: 1, BUFFERING_END: 2 },
      createAVPlayer: () => new Promise(resolve => { finishCreation = resolve; }) } },
    '@kit.CoreFileKit': { fileIo: { closeSync(file) { closed.push(file.fd); } } }
  });
  const handler = new Proxy({}, { get: () => () => {} });
  const create = fd => new NativeAudio(handler, '', false, (...update) => updates.push(update),
    () => {}, {}, { fd });
  const early = create(17);
  early.release();
  finishCreation(player);
  await new Promise(setImmediate);
  assert.deepEqual(closed, [17]);
  const active = create(18);
  active.seek(4.25);
  finishCreation(player);
  await new Promise(setImmediate);
  assert.equal(player.fdSrc.fd, 18);
  assert.equal(player.url, undefined);
  player.state = 'prepared';
  callbacks.get('stateChange')('prepared');
  assert.deepEqual(seeks, [4250]);
  active.seek(99);
  active.seek(-2);
  assert.deepEqual(seeks, [4250]);
  callbacks.get('seekDone')(4250);
  assert.deepEqual(seeks, [4250, 20000]);
  callbacks.get('seekDone')(19970);
  assert.deepEqual(updates.at(-1), [false, 19970, 20000, false]);
  player.state = 'playing';
  player.currentTime = 19970;
  active.play();
  callbacks.get('bufferingUpdate')(1);
  assert.deepEqual(updates.at(-1), [true, 19970, 20000, true]);
  callbacks.get('bufferingUpdate')(2);
  assert.deepEqual(updates.at(-1), [true, 19970, 20000, false]);
  active.release();
  await new Promise(setImmediate);
  assert.deepEqual(closed, [17, 18]);

  let handoffs = 0, plays = 0;
  const incoming = new NativeAudio(handler, 'https://fixture.invalid/song', false, () => {}, () => {},
    {}, undefined, async () => { handoffs++; return 8900; });
  player.play = async () => { plays++; };
  player.state = 'idle';
  incoming.seek(4);
  incoming.play();
  finishCreation(player);
  await new Promise(setImmediate);
  player.state = 'prepared';
  await callbacks.get('stateChange')('prepared');
  assert.equal(handoffs, 0);
  assert.equal(plays, 0);
  assert.equal(seeks.at(-1), 4000);
  callbacks.get('seekDone')(4000);
  await new Promise(setImmediate);
  assert.equal(handoffs, 1);
  assert.equal(plays, 0, 'wait for the final seekDone before starting output');
  assert.equal(seeks.at(-1), 8900);
  callbacks.get('seekDone')(62);
  assert.equal(plays, 0, 'a premature zero-clock acknowledgement cannot release output');
  assert.equal(incoming.positionMs(0), 8900);
  callbacks.get('seekDone')(8900);
  assert.equal(plays, 1);
  incoming.release();
});

test('system keys reach the active native player while ArkWeb is asleep', async () => {
  const calls = [];
  const { SystemSession } = loadEts('player/SystemSession.ets', {
    './MemberQueue': { MemberQueue: class { active() { return false; } } }, '@kit.AbilityKit': {}, '@kit.AVSessionKit': {}, '@kit.BackgroundTasksKit': {},
    '@kit.ArkWeb': {}, '@kit.ImageKit': {}, '@kit.MediaKit': {}, '@kit.NetworkKit': {}
  });
  const controller = { async runJavaScript(command) { calls.push(command); } };
  const session = new SystemSession({}, controller);
  session.activePlayer = {
    play() { calls.push('play'); }, pause() { calls.push('pause'); }, seek(seconds) { calls.push(seconds); }
  };
  session.nativePlayback = true;
  session.command('pause');
  session.command('seekto', 4250);
  session.command('play');
  assert.deepEqual(calls, ['pause', 4.25, 'play']);
  session.activePlayer = undefined;
  session.command('pause');
  assert.match(calls.at(-1), /echoMusicCommand/);
});

function pcm(seconds) {
  const rate = 48000;
  const data = Buffer.alloc(44 + seconds * rate * 2);
  data.write('RIFF', 0); data.writeUInt32LE(data.length - 8, 4); data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24); data.writeUInt32LE(rate * 2, 28);
  data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34); data.write('data', 36);
  data.writeUInt32LE(data.length - 44, 40);
  for (let i = 44; i < data.length; i += 2) data.writeInt16LE(((i % 256) - 128) * 8, i);
  return data;
}

test('detached Chromium Audio decodes PCM and seeks over local 206 responses',
  { timeout: 30000 }, async t => {
    const { chromium } = require('@playwright/test');
    const store = fixture(t, pcm(120));
    let media;
    const requests = [];
    const server = http.createServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Offline playback</title>');
        return;
      }
      // Loopback is only the test transport. The app issues HTTPS grants.
      const r = media.intercept(request('https://example.test' + req.url, req.method, req.headers.range));
      if (!r) return res.writeHead(404).end();
      requests.push({ request: req.headers.range, returned: r.headers['content-range'] });
      res.writeHead(r.code, { ...r.headers, 'content-type': r.mime });
      if (typeof r.data !== 'number') return res.end(Buffer.from(r.data));
      // Throttle initial streaming so a seek needs a fresh range from the adapter.
      const stream = fs.createReadStream(null, { fd: r.data, highWaterMark: 32768 });
      let timer;
      stream.on('data', chunk => {
        res.write(chunk);
        stream.pause();
        timer = setTimeout(() => stream.resume(), 20);
      });
      stream.on('end', () => res.end());
      res.on('close', () => { clearTimeout(timer); stream.destroy(); });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    media = new OfflineMedia('https://example.test', store);
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || process.env.HARMONY_TEST_CHROMIUM || undefined,
      args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto('http://127.0.0.1:' + server.address().port);
    await page.evaluate(src => {
      window.audio = new Audio(src);
      window.started = window.audio.play();
    }, new URL(media.issue('demo')).pathname);
    await page.waitForFunction(() => window.audio.currentTime > 0, null, { timeout: 5000 });
    const duration = await page.evaluate(() => window.audio.duration);
    assert.equal(duration, 120);
    await page.evaluate(() => { window.audio.currentTime = 88; window.audio.playbackRate = 4; });
    await page.waitForFunction(() => !window.audio.seeking && window.audio.currentTime > 100, null, { timeout: 10000 });
    const ranged = requests.filter(r => /^bytes=[1-9]/.test(r.request));
    assert.ok(ranged.length >= 2, 'expected multiple new ranges after seek: ' + JSON.stringify(requests));
    t.diagnostic('decoded duration ' + duration + ' s, seek 88 s, reached ' +
      (await page.evaluate(() => window.audio.currentTime)).toFixed(2) + ' s, resumed ranges ' +
      ranged.map(r => r.returned).join(', '));
  });
