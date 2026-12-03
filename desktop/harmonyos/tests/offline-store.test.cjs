const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createKits, loadArkModules, makeWav } = require('./offline-integration-host.cjs');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harmony-offline-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const kits = createKits();
  const { OfflineStore } = loadArkModules(kits)('./OfflineStore');
  const store = new OfflineStore(dir);
  const body = Uint8Array.from(makeWav()).buffer;
  const md5 = crypto.createHash('md5').update(Buffer.from(body)).digest('hex');
  function spec(trackId, kind = 'download') {
    return { kind, trackId, name: '合成音频', artist: 'fixture', quality: 'lossless', level: 'exhigh',
      mime: 'audio/wav', bytes: body.byteLength, durationMs: 3000, md5 };
  }
  async function save(trackId, kind) {
    const row = store.enqueue(spec(trackId, kind));
    store.begin(row.id);
    store.write(row.id, body);
    await store.finish(row.id);
    return row.id;
  }
  return { dir, kits, store, body, spec, save, reopen: () => new OfflineStore(dir) };
}

test('old verification cannot publish bytes after removal and retry of the same track', async t => {
  const { kits, store, spec, body, save, reopen } = fixture(t);
  const hash = kits['@kit.CoreFileKit'].hash;
  const realHash = hash.hash;
  let resume;
  let hold = true;
  hash.hash = async (file, algorithm) => {
    if (hold) {
      hold = false;
      await new Promise(resolve => { resume = resolve; });
    }
    return realHash(file, algorithm);
  };
  const old = store.enqueue(spec('10'));
  store.begin(old.id);
  store.write(old.id, body);
  const finishing = store.finish(old.id);
  assert.equal(typeof resume, 'function');
  store.remove(old.id);
  const retryId = await save('10');
  assert.notEqual(retryId, old.id);
  resume();
  await assert.rejects(finishing, /interrupted/);
  store.fail(old.id, 'interrupted');
  assert.deepEqual(reopen().list().entries.map(row => [row.id, row.status]), [[retryId, 'ready']]);
});

test('cache reservation evicts least recently used copy and expiry uses completion time', async t => {
  const { store, spec, body, save } = fixture(t);
  let now = 1700000000000;
  t.mock.method(Date, 'now', () => now);
  const budget = 64 * 1024 * 1024;
  const week = 7 * 24 * 60 * 60 * 1000;
  store.setCache(true, budget);
  const download = await save('20');
  const first = await save('20', 'cache');
  now += 10;
  const second = await save('21', 'cache');
  now += 10;
  const third = await save('22', 'cache');
  now += 10;
  assert.equal(store.find('20', 'lossless', first).id, first);
  const reservation = store.enqueue({ ...spec('23', 'cache'), bytes: budget - 2 * body.byteLength });
  assert.deepEqual(new Set(store.list().entries.map(row => row.id)), new Set([first, third, reservation.id, download]));
  assert.equal(store.openReady(second), undefined);
  store.setCache(false, budget);
  assert.equal(store.isPending(reservation.id), false);
  assert.ok(store.find('20', 'lossless', first));
  now = 1700000000000 + week;
  assert.equal(store.openReady(first), undefined);
  assert.deepEqual(new Set(store.list().entries.map(row => row.id)), new Set([download, third]));
  store.clearCache();
  assert.equal(store.list().entries[0].id, download);
});

test('restart preserves manual requests and network choices, fails interrupted cache and reclaims partials', async t => {
  const { store, spec, body, save, kits, dir, reopen } = fixture(t);
  const ready = await save('30');
  const queued = store.enqueue(spec('31'));
  const active = store.enqueue(spec('32'), false);
  store.setCache(true, 64 * 1024 * 1024);
  const cache = store.enqueue(spec('33', 'cache'));
  const io = kits['@kit.CoreFileKit'].fileIo;
  const open = io.openSync;
  const transferFds = [];
  io.openSync = (name, mode) => {
    const handle = open(name, mode);
    if (name.endsWith('.part')) transferFds.push(handle.fd);
    return handle;
  };
  store.begin(active.id);
  store.write(active.id, body.slice(0, 1000));
  store.begin(cache.id);
  store.write(cache.id, body.slice(0, 200));
  // The OS releases all open descriptors on sudden process death.
  transferFds.forEach(fd => fs.closeSync(fd));
  const next = reopen();
  for (const id of [queued.id, active.id]) {
    const row = next.list().entries.find(r => r.id === id);
    assert.deepEqual([row.status, row.error, row.writtenBytes], ['queued', undefined, 0]);
    assert.equal(Object.hasOwn(row, 'md5'), false);
    assert.equal(Object.hasOwn(row, 'unmeteredOnly'), false);
  }
  const cached = next.list().entries.find(row => row.id === cache.id);
  assert.deepEqual([cached.status, cached.error, cached.writtenBytes], ['failed', 'interrupted', 0]);
  assert.deepEqual(next.pendingDownloads().map(row => [row.id, row.unmeteredOnly, row.md5]),
    [[queued.id, true, spec('31').md5], [active.id, false, spec('32').md5]]);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'offline-v1', 'download')), [ready + '.audio']);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'offline-v1', 'cache')), []);
});

