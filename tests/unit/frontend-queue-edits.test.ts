import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const f = vi.hoisted(() => ({ source: vi.fn() }));
vi.mock('@/src/frontend/api', () => ({
  ApiError: class extends Error {}, coverOf: () => '',
  music: { playUrl: f.source, lyric: async () => ({ lines: [] }) }
}));
vi.mock('@/src/frontend/lib/account', () => ({
  authStore: { get: () => ({ user: { id: 'me' }, status: 'authenticated' }), subscribe: () => () => {} }, pushRecent: () => {}
}));
class FakeAudio extends EventTarget {
  static last: FakeAudio;
  paused = true; currentTime = 0; duration = 180; volume = 1; muted = false; preload = ''; src = '';
  constructor() { super(); FakeAudio.last = this; }
  play = vi.fn(async () => { if (this.paused) { this.paused = false; this.dispatchEvent(new Event('play')); } });
  pause() { if (!this.paused) { this.paused = true; this.dispatchEvent(new Event('pause')); } }
  load() {}
  removeAttribute() { this.src = ''; }
  getAttribute() { return this.src; }
}
const track = (id: string) => ({ id, name: id, artists: [{ id: 'a', name: 'Artist' }], durationMs: 180000 });
const SAVE = 'cph.player.v2';
const load = () => import('@/src/frontend/player/player');
const settle = () => vi.advanceTimersByTimeAsync(1000);
beforeEach(() => {
  vi.resetModules(); localStorage.clear(); vi.stubGlobal('Audio', FakeAudio);
  vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] });
  f.source.mockImplementation(async (id: string) => ({ url: `https://example.test/${id}`, preview: false }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); });

it('puts the song on an empty turntable instead of queueing it where nothing can reach it', async () => {
  const player = await load();
  player.addNext(track('one'));
  await settle();
  expect(player.playerStore.get()).toMatchObject({ index: 0, playing: true });
  expect(player.currentTrack()?.id).toBe('one');
  player.addNext(track('two'));
  expect(player.playerStore.get().queue.map((t) => t.id)).toEqual(['one', 'two']);
  expect(player.playerStore.get().index).toBe(0);
});

it('repairs a saved queue that has songs but no current one', async () => {
  localStorage.setItem(SAVE, JSON.stringify({ queue: [track('one')], index: -1 }));
  const player = await load();
  expect(player.currentTrack()?.id).toBe('one');
  player.toggle();
  await settle();
  expect(player.playerStore.get().playing).toBe(true);
});

it('unmutes back to the last audible volume after dragging to zero, and remembers mute across reloads', async () => {
  let player = await load();
  player.setVolume(0.6);
  for (const v of [0.4, 0.1, 0.02, 0]) player.setVolume(v, true);
  player.setVolume(0);
  player.toggleMute();
  expect(player.playerStore.get()).toMatchObject({ volume: 0.6, muted: false });
  player.toggleMute();
  expect(FakeAudio.last.muted).toBe(true);
  vi.resetModules();
  player = await load();
  expect(player.playerStore.get()).toMatchObject({ volume: 0.6, muted: true });
  expect(FakeAudio.last.muted).toBe(true);
  player.toggleMute();
  expect(FakeAudio.last.muted).toBe(false);
});

it('stays quiet when the paused current song is removed, keeps playing when it was playing', async () => {
  const player = await load();
  player.playList([track('one'), track('two'), track('three')]);
  await settle();
  player.removeAt(0);
  await settle();
  expect(player.currentTrack()?.id).toBe('two');
  expect(player.playerStore.get().playing).toBe(true);
  player.toggle();
  await settle();
  const plays = FakeAudio.last.play.mock.calls.length;
  player.removeAt(0);
  await settle();
  expect(player.currentTrack()?.id).toBe('three');
  expect(player.playerStore.get().playing).toBe(false);
  expect(FakeAudio.last.play.mock.calls.length).toBe(plays);
  player.toggle();
  await settle();
  expect(player.playerStore.get().playing).toBe(true);
});

it('clears everything when the last song is removed', async () => {
  const player = await load();
  const replaced = vi.fn();
  player.onQueueEvent((e) => { if (e.type === 'replace') replaced(); });
  player.playList([track('one')]);
  await settle();
  replaced.mockClear();
  player.removeAt(0);
  expect(player.playerStore.get()).toMatchObject({ queue: [], index: -1, duration: 0, lyric: null, playing: false });
  expect(replaced).toHaveBeenCalledTimes(1);
});

it('walks shuffle history by song, so removing a row does not shift where "previous" goes', async () => {
  const player = await load();
  player.playList(['a', 'b', 'c', 'd'].map(track));
  await settle();
  player.setMode('shuffle');
  player.jumpTo(2); await settle();
  player.jumpTo(3); await settle();
  player.removeAt(1); // b
  player.prev(); await settle();
  expect(player.currentTrack()?.id).toBe('c');
  player.removeAt(0); // a，更早听过的一首已经不在了
  player.prev(); await settle();
  expect(['c', 'd']).toContain(player.currentTrack()?.id);
});

it('puts a cleared queue back where it was: same songs, same spot, playing or not', async () => {
  const player = await load();
  player.playList([track('one'), track('two')], 1);
  await settle();
  FakeAudio.last.currentTime = 42;
  player.playerStore.set({ position: 42000 });
  let undo = player.restoreQueue();
  player.clearQueue();
  expect(player.playerStore.get().queue).toEqual([]);
  undo();
  await settle();
  expect(player.currentTrack()?.id).toBe('two');
  expect(player.playerStore.get()).toMatchObject({ index: 1, playing: true });
  expect(FakeAudio.last.currentTime).toBeCloseTo(42);
  player.toggle();
  await settle();
  undo = player.restoreQueue();
  player.clearQueue();
  undo();
  await settle();
  expect(player.currentTrack()?.id).toBe('two');
  expect(player.playerStore.get().playing).toBe(false);
});
