// 全站键盘：Esc 一次只关最上面一层；播放、跳转这些快捷键在有东西盖着页面时让开。
import { closeTopLayer, closeTopSoft, softOpen } from './backstack';
import { neighbour } from './dialogFocus';
import { href, navigate } from './router';
import { next, playerStore, prev, seek, setVolume, toggle, toggleMute } from '../player/player';
import { uiStore } from '../player/ui';
import { toggleNowPlaying } from '../components/PlayerBar';

const localOnly = process.env.NEXT_PUBLIC_HARMONY_DEVICE_LIBRARY === '1';
const TYPING = 'input, textarea, select, [contenteditable], [role="slider"]';
const VOLUME_STEP = 0.05;

/** 分段控件、单选卡：方向键只挪焦点，回车或空格才选，免得路过就换了音质、跳了页 */
function roveGroup(e: KeyboardEvent, el: HTMLElement): boolean {
  const item = el.closest<HTMLElement>('[role="tab"], [role="radio"]');
  const group = item?.closest('[role="tablist"], [role="radiogroup"]');
  if (!item || !group) return false;
  const items = [...group.querySelectorAll<HTMLElement>('[role="tab"], [role="radio"]')].filter((x) => !x.matches(':disabled'));
  neighbour(items, item, e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1)?.focus();
  e.preventDefault();
  return true;
}

function onKey(e: KeyboardEvent) {
  // 正在用输入法选字：Esc 是取消候选，不是关对话框
  if (e.defaultPrevented || e.isComposing) return;
  if (e.key === 'Escape') {
    if (!e.repeat && (closeTopSoft() || closeTopLayer())) e.preventDefault();
    return;
  }
  const el = e.target instanceof HTMLElement ? e.target : document.body;
  if (el.closest(TYPING) || e.metaKey || e.ctrlKey || e.altKey) return;
  const arrow = e.key.startsWith('Arrow');
  if (arrow && !e.shiftKey && roveGroup(e, el)) return;

  const over = softOpen();
  // 对话框、菜单、对暗号开着：背后的播放和跳页都不响应
  if (over === 'modal' || 'quest' in document.documentElement.dataset) return;

  const { position, volume, muted } = playerStore.get();
  const key = e.key.toLowerCase();
  if (e.key === ' ' && !el.closest('button, a, summary')) {
    e.preventDefault();
    toggle();
  } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    e.preventDefault();
    const forward = e.key === 'ArrowRight';
    if (!e.shiftKey) seek(position + (forward ? 5000 : -5000));
    else if (forward) next();
    else prev();
  } else if (e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    e.preventDefault();
    setVolume((muted ? 0 : volume) + (e.key === 'ArrowUp' ? VOLUME_STEP : -VOLUME_STEP));
  } else if (e.repeat) {
    return;
  } else if (key === 'm') {
    toggleMute();
  } else if (key === 'q') {
    uiStore.set({ queue: !uiStore.get().queue, listen: false });
  } else if (over) {
    return;
  } else if (key === 'l') {
    toggleNowPlaying();
  } else if (!localOnly && e.key === '/') {
    e.preventDefault();
    const go = () => navigate(href.search());
    if (uiStore.get().nowPlaying) toggleNowPlaying(false, go);
    else go();
  }
}

export function installShortcuts() {
  window.addEventListener('keydown', onKey);
  return () => window.removeEventListener('keydown', onKey);
}
