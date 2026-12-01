import type { ListenRoomSummary } from '@/src/types/account';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Track } from '@/src/types/music';

const f = vi.hoisted(() => ({ source: vi.fn(), similar: vi.fn(), toast: vi.fn() }));
vi.mock('@/src/frontend/api', () => ({
  ApiError: class extends Error {
    constructor(message: string, readonly code: number, readonly status: number, readonly traceId?: string, readonly retryable = false, readonly retryAfterSeconds?: number) { super(message); }
  },
  coverOf: () => '',
  music: { playUrl: f.source, lyric: async () => ({ lines: [] }), similar: f.similar },
}));
vi.mock('@/src/frontend/lib/toast', () => ({ toast: f.toast }));
vi.mock('@/src/frontend/lib/account', async () => {
  const { createStore } = await import('@/src/frontend/lib/store');
  return {
    authStore: createStore({ status: 'authenticated', user: { id: 'me' } as { id: string } | null, token: null, playbackAuthorization: null }),
    libraryStore: createStore({ favorites: {} as Record<string, Track>, favoriteOrder: [] as string[] }),
    pushRecent: () => {},
  };
});
vi.mock('@/src/frontend/lib/listen', async () => {
  const { createStore } = await import('@/src/frontend/lib/store');
  return { listenStore: createStore({ room: null as null | { hostUserId: string; playbackLeaderUserId?: string } }) };
});

class FakeAudio extends EventTarget {
  paused = true; currentTime = 0; duration = 180; volume = 0.5; muted = false; preload = ''; src = '';
  play = vi.fn(async () => { this.paused = false; this.dispatchEvent(new Event('play')); });
  pause() { this.paused = true; this.dispatchEvent(new Event('pause')); }
  load() {}
  removeAttribute() { this.src = ''; }
  getAttribute() { return this.src; }
}

const song = (id: string, artist = `ar-${id}`, album = `al-${id}`): Track =>
  ({ id, name: `Song ${id}`, artists: [{ id: artist, name: artist }], album: { id: album, name: album }, durationMs: 180000 });
const group = (seedId: string, tracks: Track[]) => ({ seedId, tracks });

async function setup(opts: { favorites?: Track[]; similar?: Record<string, Track[]> } = {}) {
  const account = await import('@/src/frontend/lib/account');
  // 被 mock 的模块在 resetModules 之后可能沿用同一份：每次都摆回初始状态
  account.authStore.set({ status: 'authenticated', user: { id: 'me' } as never });
  (await import('@/src/frontend/lib/listen')).listenStore.set({ room: null });
  const favs = opts.favorites ?? [];
  account.libraryStore.set({ favorites: Object.fromEntries(favs.map((t) => [t.id, t])), favoriteOrder: favs.map((t) => t.id) } as never);
  f.similar.mockImplementation(async (id: string) => group(id, opts.similar?.[id] ?? []));
  const player = await import('@/src/frontend/player/player');
  const heart = await import('@/src/frontend/lib/heartMode');
  const listen = await import('@/src/frontend/lib/listen');
  return { player, heart, account, listen };
}
const ids = (q: Track[]) => q.map((t) => t.id);
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers();
  localStorage.clear();
  vi.stubGlobal('Audio', FakeAudio);
  f.source.mockResolvedValue({ url: 'https://example.test/a', preview: false });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it('keeps the sounding track and the manual next, then appends discoveries with their seed', async () => {
  const { player, heart } = await setup({
    favorites: [song('11', 'A'), song('12', 'B')],
    similar: { '1': [song('21'), song('22')], '11': [song('23')] },
  });
  player.playList([song('1', 'A'), song('2'), song('3')]);
  await flush();
  player.addNext(song('9'));
  const loads = f.source.mock.calls.length;
  heart.startHeartbeat();
  await flush();
  const { queue, index, mode } = player.playerStore.get();
  // 起点不重新取地址；手动插的下一首紧跟其后；补的歌都在队尾
  expect(f.source.mock.calls.length).toBe(loads);
  expect(index).toBe(0);
  expect(mode).toBe('order');
  expect(ids(queue)).toEqual(['1', '9', '21', '11', '23']);
  // 第一颗种子是起点，第二颗是同艺人的收藏
  expect(f.similar.mock.calls.map((c) => c[0])).toEqual(['1', '11']);
  const { origins } = heart.heartStore.get();
  expect(origins['21']).toEqual({ kind: 'discovery', seedId: '1', seedName: 'Song 1' });
  expect(origins['23']).toEqual({ kind: 'discovery', seedId: '11', seedName: 'Song 11' });
  expect(origins['11']).toEqual({ kind: 'favorite' });
});

