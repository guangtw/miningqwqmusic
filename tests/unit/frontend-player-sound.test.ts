import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const dsp = vi.hoisted(() => ({
  dspSupported: vi.fn(), attach: vi.fn(), resume: vi.fn(), setEq: vi.fn(),
  primeOnGesture: vi.fn(), markRunning: vi.fn(), markBypassed: vi.fn(), resetDetectors: vi.fn(),
}));
vi.mock('@/src/frontend/player/sound/engine', () => dsp);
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
  readonly HAVE_FUTURE_DATA = 3;
  readyState = 4;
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
  vi.clearAllMocks();
  dsp.dspSupported.mockReturnValue(false);
  dsp.attach.mockResolvedValue(true);
  dsp.resume.mockResolvedValue(true);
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

it('retains the track and uses the normal resolver when the cloud asset is unavailable', async () => {
  sources.mining.mockRejectedValueOnce(new Error('This asset is unavailable'));
  const player = await start('mining', true);
  expect(audio().paused).toBe(false);
  expect(audio().src).toContain('101.flac');
  expect(player.playerStore.get()).toMatchObject({ index: 0, mining: 'unavailable', playing: true, loading: false });
  expect(sources.original).toHaveBeenCalledTimes(1);
  expect(sources.mining).toHaveBeenCalledTimes(1);
});

it('recovers a failed cloud decoder through the normal resolver', async () => {
  const player = await start('mining', false);
  audio().dispatchEvent(new Event('error'));
  await settle();
  expect(player.playerStore.get()).toMatchObject({ index: 0, mining: 'unavailable', playing: true, loading: false });
  expect(sources.mining).toHaveBeenCalledTimes(1);
  expect(sources.original).toHaveBeenCalledTimes(1);
});

it('switches Mining EQ at the current position and preserves the paused state', async () => {
  const player = await start('mining', true);
  player.seek(17000);
  player.toggle();
  await settle();
  player.setEq(false);
  await settle();
  const next = FakeAudio.all.find(el => el.src === assetUrl(track.id, false))!;
  expect(player.audioSource()).toBe(next.src);
  expect(next.currentTime).toBe(17);
  expect(next.paused).toBe(true);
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
  expect(player.audioSource()).toBe(assetUrl(track.id, true));
  expect(dsp.attach).not.toHaveBeenCalled();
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
  expect(audio().paused).toBe(false);
  player.retrySound();
  await settle();
  expect(sources.mining).toHaveBeenCalledTimes(2);
  expect(player.audioSource()).toBe(assetUrl(track.id, false));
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

it('restores EQ on an ordinary source and keeps both Mining variants on plain decoders', async () => {
  dsp.dspSupported.mockReturnValue(true);
  const player = await start('original', true);
  expect(dsp.attach).toHaveBeenCalledTimes(1);
  const processed = dsp.attach.mock.calls[0][0] as FakeAudio;
  expect(processed.crossOrigin).toBe('anonymous');
  expect(processed.src).toBe('https://cdn.example.test/101.flac');
  expect(processed.paused).toBe(false);
  expect(sources.mining).not.toHaveBeenCalled();
  expect(dsp.resume).toHaveBeenCalled();
  const resumes = dsp.resume.mock.calls.length;
  player.setSound('mining');
  await settle();
  for (const eq of [true, false]) {
    player.setEq(eq);
    await settle();
    expect(player.playerStore.get()).toMatchObject({ mining: 'ready', activeMiningEq: eq, level: null });
    expect(processed.paused).toBe(true);
    const decoder = FakeAudio.all.find(el => el.src === assetUrl(track.id, eq))!;
    expect(decoder).toBeDefined();
    expect(decoder).not.toBe(processed);
    expect(decoder.paused).toBe(false);
    expect(decoder.crossOrigin).toBeNull();
  }
  expect(dsp.attach).toHaveBeenCalledTimes(1);
  expect(dsp.resume).toHaveBeenCalledTimes(resumes);
  expect(sources.original).toHaveBeenCalledTimes(1);
});

it('uses the ordinary decoder for Mining even on a Web Audio capable device', async () => {
  dsp.dspSupported.mockReturnValue(true);
  const player = await start('mining', true);
  expect(player.audioSource()).toBe(assetUrl(track.id, true));
  expect(dsp.attach).not.toHaveBeenCalled();
  expect(dsp.resume).not.toHaveBeenCalled();
  expect(sources.original).not.toHaveBeenCalled();
});

it('keeps the audible Mining EQ variant identified during a failed change to the other variant', async () => {
  const player = await start('mining', true);
  const previous = audio();
  let fail!: (reason: Error) => void;
  sources.mining.mockReturnValueOnce(new Promise((_done, reject) => { fail = reject; }));
  player.setEq(false);
  await settle();
  expect(previous.paused).toBe(false);
  expect(player.playerStore.get()).toMatchObject({ mining: 'resolving', activeMiningEq: true, playing: true });
  fail(new Error('This variant is unavailable'));
  await settle();
  expect(player.audioSource()).toBe(assetUrl(track.id, true));
  expect(previous.paused).toBe(false);
  expect(player.playerStore.get()).toMatchObject({ mining: 'unavailable', activeMiningEq: true, playing: true });
  expect(sources.original).not.toHaveBeenCalled();
});

it('invalidates the active ordinary URL and an in-flight Mining lookup when authorization changes', async () => {
  const player = await start('original', false);
  const old = audio();
  let finish!: () => void;
  const previous = { trackId: track.id, url: assetUrl(track.id, false), eq: false, preview: false,
    frames: 8640000, sampleRate: 48000, durationMs: 180000, renderVersion: 'mining-b-48k-v1' };
  sources.mining.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve(previous); }));
  sources.mining.mockRejectedValueOnce(new Error('Current authorization cannot play this asset'));
  player.setSound('mining');
  await settle();
  expect(old.paused).toBe(false);
  const signal = sources.mining.mock.calls[0][2] as AbortSignal;
  session.version++;
  session.changed();
  await settle();
  finish();
  await settle();
  expect(signal.aborted).toBe(true);
  expect(player.audioSource()).toContain('101.flac');
  expect(player.playerStore.get()).toMatchObject({ mining: 'unavailable', playing: true, activeMiningEq: null });
  expect(sources.original).toHaveBeenCalledTimes(2);
});

