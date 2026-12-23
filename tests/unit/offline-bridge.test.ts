import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { music } from '@/src/frontend/api/music';
import { authStore } from '@/src/frontend/lib/account';
import { downloadTrack } from '@/src/frontend/lib/download';
import {
  enqueueOfflineDownload, findOfflineAudio, findRenderedCopy, hasOfflineAudio, listOfflineAudio, offlineCapabilities, recordAudibleCache, supportsOfflineAudio,
} from '@/src/frontend/lib/offlineAudio';
import { updateSettings } from '@/src/frontend/lib/settings';
import { toastStore } from '@/src/frontend/lib/toast';
import type { DownloadSource } from '@/src/types/music';

const track = { id: '723', name: 'Test tone', artists: [{ id: '1', name: 'Fixture' }], durationMs: 4000 };
const caps = { version: 1, cacheEnabled: false, maxCacheBytes: 512 * 1024 * 1024 };
const row = {
  id: 'ff804a47-283d-4ac0-a865-f9d3be69ff71', kind: 'download', status: 'ready',
  trackId: track.id, name: track.name, artist: 'Fixture', quality: 'lossless', level: 'exhigh',
  durationMs: track.durationMs, bytes: 16044, writtenBytes: 16044, mime: 'audio/wav',
  createdAt: 1700000000000, lastUsedAt: 1700000000000,
};
const source: DownloadSource = {
  trackId: track.id, level: row.level, url: 'https://m1.music.126.net/fixture.wav', format: 'wav',
  offline: {
    level: 'exhigh', url: 'https://m1.music.126.net/fixture.wav', mime: row.mime, bytes: row.bytes,
    md5: 'bdfe769252e2ac07349487674781eaa6', durationMs: row.durationMs,
  },
};
const local = () => new URL('/__android/audio/' + row.id, window.location.href).href;