it('works without favorites and stops asking once the queue has lookahead', async () => {
  const { player, heart } = await setup({ similar: { '1': [song('21'), song('22'), song('23')] } });
  player.playList([song('1')]);
  await flush();
  heart.startHeartbeat();
  await flush();
  expect(ids(player.playerStore.get().queue)).toEqual(['1', '21', '22']);
  expect(f.similar).toHaveBeenCalledTimes(1);
});

it('asks the listener to pick a song when there is nothing to start from', async () => {
  const { heart } = await setup();
  heart.startHeartbeat();
  expect(heart.heartStore.get().phase).toBe('off');
  expect(f.toast).toHaveBeenCalledWith(expect.stringContaining('先挑一首歌'));
  expect(f.similar).not.toHaveBeenCalled();
});

it('starts from the first favorite when nothing is playing', async () => {
  const { player, heart } = await setup({ favorites: [song('11')], similar: { '11': [song('21')] } });
  heart.startHeartbeat();
  await flush();
  expect(ids(player.playerStore.get().queue)).toEqual(['11', '21']);
  expect(f.source.mock.calls[0][0]).toBe('11');
});

it('keeps one discovery per artist when every candidate is by the same artist', async () => {
  const { player, heart } = await setup({ similar: { '1': [song('21', 'X'), song('22', 'X'), song('23', 'X')] } });
  player.playList([song('1')]);
  await flush();
  heart.startHeartbeat();
  await flush();
  expect(ids(player.playerStore.get().queue)).toEqual(['1', '21']);
});

it('ends the round cleanly when upstream has nothing and does not loop', async () => {
  const { player, heart } = await setup();
  player.playList([song('1')]);
  await flush();
  heart.startHeartbeat();
  await flush();
  expect(f.similar).toHaveBeenCalledTimes(1);
  expect(heart.heartStore.get().phase).toBe('drained');
  player.next(true);
  await flush();
  expect(heart.heartStore.get().phase).toBe('off');
  expect(f.toast).toHaveBeenCalledWith(expect.stringContaining('听完了'));
  expect(f.similar).toHaveBeenCalledTimes(1);
});

it('pauses refills for Retry-After on 503 and retries once afterwards', async () => {
  const { ApiError } = await import('@/src/frontend/api');
  const { player, heart } = await setup();
  f.similar.mockRejectedValueOnce(new ApiError('busy', 2003, 503, undefined, true, 20));
  player.playList([song('1')]);
  await flush();
  heart.startHeartbeat();
  await flush();
  expect(f.similar).toHaveBeenCalledTimes(1);
  // 冷却期内换歌、操作都不会再去要
  player.seek(1000);
  await vi.advanceTimersByTimeAsync(19000);
  expect(f.similar).toHaveBeenCalledTimes(1);
  f.similar.mockResolvedValueOnce(group('1', [song('21')]));
  await vi.advanceTimersByTimeAsync(1100);
  expect(f.similar).toHaveBeenCalledTimes(2);
  expect(ids(player.playerStore.get().queue)).toEqual(['1', '21']);
});

it('exit restores the original queue without interrupting a discovery', async () => {
  const { player, heart } = await setup({ similar: { '2': [song('21'), song('22')] } });
  player.playList([song('1'), song('2'), song('3')], 1);
  player.cycleMode(); // loop
  await flush();
  heart.startHeartbeat();
  await flush();
  player.next();
  await flush();
  expect(player.currentTrack()?.id).toBe('21');
  const loads = f.source.mock.calls.length;
  heart.stopHeartbeat();
  const s = player.playerStore.get();
  expect(ids(s.queue)).toEqual(['1', '2', '21', '3']);
  expect(s.index).toBe(2);
  expect(s.mode).toBe('loop');
  expect(f.source.mock.calls.length).toBe(loads);
  expect(heart.heartStore.get().phase).toBe('off');
});

it('drops late responses after the mode is closed', async () => {
  const { player, heart } = await setup();
  let resolve!: (v: unknown) => void;
  f.similar.mockImplementationOnce(() => new Promise((r) => { resolve = r; }));
  player.playList([song('1'), song('2')]);
  await flush();
  heart.startHeartbeat();
  await flush();
  heart.stopHeartbeat();
  resolve(group('1', [song('21')]));
  await flush();
  expect(ids(player.playerStore.get().queue)).toEqual(['1', '2']);
});

