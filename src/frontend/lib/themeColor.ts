// 浏览器地址栏、状态栏的颜色跟着眼前这一屏走：纸张 / 夜色用页面底色，沉浸舞台和对暗号各有自己的深色。
// 哪一屏开着都写在 <html> 的属性上（data-theme、data-immersive、data-quest），这里只看属性。
const STAGE = '#050404';
const QUEST = '#2d1f17';

export function watchThemeColor() {
  const root = document.documentElement;
  const paint = () => {
    const color = 'quest' in root.dataset ? QUEST : 'immersive' in root.dataset ? STAGE : getComputedStyle(root).getPropertyValue('--bg').trim();
    if (!color) return;
    for (const m of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) if (m.content !== color) m.content = color;
  };
  paint();
  const seen = new MutationObserver(paint);
  seen.observe(root, { attributes: true, attributeFilter: ['data-theme', 'data-immersive', 'data-quest'] });
  const dark = window.matchMedia('(prefers-color-scheme: dark)');
  dark.addEventListener('change', paint);
  return () => {
    seen.disconnect();
    dark.removeEventListener('change', paint);
  };
}