function install(handler: (command: string, payload?: Record<string, unknown>) => unknown, version = 1) {
  const request = vi.fn(async (command: string, payload?: Record<string, unknown>) => handler(command, payload));
  vi.stubGlobal('MiningOffline', { version, request });
  return request;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const account = (id: string) => authStore.set({
  status: 'authenticated', user: { id, email: id + '@example.test' }, token: null,
});

beforeEach(() => {
  account('a');
  updateSettings({ sound: 'original', quality: 'lossless' });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('MiningOffline v1', () => {
  it.each(['mining.completed-cache.v1', 'mining.completed-cache.inear-v1',
    'mining.completed-cache.inear-v2', 'mining.completed-cache.inear-v3', 'mining.completed-cache.inear-v4'])(
    'ignores pre-upgrade mix %s even when its source is still current', async key => {
      const calls = install(() => caps);
      localStorage.setItem(key, JSON.stringify([{ id: row.id, track: track.id, input: source.offline!.md5,
        output: source.offline!.md5, until: Date.now() + 60000 }]));
      try {
        expect(await findRenderedCopy(track.id, 'auto', new AbortController().signal)).toBeUndefined();
        expect(calls).not.toHaveBeenCalled();
      } finally {
        localStorage.removeItem(key);
      }
    });

  it('orders a late fill before the next two audible versions and preserves the selected download', async () => {
    const started = deferred<void>();
    const finish = deferred<object>();
    const calls: string[] = [];
    install(command => {
      if (command === 'capabilities') return caps;
      calls.push(command);
      if (command === 'start') {
        started.resolve();
        return finish.promise;
      }
      return {};
    });
    const normal = recordAudibleCache(track, undefined, { source: source.offline!, quality: 'lossless', mode: 'auto' });
    await started.promise;
    const mining = recordAudibleCache(track);
    const download = recordAudibleCache(track, { ...row, kind: 'download', quality: 'lossless', level: 'exhigh', status: 'ready', url: local() });
    expect(calls).toEqual(['invalidate', 'start']);
    finish.resolve({});
    await Promise.all([normal, mining, download]);
    expect(calls).toEqual(['invalidate', 'start', 'invalidate', 'invalidate']);
  });

  it('requires a successful handshake on the currently installed bridge', async () => {
    const handshake = deferred<typeof caps>();
    const request = install(() => handshake.promise);
    expect(hasOfflineAudio()).toBe(false);
    const probe = supportsOfflineAudio();
    await vi.waitFor(() => expect(request.mock.calls.some(([command]) => command === 'capabilities')).toBe(true));
    expect(hasOfflineAudio()).toBe(false);
    handshake.resolve(caps);
    await expect(probe).resolves.toBe(true);
    expect(hasOfflineAudio()).toBe(true);

    const wrong = install(() => caps, 2);
    expect(hasOfflineAudio()).toBe(false);
    await expect(supportsOfflineAudio()).resolves.toBe(false);
    expect(wrong).not.toHaveBeenCalled();
  });

  it('does not enable a replacement bridge from an obsolete probe', async () => {
    const handshake = deferred<typeof caps>();
    const original = install(() => handshake.promise);
    const probe = supportsOfflineAudio();
    await vi.waitFor(() => expect(original).toHaveBeenCalled());
    install(() => { throw new Error('unsupported_client'); });
    handshake.resolve(caps);
    await probe;
    expect(hasOfflineAudio()).toBe(false);
    await expect(supportsOfflineAudio()).resolves.toBe(false);
  });

  it('revokes confirmed support if the native service is detached', async () => {
    let connected = true;
    vi.stubGlobal('MiningOffline', { version: 1, request: () => {
      if (!connected) throw new Error('native IPC is detached');
      return Promise.resolve(caps);
    } });
    await expect(supportsOfflineAudio()).resolves.toBe(true);
    connected = false;
    await expect(offlineCapabilities()).rejects.toThrow();
    expect(hasOfflineAudio()).toBe(false);
  });

  it.each([{}, { ...caps, version: 2 }, { ...caps, maxCacheBytes: -1 }, { ...caps, cacheEnabled: 'true' }])(
    'hides management for malformed capability data %#', async (broken) => {
      install(() => broken);
      await expect(supportsOfflineAudio()).resolves.toBe(false);
      expect(hasOfflineAudio()).toBe(false);
    },
  );

  it('exposes public metadata and actual quality without native paths, credentials, or checksums', async () => {
    const internal = { ...row, path: '/private/fixture.wav', token: 'test-only', url: source.url, md5: source.offline!.md5 };
    install((command) => command === 'capabilities' ? caps : { ...caps, entries: [internal] });
    await expect(supportsOfflineAudio()).resolves.toBe(true);
    const list = await listOfflineAudio();
    expect(list.entries).toHaveLength(1);
    expect(list.entries[0]).toMatchObject({ id: row.id, quality: 'lossless', level: 'exhigh' });
    for (const field of ['path', 'token', 'url', 'md5']) expect(list.entries[0]).not.toHaveProperty(field);
  });

  it('keeps processed downloads closed even when a bridge advertises them', async () => {
    install(() => ({ ...caps, processedAssetDownload: true }));
    expect(await offlineCapabilities()).toMatchObject({ processedAssetDownload: false });
  });

  it('uses a verified ready file and keeps requested quality distinct from actual quality', async () => {
    let status = 'transferring';
    install((command) => command === 'capabilities' ? caps : { ...row, status, url: local() });
    await supportsOfflineAudio();
    const lookup = () => findOfflineAudio(track.id, 'lossless', { id: row.id });
    // A transfer at 100% still requires native integrity and decoder checks.
    expect(await lookup().catch(() => undefined)).toBeUndefined();
    status = 'ready';
    expect(await lookup()).toMatchObject({ id: row.id, quality: 'lossless', level: 'exhigh', url: local() });
  });

  it.each([
    'https://example.test/__android/audio/example',
    'file:///private/fixture.wav',
    '/api/music/track/723/download-url',
    '/__android/audio/' + row.id + '?token=fixture',
  ])('rejects an unexpected readback address %s', async (url) => {
    install((command) => command === 'capabilities' ? caps : { ...row, url });
    await supportsOfflineAudio();
    expect(await findOfflineAudio(track.id, 'lossless', { id: row.id }).catch(() => undefined)).toBeUndefined();
  });

  it('discards a resolved download if the user switches A → B → A during source resolution', async () => {
    const resolution = deferred<DownloadSource>();
    const download = vi.spyOn(music, 'downloadUrl').mockReturnValue(resolution.promise);
    const request = install((command) => command === 'capabilities' ? caps : row);
    await supportsOfflineAudio();
    const enqueue = enqueueOfflineDownload(track, 'lossless');
    await vi.waitFor(() => expect(download).toHaveBeenCalled());
    account('b');
    account('a');
    resolution.resolve(source);
    await expect(enqueue).rejects.toThrow();
    expect(request.mock.calls.map(([command]) => command)).not.toContain('start');
  });

  it('does not return an in-flight local grant to a new account', async () => {
    const reply = deferred<unknown>();
    const request = install((command) => command === 'capabilities' ? caps : reply.promise);
    await supportsOfflineAudio();
    const finding = findOfflineAudio(track.id, 'lossless', { id: row.id });
    await vi.waitFor(() => expect(request.mock.calls.some(([command]) => command === 'find')).toBe(true));
    account('b');
    reply.resolve({ ...row, url: local() });
    expect(await finding.catch(() => undefined)).toBeUndefined();
  });
});

describe('song menu download', () => {
  it.each(['absent', 'refused'])('retains the ordinary browser download with the bridge %s', async (mode) => {
    const request = mode === 'refused' ? install(() => { throw new Error('unsupported_client'); }) : undefined;
    const download = vi.spyOn(music, 'downloadUrl').mockResolvedValue(source);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('cross-origin read refused')));
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    await downloadTrack(track);
    expect(download).toHaveBeenCalledWith(track.id, 'lossless');
    expect(open).toHaveBeenCalledWith(source.url, '_blank', 'noopener');
    if (request) expect(request.mock.calls.every(([command]) => command === 'capabilities')).toBe(true);
  });

  it('saves the ordinary browser file with the established filename when bytes are readable', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(music, 'downloadUrl').mockResolvedValue(source);
      const blob = new Blob(['generated test bytes']);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, blob: async () => blob }));
      class BlobUrl extends URL {
        static createObjectURL = vi.fn(() => 'blob:fixture');
        static revokeObjectURL = vi.fn();
      }
      vi.stubGlobal('URL', BlobUrl);
      const clicks: string[] = [];
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
        clicks.push(this.download);
      });
      await downloadTrack(track);
      expect(BlobUrl.createObjectURL).toHaveBeenCalledWith(blob);
      expect(clicks).toEqual(['Fixture - Test tone.wav']);
      await vi.advanceTimersByTimeAsync(30000);
      expect(BlobUrl.revokeObjectURL).toHaveBeenCalledWith('blob:fixture');
    } finally {
      vi.useRealTimers();
    }
  });

  it('queues an ordinary source with the requested quality and unmetered policy', async () => {
    const request = install((command) => command === 'capabilities' ? caps : { ...row, status: 'queued', writtenBytes: 0 });
    const download = vi.spyOn(music, 'downloadUrl').mockResolvedValue(source);
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await downloadTrack(track);
    expect(download).toHaveBeenCalledWith(track.id, 'lossless', 'v1');
    expect(request).toHaveBeenCalledWith('start', expect.objectContaining({
      kind: 'download', quality: 'lossless', unmeteredOnly: true, source: source.offline,
    }));
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects an authorization for another track before calling the native queue', async () => {
    const request = install(() => caps);
    vi.spyOn(music, 'downloadUrl').mockResolvedValue({ ...source, trackId: '999' });
    await downloadTrack(track);
    expect(request.mock.calls.map(([command]) => command)).not.toContain('start');
  });

  it('keeps Mining downloads closed even when a native version 1 bridge is available', async () => {
    const request = install(() => caps);
    const download = vi.spyOn(music, 'downloadUrl').mockResolvedValue(source);
    updateSettings({ sound: 'mining', quality: 'hires' });
    await downloadTrack(track);
    expect(toastStore.get().current?.text).toMatch(/Mining/);
    expect(download).not.toHaveBeenCalled();
    expect(request.mock.calls.map(([command]) => command)).not.toContain('start');
  });
});

