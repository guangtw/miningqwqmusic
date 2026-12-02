const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createKits, loadArkModules, makeWav } = require('./offline-integration-host.cjs');

// Baseline characterization, not acceptance of the requested single-version policy.
test('baseline: different requested qualities of one track survive restart alongside a download', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harmony-cache-repro-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { OfflineStore } = loadArkModules(createKits())('./OfflineStore');
  let store = new OfflineStore(dir);
  store.setCache(true, 64 * 1024 * 1024);
  const bytes = Buffer.from(makeWav());
  const body = Uint8Array.from(bytes).buffer;
  const md5 = crypto.createHash('md5').update(bytes).digest('hex');
  async function save(kind, quality) {
    const row = store.enqueue({ kind, trackId: '123', name: 'fixture', artist: 'fixture',
      quality, level: quality, mime: 'audio/wav', bytes: body.byteLength, durationMs: 3000, md5 });
    store.begin(row.id); store.write(row.id, body); await store.finish(row.id);
    return row.id;
  }
  const download = await save('download', 'lossless');
  const first = await save('cache', 'lossless');
  const second = await save('cache', 'exhigh');
  store.close();
  store = new OfflineStore(dir);
  t.after(() => store.close());
  assert.deepEqual(new Set(store.list().entries.map(row => row.id)), new Set([download, first, second]));
  assert.equal(fs.readdirSync(path.join(dir, 'offline-v1', 'cache')).length, 2);
});
