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
  networkState = 2;
  buffered?: Pick<TimeRanges, 'length' | 'start' | 'end'>;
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
const sessionUrl = (id: string) => `/api/music/track/${id}/mining/session-${'c'.repeat(64)}.flac`;
function mockSession() {
  sources.mining.mockImplementation(async (id: string) => ({ trackId: id, url: sessionUrl(id), eq: true, growing: true,
    durationMs: 180000, frames: 8640000, sampleRate: 48000, renderVersion: 'mining-session-flac-v1' }));
}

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

it('warms just the next sequential source near the end and aborts the hint on a skip', async () => {
  const send = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', send);
  mockSession();
  const player = await start('mining', true);
  audio().currentTime = 167;
  audio().dispatchEvent(new Event('timeupdate'));
  expect(send).not.toHaveBeenCalled();
  audio().currentTime = 169;
  audio().dispatchEvent(new Event('timeupdate'));
  audio().dispatchEvent(new Event('timeupdate'));
  expect(send).toHaveBeenCalledExactlyOnceWith(sessionUrl('101') + '?next=102&unblockMode=auto',
    expect.objectContaining({ method: 'POST', signal: expect.any(AbortSignal) }));
  expect(sources.mining).toHaveBeenCalledTimes(1);
  const signal = send.mock.calls[0][1].signal;
  player.next();
  await settle();
  expect(signal?.aborted).toBe(true);
  expect(audio().src).toBe(sessionUrl('102'));
});

it.each([
  ['iPhone', 'iPhone', 5, '.wav'],
  ['iPad', 'iPad', 5, '.wav'],
  ['Macintosh', 'MacIntel', 5, '.wav'],
  ['Android', 'Linux', 5, '.flac'],
  ['Windows', 'Win32', 0, '.flac'],
] as const)('selects a finite cold stream only for iOS on %s', async (userAgent, platform, maxTouchPoints, suffix) => {
  vi.stubGlobal('navigator', { userAgent, platform, maxTouchPoints, onLine: true });
  mockSession();
  const player = await start('mining', true);
  expect(audio().src).toBe(sessionUrl('101').replace('.flac', suffix));
  expect(player.playerStore.get().mining).toBe('ready');
  expect(sources.original).not.toHaveBeenCalled();
});

it('tries the same completed FLAC if iOS rejects the finite wave without dropping the selected effect', async () => {
  vi.stubGlobal('navigator', { userAgent: 'iPhone', platform: 'iPhone', maxTouchPoints: 5, onLine: true });
  mockSession();
  localStorage.setItem('cph.settings.v2', JSON.stringify({ quality: 'hires', sound: 'mining' }));
  const player = await import('@/src/frontend/player/player');
  audio().readyState = 0;
  player.playList([track]);
  await settle();
  expect(audio().src).toBe(sessionUrl('101').replace('.flac', '.wav'));
  audio().dispatchEvent(new Event('error'));
  await settle();
  expect(audio().src).toBe(sessionUrl('101') + '?indexed=1');
  audio().readyState = 1;
  audio().dispatchEvent(new Event('loadedmetadata'));
  await settle();
  expect(audio().paused).toBe(false);
  expect(sources.mining).toHaveBeenCalledTimes(1);
  expect(sources.original).not.toHaveBeenCalled();
});

it('fades both Mining tracks, ignores stale events, and permits a reversed pause without a gain jump', async () => {
  mockSession();
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
  const player = await start('mining', true);
  player.setVolume(.7);
  player.toggle();
  await vi.advanceTimersByTimeAsync(96);
  const gain = audio().volume;
  expect(gain).toBeGreaterThan(.35);
  expect(gain).toBeLessThan(.7);
  player.toggle();
  await vi.advanceTimersByTimeAsync(0);
  expect(audio().volume).toBeCloseTo(gain);
  await settle();
  player.next();
  await vi.advanceTimersByTimeAsync(128);
  expect(audio().src).toBe(sessionUrl('101'));
  expect(audio().volume).toBeGreaterThan(0);
  expect(audio().volume).toBeLessThan(.7);
  audio().dispatchEvent(new Event('ended'));
  await vi.advanceTimersByTimeAsync(178);
  expect(audio().src).toBe(sessionUrl('102'));
  expect(audio().volume).toBeLessThan(.05);
  await settle();
  expect(audio().volume).toBeCloseTo(.7);
  player.toggle();
  await settle();
  expect(audio().paused).toBe(true);
  expect(audio().volume).toBe(0);
});

