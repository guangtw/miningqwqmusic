import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ playUrl: vi.fn(), miningSource: vi.fn() }));
vi.mock('@/src/frontend/api', () => ({
  ApiError: class extends Error {},
  coverOf: () => '',
  music: { ...fixture, lyric: async () => ({ lines: [] }) },
}));
vi.mock('@/src/frontend/lib/account', () => ({
  authStore: { get: () => ({}), subscribe: () => () => {} }, pushRecent: () => {},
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
  fixture.miningSource.mockReset().mockImplementation(async (trackId: string, eq: boolean) => ({
    trackId, eq, url: `/api/music/track/${trackId}/mining/${Number(eq)}-${'a'.repeat(64)}.wav`,
    frames: 1536000, sampleRate: 48000, durationMs: 32000, renderVersion: 'mining-b-48k-v1', preview: false,
  }));
  fixture.playUrl.mockReset().mockImplementation(async (id: string) => ({
    url: `https://example.test/${id}/${fixture.playUrl.mock.calls.length}`, preview: false, ttlSeconds: 1,
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function start(sound = 'original') {
  localStorage.setItem('cph.settings.v2', JSON.stringify({ sound, quality: 'hires', eq: false }));
  const player = await import('@/src/frontend/player/player');
  const track = { id: '101', name: 'Track A', durationMs: 32000, artists: [{ id: 'qa', name: 'QA' }] };
  player.playList([track, { ...track, id: '102', name: 'Track B' }]);
  await vi.advanceTimersByTimeAsync(800);
  return { player, audio: FakeAudio.last };
}

it('renews a stalled short-lived ordinary source at the decoder position', async () => {
  const { player, audio } = await start();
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
  expect(audio.currentTime).toBe(6.36);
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

it('retains the same Mining address across media clock reads, visibility changes, waits and pause/resume', async () => {
  const { player, audio } = await start('mining');
  const initial = audio.src;
  expect(initial).toContain('/mining/');
  const hidden = vi.spyOn(document, 'hidden', 'get');
  try {
    for (const background of [true, false]) {
      hidden.mockReturnValue(background);
      document.dispatchEvent(new Event('visibilitychange'));
      for (const seconds of [1, 2, 3, 4, 5]) {
        audio.reportPosition(seconds);
        expect(player.audioTime()).toBe(seconds * 1000);
      }
    }
    audio.readyState = 2;
    audio.dispatchEvent(new Event('waiting'));
    player.toggle();
    await vi.advanceTimersByTimeAsync(3600000);
    player.seek(0);
    player.toggle();
    await vi.advanceTimersByTimeAsync(1000);
    expect(audio.src).toBe(initial);
    expect(audio.currentTime).toBe(0);
    expect(audio.paused).toBe(false);
    expect(fixture.miningSource).toHaveBeenCalledTimes(1);
    expect(fixture.playUrl).not.toHaveBeenCalled();
  } finally {
    hidden.mockRestore();
  }
});
