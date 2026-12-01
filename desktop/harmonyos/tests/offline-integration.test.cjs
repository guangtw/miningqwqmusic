// Run from the repository root: node --test desktop/harmonyos/tests/offline-integration.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { launch, createKits, createTransport, loadArkModules, attachDocument } = require('./offline-integration-host.cjs');

const site = 'https://echo.miningqwq.cn';
const budget = 64 * 1024 * 1024;

async function eventually(operation, matches) {
  const end = Date.now() + 9000;
  let value;
  do {
    value = await operation();
    if (matches(value)) return value;
    await delay(15);
  } while (Date.now() < end);
  assert.fail('condition timed out for ' + JSON.stringify(value));
}

function payload(id, source, kind = 'download') {
  return { kind, quality: 'lossless', track: { id, name: '合成测试 ' + id, artist: 'PCM fixture' },
    source, unmeteredOnly: true };
}

async function rowWith(app, id, status) {
  return eventually(async () => (await app.request('list')).entries.find(e => e.id === id),
    row => row?.status === status);
}

function noSourceData(result, dir) {
  const json = JSON.stringify(result);
  for (const hidden of [dir, 'md5', 'sha256', 'fileMtime', 'synthetic-cdn', 'synthetic-session',
    'fixture.music.126.net', '.audio', '.part', 'file://']) {
    assert.ok(!json.includes(hidden), 'public response exposed ' + hidden);
  }
}

