import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const sources = vi.hoisted(() => ({ mining: vi.fn(), original: vi.fn() }));
vi.mock('@/src/frontend/api', () => ({
  ApiError: class extends Error {}, coverOf: () => '',
  music: { playUrl: sources.original, miningSource: sources.mining, lyric: async () => ({ lines: [] }) },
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

const track = { id: '101', name: 'One', artists: [], durationMs: 180000 };
const second = { ...track, id: '102', name: 'Two' };
const queue = [track, second];
const result = (trackId: string, eq: boolean) => ({
  trackId, eq, url: `/api/music/track/${trackId}/mining/${Number(eq)}-${'a'.repeat(64)}.wav`,
  preview: false, sampleRate: 48000, frames: 8640000, durationMs: 180000, renderVersion: 'mining-b-48k-v1',
});
const actions = new Map<string, () => void>();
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
  sources.original.mockResolvedValue({ url: 'https://audio.example.test/one', preview: false, level: 'hires' });
  sources.mining.mockImplementation(async (id: string, eq: boolean) => result(id, eq));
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
  player.playList(queue);
  await settle();
  return player;
}

async function switchToPendingMining() {
  const player = await play();
  player.seek(40000);
  let resolve!: (value: ReturnType<typeof result>) => void;
  sources.mining.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  player.setSound('mining');
  await settle();
  expect(player.playerStore.get().mining).toBe('resolving');
  return { player, audio: FakeAudio.elements[0], finish: () => resolve(result(track.id, false)) };
}

it.each(['player', 'system', 'room'])('keeps a %s pause and exact seek to zero while the Mining address is pending', async action => {
  const { player, audio, finish } = await switchToPendingMining();
  player.seek(0);
  if (action === 'player') player.toggle();
  if (action === 'system') actions.get('pause')!();
  if (action === 'room') player.applyRemote({ queue, index: 0, positionMs: 0, playing: false });
  finish();
  await settle();
  expect(audio.currentTime).toBe(0);
  expect(audio.src).toBe(result(track.id, false).url);
  expect(audio.paused).toBe(true);
  expect(player.playerStore.get()).toMatchObject({ playing: false, position: 0, mining: 'ready' });
});

it('honors a resume while the new address is pending', async () => {
  const { player, audio, finish } = await switchToPendingMining();
  actions.get('pause')!();
  actions.get('play')!();
  finish();
  await settle();
  expect(audio.currentTime).toBe(40);
  expect(audio.paused).toBe(false);
  expect(sources.mining).toHaveBeenCalledTimes(1);
});

it('ignores a late Mining address after the listener switches back to Hi-Res', async () => {
  const { player, audio, finish } = await switchToPendingMining();
  const signal = sources.mining.mock.calls[0][2] as AbortSignal;
  player.setSound('original');
  finish();
  await settle();
  expect(signal.aborted).toBe(true);
  expect(audio.src).toBe('https://audio.example.test/one');
  expect(audio.currentTime).toBe(40);
  expect(audio.paused).toBe(false);
  expect(player.playerStore.get().mining).toBe('idle');
});

it('keeps the next track after an older Mining response arrives', async () => {
  const { player, audio, finish } = await switchToPendingMining();
  actions.get('nexttrack')!();
  await settle();
  finish();
  await settle();
  expect(FakeAudio.elements).toHaveLength(1);
  expect(audio.src).toBe(result(second.id, false).url);
  expect(audio.currentTime).toBe(0);
  expect(audio.paused).toBe(false);
  expect(player.playerStore.get()).toMatchObject({ index: 1, mining: 'ready' });
  expect(sources.original).toHaveBeenCalledTimes(1);
});
