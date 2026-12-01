import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const dsp = vi.hoisted(() => ({ attach: vi.fn(), resume: vi.fn(), markRunning: vi.fn(), markBypassed: vi.fn() }));
vi.mock('@/src/frontend/player/sound/engine', () => ({
  ...dsp, dspSupported: () => true, prefetchKernels: () => {},
  setTargets: () => {}, resetDetectors: () => {}, primeOnGesture: () => {},
}));
vi.mock('@/src/frontend/api', () => ({
  ApiError: class extends Error {}, coverOf: () => '',
  music: {
    playUrl: async () => ({ url: 'https://audio.example.test/one', preview: false, level: 'hires' }),
    lyric: async () => ({ lines: [] }),
  },
}));
vi.mock('@/src/frontend/lib/account', () => ({
  authStore: { get: () => ({}), subscribe: () => () => {} }, pushRecent: () => {},
}));

class FakeAudio extends EventTarget {
  static elements: FakeAudio[] = [];
  paused = true;
  currentTime = 0;
  duration = 180;
  volume = 1;
  muted = false;
  src = '';
  constructor() { super(); FakeAudio.elements.push(this); }
  play = vi.fn(async () => {
    if (!this.paused) return;
    this.paused = false;
    this.dispatchEvent(new Event('play'));
    this.dispatchEvent(new Event('playing'));
  });
  pause() {
    if (this.paused) return;
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
  }
  getAttribute() { return this.src || null; }
  removeAttribute() { this.src = ''; }
  load() { this.currentTime = 0; }
}

const track = { id: 'one', name: 'One', artists: [], durationMs: 180000 };
const actions = new Map<string, () => void>();
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const settle = () => vi.advanceTimersByTimeAsync(1000);

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] });
  FakeAudio.elements = [];
  actions.clear();
  vi.stubGlobal('Audio', FakeAudio);
  vi.stubGlobal('MediaMetadata', class {});
  Object.defineProperty(navigator, 'mediaSession', {
    configurable: true,
    value: { setActionHandler: (name: string, fn: () => void) => actions.set(name, fn) },
  });
  dsp.attach.mockResolvedValue(true);
  dsp.resume.mockResolvedValue(true);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'mediaSession');
  localStorage.clear();
});

async function play(mining = false) {
  localStorage.setItem('cph.settings.v2', JSON.stringify({ quality: 'hires', sound: mining ? 'mining' : 'original' }));
  const player = await import('@/src/frontend/player/player');
  player.playList([track]);
  await settle();
  return player;
}

it.each([
  ['player toggle', true],
  ['system pause', false],
  ['room pause', true],
] as const)('cancels a pending processed start on %s (context running: %s)', async (action, running) => {
  const player = await play(true);
  player.toggle();
  await settle();
  const resume = deferred<boolean>();
  dsp.resume.mockReturnValue(resume.promise);
  player.toggle();
  expect(dsp.resume).toHaveBeenCalledTimes(2);
  if (action === 'player toggle') player.toggle();
  if (action === 'system pause') actions.get('pause')!();
  if (action === 'room pause') player.applyRemote({ queue: [track], index: 0, positionMs: 0, playing: false });
  resume.resolve(running);
  await settle();
  const [direct, wet] = FakeAudio.elements;
  expect(direct.play).not.toHaveBeenCalled();
  expect(wet.play).toHaveBeenCalledTimes(1);
  expect(wet.paused).toBe(true);
  expect(player.playerStore.get().playing).toBe(false);
});

it('allows a fresh play after cancelling and ignores the older failed resume', async () => {
  const player = await play(true);
  player.toggle();
  await settle();
  const stale = deferred<boolean>();
  dsp.resume.mockReturnValueOnce(stale.promise);
  player.toggle();
  actions.get('pause')!();
  player.toggle();
  await settle();
  stale.resolve(false);
  await settle();
  const [direct, wet] = FakeAudio.elements;
  expect(direct.play).not.toHaveBeenCalled();
  expect(wet.play).toHaveBeenCalledTimes(2);
  expect(wet.paused).toBe(false);
});

it('still falls back at the live position when a processed start cannot resume', async () => {
  const player = await play(true);
  player.toggle();
  await settle();
  player.seek(17000);
  dsp.resume.mockResolvedValueOnce(false);
  player.toggle();
  await settle();
  const [direct, wet] = FakeAudio.elements;
  expect(wet.paused).toBe(true);
  expect(direct.paused).toBe(false);
  expect(direct.currentTime).toBe(17);
  expect(dsp.markBypassed).toHaveBeenCalledWith('suspended');
});

it('transfers an exact seek to zero made while the Mining graph is attaching', async () => {
  const player = await play();
  player.seek(40000);
  const graph = deferred<boolean>();
  dsp.attach.mockReturnValue(graph.promise);
  player.setSound('mining');
  player.seek(0);
  graph.resolve(true);
  await settle();
  const [, wet] = FakeAudio.elements;
  expect(wet.currentTime).toBe(0);
  expect(wet.paused).toBe(false);
});

it('keeps a pause made while the Mining graph is attaching', async () => {
  const player = await play();
  player.seek(40000);
  const graph = deferred<boolean>();
  dsp.attach.mockReturnValue(graph.promise);
  player.setSound('mining');
  player.toggle();
  graph.resolve(true);
  await settle();
  const [direct, wet] = FakeAudio.elements;
  expect(direct.paused).toBe(true);
  expect(wet.play).not.toHaveBeenCalled();
  expect(wet.currentTime).toBe(40);
  expect(player.playerStore.get().playing).toBe(false);
});

it('keeps playback when the user resumes while the Mining graph is attaching', async () => {
  const player = await play();
  player.toggle();
  await settle();
  const graph = deferred<boolean>();
  dsp.attach.mockReturnValue(graph.promise);
  player.setSound('mining');
  player.toggle();
  graph.resolve(true);
  await settle();
  const [direct, wet] = FakeAudio.elements;
  expect(direct.paused).toBe(true);
  expect(wet.paused).toBe(false);
  expect(player.playerStore.get().playing).toBe(true);
});

it('leaves direct playback running if processing is turned off before handover', async () => {
  const player = await play();
  const graph = deferred<boolean>();
  dsp.attach.mockReturnValue(graph.promise);
  player.setEq(true);
  player.setEq(false);
  graph.resolve(true);
  await settle();
  const [direct, wet] = FakeAudio.elements;
  expect(direct.paused).toBe(false);
  expect(direct.volume).toBeCloseTo(player.playerStore.get().volume);
  expect(wet.src).toBe('');
});
