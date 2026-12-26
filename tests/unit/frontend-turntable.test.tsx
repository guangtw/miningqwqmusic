import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Turntable } from '@/src/frontend/components/Turntable';
import { transitionSettled } from '@/src/frontend/lib/motion';
import { playerStore } from '@/src/frontend/player/player';

vi.mock('@/src/frontend/api', () => ({ coverOf: () => undefined }));
vi.mock('@/src/frontend/player/player', async () => {
  const { createStore } = await import('@/src/frontend/lib/store');
  const track = { id: 'one' };
  return {
    playerStore: createStore({ playing: true, queue: [track], position: 3, duration: 180 }),
    currentTrack: () => track, audioTime: () => 3, audioDuration: () => 180,
  };
});
vi.mock('@/src/frontend/lib/motion', async (load) => ({
  ...await load<typeof import('@/src/frontend/lib/motion')>(),
  transitionSettled: vi.fn(() => null),
}));

const disc = {
  currentTime: 0, playState: 'paused',
  play() { this.playState = 'running'; },
  pause() { this.playState = 'paused'; },
  cancel() { this.playState = 'idle'; },
};
const animate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate');
beforeEach(() => {
  vi.useFakeTimers();
  disc.currentTime = 0;
  playerStore.set({ playing: true });
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  Object.defineProperty(HTMLElement.prototype, 'animate', {
    configurable: true,
    value(this: HTMLElement) {
      return this.classList.contains('vinyl-disc') ? disc : { cancel() {} };
    },
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  if (animate) Object.defineProperty(HTMLElement.prototype, 'animate', animate);
  else Reflect.deleteProperty(HTMLElement.prototype, 'animate');
});

it('waits for the flight, coasts on pause, and starts from rest after a quick reopen', async () => {
  let land!: () => void;
  const flight = new Promise<void>((resolve) => { land = resolve; });
  vi.mocked(transitionSettled).mockReturnValueOnce(flight);
  const { rerender } = render(<Turntable active={false} />);
  await act(async () => rerender(<Turntable active />));
  vi.advanceTimersByTime(800);
  expect(disc.playState).toBe('paused');
  expect(disc.currentTime).toBe(0);
  await act(async () => land());
  vi.advanceTimersByTime(200);
  // 时间轴一圈 1800ms，前 200ms 只滑过几度，不会立刻以 33⅓ 转运行。
  expect(disc.currentTime).toBeGreaterThan(5);
  expect(disc.currentTime).toBeLessThan(40);
  vi.advanceTimersByTime(2500);
  expect(disc.playState).toBe('running');
  const atPause = disc.currentTime;
  act(() => playerStore.set({ playing: false }));
  vi.advanceTimersByTime(400);
  expect(disc.currentTime - atPause).toBeGreaterThan(250);
  expect(disc.currentTime - atPause).toBeLessThan(380);
  rerender(<Turntable active={false} />);
  const atClose = disc.currentTime;
  expect(disc.playState).toBe('paused');
  expect(vi.getTimerCount()).toBe(0);
  act(() => playerStore.set({ playing: true }));
  await act(async () => rerender(<Turntable active />));
  vi.advanceTimersByTime(100);
  expect(disc.currentTime - atClose).toBeGreaterThan(0);
  expect(disc.currentTime - atClose).toBeLessThan(10);
});

it('does not restart a hidden deck when an interrupted flight finishes', async () => {
  let land!: () => void;
  vi.mocked(transitionSettled).mockReturnValueOnce(new Promise<void>((resolve) => { land = resolve; }));
  const { rerender } = render(<Turntable active />);
  await act(async () => {});
  rerender(<Turntable active={false} />);
  await act(async () => land());
  vi.advanceTimersByTime(1000);
  expect(disc.currentTime).toBe(0);
  expect(disc.playState).toBe('paused');
  expect(vi.getTimerCount()).toBe(0);
});

it('stays at rest if playback pauses in flight, then accelerates on play', async () => {
  let land!: () => void;
  vi.mocked(transitionSettled).mockReturnValueOnce(new Promise<void>((resolve) => { land = resolve; }));
  render(<Turntable active />);
  await act(async () => playerStore.set({ playing: false }));
  await act(async () => land());
  vi.advanceTimersByTime(1500);
  expect(disc.currentTime).toBe(0);
  expect(disc.playState).toBe('paused');
  act(() => playerStore.set({ playing: true }));
  vi.advanceTimersByTime(180);
  expect(disc.currentTime).toBeGreaterThan(0);
  expect(disc.currentTime).toBeLessThan(40);
});

it('skips the speed ramp for reduced motion but still suspends the hidden disc', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const { rerender } = render(<Turntable active />);
  await act(async () => {});
  expect(disc.playState).toBe('running');
  rerender(<Turntable active={false} />);
  expect(disc.playState).toBe('paused');
  expect(vi.getTimerCount()).toBe(0);
});
