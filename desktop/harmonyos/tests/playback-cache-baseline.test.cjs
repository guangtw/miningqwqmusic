const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createKits, loadArkModules, makeWav } = require('./offline-integration-host.cjs');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harmony-cache-slot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const kits = createKits();
  const { OfflineStore } = loadArkModules(kits)('./OfflineStore');
  let store = new OfflineStore(dir);
  store.setCache(true, 64 * 1024 * 1024);
  const bytes = Buffer.from(makeWav());
  const body = Uint8Array.from(bytes).buffer;
  const md5 = crypto.createHash('md5').update(bytes).digest('hex');
  const spec = (kind, quality) => ({ kind, trackId: '123', name: 'fixture', artist: 'fixture',
    quality, level: quality, mime: 'audio/wav', bytes: body.byteLength, durationMs: 3000, md5 });
  async function save(kind, quality) {
    const row = store.enqueue(spec(kind, quality));
    store.begin(row.id); store.write(row.id, body); await store.finish(row.id);
    return row.id;
  }
  const reopen = () => { store.close(); store = new OfflineStore(dir); return store; };
  t.after(() => store.close());
  return { dir, kits, body, spec, save, reopen, get store() { return store; } };
}

test('same track retains only the latest quality after restart and preserves manual download', async t => {
  const f = fixture(t);
  const download = await f.save('download', 'lossless');
  const first = await f.save('cache', 'lossless');
  const playing = f.store.openReady(first);
  assert.ok(playing);
  const second = await f.save('cache', 'exhigh');
  const byte = Buffer.alloc(1);
  assert.equal(fs.readSync(playing.file.fd, byte, 0, 1, 0), 1);
  fs.closeSync(playing.file.fd);
  const entries = f.reopen().list().entries;
  assert.deepEqual(new Set(entries.map(row => row.id)), new Set([download, second]));
  assert.equal(entries.some(row => row.id === first), false);
  assert.deepEqual(fs.readdirSync(path.join(f.dir, 'offline-v1', 'cache')), [second + '.audio']);
});

test('legacy newest interrupted cache cannot revive an older ready version', async t => {
  const f = fixture(t);
  const first = await f.save('cache', 'lossless');
  const file = path.join(f.dir, 'offline-v1', 'index.json');
  const legacy = JSON.parse(fs.readFileSync(file, 'utf8'));
  const older = legacy.rows.find(row => row.entry.id === first);
  const pending = structuredClone(older);
  pending.entry.id = crypto.randomUUID(); pending.entry.createdAt = older.entry.createdAt + 1;
  pending.entry.status = 'transferring'; pending.entry.writtenBytes = 10;
  legacy.rows.push(pending); f.store.close(); fs.writeFileSync(file, JSON.stringify(legacy));
  const entries = f.reopen().list().entries;
  assert.deepEqual(entries.map(row => [row.id, row.status]), [[pending.entry.id, 'failed']]);
  assert.deepEqual(fs.readdirSync(path.join(f.dir, 'offline-v1', 'cache')), []);
});

test('late completion of replaced quality cannot publish, and download survives', async t => {
  const f = fixture(t);
  const download = await f.save('download', 'lossless');
  const old = f.store.enqueue(f.spec('cache', 'lossless'));
  f.store.begin(old.id); f.store.write(old.id, f.body);
  const hash = f.kits['@kit.CoreFileKit'].hash;
  const real = hash.hash;
  let resume;
  hash.hash = async (...args) => { if (!resume) await new Promise(resolve => { resume = resolve; }); return real(...args); };
  const late = f.store.finish(old.id);
  const rejected = assert.rejects(late, /interrupted/);
  const replacement = await f.save('cache', 'exhigh');
  resume(); await rejected;
  assert.deepEqual(new Set(f.reopen().list().entries.map(row => row.id)), new Set([download, replacement]));
});

test('legacy multi-quality index is merged on restart without deleting downloads', async t => {
  const f = fixture(t);
  const download = await f.save('download', 'lossless');
  const first = await f.save('cache', 'lossless');
  const file = path.join(f.dir, 'offline-v1', 'index.json');
  const legacy = JSON.parse(fs.readFileSync(file, 'utf8'));
  const old = legacy.rows.find(row => row.entry.id === first);
  const second = crypto.randomUUID();
  const newer = structuredClone(old);
  newer.entry.id = second; newer.entry.quality = 'exhigh'; newer.entry.createdAt = old.entry.createdAt + 1;
  fs.copyFileSync(path.join(f.dir, 'offline-v1', 'cache', first + '.audio'), path.join(f.dir, 'offline-v1', 'cache', second + '.audio'));
  newer.fileMtime = Math.floor(fs.statSync(path.join(f.dir, 'offline-v1', 'cache', second + '.audio')).mtimeMs / 1000);
  legacy.rows.push(newer); f.store.close();
  fs.writeFileSync(file, JSON.stringify(legacy));
  assert.deepEqual(new Set(f.reopen().list().entries.map(row => row.id)), new Set([download, second]));
  assert.deepEqual(fs.readdirSync(path.join(f.dir, 'offline-v1', 'cache')), [second + '.audio']);
});
