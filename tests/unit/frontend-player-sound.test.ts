import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  source: vi.fn(),
  attach: vi.fn(async () => true),
  resume: vi.fn(async () => true),
  bypassed: vi.fn(),
  running: vi.fn(),
  targets: vi.fn(),
}));
vi.mock('@/src/frontend/api', () => ({
  ApiError: class extends Error {}, coverOf: () => '',
  music: { playUrl: f.source, lyric: async () => ({ lines: [] }) },
}));
vi.mock('@/src/frontend/lib/account', () => ({
  authStore: { get: () => ({ user: { id: 'me' }, status: 'authenticated' }), subscribe: () => () => {} }, pushRecent: () => {},
}));
// 引擎本身（AudioContext、Worklet、图）在 port-check.mjs 里用真浏览器验；这里只验播放器怎么挑元素、怎么回退
vi.mock('@/src/frontend/player/sound/engine', () => ({
  dspSupported: () => true,
  attach: f.attach,
  resume: f.resume,
  markBypassed: f.bypassed,
  markRunning: f.running,
  setTargets: f.targets,
  resetDetectors: () => {},
  prefetchKernels: () => {},
  primeOnGesture: () => {},
}));

class FakeAudio extends EventTarget {
  static all: FakeAudio[] = [];
  paused = true; currentTime = 0; duration = 180; volume = 1; muted = false; preload = ''; src = ''; crossOrigin: string | null = null;
  constructor() { super(); FakeAudio.all.push(this); }
  play = vi.fn(async () => { if (this.paused) { this.paused = false; this.dispatchEvent(new Event('play')); } });
  pause() { if (!this.paused) { this.paused = true; this.dispatchEvent(new Event('pause')); } }
  load() {}
  removeAttribute() { this.src = ''; }
  getAttribute() { return this.src || null; }
  get currentSrc() { return this.src; }
}
const track = { id: 'one', name: 'One', artists: [{ id: 'a', name: 'Artist' }], durationMs: 180000 };
const direct = () => FakeAudio.all[0];
const wet = () => FakeAudio.all[1];

beforeEach(() => {
  vi.resetModules(); localStorage.clear(); FakeAudio.all = [];
  Object.values(f).forEach((fn) => fn.mockClear());
  f.attach.mockImplementation(async () => true);
  f.resume.mockImplementation(async () => true);
  vi.stubGlobal('Audio', FakeAudio);
  vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] });
  f.source.mockImplementation(async (id: string) => ({ url: `https://cdn.example.test/${id}.flac`, preview: false, level: 'hires' }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

async function start(settings: Record<string, unknown>) {
  localStorage.setItem('cph.settings.v2', JSON.stringify({ quality: 'hires', ...settings }));
  const player = await import('@/src/frontend/player/player');
  player.playList([track, { ...track, id: 'two' }]);
  await vi.advanceTimersByTimeAsync(1000);
  return player;
}

it('Hi-Res with EQ off never touches Web Audio', async () => {
  await start({ sound: 'original', eq: false });
  expect(FakeAudio.all).toHaveLength(1);
  expect(direct().src).toContain('one.flac');
  expect(direct().paused).toBe(false);
  expect(f.attach).not.toHaveBeenCalled();
});

it('Mining plays through a CORS element wired into the engine, requesting plain hires', async () => {
  await start({ sound: 'mining', eq: true });
  expect(f.source).toHaveBeenCalledWith('one', 'hires', undefined, expect.anything(), 'auto');
  expect(wet().crossOrigin).toBe('anonymous');
  expect(f.attach).toHaveBeenCalledWith(wet());
  expect(wet().src).toContain('one.flac');
  expect(wet().paused).toBe(false);
  expect(direct().paused).toBe(true);
  expect(f.running).toHaveBeenCalled();
});

it('falls back to the passthrough element at the same spot when the context will not start', async () => {
  f.resume.mockImplementation(async () => false);
  await start({ sound: 'mining', eq: false });
  expect(f.bypassed).toHaveBeenCalledWith('suspended');
  expect(direct().src).toContain('one.flac');
  expect(direct().paused).toBe(false);
  expect(wet().paused).toBe(true);
  expect(wet().src).toBe('');
});

it('treats an early error on the CORS element as a missing CORS grant and keeps playing direct', async () => {
  const player = await start({ sound: 'original', eq: true });
  wet().currentTime = 12;
  wet().dispatchEvent(new Event('error'));
  await vi.advanceTimersByTimeAsync(500);
  expect(f.bypassed).toHaveBeenCalledWith('cors');
  expect(direct().src).toContain('one.flac');
  expect(direct().currentTime).toBe(12);
  expect(direct().paused).toBe(false);
  expect(f.source).toHaveBeenCalledTimes(1);
  // 同一源站下一首直接走直通，不再试处理元素
  f.attach.mockClear();
  player.next();
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.attach).not.toHaveBeenCalled();
  expect(direct().src).toContain('two.flac');
});

it('falls back to direct when the engine cannot be attached', async () => {
  f.attach.mockImplementation(async () => false);
  await start({ sound: 'mining', eq: true });
  expect(direct().src).toContain('one.flac');
  expect(direct().paused).toBe(false);
  expect(wet().src).toBe('');
});

it('switching EQ or Hi-Res/Mining while processing only ramps, never refetches', async () => {
  const player = await start({ sound: 'mining', eq: true });
  f.targets.mockClear();
  player.setEq(false);
  player.setSound('original');
  player.setSound('mining');
  await vi.advanceTimersByTimeAsync(500);
  expect(f.source).toHaveBeenCalledTimes(1);
  expect(f.targets.mock.calls.map(([t]) => t)).toEqual([
    { mining: true, eq: false }, { mining: false, eq: false }, { mining: true, eq: false },
  ]);
  expect(wet().paused).toBe(false);
});

it('turning processing on mid-song hands the same URL to the CORS element without refetching', async () => {
  const player = await start({ sound: 'original', eq: false });
  direct().currentTime = 40;
  player.setSound('mining');
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.source).toHaveBeenCalledTimes(1);
  expect(wet().src).toContain('one.flac');
  expect(wet().currentTime).toBeCloseTo(40, 0);
  expect(wet().paused).toBe(false);
  expect(direct().paused).toBe(true);
});

it('EQ preference survives source-tier changes, and picking a tier returns to original sound', async () => {
  const player = await start({ sound: 'mining', eq: true });
  player.setQuality('lossless');
  await vi.advanceTimersByTimeAsync(1000);
  const { getSettings } = await import('@/src/frontend/lib/settings');
  expect(getSettings()).toMatchObject({ quality: 'lossless', sound: 'original', eq: true });
  player.setSound('mining');
  await vi.advanceTimersByTimeAsync(1000);
  expect(getSettings()).toMatchObject({ quality: 'hires', sound: 'mining', eq: true });
  expect(f.source).toHaveBeenLastCalledWith('one', 'hires', undefined, expect.anything(), 'auto');
});
