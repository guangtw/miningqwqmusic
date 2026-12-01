import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const sources = vi.hoisted(() => ({ original: vi.fn(), mining: vi.fn() }));
vi.mock('@/src/frontend/api', () => ({
  ApiError: class extends Error {}, coverOf: () => '',
  music: { playUrl: sources.original, miningSource: sources.mining, lyric: async () => ({ lines: [] }) },
}));
const session = vi.hoisted(() => ({ version: 1, token: undefined as string | undefined, changed: () => {} }));
vi.mock('@/src/frontend/lib/account', () => ({
  authStore: {
    get: () => ({ user: { id: 'me' }, status: 'authenticated', token: session.token,
      playbackAuthorization: { enabled: true, version: session.version } }),
    subscribe: (fn: () => void) => { session.changed = fn; return () => {}; },
  },
  pushRecent: () => {},
}));

class FakeAudio extends EventTarget {
  static all: FakeAudio[] = [];
  paused = true; currentTime = 0; duration = 180; volume = 1; muted = false; src = ''; crossOrigin: string | null = null;
  constructor() { super(); FakeAudio.all.push(this); }
  play = vi.fn(async () => {
    if (!this.paused) return;
    this.paused = false;
    this.dispatchEvent(new Event('play'));
    this.dispatchEvent(new Event('playing'));
  });
  pause() { if (!this.paused) { this.paused = true; this.dispatchEvent(new Event('pause')); } }
  load() { this.currentTime = 0; }
  removeAttribute() { this.src = ''; }
  getAttribute() { return this.src || null; }
  get currentSrc() { return this.src; }
}
const track = { id: '101', name: 'One', artists: [{ id: 'a', name: 'Artist' }], durationMs: 180000 };
const assetUrl = (id: string, eq: boolean) => `/api/music/track/${id}/mining/${Number(eq)}-${'a'.repeat(64)}.wav`;
const audio = () => FakeAudio.all[0];
const settle = () => vi.advanceTimersByTimeAsync(1000);

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  FakeAudio.all = [];
  session.version = 1;
  session.token = undefined;
  vi.stubGlobal('Audio', FakeAudio);
  for (const name of ['AudioContext', 'webkitAudioContext', 'AudioWorkletNode']) vi.stubGlobal(name, undefined);
  vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] });
  sources.original.mockReset().mockImplementation(async (id: string) => ({
    url: `https://cdn.example.test/${id}.flac`, preview: false, level: 'hires',
  }));
  sources.mining.mockReset().mockImplementation(async (id: string, eq: boolean) => ({
    url: assetUrl(id, eq), trackId: id, eq, preview: false,
    frames: 8640000, sampleRate: 48000, durationMs: 180000, renderVersion: 'mining-b-48k-v1',
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

async function start(sound: 'mining' | 'original', eq: boolean) {
  localStorage.setItem('cph.settings.v2', JSON.stringify({ quality: 'hires', sound, eq }));
  const player = await import('@/src/frontend/player/player');
  player.playList([track, { ...track, id: '102' }]);
  await settle();
  return player;
}

it.each([false, true])('Hi-Res keeps its source and authorization path with saved EQ=%s', async eq => {
  const player = await start('original', eq);
  expect(sources.original).toHaveBeenCalledWith(track.id, 'hires', undefined, expect.any(AbortSignal), 'auto');
  expect(FakeAudio.all).toHaveLength(1);
  expect(audio().src).toContain('101.flac');
  expect(audio().paused).toBe(false);
  player.setEq(!eq);
  await settle();
  expect(sources.original).toHaveBeenCalledTimes(1);
  expect(sources.mining).not.toHaveBeenCalled();
});

it.each([false, true])('plays only the requested Mining asset with EQ=%s and no Web Audio API', async eq => {
  const player = await start('mining', eq);
  expect(FakeAudio.all).toHaveLength(1);
  expect(audio().src).toBe(assetUrl(track.id, eq));
  expect(audio().crossOrigin).toBeNull();
  expect(audio().paused).toBe(false);
  expect(sources.mining).toHaveBeenCalledExactlyOnceWith(track.id, eq, expect.any(AbortSignal));
  expect(sources.original).not.toHaveBeenCalled();
  expect(player.playerStore.get()).toMatchObject({ playing: true, mining: 'ready', level: null });
});

it('reports an unavailable asset without playing a lower tier or skipping the song', async () => {
  sources.mining.mockRejectedValueOnce(new Error('This asset is unavailable'));
  const player = await start('mining', true);
  expect(audio().paused).toBe(true);
  expect(audio().src).toBe('');
  expect(player.playerStore.get()).toMatchObject({ index: 0, mining: 'unavailable', playing: false, loading: false });
  expect(sources.original).not.toHaveBeenCalled();
  expect(sources.mining).toHaveBeenCalledTimes(1);
});

it('reports a media failure without renewing the asset or obtaining the original', async () => {
  const player = await start('mining', false);
  audio().dispatchEvent(new Event('error'));
  await settle();
  expect(player.playerStore.get()).toMatchObject({ index: 0, mining: 'unavailable', playing: false, loading: false });
  expect(sources.mining).toHaveBeenCalledTimes(1);
  expect(sources.original).not.toHaveBeenCalled();
});

it('switches Mining EQ at the current position and preserves the paused state', async () => {
  const player = await start('mining', true);
  player.seek(17000);
  player.toggle();
  await settle();
  player.setEq(false);
  await settle();
  expect(audio().src).toBe(assetUrl(track.id, false));
  expect(audio().currentTime).toBe(17);
  expect(audio().paused).toBe(true);
  expect(sources.mining).toHaveBeenCalledTimes(2);
  expect(sources.original).not.toHaveBeenCalled();
});

it('preserves the Mining EQ preference when explicitly choosing an ordinary quality', async () => {
  const player = await start('mining', true);
  player.setQuality('lossless');
  await settle();
  const { getSettings } = await import('@/src/frontend/lib/settings');
  expect(getSettings()).toMatchObject({ quality: 'lossless', sound: 'original', eq: true });
  expect(sources.original).toHaveBeenLastCalledWith(track.id, 'lossless', undefined, expect.any(AbortSignal), 'auto');
  player.setSound('mining');
  await settle();
  expect(getSettings()).toMatchObject({ quality: 'hires', sound: 'mining', eq: true });
  expect(audio().src).toBe(assetUrl(track.id, true));
  expect(FakeAudio.all).toHaveLength(1);
});

it('waits for an explicit retry after a Mining failure despite repeated room progress updates', async () => {
  sources.mining.mockRejectedValueOnce(new Error('Asset temporarily unavailable'));
  const player = await start('mining', false);
  const queue = player.playerStore.get().queue;
  for (const positionMs of [2000, 4000, 6000]) {
    player.applyRemote({ queue, index: 0, positionMs, playing: true });
    await settle();
  }
  expect(player.playerStore.get().mining).toBe('unavailable');
  expect(sources.mining).toHaveBeenCalledTimes(1);
  expect(audio().paused).toBe(true);
  player.retrySound();
  await settle();
  expect(sources.mining).toHaveBeenCalledTimes(2);
  expect(audio().src).toBe(assetUrl(track.id, false));
});

it('discards a pending ordinary source when authorization changes while paused', async () => {
  let finish!: (value: { url: string; preview: false }) => void;
  sources.original.mockReturnValueOnce(new Promise(done => { finish = done; }));
  const player = await start('original', false);
  player.toggle();
  const signal = sources.original.mock.calls[0][3] as AbortSignal;
  session.token = 'test-session-after-change';
  session.version++;
  session.changed();
  finish({ url: 'https://cdn.example.test/obsolete', preview: false });
  await settle();
  expect(signal.aborted).toBe(true);
  expect(audio().src).toBe('');
  expect(audio().paused).toBe(true);
  player.toggle();
  await settle();
  expect(sources.original).toHaveBeenCalledTimes(2);
  expect(sources.original).toHaveBeenLastCalledWith(track.id, 'hires', session.token, expect.any(AbortSignal), 'auto');
  expect(audio().src).toContain('101.flac');
  expect(audio().paused).toBe(false);
});
