import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
import test from 'node:test';
import { compileFunction } from 'node:vm';

// Execute the actual ArkTS transport with in-memory kit boundaries. No network, device or account.
const path = new URL('../entry/src/main/ets/offline/OfflineTransfer.ets', import.meta.url);
const implementation = (await readFile(path, 'utf8')).replace(/^import .*?;$/gm, '').replace(/^export /gm, '');
const js = ts.transpileModule(implementation, {
  compilerOptions: { target: ts.ScriptTarget.ES2021 },
}).outputText;
const load = compileFunction(js +
  '\nreturn { OfflineTransfer, validateOfflineSource, networkAllowed, OFFLINE_ORIGIN };',
  ['util', 'webview', 'connection', 'rcp']);

const source = {
  url: 'https://synthetic.music.126.net/fixture.wav?revision=1',
  mime: 'audio/wav', bytes: 6, md5: '00000000000000000000000000000000', level: 'higher', durationMs: 3000
};
const fresh = { ...source, url: source.url.replace('revision=1', 'revision=2') };
const downloadResponse = { code: 0, data: { trackId: '42', level: 'higher', size: 6, format: 'wav', offline: fresh } };
const response = { code: 0, data: { trackId: '42', sourceTrackId: '42', preview: false,
  access: 'free', resolvedVia: 'primary', offline: fresh } };
const data = (...bytes) => Uint8Array.from(bytes).buffer;
const json = obj => new TextEncoder().encode(JSON.stringify(obj)).buffer;

function harness() {
  const calls = [];
  const network = { metered: false, online: true };
  const queue = [];
  const sessions = [];
  const util = { TextDecoder: { create: () => ({ decodeToString: value => new TextDecoder().decode(value) }) } };
  const webview = { WebCookieManager: { fetchCookieSync: address => {
    assert.equal(new URL(address).origin, 'https://echo.miningqwq.cn');
    return 'test-only=synthetic';
  } } };
  const connection = {
    NetCap: { NET_CAPABILITY_VALIDATED: 16, NET_CAPABILITY_NOT_METERED: 11 },
    getDefaultNetSync: () => ({ netId: network.online ? 1 : 0 }),
    getNetCapabilitiesSync: () => ({ networkCap: network.metered ? [16] : [16, 11] })
  };
  class Request {
    constructor(url, method, headers) { Object.assign(this, { url, method, headers }); }
  }
  const rcp = { Request, createSession: config => {
    assert.equal(config.requestConfiguration.transfer.autoRedirect, false);
    const state = { closed: false, cancelled: false };
    sessions.push(state);
    return {
      async fetch(req) {
        calls.push(req);
        const next = queue.shift();
        assert.ok(next, 'Unexpected request');
        for (const chunk of next.chunks) {
          if (typeof chunk === 'function') chunk();
          else req.destination(chunk);
        }
        return { statusCode: next.status ?? 200 };
      },
      cancel() { state.cancelled = true; }, close() { state.closed = true; }
    };
  } };
  const api = load(util, webview, connection, rcp);
  const transfer = new api.OfflineTransfer(api.OFFLINE_ORIGIN);
  return { ...api, transfer, calls, network, queue, sessions };
}

test('refreshes accepted identity and separates metadata cookies from CDN bytes', async () => {
  const h = harness();
  h.queue.push({ chunks: [json(downloadResponse)] }, { chunks: [data(1, 2), data(3, 4, 5, 6)] });
  const accepted = await h.transfer.resolve('download', '42', 'lossless', source);
  const bytes = [];
  await h.transfer.run(accepted, part => bytes.push(...new Uint8Array(part)), true);
  assert.deepEqual(bytes, [1, 2, 3, 4, 5, 6]);
  assert.equal(h.calls[0].url, 'https://echo.miningqwq.cn/api/music/track/42/download-url?level=lossless&offline=harmonyos');
  assert.equal(h.calls[0].headers.cookie, 'test-only=synthetic');
  assert.equal(h.calls[1].url, fresh.url);
  assert.deepEqual(Object.keys(h.calls[1].headers), ['accept-encoding']);
  assert.equal(accepted.level, 'higher');
  assert.ok(h.sessions.every(s => s.closed));
  await assert.rejects(h.transfer.run(accepted, () => {}, true), /unsupported_source/);
});