it('ends without restoring when another playlist is put on', async () => {
  const { player, heart } = await setup({ similar: { '1': [song('21')] } });
  player.playList([song('1')]);
  await flush();
  heart.startHeartbeat();
  await flush();
  player.playList([song('5'), song('6')]);
  await flush();
  expect(heart.heartStore.get().phase).toBe('off');
  expect(ids(player.playerStore.get().queue)).toEqual(['5', '6']);
});

it('only a manual skip counts as skip feedback; a failed source is avoided without blaming the artist', async () => {
  const { ApiError } = await import('@/src/frontend/api');
  const { player, heart } = await setup({
    similar: { '1': [song('21', 'X'), song('22', 'Y'), song('23', 'Z'), song('24', 'X2'), song('25', 'Y2')] },
  });
  player.playList([song('1')]);
  await flush();
  heart.startHeartbeat();
  await flush();
  expect(ids(player.playerStore.get().queue)).toEqual(['1', '21', '22']);
  player.next(); // 21：主动跳过
  await flush();
  f.source.mockRejectedValueOnce(new ApiError('gone', 3002, 404));
  player.next(); // 跳过 21，换到 22，22 的音源失败
  await flush();
  const session = JSON.parse(localStorage.getItem('cph.heartbeat.v1')!);
  expect(ids(session.skipped)).toEqual(['21']);
  expect(ids(session.failed)).toEqual(['22']);
  // 换种子的候选里同一首不会再出现
  expect(ids(player.playerStore.get().queue).filter((id) => id === '22')).toHaveLength(1);
});

it('a different account closes the mode and gives the old queue back', async () => {
  const { player, heart, account } = await setup({ similar: { '1': [song('21')] } });
  player.playList([song('0'), song('1')], 1);
  await flush();
  heart.startHeartbeat();
  await flush();
  account.authStore.set({ user: { id: 'someone-else' } as never });
  expect(heart.heartStore.get().phase).toBe('off');
  expect(ids(player.playerStore.get().queue)).toEqual(['0', '1']);
});

it('leaves queue control to the room leader in listen-together', async () => {
  const { player, heart, listen } = await setup({ similar: { '1': [song('21')] } });
  listen.listenStore.set({ room: { hostUserId: 'host' } as never });
  player.playList([song('1')]);
  await flush();
  heart.startHeartbeat();
  expect(heart.heartStore.get().phase).toBe('off');
  expect(f.similar).not.toHaveBeenCalled();

  listen.listenStore.set({ room: null });
  heart.startHeartbeat();
  await flush();
  expect(heart.heartStore.get().phase).not.toBe('off');
  listen.listenStore.set({ room: { hostUserId: 'host' } as never });
  expect(heart.heartStore.get().phase).toBe('off');
});

it('continues after a reload for the same account', async () => {
  const first = await setup({ similar: { '1': [song('21')] } });
  first.player.playList([song('1')]);
  await flush();
  first.heart.startHeartbeat();
  await flush();
  vi.resetModules();
  const again = await setup();
  expect(again.heart.heartStore.get()).toMatchObject({ startName: 'Song 1' });
  expect(again.heart.heartStore.get().phase).not.toBe('off');
  expect(again.heart.heartStore.get().origins['21']).toMatchObject({ kind: 'discovery' });
});

it.each([429, 503])('bounds sustained %s without favorites and restores playback when the queue ends', async (status) => {
  const { ApiError } = await import('@/src/frontend/api');
  const { player, heart } = await setup();
  f.similar.mockRejectedValue(new ApiError('busy', 2003, status, undefined, true, 2));
  player.playList([song('1'), song('2')]);
  await flush();
  const loads = f.source.mock.calls.length;
  heart.startHeartbeat();
  await flush();
  const during = await Promise.all([heart.refill(), heart.refill()]);
  expect(during).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(12000);
  await Promise.all([heart.refill(), heart.refill()]);
  expect(f.similar).toHaveBeenCalledTimes(2);
  expect(f.toast.mock.calls.filter(([m]) => m.includes('推荐服务'))).toHaveLength(1);
  expect(heart.heartStore.get().phase).toBe('on');
  expect(f.source).toHaveBeenCalledTimes(loads);
  expect(player.currentTrack()?.id).toBe('1');
  expect(player.playerStore.get().playing).toBe(true);
  player.next(true);
  await flush();
  expect(heart.heartStore.get().phase).toBe('off');
  expect(ids(player.playerStore.get().queue)).toEqual(['1', '2']);
  expect(player.currentTrack()?.id).toBe('2');
  f.similar.mockResolvedValue(group('2', [song('3'), song('4')]));
  heart.startHeartbeat();
  await flush();
  expect(ids(player.playerStore.get().queue)).toEqual(['2', '3', '4']);
});