async function scenario(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harmony-bridge-test-'));
  const app = await launch(dir);
  t.after(() => { app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { app, dir };
}

test('download and cache progress, cleanup, then cold readback of the verified WAV', async t => {
  const { app, dir } = await scenario(t);
  const caps = await app.request('capabilities');
  assert.equal(caps.version, 1);
  assert.equal(caps.cacheEnabled, false);
  const fixture = app.transport.add('101', { hold: true });
  const { source } = fixture;
  const ignored = await app.request('start', payload('101', source, 'cache'));
  assert.equal(ignored.id, undefined);
  const queued = await app.request('start', payload('101', source));
  assert.equal(queued.status, 'queued');
  const progress = await rowWith(app, queued.id, 'transferring');
  assert.ok(progress.writtenBytes > 0 && progress.writtenBytes < source.bytes);
  await app.request('set-cache', { enabled: true, maxBytes: budget });
  app.transport.release(fixture);
  fixture.hold = false;
  const ready = await rowWith(app, queued.id, 'ready');
  assert.equal(ready.level, 'exhigh');
  assert.equal(ready.quality, 'lossless');
  assert.equal(ready.writtenBytes, source.bytes);
  assert.equal(ready.bytes, 48044);
  assert.equal(ready.durationMs, 3000);
  const savedCache = await app.request('start', payload('101', source, 'cache'));
  await rowWith(app, savedCache.id, 'ready');
  assert.notEqual(savedCache.id, queued.id);
  const lookup = { id: queued.id, trackId: '101', quality: 'lossless' };
  const old = await app.request('find', lookup);
  noSourceData([queued, ready, await app.request('list'), old], dir);
  const cleared = await app.request('clear-cache');
  assert.deepEqual(cleared, {});
  const list = await app.request('list');
  assert.equal(list.cacheEnabled, true);
  assert.deepEqual(list.entries.map(row => row.id), [queued.id]);
  assert.equal((await app.request('find', { ...lookup, id: savedCache.id })).url, undefined);
  const index = fs.readFileSync(path.join(dir, 'offline-v1/index.json'), 'utf8');
  for (const value of [source.url, 'fixture.music.126.net', 'synthetic-cdn', 'synthetic-session']) {
    assert.ok(!index.includes(value), 'credential or CDN URL persisted in the index');
  }
  app.close();

  const helper = require.resolve('./offline-integration-host.cjs');
  const child = spawnSync(process.execPath, ['-e',
    'require(process.argv[1]).probeCold(process.argv[2], JSON.parse(process.argv[3])).then(result => console.log(JSON.stringify(result)))',
    helper, dir, JSON.stringify(lookup)], { encoding: 'utf8', timeout: 45000 });
  assert.equal(child.status, 0, child.error?.message || child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { digest: createHash('sha256').update(fixture.body).digest('hex'),
    status: 'ready', bytes: fixture.body.length, networkRequests: 0 });
  const restarted = await launch(dir, true, false);
  t.after(() => restarted.close());
  const after = await restarted.request('list');
  assert.equal(after.entries.length, 1);
  assert.equal(after.entries[0].status, 'ready');
  const found = await restarted.request('find', lookup);
  assert.match(found.url, /^https:\/\/echo\.miningqwq\.cn\/__mining_offline_media\/[a-f0-9-]{36}$/);
  assert.notEqual(found.url, old.url);
  assert.equal(restarted.media.open(old.url), undefined);
  const opened = restarted.media.open(found.url);
  assert.ok(opened);
  try {
    assert.deepEqual(fs.readFileSync(opened.file.fd), fixture.body);
    const seekBytes = Buffer.alloc(64);
    const seekOffset = 44 + 8000 * 2; // 1 s into 8 kHz mono PCM.
    assert.equal(fs.readSync(opened.file.fd, seekBytes, 0, seekBytes.length, seekOffset), seekBytes.length);
    assert.deepEqual(seekBytes, fixture.body.subarray(seekOffset, seekOffset + seekBytes.length));
  } finally { fs.closeSync(opened.file.fd); }
  assert.equal(restarted.transport.calls.length, 0);
  noSourceData([after, found], dir);
  await restarted.request('remove', { id: found.id });
  assert.equal(restarted.media.open(found.url), undefined);
  assert.equal((await restarted.request('list')).entries.length, 0);
});

test('cancel a live download, invalidate cache, and keep the independent download', async t => {
  const { app } = await scenario(t);
  const held = app.transport.add('202', { hold: true });
  const first = await app.request('start', payload('202', held.source));
  await rowWith(app, first.id, 'transferring');
  await app.request('remove', { id: first.id });
  await eventually(() => app.transport.pending.size, count => count === 0);
  assert.equal((await app.request('list')).entries.length, 0);
  held.hold = false;
  const dl = await app.request('start', payload('202', held.source));
  assert.notEqual(dl.id, first.id);
  await rowWith(app, dl.id, 'ready');
  await app.request('set-cache', { enabled: true, maxBytes: budget });
  const cache = await app.request('start', payload('202', held.source, 'cache'));
  await rowWith(app, cache.id, 'ready');
  await app.request('invalidate', { trackId: '202' });
  assert.deepEqual((await app.request('list')).entries.map(row => row.id), [dl.id]);
  held.hold = true;
  const background = await app.request('start', payload('202', held.source, 'cache'));
  await rowWith(app, background.id, 'transferring');
  await app.request('clear-cache');
  await eventually(() => app.transport.pending.size, count => count === 0);
  assert.deepEqual((await app.request('list')).entries.map(row => row.id), [dl.id]);
});

test('size, upstream digest and measured duration gate ready, then retry re-resolves the source', async t => {
  const { app, dir } = await scenario(t);
  for (const [id, type] of [['310', 'short'], ['311', 'md5'], ['312', 'duration']]) {
    const fixture = app.transport.add(id, { expectedDurationMs: type === 'duration' ? 60000 : 3000 });
    if (type === 'short') fixture.body = fixture.body.subarray(0, fixture.body.length - 1);
    if (type === 'md5') fixture.body[250] ^= 1;
    const queued = await app.request('start', payload(id, fixture.source));
    const failed = await rowWith(app, queued.id, 'failed');
    assert.equal(failed.error, 'integrity_failed');
    assert.equal((await app.request('find', { id: queued.id, trackId: id, quality: 'lossless' })).url, undefined);
    noSourceData(failed, dir);
  }
  app.close();
  const retry = await launch(dir, true);
  t.after(() => retry.close());
  retry.transport.network.online = false;
  await assert.rejects(retry.request('start', payload('311', undefined)), /network_unavailable/);
  retry.transport.network.online = true;
  const fixture = retry.transport.add('311', { frequency: 550 });
  const fresh = await retry.request('start', payload('311', undefined));
  await rowWith(retry, fresh.id, 'ready');
  assert.ok(retry.transport.calls.some(call => call.url === fixture.source.url));
  const entries = (await retry.request('list')).entries;
  assert.equal(entries.filter(row => row.trackId === '311').length, 1);
  assert.equal(entries.filter(row => row.status === 'failed').length, 2);
});

test('capability handshake is limited to the trusted main document and cold return action', async t => {
  // This test isolates the channel. Everything after a successful handshake is
  // exercised through the full service in the preceding tests.
  const kits = createKits();
  createTransport(kits);
  const load = loadArkModules(kits);
  const service = { async dispatch(command) {
    assert.equal(command, 'capabilities');
    return { version: 1, cacheEnabled: false, maxCacheBytes: budget };
  } };
  const media = { reset() {} };
  for (const [cold, options] of [
    [false, { url: 'https://echo.miningqwq.cn.example.test/' }],
    [false, { url: site + '/', subframe: true }],
    [true, { url: site + '/saved.html' }],
    [true, { url: 'https://offline.invalid/wrong.html' }],
  ]) {
    const blocked = await attachDocument(load, service, media, site, cold, { ...options, expectBridge: false });
    try { assert.equal(blocked.window.MiningOffline, undefined); } finally { blocked.close(); }
  }
  const old = await attachDocument(load, { async dispatch() { return { version: 0 }; } },
    media, site, false, { expectBridge: false });
  await delay(20);
  assert.equal(old.window.MiningOffline, undefined);
  old.close();
  const online = await attachDocument(load, service, media, site, false);
  t.after(() => online.close());
  assert.equal(online.window.MiningOffline.version, 1);
  assert.equal(online.window.harmonyOfflineSite, undefined);
  const saved = await attachDocument(load, service, media, site, true);
  t.after(() => saved.close());
  await saved.window.harmonyOfflineSite.reconnect();
  assert.equal(saved.returnCount(), 1);
});

test('metered network keeps a default download queued and permits a per-download override', async t => {
  const { app } = await scenario(t);
  app.transport.network.metered = true;
  const waiting = app.transport.add('401');
  const next = app.transport.add('402');
  const first = await app.request('start', payload('401', waiting.source));
  assert.equal(first.status, 'queued');
  assert.equal(app.transport.calls.length, 0);
  await app.request('set-cache', { enabled: true, maxBytes: budget });
  assert.equal((await app.request('start', payload('401', waiting.source, 'cache'))).id, undefined);
  const explicit = await app.request('start', { ...payload('402', next.source), unmeteredOnly: false });
  await rowWith(app, explicit.id, 'ready');
  assert.ok(app.transport.calls.every(call => !call.url.includes('/401')));
  app.transport.network.metered = false;
  await rowWith(app, first.id, 'ready');
});

test('a killed transfer restores its queue and fresh source after connectivity returns', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harmony-persisted-queue-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const helper = require.resolve('./offline-integration-host.cjs');
  const child = spawnSync(process.execPath, ['-e', [
    'require(process.argv[1]).beginInterruptedDownload(process.argv[2]).then(result => {',
    'require("node:fs").writeSync(1, JSON.stringify(result)); process.exit(0); });',
  ].join('\n'), helper, dir], { encoding: 'utf8', timeout: 45000 });
  assert.equal(child.status, 0, child.error?.message || child.stderr);
  const interrupted = JSON.parse(child.stdout);
  assert.equal(interrupted.status, 'transferring');
  assert.equal(interrupted.partialBytes, 24022);
  const index = fs.readFileSync(path.join(dir, 'offline-v1/index.json'), 'utf8');
  assert.doesNotMatch(index, /https?:|126\.net|synthetic-cdn|synthetic-session|cookie|authorization/i);

  const app = await launch(dir, true, false);
  t.after(() => app.close());
  const queued = await rowWith(app, interrupted.id, 'queued');
  assert.equal(queued.writtenBytes, 0);
  const fixture = app.transport.add('601');
  fixture.source.url = 'https://fixture.music.126.net/601?token=fresh-after-restart';
  assert.deepEqual(app.transport.calls, []);
  app.transport.network.online = true;
  app.transport.network.metered = true;
  await delay(2100);
  assert.deepEqual(app.transport.calls, []);
  assert.equal((await app.request('list')).entries[0].status, 'queued');
  app.transport.network.metered = false;
  const ready = await rowWith(app, interrupted.id, 'ready');
  assert.equal(ready.bytes, fixture.body.length);
  assert.deepEqual(app.transport.calls.map(call => call.url), [
    site + '/api/music/track/601/download-url?level=lossless&offline=harmonyos', fixture.source.url,
  ]);
  noSourceData(ready, dir);
  const found = await app.request('find', { id: ready.id, trackId: '601', quality: 'lossless' });
  const opened = app.media.open(found.url);
  try { assert.deepEqual(fs.readFileSync(opened.file.fd), fixture.body); }
  finally { fs.closeSync(opened.file.fd); }
});