it('reopens a stuck progressive decoder at the same cursor without another resolver or a switch to original', async () => {
  mockSession();
  const source = sources.mining.getMockImplementation()!;
  sources.mining.mockImplementation(async id => ({ ...await source(id), seekPreparation: true }));
  const send = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', send);
  await start('mining', true);
  audio().currentTime = 1.35;
  audio().readyState = 1;
  audio().dispatchEvent(new Event('waiting'));
  await vi.advanceTimersByTimeAsync(520);
  expect(send).not.toHaveBeenCalled();
  audio().dispatchEvent(new Event('waiting'));
  await vi.advanceTimersByTimeAsync(260);
  expect(send).toHaveBeenCalledWith(sessionUrl('101') + '?seekFrame=112800', expect.objectContaining({ method: 'HEAD' }));
  expect(audio().src).toBe(sessionUrl('101').replace('.flac', '.wav'));
  expect(audio().currentTime).toBeCloseTo(1.35);
  expect(sources.mining).toHaveBeenCalledTimes(1);
  expect(sources.original).not.toHaveBeenCalled();
});

it('lets a short network gap heal normally and retries an interrupted stream after reconnect', async () => {
  mockSession();
  const source = sources.mining.getMockImplementation()!;
  sources.mining.mockImplementation(async id => ({ ...await source(id), seekPreparation: true }));
  const send = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', send);
  await start('mining', true);
  audio().currentTime = 1.25;
  audio().dispatchEvent(new Event('waiting'));
  await vi.advanceTimersByTimeAsync(350);
  audio().dispatchEvent(new Event('playing'));
  await settle();
  expect(send).not.toHaveBeenCalled();
  audio().currentTime = 2.5;
  audio().readyState = 1;
  vi.stubGlobal('navigator', { userAgent: 'Android', onLine: false });
  audio().dispatchEvent(new Event('waiting'));
  await settle();
  expect(send).not.toHaveBeenCalled();
  vi.stubGlobal('navigator', { userAgent: 'Android', onLine: true });
  window.dispatchEvent(new Event('online'));
  await settle();
  expect(audio().src).toBe(sessionUrl('101').replace('.flac', '.wav'));
  expect(audio().currentTime).toBeCloseTo(2.5);
  expect(sources.mining).toHaveBeenCalledTimes(1);
});

it('cancels the outgoing fade and stall recovery when skipping twice and pausing the pending song', async () => {
  mockSession();
  const source = sources.mining.getMockImplementation()!;
  sources.mining.mockImplementation(async id => ({ ...await source(id), seekPreparation: true }));
  const send = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', send);
  const player = await start('mining', true);
  audio().currentTime = 2;
  audio().dispatchEvent(new Event('waiting'));
  player.next();
  await vi.advanceTimersByTimeAsync(90);
  player.next();
  player.toggle();
  await vi.advanceTimersByTimeAsync(3000);
  expect(audio().paused).toBe(true);
  expect(audio().src).toBe(sessionUrl('101'));
  expect(player.playerStore.get()).toMatchObject({ playing: false, loading: false, index: 0 });
  expect(send).not.toHaveBeenCalledWith(expect.stringContaining('seekFrame'), expect.anything());
});

