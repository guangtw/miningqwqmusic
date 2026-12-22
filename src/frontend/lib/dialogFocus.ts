// 对话框、抽屉、菜单打开后的键盘焦点：进到里面、Tab 不跑到背后的页面、关掉后回到原来那颗按钮。
import { useEffect, type RefObject } from 'react';

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])';
const ITEM = '[role^="menuitem"]:not(:disabled)';

const shown = (el: HTMLElement) => el.getClientRects().length > 0;
const list = (box: HTMLElement, selector: string) => [...box.querySelectorAll<HTMLElement>(selector)].filter(shown);
const isField = (el: Element) => el.matches('input, textarea, select, [contenteditable]');

/** 一组里上一个 / 下一个，到头绕回来 */
export function neighbour<T>(items: T[], current: T, step: 1 | -1): T | undefined {
  const at = items.indexOf(current);
  if (at < 0) return step > 0 ? items[0] : items[items.length - 1];
  return items[(at + step + items.length) % items.length];
}

/**
 * ready：内容已经画出来了（usePresence 的 open && mounted）。
 * menu：上下键在菜单项之间走；用键盘打开的直接落在第一项
 */
export function useDialogFocus(ready: boolean, ref: RefObject<HTMLElement>, { menu = false } = {}) {
  useEffect(() => {
    const box = ref.current;
    if (!ready || !box) return;
    const from = document.activeElement as HTMLElement | null;
    const byKeyboard = !!from?.matches(':focus-visible') && !isField(from);
    if (!box.contains(from)) {
      if (!box.hasAttribute('tabindex')) box.tabIndex = -1;
      ((menu && byKeyboard && list(box, ITEM)[0]) || box).focus({ preventScroll: true });
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      const now = document.activeElement as HTMLElement;
      const go = (el: HTMLElement | undefined) => {
        if (!el) return;
        e.preventDefault();
        e.stopPropagation();
        el.focus();
      };
      if (menu && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) return go(neighbour(list(box, ITEM), now, e.key === 'ArrowDown' ? 1 : -1));
      if (menu && (e.key === 'Home' || e.key === 'End')) return go(list(box, ITEM).at(e.key === 'Home' ? 0 : -1));
      if (e.key !== 'Tab') return;
      const all = list(box, FOCUSABLE);
      if (!all.length) return go(box);
      if (e.shiftKey ? now === all[0] || now === box : now === all[all.length - 1]) go(e.shiftKey ? all[all.length - 1] : all[0]);
    };
    box.addEventListener('keydown', onKey);
    return () => {
      box.removeEventListener('keydown', onKey);
      // 焦点已经被别处接走（点了别的输入框、又开了一层）就不抢；输入框不还，免得手机又弹出键盘
      const now = document.activeElement;
      if (now && now !== document.body && !box.contains(now)) return;
      if (from && from !== document.body && from.isConnected && shown(from) && !isField(from)) from.focus({ preventScroll: true });
    };
  }, [ready]); // eslint-disable-line react-hooks/exhaustive-deps
}
