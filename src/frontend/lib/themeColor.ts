// 浏览器地址栏、状态栏的颜色跟着眼前这一屏走：纸张 / 夜色用页面底色，沉浸舞台和对暗号各有自己的深色。
// 手机上屏幕最顶上是封面透出来的光，状态栏跟它同色，才不会在上面切出一道边。
// 哪一屏开着都写在 <html> 的属性上（data-theme、data-immersive、data-quest）。
const STAGE = '#050404';
const QUEST = '#2d1f17';

interface Top {
  day: string;
  night: string;
  home: boolean;
}
const tops: { np?: Top; room?: Top } = {};
let npOpen = false;

let brush: CanvasRenderingContext2D | null | undefined;
/** 把几层颜色依次涂上去，读出最后看到的实色（<meta> 只认写死的颜色） */
function flatten(layers: [color: string, alpha: number][]) {
  brush ??= document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  if (!brush) return '';
  for (const [color, alpha] of layers) {
    brush.globalAlpha = alpha;
    brush.fillStyle = color;
    brush.fillRect(0, 0, 1, 1);
  }
  const [r, g, b] = brush.getImageData(0, 0, 1, 1).data;
  return '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
}

function paint() {
  const root = document.documentElement;
  const css = getComputedStyle(root);
  const read = (name: string) => css.getPropertyValue(name).trim();
  const bg = read('--bg');
  if (!bg) return;
  const phone = window.matchMedia('(max-width: 860px)').matches;
  const lit = (place: 'np' | 'room') => {
    const night = read('--sky') === '#000';
    const top = phone ? tops[place]?.[night ? 'night' : 'day'] : undefined;
    if (place === 'np' && !night && top) return top;
    const opacity = tops[place]?.home ? 1 : Number(read(`--glow-${place}`)) || 0;
    return top ? flatten([[bg, 1], [top, opacity], [read('--sky'), Number(read('--sky-a')) || 0]]) || bg : bg;
  };
  const room = lit('room');
  // 滚动时状态栏底下那层渐隐（refresh.css）也用同一种颜色
  root.style.setProperty('--room-top', room);
  const color = 'quest' in root.dataset ? QUEST : 'immersive' in root.dataset ? STAGE : npOpen ? lit('np') : room;
  for (const m of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) if (m.content !== color) m.content = color;
}

/** 光换了一张封面 */
export function setTopColor(place: 'np' | 'room', color?: Top) {
  if (tops[place] === color) return;
  tops[place] = color;
  paint();
}

/** 唱机开合 */
export function setNowPlayingOpen(open: boolean) {
  npOpen = open;
  paint();
}

export function watchThemeColor() {
  paint();
  const seen = new MutationObserver(paint);
  seen.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-immersive', 'data-quest'] });
  const queries = [window.matchMedia('(prefers-color-scheme: dark)'), window.matchMedia('(max-width: 860px)')];
  for (const q of queries) q.addEventListener('change', paint);
  return () => {
    seen.disconnect();
    for (const q of queries) q.removeEventListener('change', paint);
  };
}