it('holds Windows playback beyond the local deadline until the cloud has sufficient audio', async () => {
  vi.stubGlobal('chrome', { webview: {} });
  mockSession();
  const source = sources.mining.getMockImplementation()!;
  sources.mining.mockImplementation(async id => ({ ...await source(id), bufferPreparation: true }));
  let release!: (r: Response) => void;
  const send = vi.fn(async () => new Promise<Response>(resolve => { release = resolve; }));
  vi.stubGlobal('fetch', send);
  await start('mining', true);
  await vi.advanceTimersByTimeAsync(9000);
  expect(send).toHaveBeenCalledWith(sessionUrl('101') + '?buffer=1', expect.objectContaining({ method: 'HEAD' }));
  expect(audio().paused).toBe(true);
  release(new Response(null, { status: 204 }));
  await settle();
  expect(audio().paused).toBe(false);
});

it('cancels a slow cloud reserve on skip without playing the previous decoder', async () => {
  mockSession();
  const source = sources.mining.getMockImplementation()!;
  sources.mining.mockImplementationOnce(async id => ({ ...await source(id), bufferPreparation: true }));
  let active!: AbortSignal;
  const send = vi.fn(async (_url: string, init: RequestInit) => {
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    active = init.signal!;
    if (send.mock.calls.length === 1) return new Response(null, {
      status: 202, headers: { 'X-Mining-Rendered-Frames': '12000' },
    });
    return new Promise<Response>((_, reject) => active.addEventListener('abort', () => reject(active.reason)));
  });
  vi.stubGlobal('fetch', send);
  const player = await start('mining', true);
  expect(send).toHaveBeenCalledTimes(2);
  expect(audio().paused).toBe(true);
  player.next();
  await settle();
  expect(active.aborted).toBe(true);
  expect(audio().src).toBe(sessionUrl('102'));
  expect(audio().paused).toBe(false);
});

it.each(['fast', 'slow', 'idle'])('adapts Windows Mining startup to a %s preload', async speed => {
  vi.stubGlobal('chrome', { webview: {} });
  mockSession();
  let lead = 0.25;
  localStorage.setItem('cph.settings.v2', JSON.stringify({ quality: 'hires', sound: 'mining' }));
  const player = await import('@/src/frontend/player/player');
  audio().buffered = { length: 1, start: () => 0, end: () => lead };
  player.playList([track]);
  await vi.advanceTimersByTimeAsync(speed === 'fast' ? 1000 : 3000);
  expect(audio().paused).toBe(true);
  lead = speed === 'idle' ? 2.3 : 3.6;
  if (speed === 'idle') audio().networkState = HTMLMediaElement.NETWORK_IDLE;
  audio().dispatchEvent(new Event('progress'));
  await vi.advanceTimersByTimeAsync(5);
  if (speed === 'slow') {
    expect(audio().paused).toBe(true);
    await vi.advanceTimersByTimeAsync(4000);
  }
  expect(audio().paused).toBe(false);
});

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
  await settle();
  expect(sources.original).toHaveBeenCalledTimes(1);
  expect(sources.mining).not.toHaveBeenCalled();
});

it.each([false, true])('plays only the requested Mining asset with EQ=%s and no Web Audio API', async eq => {
  const player = await start('mining', eq);
  expect(FakeAudio.all).toHaveLength(1);
  expect(audio().src).toBe(assetUrl(track.id, true));
  expect(audio().crossOrigin).toBeNull();
  expect(audio().paused).toBe(false);
  expect(sources.mining).toHaveBeenCalledExactlyOnceWith(track.id, true, expect.any(AbortSignal), 'auto');
  expect(sources.original).not.toHaveBeenCalled();
  expect(player.playerStore.get()).toMatchObject({ playing: true, mining: 'ready', level: null });
});

