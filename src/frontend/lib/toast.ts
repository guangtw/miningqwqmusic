import { createStore } from './store';

export interface ToastOptions {
  /** error：出错了。还没来得及看清之前，普通提示不顶掉它，排在后面 */
  tone?: 'info' | 'error';
  /** 提示里的一颗小按钮（撤销、重试） */
  action?: { label: string; run: () => void };
}
interface Item extends ToastOptions {
  text: string;
  key: number;
}

export const toastStore = createStore<{ current: Item | null }>({ current: null });

/** 错误至少露这么久 */
const ERROR_HOLD = 2200;

let seq = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let shownAt = 0;
let left = 0;
let waiting: Item | null = null;

/** 字多的多留一会儿；带按钮的要留出伸手去点的时间 */
export const stayMs = (text: string, action = false) => Math.max(action ? 6000 : 3200, Math.min(6500, 3200 + Math.max(0, text.length - 16) * 90));

const run = (ms: number) => {
  clearTimeout(timer);
  left = ms;
  shownAt = performance.now();
  timer = setTimeout(leave, ms);
};

function show(item: Item) {
  waiting = null;
  toastStore.set({ current: item });
  run(stayMs(item.text, !!item.action));
}

function leave() {
  const next = waiting;
  if (next) show(next);
  else toastStore.set({ current: null });
}

export function toast(text: string, options: ToastOptions = {}) {
  const item: Item = { ...options, text, key: ++seq };
  const now = toastStore.get().current;
  const read = performance.now() - shownAt;
  if (now?.tone === 'error' && item.tone !== 'error' && read < ERROR_HOLD) {
    waiting = item;
    run(ERROR_HOLD - read);
    return;
  }
  show(item);
}

export function dismissToast() {
  clearTimeout(timer);
  leave();
}

/** 鼠标停在上面、键盘走到按钮上：先不收 */
export function holdToast(on: boolean) {
  if (!toastStore.get().current) return;
  if (on) {
    clearTimeout(timer);
    left = Math.max(1200, left - (performance.now() - shownAt));
  } else run(left);
}
