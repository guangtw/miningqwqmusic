// 系统返回的统一入口：一层一层往回退，不会一下子退出应用。
//
// 顺序：菜单 / 抽屉 / 对话框 → 全屏浮层（舞台全屏 → 全屏歌词 → 正在播放页，见 backstack.ts）→ 页面（router.backPage）→ 交给外壳。
// - 安卓客户端（1.0.6 起）按返回键时调 window.__qwqBack()，拿到 'exit' 才退到后台（moveTaskToBack，音乐不停）；
//   老版本客户端直接 WebView.goBack()，走浏览器历史，浮层也各占历史记录，照样一层层关。
// - iPhone：Safari 里侧滑返回就是浏览器后退；加到主屏幕（standalone）后 iOS 不给网页侧滑返回，这里自己从左边缘接一个。
import { closeTopLayer, closeTopSoft } from './backstack';
import { isIOS } from './device';
import { backPage } from './router';

export type BackResult = 'handled' | 'exit';

export function systemBack(): BackResult {
  if (closeTopSoft()) return 'handled';
  if (closeTopLayer()) return 'handled';
  return backPage() ? 'handled' : 'exit';
}

(window as Window & { __qwqBack?: () => BackResult }).__qwqBack = systemBack;

// ---------- iPhone 主屏幕 App：左边缘右滑返回 ----------

const standalone = () => (navigator as Navigator & { standalone?: boolean }).standalone === true || matchMedia('(display-mode: standalone)').matches;

/** 从左边缘多远内起手算返回手势 */
const EDGE = 22;
/** 拉过这么远（或者够快）才算 */
const COMMIT = 72;

export function installEdgeBack() {
  if (!isIOS() || !standalone()) return () => {};
  const hint = document.createElement('div');
  hint.className = 'edge-back';
  hint.setAttribute('aria-hidden', 'true');
  hint.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 6l-6 6 6 6"/></svg>';
  document.body.appendChild(hint);
  let g: { x: number; y: number; t: number; dx: number; live: boolean } | null = null;
  const show = (dx: number) => {
    const p = Math.min(1, dx / COMMIT);
    hint.style.transform = `translate3d(${Math.min(dx, COMMIT * 1.25) * 0.5 - 30}px, ${g?.y ?? 0}px, 0) scale(${0.7 + p * 0.3})`;
    hint.style.opacity = String(p);
    hint.classList.toggle('ready', p >= 1);
  };
  const reset = () => {
    hint.style.transition = 'transform 0.25s, opacity 0.25s';
    hint.style.opacity = '0';
    setTimeout(() => (hint.style.transition = ''), 260);
  };
  const onStart = (e: TouchEvent) => {
    const t = e.touches[0];
    g = e.touches.length === 1 && t.clientX < EDGE ? { x: t.clientX, y: t.clientY - 22, t: performance.now(), dx: 0, live: false } : null;
  };
  const onMove = (e: TouchEvent) => {
    if (!g) return;
    const t = e.touches[0];
    const dx = t.clientX - g.x;
    const dy = Math.abs(t.clientY - g.y - 22);
    // 竖着拖的不是返回
    if (!g.live && dy > 14 && dy > dx) {
      g = null;
      return;
    }
    if (dx > 10) g.live = true;
    g.dx = dx;
    if (g.live) show(dx);
  };
  // 被系统打断（来电、通知栏）的不算返回
  const onCancel = () => {
    if (g?.live) reset();
    g = null;
  };
  const onEnd = () => {
    const s = g;
    g = null;
    if (!s?.live) return;
    const v = s.dx / Math.max(1, performance.now() - s.t);
    reset();
    if (s.dx > COMMIT || (s.dx > 36 && v > 0.6)) systemBack();
  };
  document.addEventListener('touchstart', onStart, { passive: true, capture: true });
  document.addEventListener('touchmove', onMove, { passive: true, capture: true });
  document.addEventListener('touchend', onEnd, { passive: true, capture: true });
  document.addEventListener('touchcancel', onCancel, { passive: true, capture: true });
  return () => {
    hint.remove();
    document.removeEventListener('touchstart', onStart, { capture: true });
    document.removeEventListener('touchmove', onMove, { capture: true });
    document.removeEventListener('touchend', onEnd, { capture: true });
    document.removeEventListener('touchcancel', onCancel, { capture: true });
  };
}