it.each([undefined, 'inear-v4', 'unknown'])('does not cache a render of a different or unconfirmed profile (%s)', async profile => {
  const key = 'b'.repeat(64);
  const url = '/api/music/track/' + track.id + '/mining/session-' + key + '.flac';
  const calls = install(command => command === 'capabilities' ? { ...caps, renderedPlaybackCache: true, cacheEnabled: true } : { id: row.id });
  const rendered = { ...source.offline!, url: 'https://echo.miningqwq.cn/api/music/track/' + track.id + '/mining/cache-' + key + '.flac' };
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ code: 0, data: {
    trackId: track.id, rendition: 'mining', miningProfile: profile, sourceMd5: source.offline!.md5, offline: rendered,
  } }));
  vi.stubGlobal('fetch', fetcher);
  await recordAudibleCache(track, undefined, undefined, url);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(calls.mock.calls.map(([command]) => command)).not.toContain('start');
});

it('stores the rendered bytes after output and ignores a late render if the listener switched back', async () => {
  const key = 'a'.repeat(64);
  const url = '/api/music/track/' + track.id + '/mining/session-' + key + '.flac';
  const rendered = { ...source.offline!, url: 'https://echo.miningqwq.cn/api/music/track/' + track.id + '/mining/cache-' + key + '.flac' };
  const calls = install(command => command === 'capabilities' ? { ...caps, renderedPlaybackCache: true, cacheEnabled: true } : { id: row.id });
  const manifest = () => Response.json({ code: 0, data: { trackId: track.id, rendition: 'mining',
    miningProfile: 'inear-v5', sourceMd5: source.offline!.md5, offline: rendered } });
  const fetcher = vi.fn().mockResolvedValueOnce(manifest());
  vi.stubGlobal('fetch', fetcher);
  await recordAudibleCache(track, undefined, undefined, url);
  expect(calls).toHaveBeenCalledWith('start', expect.objectContaining({ kind: 'cache', miningSession: key, source: rendered }));
  const late = deferred<Response>();
  fetcher.mockReturnValueOnce(late.promise);
  const filling = recordAudibleCache(track, undefined, undefined, url);
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  await recordAudibleCache(track, undefined, { source: source.offline!, quality: 'exhigh', mode: 'auto' });
  late.resolve(manifest());
  await filling;
  expect(calls.mock.calls.filter(([name]) => name === 'start')).toHaveLength(2);
  expect(calls.mock.calls.filter(([name]) => name === 'start').at(-1)?.[1]).toMatchObject({ source: source.offline });
});