test('requires exact site, track, level and HTTPS CDN before starting requests', async () => {
  const h = harness();
  assert.throws(() => new h.OfflineTransfer('https://other.example'), /unsupported_client/);
  for (const url of ['https://music.126.net/x', 'https://notmusic.126.net/x',
    'https://a.music.126.net:443/x', 'https://a.music.126.net@127.0.0.1/x',
    'https://a.music.126.net.test/x', 'https://x.test\\@a.music.126.net/x',
    'http://a.music.126.net/x', 'https://a.music.126.net/x#t']) {
    assert.throws(() => h.validateOfflineSource({ ...source, url }), /unsupported_source/);
  }
  for (const override of [{ md5: 'wrong' }, { bytes: (256 * 1024 * 1024) + 1 },
    { bytes: 0 }, { durationMs: -1 }, { level: 'mining' }, { mime: 'video/mp4' }]) {
    assert.throws(() => h.validateOfflineSource({ ...source, ...override }), /unsupported_source/);
  }
  for (const params of [['download', '../auth', 'exhigh'], ['download', '42', 'mining'],
    ['cache', '42', 'higher'], ['mining', '42', 'higher', source]]) {
    await assert.rejects(h.transfer.resolve(...params), /unsupported_source/);
  }
  await assert.rejects(h.transfer.run(source, () => {}, false), /unsupported_source/);
  assert.equal(h.calls.length, 0);
});

test('native member stream resolves the full track without granting a file', async () => {
  const h = harness();
  const grant = { ...response.data, offline: undefined, url: fresh.url, level: 'higher', access: 'vip', authorizationScope: 'authorized' };
  h.queue.push({ chunks: [json({ code: 0, data: grant })] });
  assert.equal(await h.transfer.resolveMemberPlayback('42', 'lossless', 'auto'), fresh.url);
  assert.equal(h.transfer.memberLevel, 'higher');
  h.queue.push({ chunks: [json({ code: 0, data: { ...grant, levelInferred: true } })] });
  await h.transfer.resolveMemberPlayback('42', 'lossless', 'auto');
  assert.equal(h.transfer.memberLevel, '');
  assert.match(h.calls[0].url, /42\/play-url\?level=lossless&unblockMode=auto$/);
  await assert.rejects(h.transfer.run(fresh, () => {}, false), /unsupported_source/);
  for (const invalid of [{ authorizationScope: 'guest' }, { preview: true }, { trackId: '41' },
    { sourceTrackId: '41' }, { access: 'paid' }, { restrictionReason: 'restricted' },
    { resolvedVia: 'grace' }, { url: 'https://media.example/sound' }]) {
    h.queue.push({ chunks: [json({ code: 0, data: { ...grant, ...invalid } })] });
    await assert.rejects(h.transfer.resolveMemberPlayback('42', 'lossless', 'auto'), /unsupported_source/);
  }
});

test('rejects changed, unverified, paid, preview and alternative source responses', async () => {
  for (const change of [
    { trackId: '43' }, { sourceTrackId: '43' }, { preview: true }, { access: 'vip' },
    { access: 'paid' }, { access: undefined }, { resolvedVia: 'grace' }, { restrictionReason: 'preview' },
    { offline: undefined }, { offline: { ...fresh, url: 'https://media.example/asset' } },
    { offline: { ...fresh, md5: '11111111111111111111111111111111' } },
    { offline: { ...fresh, durationMs: 3005 } }, { offline: { ...fresh, level: 'exhigh' } }
  ]) {
    const h = harness();
    h.queue.push({ chunks: [json({ code: 0, data: { ...response.data, ...change } })] });
    await assert.rejects(h.transfer.resolve('cache', '42', 'lossless', source, 'force_off'), /unsupported_source/);
    assert.match(h.calls[0].url, /play-url.*unblockMode=force_off$/);
    assert.equal(h.calls.length, 1);
  }
});

test('redirects, oversized metadata, extra bytes and truncated bodies never complete', async () => {
  for (const step of [{ status: 302, chunks: [] }, { chunks: [new ArrayBuffer(65537)] },
    { status: 401, chunks: [] }]) {
    const h = harness();
    h.queue.push(step);
    await assert.rejects(h.transfer.resolve('download', '42', 'lossless'), /transfer_failed|unsupported_source/);
    assert.equal(h.calls.length, 1);
    assert.ok(h.sessions[0].closed);
  }
  for (const step of [{ chunks: [data(1)] }, { chunks: [new ArrayBuffer(7)] }, { status: 307, chunks: [] }]) {
    const h = harness();
    h.queue.push({ chunks: [json(response)] }, step);
    const accepted = await h.transfer.resolve('download', '42', 'lossless');
    await assert.rejects(h.transfer.run(accepted, () => {}, true), /integrity_failed|transfer_failed/);
    assert.equal(h.calls.length, 2);
    assert.ok(h.sessions.every(s => s.closed));
  }
});

test('checks metering before transfer and during a network change, and honors cancellation', async () => {
  for (const reason of ['metered', 'cancel']) {
    const h = harness();
    h.queue.push({ chunks: [json(response)] });
    const accepted = await h.transfer.resolve('download', '42', 'higher');
    h.queue.push({ chunks: [data(1), () => {
      if (reason === 'metered') h.network.metered = true;
      else h.transfer.cancel();
    }, data(2, 3, 4, 5, 6)] });
    let bytes = 0;
    await assert.rejects(h.transfer.run(accepted, c => bytes += c.byteLength, true), /interrupted/);
    assert.equal(bytes, 1);
    assert.ok(h.sessions[1].cancelled);
    assert.ok(h.sessions[1].closed);
  }
  const h = harness();
  h.network.metered = true;
  assert.equal(h.networkAllowed(true), false);
  assert.equal(h.networkAllowed(false), true);
  h.network.online = false;
  assert.equal(h.networkAllowed(false), false);
});

