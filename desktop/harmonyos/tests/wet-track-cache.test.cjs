const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createKits, loadArkModules } = require('./offline-integration-host.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wet-cache-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kits = createKits();
  const io = kits['@kit.CoreFileKit'].fileIo;
  io.read = async (...args) => io.readSync(...args);
  const load = loadArkModules(kits);
  const { WetTrackCache } = load('./WetTrackCache');
  const dir = path.join(root, 'wet');
  const cache = new WetTrackCache(dir);
  const grant = { identity: 'a'.repeat(64), valid: () => true };
  return { root, cache, dir, load, io, grant };
}

test('Java DSP render opens in ArkTS and reopened ArkTS stream decodes identically in a fresh JVM', async t => {
  const { root, dir, io, cache, grant } = fixture(t);
  const src = path.resolve(__dirname, '../../android/app/src/main/java/cn/miningqwq/music');
  const bank = require('../../../public/audio/mining-kernels.json')['48000'];
  const asset = path.join(root, 'kernels.bin');
  const expected = path.join(root, 'render.pcm');
  fs.writeFileSync(asset, Buffer.concat(bank.map(value => Buffer.from(value, 'base64'))));
  execFileSync('javac', ['-d', root, path.join(__dirname, '../../android/app/src/debug/java/cn/miningqwq/music/FrozenStage.java'), path.join(src, 'WetTrackCache.java'),
    path.join(__dirname, 'WetCacheFixture.java')]);
  const java = mode => execFileSync('java', ['-cp', root, 'cn.miningqwq.music.WetCacheFixture', mode, dir, asset, expected]);
  java('write');
  const frames = 6144;
  const file = await cache.open('101', frames, grant);
  assert.ok(file);
  const data = new ArrayBuffer(frames * 8);
  try { assert.equal(io.readSync(file.fd, data, { offset: 116 }), data.byteLength); }
  finally { io.closeSync(file); }
  assert.deepEqual(Buffer.from(data), fs.readFileSync(expected));
  const samples = new Float32Array(data);
  assert.ok(samples.some(sample => Math.abs(sample) > .02));
  const w = cache.begin('102', frames, grant);
  for (let at = 0; at < samples.length; at += 768) cache.append(w, samples.subarray(at, at + 768));
  await cache.finish(w);
  java('read');
  if (require('node:child_process').spawnSync('ffmpeg', ['-version']).status === 0) {
    for (const id of ['101', '102']) {
      const decoded = execFileSync('ffmpeg', ['-v', 'error', '-i', path.join(dir, id + '.wav'),
        '-f', 'f32le', '-acodec', 'pcm_f32le', 'pipe:1']);
      assert.deepEqual(decoded, fs.readFileSync(expected));
    }
    t.diagnostic('FFmpeg decoded both complete WAV files to 6144 identical stereo float frames.');
  }
  assert.deepEqual(fs.readFileSync(path.join(dir, '101.wav')), fs.readFileSync(path.join(dir, '102.wav')));
});