test('failed index commit preserves a ready download on disk and in memory', async t => {
  const { store, kits, save, reopen } = fixture(t);
  const id = await save('40');
  const io = kits['@kit.CoreFileKit'].fileIo;
  const rename = io.renameSync;
  io.renameSync = () => { throw Error('simulated full disk'); };
  assert.throws(() => store.remove(id), /storage_unavailable/);
  io.renameSync = rename;
  assert.equal(store.list().entries[0].id, id);
  const handle = reopen().openReady(id);
  assert.ok(handle);
  io.closeSync(handle.file);
});

test('cold playback rejects same-size corruption even with the original modification timestamp', async t => {
  const { save, dir, reopen } = fixture(t);
  const id = await save('50');
  const file = path.join(dir, 'offline-v1', 'download', id + '.audio');
  const original = fs.statSync(file);
  const corrupted = fs.readFileSync(file);
  corrupted[corrupted.length - 1] ^= 1;
  fs.writeFileSync(file, corrupted);
  fs.utimesSync(file, original.atime, original.mtime);
  const next = reopen();
  assert.equal(next.list().entries[0].status, 'ready');
  assert.deepEqual(await Promise.all([next.verifyReady(id), next.verifyReady(id)]), [false, false]);
  const row = next.list().entries[0];
  assert.deepEqual([row.status, row.error], ['failed', 'integrity_failed']);
  assert.equal(next.openReady(id), undefined);
});

test('cache budget bounds and disabled processed-asset capability survive restart', t => {
  const { store, reopen } = fixture(t);
  const mib = 1024 * 1024;
  const expected = { version: 1, cacheEnabled: false, maxCacheBytes: 512 * mib, processedAssetDownload: false, renderedPlaybackCache: true };
  assert.deepEqual(store.capabilities(), expected);
  for (const invalid of [64 * mib - 1, 1024 * mib + 1, NaN]) {
    assert.throws(() => store.setCache(true, invalid), /invalid_request/);
  }
  assert.deepEqual(reopen().list(), { ...expected, entries: [] });
});

test('requeue preserves id and ignores old transfer callbacks while the next writer is active', async t => {
  const { store, spec, body, kits, dir } = fixture(t);
  const id = store.enqueue(spec('60'), false).id;
  const hash = kits['@kit.CoreFileKit'].hash;
  const original = hash.hash;
  let resume;
  let block = true;
  hash.hash = async (file, algorithm) => {
    const result = await original(file, algorithm);
    if (block) {
      block = false;
      await new Promise(resolve => { resume = resolve; });
    }
    return result;
  };
  const oldAttempt = store.begin(id);
  store.write(id, body, oldAttempt);
  const verifying = store.finish(id, oldAttempt);
  while (!resume) await new Promise(resolve => setImmediate(resolve));
  store.requeue(id);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'offline-v1', 'download')), []);
  assert.deepEqual(store.pendingDownloads().map(job => [job.id, job.unmeteredOnly]), [[id, false]]);
  const nextAttempt = store.begin(id);
  assert.notEqual(oldAttempt, nextAttempt);
  store.write(id, body, nextAttempt);
  assert.throws(() => store.write(id, body, oldAttempt), /interrupted/);
  resume();
  await assert.rejects(verifying, /interrupted/);
  store.fail(id, 'integrity_failed', oldAttempt);
  assert.equal(store.list().entries[0].status, 'transferring');
  await store.finish(id, nextAttempt);
  assert.deepEqual(store.pendingDownloads(), []);
  assert.equal(store.list().entries[0].status, 'ready');
});