test('a recovered download must resolve the same content again with the current account', async () => {
  const { url, ...identity } = source;
  const h = harness();
  h.queue.push({ chunks: [json(downloadResponse)] }, { chunks: [data(1, 2, 3, 4, 5, 6)] });
  const recovered = await h.transfer.resolveDownloadIdentity('42', 'lossless', identity);
  let size = 0;
  await h.transfer.run(recovered, chunk => size += chunk.byteLength, true);
  assert.equal(size, 6);
  assert.equal(h.calls[0].url, 'https://echo.miningqwq.cn/api/music/track/42/download-url?level=lossless&offline=harmonyos');
  assert.equal(h.calls[0].headers.cookie, 'test-only=synthetic');
  assert.equal(h.calls[1].url, fresh.url);
  assert.notEqual(h.calls[1].url, url);
  assert.equal(h.calls[1].headers.cookie, undefined);

  for (const change of [{ mime: 'audio/flac' }, { bytes: 7 }, { durationMs: 5000 }, { level: 'hires' },
    { md5: '11111111111111111111111111111111' }]) {
    const rejected = harness();
    rejected.queue.push({ chunks: [json(downloadResponse)] }, { chunks: [json(downloadResponse)] });
    const previous = await rejected.transfer.resolve('download', '42', 'lossless');
    await assert.rejects(rejected.transfer.resolveDownloadIdentity('42', 'lossless', { ...identity, ...change }), /unsupported_source/);
    await assert.rejects(rejected.transfer.run(previous, () => {}, true), /unsupported_source/);
    assert.equal(rejected.calls.length, 2);
  }
  for (const step of [{ status: 403, chunks: [] }, { chunks: [json({ code: 0, data: { trackId: '42' } })] }]) {
    const revoked = harness();
    revoked.queue.push(step);
    await assert.rejects(revoked.transfer.resolveDownloadIdentity('42', 'lossless', identity), /unsupported_source/);
    await assert.rejects(revoked.transfer.run(fresh, () => {}, true), /unsupported_source/);
    assert.equal(revoked.calls.length, 1);
  }
});

test('classifies a lost or metered network even if RCP rejects before the next chunk', async () => {
  for (const loss of ['offline', 'metered']) {
    const h = harness();
    h.queue.push({ chunks: [json(downloadResponse)] });
    const accepted = await h.transfer.resolve('download', '42', 'higher');
    h.queue.push({ chunks: [data(1), () => {
      if (loss === 'metered') h.network.metered = true;
      else h.network.online = false;
      throw new Error('RCP transport closed');
    }] });
    let size = 0;
    await assert.rejects(h.transfer.run(accepted, c => size += c.byteLength, true), /interrupted/);
    assert.equal(size, 1);
    assert.ok(h.sessions.every(s => s.closed));
  }
});

test('background queue retrieves the selected track lyric for the system card', async () => {
  const h = harness();
  const lines = [{timeMs: 116000, text: ' Verse '}, {timeMs: 120113, text: 'Next line'}];
  h.queue.push({chunks: [json({data: {trackId: '42', lines}})]},
    {chunks: [json({data: {trackId: '43', lines}})]});
  assert.equal(await h.transfer.memberLyrics('42'), '[01:56.00]Verse\n[02:00.11]Next line\n');
  assert.equal(h.calls[0].url, 'https://echo.miningqwq.cn/api/music/track/42/lyric');
  assert.equal(await h.transfer.memberLyrics('42'), '');
});

test('saves only the authenticated render matching the played file and never sends cookies with its bytes', async () => {
  const h = harness();
  const key = 'a'.repeat(64);
  const file = { ...source, url: h.OFFLINE_ORIGIN + '/api/music/track/42/mining/cache-' + key + '.flac', mime: 'audio/flac', level: 'hires' };
  const grant = { code: 0, data: { trackId: '42', preview: false, access: 'free', rendition: 'mining', url: file.url, offline: file } };
  h.queue.push({ chunks: [json(grant)] }, { chunks: [data(1, 2, 3, 4, 5, 6)] });
  const accepted = await h.transfer.resolveRendered('42', key, file);
  await h.transfer.run(accepted, () => {}, true);
  assert.equal(h.calls[0].headers.cookie, 'test-only=synthetic');
  assert.equal(h.calls[0].url, h.OFFLINE_ORIGIN + '/api/music/track/42/mining/session-' + key + '.flac?cache=manifest');
  assert.deepEqual(Object.keys(h.calls[1].headers), ['accept-encoding']);
  await assert.rejects(h.transfer.resolveRendered('43', key, file), /unsupported_source/);
  await assert.rejects(h.transfer.resolveRendered('42', key, source), /unsupported_source/);
});
