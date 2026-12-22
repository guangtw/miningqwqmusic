// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { dismissToast, holdToast, stayMs, toast, toastStore } from '@/src/frontend/lib/toast';

const text = () => toastStore.get().current?.text ?? null;
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
});

it('leaves long messages and ones with a button up longer', () => {
  expect(stayMs('好了。')).toBe(3200);
  expect(stayMs('字'.repeat(40))).toBeGreaterThan(5000);
  expect(stayMs('字'.repeat(400))).toBe(6500);
  expect(stayMs('好了。', true)).toBe(6000);
});

it('does not let an ordinary message push out an error nobody has read yet', () => {
  toast('歌单没同步上。', { tone: 'error' });
  vi.advanceTimersByTime(500);
  toast('列表循环');
  expect(text()).toBe('歌单没同步上。');
  vi.advanceTimersByTime(1700);
  expect(text()).toBe('列表循环');
  vi.advanceTimersByTime(3200);
  expect(text()).toBeNull();
});

it('shows a newer error straight away, and replaces an error that has been up a while', () => {
  toast('第一个错', { tone: 'error' });
  toast('第二个错', { tone: 'error' });
  expect(text()).toBe('第二个错');
  vi.advanceTimersByTime(2300);
  toast('好了。');
  expect(text()).toBe('好了。');
});

it('waits while it is being pointed at', () => {
  toast('队列清空了。', { action: { label: '撤销', run: () => undefined } });
  vi.advanceTimersByTime(5900);
  holdToast(true);
  vi.advanceTimersByTime(20000);
  expect(text()).toBe('队列清空了。');
  holdToast(false);
  vi.advanceTimersByTime(1100);
  expect(text()).toBe('队列清空了。');
  vi.advanceTimersByTime(200);
  expect(text()).toBeNull();
});

it('moves on to the waiting message when an error is dismissed', () => {
  toast('出错了', { tone: 'error' });
  toast('下一条');
  dismissToast();
  expect(text()).toBe('下一条');
});