test('late callbacks from a closed store leave a newly opened index and writer intact', async t => {
  const { store, spec, body, reopen } = fixture(t);
  const id = store.enqueue(spec('70')).id;
  const oldAttempt = store.begin(id);
  store.write(id, body.slice(0, 100), oldAttempt);
  store.requeue(id);
  store.close();
  const newStore = reopen();
  const nextAttempt = newStore.begin(id);
  newStore.write(id, body, nextAttempt);
  store.requeue(id);
  store.fail(id, 'interrupted', oldAttempt);
  assert.throws(() => store.begin(id), /interrupted/);
  await assert.rejects(store.finish(id, oldAttempt), /interrupted/);
  await newStore.finish(id, nextAttempt);
  assert.equal(reopen().list().entries[0].status, 'ready');
});

test('a replacement ability owns disk before the old ability finishes tearing down', async t => {
  const { store, spec, body, reopen } = fixture(t);
  const id = store.enqueue(spec('71')).id;
  const oldAttempt = store.begin(id);
  store.write(id, body.slice(0, 500), oldAttempt);
  const newStore = reopen(); // aboutToAppear precedes the old aboutToDisappear.
  const currentAttempt = newStore.begin(id);
  newStore.write(id, body, currentAttempt);
  store.requeue(id);
  store.fail(id, 'interrupted', oldAttempt);
  store.close();
  assert.deepEqual(store.pendingDownloads(), []);
  await newStore.finish(id, currentAttempt);
  assert.equal(reopen().list().entries[0].status, 'ready');
});

test('a failed retry keeps the original failure record on low space and index write failure', t => {
  const { store, spec, kits, dir } = fixture(t);
  const source = spec('80');
  const id = store.enqueue(source).id;
  store.fail(id, 'transfer_failed');
  const kit = kits['@kit.CoreFileKit'];
  const committed = () => fs.readFileSync(path.join(dir, 'offline-v1', 'index.json'), 'utf8');
  const before = committed();
  const available = kit.statfs.getFreeSizeSync;
  kit.statfs.getFreeSizeSync = () => 0;
  assert.throws(() => store.enqueue(source), /space_low/);
  kit.statfs.getFreeSizeSync = available;
  const rename = kit.fileIo.renameSync;
  kit.fileIo.renameSync = () => { throw Error('simulated full index volume'); };
  assert.throws(() => store.enqueue(source), /storage_unavailable/);
  kit.fileIo.renameSync = rename;
  assert.equal(committed(), before);
  assert.deepEqual(store.list().entries.map(row => [row.id, row.error]), [[id, 'transfer_failed']]);
  const retry = store.enqueue(source);
  assert.notEqual(retry.id, id);
  assert.deepEqual(store.list().entries.map(row => row.id), [retry.id]);
});

test('cache eviction and enqueue commit together and count only bytes actually on disk', async t => {
  const { store, spec, kits, save, body, dir, reopen } = fixture(t);
  const mib = 1024 * 1024;
  const budget = 64 * mib;
  const kit = kits['@kit.CoreFileKit'];
  store.setCache(true, budget);
  const oldId = await save('81', 'cache');
  const old = path.join(dir, 'offline-v1', 'cache', oldId + '.audio');
  const replacement = { ...spec('82', 'cache'), bytes: budget };
  const needed = budget + 8 * mib;
  let free = needed - body.byteLength - 1;
  kit.statfs.getFreeSizeSync = () => free;
  const notifications = [];
  store.onCancel = id => notifications.push(id);
  assert.throws(() => store.enqueue(replacement), /space_low/);
  free++;
  const rename = kit.fileIo.renameSync;
  kit.fileIo.renameSync = () => { throw Error('simulated index commit failure'); };
  assert.throws(() => store.enqueue(replacement), /storage_unavailable/);
  kit.fileIo.renameSync = rename;
  assert.equal(fs.statSync(old).size, body.byteLength);
  assert.deepEqual(notifications, []);
  assert.deepEqual(store.list().entries.map(row => row.id), [oldId]);
  const queued = store.enqueue(replacement);
  assert.deepEqual(notifications, [oldId]);
  assert.equal(fs.existsSync(old), false);
  assert.deepEqual(store.list().entries.map(row => row.id), [queued.id]);
  const activeStore = reopen();
  assert.equal(store.openReady(oldId), undefined);
  activeStore.close();
});

test('a superseded store cannot hand out an fd for a ready file', async t => {
  const { store, save, reopen, kits } = fixture(t);
  const id = await save('83');
  const active = reopen();
  assert.equal(store.openReady(id), undefined);
  const grant = active.openReady(id);
  assert.ok(grant);
  kits['@kit.CoreFileKit'].fileIo.closeSync(grant.file);
});