it.each(['stop', 'replace', 'account'] as const)('drops pending retry on %s', async (cancel) => {
  const { ApiError } = await import('@/src/frontend/api');
  const { player, heart, account } = await setup();
  f.similar.mockRejectedValue(new ApiError('busy', 2003, 503, undefined, true, 1));
  player.playList([song('1'), song('2')]);
  await flush();
  heart.startHeartbeat();
  await flush();
  if (cancel === 'stop') heart.stopHeartbeat();
  if (cancel === 'replace') player.playList([song('6')]);
  if (cancel === 'account') account.authStore.set({ user: { id: 'new' } as never });
  await vi.advanceTimersByTimeAsync(6000);
  expect(f.similar).toHaveBeenCalledTimes(1);
  expect(heart.heartStore.get().phase).toBe('off');
  expect(ids(player.playerStore.get().queue)).toEqual(cancel === 'replace' ? ['6'] : ['1', '2']);
});

it('restores the original queue if the seed ends during the last retry', async () => {
  const { ApiError } = await import('@/src/frontend/api');
  const { player, heart } = await setup();
  const error = new ApiError('busy', 2003, 503, undefined, true, 1);
  let reject!: (e: Error) => void;
  f.similar.mockRejectedValueOnce(error).mockImplementationOnce(() => new Promise((_, r) => { reject = r; }));
  player.playList([song('1'), song('2')]);
  await flush();
  heart.startHeartbeat();
  await vi.advanceTimersByTimeAsync(1200);
  player.next(true);
  await heart.refill();
  expect(f.similar).toHaveBeenCalledTimes(2);
  reject(error);
  await vi.advanceTimersByTimeAsync(8000);
  expect(f.similar).toHaveBeenCalledTimes(2);
  expect(player.currentTrack()?.id).toBe('2');
  expect(heart.heartStore.get().phase).toBe('off');
});

it('honors repeat-one when handing playback back after a busy round', async () => {
  const { ApiError } = await import('@/src/frontend/api');
  const { player, heart } = await setup();
  f.similar.mockRejectedValue(new ApiError('busy', 2003, 503, undefined, true, 1));
  player.playList([song('1'), song('2')]);
  player.setMode('one');
  await flush();
  const loads = f.source.mock.calls.length;
  heart.startHeartbeat();
  await vi.advanceTimersByTimeAsync(3000);
  player.next(true);
  await flush();
  expect(heart.heartStore.get().phase).toBe('off');
  expect(player.playerStore.get().mode).toBe('one');
  expect(player.currentTrack()?.id).toBe('1');
  expect(player.playerStore.get().playing).toBe(true);
  expect(f.source).toHaveBeenCalledTimes(loads);
});

it('drops a late refill after another user takes over in the same room', async () => {
  const { player, heart, listen } = await setup();
  let complete!: (value: unknown) => void;
  f.similar.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
  const room = { id: 'same-room', hostUserId: 'me', playbackLeaderUserId: 'me' } as ListenRoomSummary;
  listen.listenStore.set({ room });
  player.playList([song('1'), song('2')]);
  await flush();
  heart.startHeartbeat();
  await flush();
  expect(f.similar).toHaveBeenCalledTimes(1);
  const signal = f.similar.mock.calls[0][1] as AbortSignal;
  const queueWrites = vi.fn();
  const unsubscribe = player.onPlayerAction(queueWrites);

  listen.listenStore.set({ room: { ...room, playbackLeaderUserId: 'peer' } });
  // Incoming leader paused at the same queue/index. applyRemote intentionally doesn't
  // emit 'replace' for an identical queue, so the session cannot rely on that event.
  player.applyRemote({ queue: [song('1')], index: 0, positionMs: 6000, playing: false });
  complete(group('1', [song('21')]));
  await flush();

  expect(ids(player.playerStore.get().queue)).toEqual(['1']);
  expect(queueWrites).not.toHaveBeenCalledWith('queue');
  expect(signal.aborted).toBe(true);
  expect(heart.heartStore.get().phase).toBe('off');
  unsubscribe();
});
