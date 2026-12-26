import { afterEach, expect, it, vi } from 'vitest';
import { installDesktopLyrics, lyricFeed } from '@/src/frontend/lib/desktopLyrics';
import { playerStore, type PlayerState } from '@/src/frontend/player/player';

vi.mock('@/src/frontend/player/player', async () => {
  const { createStore } = await import('@/src/frontend/lib/store');
  return {
    playerStore: createStore({ playing: true, position: 100, queue: [] }),
    audioTime: () => 1510,
    currentTrack: (s: PlayerState) => s.queue[s.index],
  };
});
vi.mock('@/src/frontend/lib/settings', () => ({
  motionEnabled: () => true,
  subscribeSettings: () => () => {},
}));

const words = [{ text: '春', startMs: 1000, endMs: 1500 }, { text: '天', startMs: 1500, endMs: 2500 }];
const state = {
  index: 0, queue: [{ id: 'a', name: '四季', artists: [{ name: '测试' }], durationMs: 145000 }],
  duration: 145000, playing: true, preview: false, resolvedVia: 'primary',
  lyric: {
    trackId: 'a', lines: [
      { timeMs: 0, text: '作词：测试' },
      { timeMs: 1000, text: '春天', words },
      { timeMs: 3000, text: '夏天' }, { timeMs: 5000, text: '秋天' },
    ],
    translatedLines: [{ timeMs: 1000, text: 'Spring', words: [{ text: 'Spring', startMs: 1000, endMs: 2500 }] }],
  },
} as unknown as PlayerState;

afterEach(() => vi.unstubAllGlobals());

it('follows the recording and both lyric timelines across seeks, source changes and skips', () => {
  const make = lyricFeed();
  expect(make(state, 200)).toMatchObject({ primary: '四季', secondary: '春天' });
  expect(make(state, 1550)).toMatchObject({
    primary: '春天', secondary: 'Spring', start: 1000, end: 3000, words,
    translationWords: [{ text: 'Spring', startMs: 1000, endMs: 2500 }],
  });
  expect(make(state, 4200)).toMatchObject({ primary: '夏天', secondary: '秋天', words: undefined });
  expect(make({ ...state, preview: true }, 1700)).toMatchObject({ primary: '春天', words: undefined, translationWords: undefined });
  expect(make(state, 1700).words).toEqual(words);
  expect(make({ ...state, lyric: { ...state.lyric!, trackId: 'b' } }, 1700)).toMatchObject({ primary: '四季', words: undefined });
});

it('only subscribes on opt-in, uses the audio clock during playback and stops on disable or unmount', () => {
  const webview = Object.assign(new EventTarget(), { postMessage: vi.fn() });
  vi.stubGlobal('chrome', { webview });
  const change = (desktopLyrics: boolean, lyricProtocol = 2) => webview.dispatchEvent(new MessageEvent('message', {
    data: { type: 'desktop-settings', protocol: 1, lyricProtocol, desktopLyrics },
  }));
  const dispose = installDesktopLyrics();
  expect(webview.postMessage).toHaveBeenCalledWith({ type: 'desktop-ready' });
  webview.postMessage.mockClear();
  change(true, 1);
  change(false);
  playerStore.set(state);
  expect(webview.postMessage).not.toHaveBeenCalled();
  change(true);
  change(true);
  expect(webview.postMessage).toHaveBeenCalledTimes(1);
  expect(webview.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ position: 1510, words }));
  playerStore.set({ playing: false, position: 3700 });
  expect(webview.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ position: 3700, primary: '夏天' }));
  change(false);
  playerStore.set({ position: 1111 });
  expect(webview.postMessage).toHaveBeenCalledTimes(2);
  change(true);
  dispose?.();
  change(true);
  playerStore.set({ position: 2111 });
  expect(webview.postMessage).toHaveBeenCalledTimes(3);
});