it('recovers the ordinary source at its last position when its EQ decoder lacks CORS permission', async () => {
  dsp.dspSupported.mockReturnValue(true);
  const player = await start('original', true);
  const processed = dsp.attach.mock.calls[0][0] as FakeAudio;
  processed.currentTime = 21.375;
  processed.dispatchEvent(new Event('error'));
  await settle();
  const direct = FakeAudio.all.find(el => el !== processed && !el.paused)!;
  expect(direct.src).toBe('https://cdn.example.test/101.flac');
  expect(direct.currentTime).toBe(21.375);
  expect(processed.paused).toBe(true);
  expect(dsp.markBypassed).toHaveBeenCalledWith('cors');
  expect(sources.original).toHaveBeenCalledTimes(1);
  expect(sources.mining).not.toHaveBeenCalled();
  expect(player.playerStore.get()).toMatchObject({ activeMiningEq: null, mining: 'idle', playing: true });
});

it.each(['public', 'playback-authorized'] as const)('respects a prepared %s asset after an entitlement change', async audience => {
  const url = assetUrl(track.id, true);
  sources.mining.mockResolvedValueOnce({ url, trackId: track.id, eq: true, audience, preview: false,
    frames: 8640000, sampleRate: 48000, durationMs: 180000, renderVersion: 'mining-b-48k-v1' });
  sources.mining.mockRejectedValueOnce(new Error('The new entitlement cannot play this asset'));
  const player = await start('mining', true);
  expect(player.audioSource()).toBe(url);
  session.version++;
  session.changed();
  await settle();
  if (audience === 'public') {
    expect(sources.mining).toHaveBeenCalledTimes(1);
    expect(player.audioSource()).toBe(url);
    expect(player.playerStore.get()).toMatchObject({ mining: 'ready', playing: true });
  } else {
    expect(sources.mining).toHaveBeenCalledTimes(2);
    expect(player.audioSource()).toContain('101.flac');
    expect(player.playerStore.get()).toMatchObject({ mining: 'unavailable', playing: true });
  }
  expect(sources.original).toHaveBeenCalledTimes(audience === 'public' ? 0 : 1);
});
