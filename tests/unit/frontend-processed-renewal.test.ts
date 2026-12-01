import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ playUrl: vi.fn() }));
vi.mock('@/src/frontend/api', () => ({
  ApiError: class extends Error {},
  coverOf: () => '',
  music: { playUrl: fixture.playUrl, lyric: async () => ({ lines: [] }) },
}));
vi.mock('@/src/frontend/lib/account', () => ({
  authStore: { get: () => ({}), subscribe: () => () => {} }, pushRecent: () => {},
}));
vi.mock('@/src/frontend/player/sound/engine', () => ({
  attach: async () => true, dspSupported: () => true, resume: async () => true,
  markBypassed: () => {}, markRunning: () => {}, prefetchKernels: () => {},
  primeOnGesture: () => {}, resetDetectors: () => {}, setTargets: () => {},
}));

class FakeAudio extends EventTarget {
  static last: FakeAudio;
  paused = true;
  seeking = false;
  HAVE_FUTURE_DATA = 3;
  readyState = 4;
  volume = 1;
  muted = false;
  duration = 32;
  currentTime = 0;
  src = '';

  constructor() {
    super();
    FakeAudio.last = this;
  }

  async play() {
    this.paused = false;
    this.dispatchEvent(new Event('play'));
    this.dispatchEvent(new Event('playing'));
  }

  pause() { this.paused = true; }
  getAttribute() { return this.src; }
  removeAttribute() { this.src = ''; }
  load() {}

  reportPosition(position: number) {
    this.currentTime = position;
    this.dispatchEvent(new Event('timeupdate'));
  }
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.stubGlobal('Audio', FakeAudio);
  localStorage.clear();
  fixture.playUrl.mockReset().mockImplementation(async (id: string) => ({
    url: `https://example.test/${id}/${fixture.playUrl.mock.calls.length}`, preview: false, ttlSeconds: 1,
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function start(sound = 'mining') {
  localStorage.setItem('cph.settings.v2', JSON.stringify({ sound, quality: 'hires', eq: false }));
  const player = await import('@/src/frontend/player/player');
  const track = { id: 'a', name: 'Track A', durationMs: 32000, artists: [{ id: 'qa', name: 'QA' }] };
  player.playList([track, { ...track, id: 'b', name: 'Track B' }]);
  await vi.advanceTimersByTimeAsync(800);
  return { player, audio: FakeAudio.last };
}

it.each([
  ['mining', 7.28], ['original', 6.36],
])('renews a stalled %s source at its last valid position', async (sound, expected) => {
  const { player, audio } = await start(sound);
  audio.reportPosition(7.04);
  audio.reportPosition(7.28);
  audio.readyState = 2;
  audio.reportPosition(6.36);
  audio.dispatchEvent(new Event('waiting'));
  player.toggle();
  await vi.advanceTimersByTimeAsync(500);
  player.toggle();
  await vi.advanceTimersByTimeAsync(1000);
  expect(fixture.playUrl).toHaveBeenCalledTimes(2);
  expect(audio.currentTime).toBe(expected);
});

it('drops the saved forward cursor on an explicit seek to zero', async () => {
  const { player, audio } = await start();
  audio.reportPosition(7.04);
  audio.reportPosition(7.28);
  player.seek(0);
  audio.dispatchEvent(new Event('seeking'));
  audio.dispatchEvent(new Event('seeked'));
  audio.readyState = 2;
  player.toggle();
  await vi.advanceTimersByTimeAsync(500);
  player.toggle();
  await vi.advanceTimersByTimeAsync(1000);
  expect(fixture.playUrl).toHaveBeenCalledTimes(2);
  expect(audio.currentTime).toBe(0);
});
