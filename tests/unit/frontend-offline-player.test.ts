import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { OfflinePlayback } from '@/src/frontend/lib/offlineAudio';

const f = vi.hoisted(() => ({
  source: vi.fn(), mining: vi.fn(), find: vi.fn(), start: vi.fn(), invalidate: vi.fn(), remove: vi.fn(),
  handshake: vi.fn(async () => true), ready: false, user: 'alice', authorizationChanged: () => {},
}));
vi.mock('@/src/frontend/api', async () => ({
  ApiError: (await import('@/src/frontend/api/http')).ApiError, coverOf: () => '',
  music: { playUrl: f.source, miningSource: f.mining, lyric: async () => ({ lines: [] }) },
}));
vi.mock('@/src/frontend/lib/account', () => ({
  authStore: {
    get: () => ({ user: { id: f.user }, token: f.user, status: 'authenticated' }),
    subscribe: (fn: () => void) => { f.authorizationChanged = fn; return () => {}; },
  }, pushRecent: () => {},
}));
vi.mock('@/src/frontend/lib/offlineAudio', () => ({
  recordAudibleCache: (track: { id: string }, local: unknown, eligible?: { quality: string; source: unknown; mode: string }) =>
    eligible ? f.start(track, eligible.quality, eligible.source, eligible.mode) : local ? Promise.resolve() : f.invalidate(track.id),
  findRenderedCopy: async () => undefined, findOfflineAudio: f.find, cachePlayedAudio: f.start, removeOfflineAudio: f.remove, invalidateTrackCache: f.invalidate,
  hasOfflineAudio: () => f.ready, supportsOfflineAudio: f.handshake,
  offlineEntryTrack: (e: OfflinePlayback) => ({ id: e.trackId, name: e.name, artists: [], durationMs: e.durationMs }),
}));

class Media extends EventTarget {
  static current: Media;
  paused = true; currentTime = 0; duration = 12; volume = 1; src = ''; muted = false;
  constructor() { super(); Media.current = this; }
  play = async () => { this.paused = false; this.dispatchEvent(new Event('play')); };
  pause() { this.paused = true; this.dispatchEvent(new Event('pause')); }
  removeAttribute() { this.src = ''; }
  getAttribute() { return this.src || null; }
  load() {}
}
const track = { id: '1', name: '合成音轨', artists: [], durationMs: 12000 };
const entry: OfflinePlayback = {
  id: 'stored-file', trackId: track.id, name: track.name, artist: '', kind: 'download', status: 'ready', quality: 'lossless',
  level: 'exhigh', durationMs: 12000, mime: 'audio/mpeg', bytes: 24000, writtenBytes: 24000,
  createdAt: 1, lastUsedAt: 1, url: 'https://example.test/local/stored-file',
};
const offline = { url: 'https://m1.music.126.net/fixture.mp3', mime: 'audio/mpeg', bytes: entry.bytes,
  durationMs: entry.durationMs, md5: '1234567890abcdef1234567890abcdef', level: 'exhigh' };
const source = { trackId: track.id, url: offline.url, access: 'free', level: 'exhigh', preview: false, offline };

async function setup(online = true, mining = false) {
  vi.stubGlobal('navigator', { userAgent: '', onLine: online });
  vi.stubGlobal('MiningOffline', { version: 1 });
  localStorage.setItem('cph.settings.v2', JSON.stringify({ quality: mining ? 'hires' : 'lossless', sound: mining ? 'mining' : 'original' }));
  return import('@/src/frontend/player/player');
}
beforeEach(() => {
  vi.resetModules(); vi.resetAllMocks(); localStorage.clear(); f.user = 'alice'; f.ready = false;
  vi.stubGlobal('Audio', Media);
  vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] });
  f.handshake.mockImplementation(async () => (f.ready = true)); f.source.mockResolvedValue(source); f.mining.mockResolvedValue({ ...source, url: '/api/music/track/1/mining/prepared', durationMs: 12000 }); f.find.mockResolvedValue(undefined);
  for (const action of [f.start, f.remove, f.invalidate]) action.mockResolvedValue(undefined);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });

it('first handshakes, verifies online content, then caches only after media actually plays', async () => {
  const player = await setup();
  player.playList([track]);
  await vi.advanceTimersByTimeAsync(500);
  expect(f.handshake).toHaveBeenCalledTimes(1);
  expect(f.source).toHaveBeenCalledWith(track.id, 'lossless', 'alice', expect.anything(), 'auto', 'v1');
  expect(f.find).toHaveBeenCalledWith(track.id, 'lossless', { md5: offline.md5 });
  expect(f.start).not.toHaveBeenCalled();
  Media.current.muted = true;
  Media.current.dispatchEvent(new Event('playing'));
  expect(f.start).not.toHaveBeenCalled();
  Media.current.muted = false;
  Media.current.dispatchEvent(new Event('volumechange'));
  Media.current.dispatchEvent(new Event('playing'));
  Media.current.dispatchEvent(new Event('playing'));
  expect(f.start).toHaveBeenCalledExactlyOnceWith(track, 'lossless', offline, 'auto');
  expect(player.playerStore.get().level).toBe('exhigh');
});