it('keeps the failed selection silent until the listener explicitly selects an ordinary source', async () => {
  sources.mining.mockRejectedValueOnce(new Error('This asset is unavailable'));
  const player = await start('mining', true);
  expect(audio().paused).toBe(true);
  expect(player.audioSource()).toBeNull();
  expect(player.playerStore.get()).toMatchObject({ index: 0, mining: 'unavailable', playing: false, loading: false });
  expect(sources.original).not.toHaveBeenCalled();
  player.setQuality('lossless');
  await settle();
  expect(audio().paused).toBe(false);
  expect(sources.original).toHaveBeenCalledTimes(1);
});

it('renews a failed cloud decoder once and never starts another rendition', async () => {
  const player = await start('mining', false);
  audio().dispatchEvent(new Event('error'));
  await settle();
  expect(player.playerStore.get()).toMatchObject({ index: 0, mining: 'ready', playing: true });
  audio().dispatchEvent(new Event('error'));
  await settle();
  expect(player.playerStore.get()).toMatchObject({ index: 0, mining: 'unavailable', playing: false });
  expect(sources.mining).toHaveBeenCalledTimes(2);
  expect(sources.original).not.toHaveBeenCalled();
});

it('keeps the paused cursor when switching from original to cloud Mining', async () => {
  const player = await start('original', true);
  player.seek(17000);
  player.toggle();
  await settle();
  player.setSound('mining');
  await settle();
  const next = FakeAudio.all.find(el => el.src === assetUrl(track.id, true))!;
  expect(player.audioSource()).toBe(next.src);
  expect(next.currentTime).toBe(17);
  expect(next.paused).toBe(true);
});