test('truncation, corrupt data, a different identity and revocation are rejected', async t => {
  const { dir, cache, grant, io } = fixture(t);
  const pcm = new Float32Array([.1, .2]);
  const short = cache.begin('101', 2, grant);
  cache.append(short, pcm);
  await assert.rejects(cache.finish(short));
  assert.equal(await cache.open('101', 2, grant), undefined);
  cache.abort(short);
  const w = cache.begin('101', 1, grant);
  assert.throws(() => cache.append(w, new Float32Array([NaN, 0])));
  cache.append(w, pcm);
  await cache.finish(w);
  assert.equal(await cache.open('101', 1, { ...grant, identity: 'b'.repeat(64) }), undefined);
  const dest = path.join(dir, '101.wav');
  const bytes = fs.readFileSync(dest);
  bytes[116] ^= 4;
  fs.writeFileSync(dest, bytes);
  assert.equal(await cache.open('101', 1, grant), undefined);
  const pending = cache.begin('101', 1, grant);
  cache.append(pending, pcm);
  const read = io.read;
  io.read = async (...args) => { grant.valid = () => false; return read(...args); };
  await assert.rejects(cache.finish(pending));
  assert.equal(fs.existsSync(dest), false);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('switching while the old hash is pending cannot publish the obsolete slot', async t => {
  const { cache, grant, io, dir } = fixture(t);
  const pcm = new Float32Array([.1, .2]);
  const old = cache.begin('1', 1, grant);
  cache.append(old, pcm);
  const read = io.read;
  let resume;
  io.read = async (...args) => {
    const n = await read(...args);
    await new Promise(resolve => { resume = resolve; });
    return n;
  };
  const finishing = cache.finish(old);
  await new Promise(resolve => setImmediate(resolve));
  const newer = cache.begin('1', 1, grant);
  resume();
  await assert.rejects(finishing);
  io.read = read;
  cache.append(newer, pcm);
  await cache.finish(newer);
  assert.deepEqual(fs.readdirSync(dir), ['1.wav']);
});

test('played wet replaces ordinary only after confirmation; a fresh store reopens it without rendering', async t => {
  const { root, io, load, grant } = fixture(t);
  const { makeWav } = require('./offline-integration-host.cjs');
  const bytes = makeWav(1000);
  const md5 = require('node:crypto').createHash('md5').update(bytes).digest('hex');
  const source = { mime: 'audio/wav', bytes: bytes.length, durationMs: 1000, level: 'exhigh', md5 };
  const Store = load('./OfflineStore').OfflineStore;
  const store = new Store(root);
  store.setCache(true, 64 * 1024 * 1024);
  const track = '34';
  for (const kind of ['cache', 'download']) {
    const row = store.enqueue({ ...source, trackId: track, kind, quality: 'exhigh', name: 'fixture', artist: '' });
    store.begin(row.id);
    store.write(row.id, Uint8Array.from(bytes).buffer);
    await store.finish(row.id);
  }
  const frames = 48000 + 912;
  const fakeRender = async (input, size, output) => {
    assert.equal(size, bytes.length);
    const sample = new Float32Array(frames * 2).fill(.1);
    assert.equal(io.writeSync(output, sample.buffer), frames * 8);
    return frames;
  };
  const wet = await store.prepareWet(track, source, grant, fakeRender);
  assert.ok(wet);
  assert.equal(store.list().entries.length, 2);
  assert.equal(fs.existsSync(path.join(root, 'offline-v1/wet/34.wav')), false);
  wet.confirm();
  io.closeSync(wet.file);
  wet.cancel();
  assert.deepEqual(store.list().entries.map(row => row.kind), ['download']);
  store.close();
  const cold = new Store(root);
  const opened = await cold.prepareWet(track, source, grant, () => assert.fail('unexpected render'));
  assert.ok(opened);
  io.closeSync(opened.file);
  opened.cancel();
  cold.invalidate(track);
  assert.equal(fs.existsSync(path.join(root, 'offline-v1/wet/34.wav')), false);
  assert.deepEqual(cold.list().entries.map(row => row.kind), ['download']);
});

test('first fill verifies every source byte and a concurrent ordinary selection cancels wet publication', async t => {
  const { root, io, load, grant } = fixture(t);
  const bytes = Buffer.from('synthetic compressed recording');
  const source = { mime: 'audio/flac', bytes: bytes.length, durationMs: 1000, level: 'exhigh',
    md5: require('node:crypto').createHash('md5').update(bytes).digest('hex') };
  const store = new (load('./OfflineStore').OfflineStore)(root);
  store.setCache(true, 64 * 1024 * 1024);
  const fetch = async write => write(Uint8Array.from(bytes).buffer);
  const notRendered = await store.prepareWet('55', { ...source, md5: 'f'.repeat(32) }, grant,
    () => assert.fail('unverified input rendered'), fetch);
  assert.equal(notRendered, undefined);
  let resume;
  const done = new Promise(resolve => { resume = resolve; });
  let started;
  const began = new Promise(resolve => { started = resolve; });
  const rendering = store.prepareWet('55', source, grant, async (_, __, output) => {
    started();
    await done;
    const frames = 48912;
    io.writeSync(output, new ArrayBuffer(frames * 8));
    return frames;
  }, fetch);
  await began;
  store.invalidate('55');
  resume();
  assert.equal(await rendering, undefined);
  assert.deepEqual(fs.readdirSync(path.join(root, 'offline-v1/wet')), []);
});