it('uses a selected saved file offline, seeks and bypasses local sound processing', async () => {
  const player = await setup(false, true);
  f.find.mockResolvedValue(entry);
  player.playOfflineEntry(entry);
  await vi.advanceTimersByTimeAsync(500);
  expect(f.find).toHaveBeenCalledExactlyOnceWith(track.id, 'lossless', { id: entry.id, anyQuality: true });
  expect(Media.current.src).toBe(entry.url);
  expect(player.playerStore.get()).toMatchObject({ playing: true, level: 'exhigh' });
  player.seek(4300);
  expect(player.audioTime()).toBe(4300);
  player.retrySound();
  expect(player.playerStore.get().mining).toBe('idle');
  expect(f.mining).not.toHaveBeenCalled();
  expect(f.source).not.toHaveBeenCalled();
  expect(f.start).not.toHaveBeenCalled();
});

it('keeps the audible ordinary cache through a failed preparation, then follows the successful handover and switch back', async () => {
  const player = await setup();
  player.playList([track]);
  await vi.advanceTimersByTimeAsync(500);
  const original = Media.current;
  original.currentTime = 4;
  original.dispatchEvent(new Event('playing'));
  expect(f.start).toHaveBeenCalledTimes(1);

  let fail!: (reason: Error) => void;
  f.mining.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
  player.setSound('mining');
  await vi.advanceTimersByTimeAsync(10);
  expect(player.playerStore.get().mining).toBe('resolving');
  fail(new Error('队列已满'));
  await vi.advanceTimersByTimeAsync(10);
  expect(player.playerStore.get().mining).toBe('unavailable');
  expect(original.paused).toBe(true);
  expect(f.invalidate).not.toHaveBeenCalled();

  player.retrySound();
  await vi.advanceTimersByTimeAsync(10);
  const prepared = Media.current;
  expect(prepared.src).toContain('/mining/prepared');
  expect(f.invalidate).not.toHaveBeenCalled();
  prepared.dispatchEvent(new Event('canplay'));
  await vi.advanceTimersByTimeAsync(10);
  expect(player.playerStore.get()).toMatchObject({ mining: 'ready', playing: true, position: 4000 });
  expect(prepared).toBe(original);
  prepared.dispatchEvent(new Event('playing'));
  expect(prepared.muted).toBe(false);
  expect(f.invalidate).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(32);
  prepared.dispatchEvent(new Event('volumechange'));
  expect(f.invalidate).toHaveBeenCalledExactlyOnceWith(track.id);

  player.setQuality('lossless');
  await vi.advanceTimersByTimeAsync(500);
  expect(Media.current.src).toBe(source.url);
  expect(f.start).toHaveBeenCalledTimes(1);
  Media.current.dispatchEvent(new Event('playing'));
  expect(f.start).toHaveBeenCalledTimes(2);
});

it('preserves the standalone Harmony AVPlayer entry point for an imported file while offline', async () => {
  vi.stubEnv('NEXT_PUBLIC_HARMONY_DEVICE_LIBRARY', '1');
  const player = await setup(false, true);
  const imported = { ...track, id: 'my-test-tone.wav' };
  f.source.mockResolvedValue({ url: imported.id, preview: false });
  player.playList([imported]);
  await vi.advanceTimersByTimeAsync(500);
  expect(Media.current.src).toBe(imported.id);
  expect(player.playerStore.get().mining).toBe('idle');
  expect(f.mining).not.toHaveBeenCalled();
  expect(f.handshake).not.toHaveBeenCalled();
  expect(f.find).not.toHaveBeenCalled();
});

it('keeps a live Mining request away from cache and verified original lookup', async () => {
  const player = await setup(true, true);
  player.playList([track]);
  await vi.advanceTimersByTimeAsync(500);
  Media.current.dispatchEvent(new Event('canplay'));
  await vi.advanceTimersByTimeAsync(10);
  Media.current.dispatchEvent(new Event('playing'));
  expect(player.playerStore.get()).toMatchObject({ mining: 'ready', playing: true });
  expect(f.invalidate).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(32);
  Media.current.dispatchEvent(new Event('volumechange'));
  expect(f.invalidate).toHaveBeenCalledExactlyOnceWith(track.id);
  expect(f.mining).toHaveBeenCalledExactlyOnceWith(track.id, true, expect.anything(), 'auto');
  expect(f.source).not.toHaveBeenCalled();
  expect(f.find).not.toHaveBeenCalled();
  expect(f.start).not.toHaveBeenCalled();
});