it('preserves the Mining EQ preference when explicitly choosing an ordinary quality', async () => {
  const player = await start('mining', true);
  player.setQuality('lossless');
  await settle();
  const { getSettings } = await import('@/src/frontend/lib/settings');
  expect(getSettings()).toMatchObject({ quality: 'lossless', sound: 'original', eq: false });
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
  expect(audio().paused).toBe(true);
  player.retrySound();
  await settle();
  expect(sources.mining).toHaveBeenCalledTimes(2);
  expect(player.audioSource()).toBe(assetUrl(track.id, true));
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

it('keeps a legacy ordinary EQ preference on the plain decoder', async () => {
  dsp.dspSupported.mockReturnValue(true);
  await start('original', true);
  expect(audio().paused).toBe(false);
  expect(audio().crossOrigin).toBeNull();
  expect(dsp.attach).not.toHaveBeenCalled();
});

it('uses the ordinary decoder for Mining even on a Web Audio capable device', async () => {
  dsp.dspSupported.mockReturnValue(true);
  const player = await start('mining', true);
  expect(player.audioSource()).toBe(assetUrl(track.id, true));
  expect(dsp.attach).not.toHaveBeenCalled();
  expect(dsp.resume).not.toHaveBeenCalled();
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
  expect(old.paused).toBe(true);
  const signal = sources.mining.mock.calls[0][2] as AbortSignal;
  session.version++;
  session.changed();
  await settle();
  finish();
  await settle();
  expect(signal.aborted).toBe(true);
  expect(player.audioSource()).toBeNull();
  expect(player.playerStore.get()).toMatchObject({ mining: 'unavailable', playing: false, activeMiningEq: null });
  expect(sources.original).toHaveBeenCalledTimes(1);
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
    expect(player.audioSource()).toBeNull();
    expect(player.playerStore.get()).toMatchObject({ mining: 'unavailable', playing: false });
  }
  expect(sources.original).not.toHaveBeenCalled();
});

it('never plays a native decoder clamped to zero and retries at the saved 34 seconds', async () => {
  const player = await start('original', true);
  const el = audio();
  el.currentTime = 34;
  Object.defineProperty(el, 'currentTime', { get: () => el.src.includes('/mining/') ? 0 : 34, set() {}, configurable: true });
  player.setSound('mining');
  await vi.advanceTimersByTimeAsync(12500);
  expect(FakeAudio.all).toHaveLength(1);
  expect(player.audioTime()).toBe(34000);
  expect(el.paused).toBe(true);
  expect(player.playerStore.get().mining).toBe('unavailable');
  Object.defineProperty(el, 'currentTime', { value: 0, writable: true, configurable: true });
  player.retrySound();
  await settle();
  expect(player.audioTime()).toBe(34000);
  expect(el.paused).toBe(false);
  expect(sources.original).toHaveBeenCalledTimes(1);
});

it('recovers the last playing cursor if a cold media error resets its clock before renewal', async () => {
  const player = await start('mining', true);
  audio().currentTime = 37;
  audio().dispatchEvent(new Event('timeupdate'));
  audio().currentTime = 0;
  audio().dispatchEvent(new Event('error'));
  await settle();
  expect(player.audioTime()).toBe(37000);
  expect(player.playerStore.get().playing).toBe(true);
});

it('loops a complete listening copy after going offline without resolving or fetching the track again', async () => {
  mockSession();
  const source = sources.mining.getMockImplementation()!;
  sources.mining.mockImplementation(async id => ({ ...await source(id), transientBuffer: true }));
  const send = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', send);
  const player = await start('mining', true);
  const { CurrentTrackBuffer } = await import('@/src/frontend/player/currentTrackBuffer');
  const ready = vi.spyOn(CurrentTrackBuffer.prototype, 'readyUrl', 'get').mockReturnValue('blob:completed');
  try {
    player.setMode('one');
    vi.stubGlobal('navigator', { userAgent: 'Android', onLine: false });
    audio().currentTime = 180;
    audio().paused = true;
    audio().dispatchEvent(new Event('ended'));
    await settle();
    expect(audio().src).toBe('blob:completed');
    expect(audio().currentTime).toBe(0);
    expect(audio().paused).toBe(false);
    expect(sources.mining).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  } finally { ready.mockRestore(); }
});

it('a premature end at 25 seconds in a cold single-track loop resumes the current track once', async () => {
  const player = await start('mining', true);
  player.setMode('one');
  audio().currentTime = 25.2;
  audio().dispatchEvent(new Event('timeupdate'));
  audio().currentTime = 0;
  audio().dispatchEvent(new Event('ended'));
  await settle();
  expect(player.audioTime()).toBe(25200);
  expect(sources.mining).toHaveBeenCalledTimes(2);
  audio().dispatchEvent(new Event('ended'));
  await settle();
  expect(player.audioTime()).toBe(25200);
  expect(sources.mining).toHaveBeenCalledTimes(2);
  expect(sources.original).not.toHaveBeenCalled();
  expect(player.playerStore.get()).toMatchObject({ playing: false, mining: 'unavailable' });
});

it('restores a suspended app at its last audible cursor, but honors an explicit restart', async () => {
  const player = await start('original', true);
  audio().currentTime = 39;
  audio().dispatchEvent(new Event('timeupdate'));
  window.dispatchEvent(new Event('pagehide'));
  vi.resetModules();
  const restored = await import('@/src/frontend/player/player');
  expect(restored.playerStore.get().position).toBe(39000);
  restored.toggle();
  await settle();
  expect(restored.audioTime()).toBe(39000);
  restored.seek(0);
  expect(restored.audioTime()).toBe(0);
});
it('accepts a native lock-screen rewind during cold Mining without reloading the decoder', async () => {
  sources.mining.mockResolvedValue({ trackId: track.id, url: assetUrl(track.id, true), eq: true,
    durationMs: 180000, frames: 8640000, sampleRate: 48000, renderVersion: 'mining-session-flac-v1' });
  const player = await start('mining', true);
  audio().currentTime = 32;
  audio().dispatchEvent(new Event('timeupdate'));
  audio().dispatchEvent(new Event('seeking'));
  audio().currentTime = 0;
  audio().dispatchEvent(new Event('timeupdate'));
  audio().dispatchEvent(new Event('seeked'));
  await settle();
  expect(player.audioTime()).toBe(0);
  expect(audio().paused).toBe(false);
  expect(sources.mining).toHaveBeenCalledTimes(1);
});
