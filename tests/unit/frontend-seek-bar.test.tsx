import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SeekBar } from '@/src/frontend/components/SeekBar';
import { playerStore } from '@/src/frontend/player/player';

vi.mock('@/src/frontend/player/player', async () => {
  const { createStore } = await import('@/src/frontend/lib/store');
  const playerStore = createStore({ playing: true, loading: false, duration: 145000, position: 20000 });
  return { playerStore, audioTime: () => playerStore.get().position };
});

const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate');
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  if (original) Object.defineProperty(HTMLElement.prototype, 'animate', original);
  else Reflect.deleteProperty(HTMLElement.prototype, 'animate');
});

it('repairs a finished fill or a stalled thumb even when the media clock advances normally', () => {
  vi.useFakeTimers();
  const animations = new Map<string, { currentTime: number; playState: string; duration: number }>();
  Object.defineProperty(HTMLElement.prototype, 'animate', {
    configurable: true,
    value(this: HTMLElement, _: unknown, timing: { duration: number }) {
      const a = { currentTime: 0, playState: 'running', duration: timing.duration, cancel() {} };
      animations.set(this.className, a);
      return a;
    },
  });
  render(<SeekBar />);
  const fill = () => animations.get('bar-fill')!;
  const rail = () => animations.get('bar-rail')!;
  fill().currentTime = 145000;
  fill().playState = 'finished';
  rail().currentTime = 20500;
  act(() => playerStore.set({ position: 20500 }));
  vi.advanceTimersByTime(500);
  expect(fill().currentTime / fill().duration).toBeCloseTo(20500 / 145000);
  expect(rail().currentTime).toBe(20500);
  fill().currentTime = 21000;
  act(() => playerStore.set({ position: 21000 }));
  vi.advanceTimersByTime(500);
  expect(rail().currentTime).toBe(21000);
  expect(screen.getByRole('slider')).toHaveAttribute('aria-valuetext', '0:21');
  act(() => playerStore.set({ playing: false, position: 0 }));
  expect(document.querySelector<HTMLElement>('.bar-fill')?.style.transform).toBe('scaleX(0)');
});