it('bypasses local copies and clears only track cache on a manual stable-source switch', async () => {
  const player = await setup();
  f.find.mockResolvedValue(entry);
  player.playList([track]);
  await vi.advanceTimersByTimeAsync(500);
  expect(Media.current.src).toBe(entry.url);
  expect(player.switchToStableSource(track.id)).toBe(true);
  await vi.advanceTimersByTimeAsync(500);
  expect(f.invalidate).not.toHaveBeenCalled();
  Media.current.dispatchEvent(new Event('playing'));
  expect(f.invalidate).toHaveBeenCalledExactlyOnceWith(track.id);
  expect(f.source.mock.calls[1].slice(4)).toEqual(['force_off']);
  expect(f.find).toHaveBeenCalledTimes(1);
  expect(f.remove).not.toHaveBeenCalled();
  expect(Media.current.src).toBe(source.url);
});

it('invalidates restricted audio and never recovers local content on an HTTP authorization failure', async () => {
  const player = await setup();
  f.source.mockResolvedValueOnce({ ...source, preview: true, access: 'paid' });
  player.playList([track]);
  await vi.advanceTimersByTimeAsync(500);
  expect(f.invalidate).not.toHaveBeenCalled();
  Media.current.dispatchEvent(new Event('playing'));
  expect(f.invalidate).toHaveBeenCalledWith(track.id);
  expect(f.start).not.toHaveBeenCalled();
  const { ApiError } = await import('@/src/frontend/api');
  f.source.mockRejectedValue(new ApiError('播放未获授权', 3001, 403));
  player.playList([track]);
  await vi.advanceTimersByTimeAsync(500);
  expect(f.find).not.toHaveBeenCalled();
  expect(player.playerStore.get().playing).toBe(false);
});

it('looks up an available quality after a lost transport connection and shows the actual file quality', async () => {
  const player = await setup();
  const { ApiError } = await import('@/src/frontend/api');
  f.source.mockRejectedValue(new ApiError('连不上服务', 5000, 0));
  f.find.mockResolvedValue(entry);
  player.playList([track]);
  await vi.advanceTimersByTimeAsync(500);
  expect(f.find).toHaveBeenCalledWith(track.id, 'lossless', { anyQuality: true });
  expect(player.playerStore.get()).toMatchObject({ level: 'exhigh', playing: true });
});

it.each(['cache', 'download'] as const)('recovers a damaged %s once without deleting a download', async kind => {
  const player = await setup();
  f.find.mockResolvedValue({ ...entry, kind });
  player.playList([track]);
  await vi.advanceTimersByTimeAsync(500);
  expect(Media.current.src).toBe(entry.url);
  Media.current.currentTime = 4;
  Media.current.dispatchEvent(new Event('error'));
  await vi.advanceTimersByTimeAsync(500);
  expect(f.remove.mock.calls).toEqual(kind === 'cache' ? [[entry.id]] : []);
  expect(f.source).toHaveBeenCalledTimes(2);
  expect(f.find).toHaveBeenCalledTimes(1);
  expect(Media.current.src).toBe(source.url);
  expect(player.audioTime()).toBe(4000);
  Media.current.dispatchEvent(new Event('error'));
  await vi.advanceTimersByTimeAsync(500);
  expect(f.source).toHaveBeenCalledTimes(2);
});

it('invalidates an in-flight find on account switch, then requests the source with the new account', async () => {
  const player = await setup();
  let finish!: (row: OfflinePlayback) => void;
  f.find.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  player.playList([track]);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.find).toHaveBeenCalledTimes(1);
  f.user = 'bob';
  f.authorizationChanged();
  finish(entry);
  await vi.advanceTimersByTimeAsync(500);
  expect(f.source.mock.calls.map((args) => args[2])).toEqual(['alice', 'bob']);
  expect(Media.current.src).toBe(source.url);
  Media.current.dispatchEvent(new Event('playing'));
  expect(f.start).not.toHaveBeenCalled();
});

it('replaces a local file with the room source even when remote sync targets the same song', async () => {
  const player = await setup();
  f.find.mockResolvedValue(entry);
  player.playOfflineEntry(entry);
  await vi.advanceTimersByTimeAsync(500);
  expect(Media.current.src).toBe(entry.url);
  player.applyRemote({ queue: [track], index: 0, positionMs: 2000, playing: false });
  await vi.advanceTimersByTimeAsync(500);
  expect(Media.current.src).toBe(source.url);
  expect(Media.current.currentTime).toBe(2);
  expect(Media.current.paused).toBe(true);
  expect(f.source.mock.calls[0]).toHaveLength(5);
  expect(f.find).toHaveBeenCalledTimes(1);
});
