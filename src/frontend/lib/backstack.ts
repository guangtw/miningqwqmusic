// 系统返回（安卓返回键、iOS 侧滑、浏览器后退）和浮层的配合。
//
// 1. 正在播放页、全屏歌词这类全屏浮层各占一条历史记录（URL 不变），系统返回先关浮层，不会直接退出网站。
// 2. iOS / 安卓的侧滑返回自带一段「上一页滑进来」的动画，浏览器已经把旧页面画出来了，
//    这时再播自己的切页过渡就会先跳回首页、再从头演一遍。能判断出是系统手势时就不播。
// 3. 菜单、抽屉、对话框这类「轻浮层」不占历史记录（关的途径太多：点外面、点菜单项跳页……占了记录就会留下一按没反应的空返回），
//    只登记在 soft 里：安卓返回键（见 systemBack.ts）先关最上面那个；浏览器自己后退（老版安卓壳、iOS 侧滑）时一起关掉。
import { useEffect, useRef } from 'react';
import { isIOS } from './device';

interface Layer {
  id: number;
  close: (instant: boolean) => void;
}

const layers: Layer[] = [];
/** drawer：抽屉，背后的播放还能用键盘控制；modal：菜单和对话框，全站快捷键都让开 */
type SoftKind = 'drawer' | 'modal';
const soft: { close: () => void; kind: SoftKind }[] = [];
// 编号随时间递增：刷新页面后历史里还留着旧记录的编号，新开的浮层编号要比它们大
let seq = Date.now();
/** 自己调 history.back() 关浮层时，关完要接着做的事（例如跳到别的页面） */
let after: (() => void) | null = null;
/** 自己发起的后退还没落地：连按两下 Esc 不能退两步，把页面也退掉 */
let leavingAt = -Infinity;
let uaTransitionAt = -Infinity;
let edgeTouchAt = -Infinity;

// 旧版 Safari 没有 hasUAVisualTransition：从屏幕边缘起手的触摸之后紧跟着的返回，按侧滑算
window.addEventListener(
  'touchstart',
  (e) => {
    const x = e.touches[0]?.clientX ?? 100;
    if (x < 20 || x > window.innerWidth - 20) edgeTouchAt = performance.now();
  },
  { passive: true, capture: true },
);

function onPopState(e: PopStateEvent) {
  leavingAt = -Infinity;
  const ua = (e as PopStateEvent & { hasUAVisualTransition?: boolean }).hasUAVisualTransition;
  const instant = !!ua || (isIOS() && performance.now() - edgeTouchAt < 1200);
  if (instant) uaTransitionAt = performance.now();
  const depth = (history.state as { layer?: number } | null)?.layer ?? 0;
  // 浏览器自己后退时（不是 systemBack 先关了轻浮层）：轻浮层都收起，免得页面换了、菜单还挂在上面
  for (const s of soft.slice().reverse()) s.close();
  while (layers.length && layers[layers.length - 1].id > depth) layers.pop()!.close(instant);
  const next = after;
  after = null;
  next?.();
}

// 外层 Next.js 的路由见到不是它写的历史记录（没有 __NA）会整页刷新，而它的监听比这里先挂上。
// 所以由页面 <head> 里的一小段脚本最先接住 popstate、转给这里，并把浮层的记录拦下（见 app/layout.tsx）。
// 单独跑前端（没有那段脚本）时自己监听
type HookedWindow = Window & { __qwqPopstate?: (e: PopStateEvent) => void };
if ('__qwqPopstate' in window) (window as HookedWindow).__qwqPopstate = onPopState;
else window.addEventListener('popstate', onPopState);

/** 刚才这次后退 / 前进是不是系统手势自带了动画（hashchange 紧跟在 popstate 后面，用它决定要不要播切页过渡） */
export const browserAnimatedNav = () => performance.now() - uaTransitionAt < 400;

/** 打开一个全屏浮层：压一条历史记录，系统返回时调用 close */
export function pushLayer(close: (instant: boolean) => void): number {
  const id = ++seq;
  layers.push({ id, close });
  history.pushState({ ...(history.state as object | null), layer: id }, '');
  return id;
}

/** 界面里点了「收起」：退回那条历史记录，由 popstate 真正关闭；之后再执行 then */
export function popLayer(id: number, then?: () => void) {
  const at = layers.findIndex((l) => l.id === id);
  if (at < 0) {
    then?.();
    return;
  }
  // 只能退最上面的；它上面还压着别的浮层就一起退掉
  const steps = layers.length - at;
  after = then ?? null;
  leavingAt = performance.now();
  history.go(-steps);
}

/** 浮层被别的途径关掉了（换页），这条记录作废：不再响应返回 */
export function dropLayer(id: number) {
  const at = layers.findIndex((l) => l.id === id);
  if (at >= 0) layers.splice(at);
}

export const hasLayer = (id: number) => layers.some((l) => l.id === id);

/** 把压在 id 上面的浮层都退掉（走历史记录），退完再执行 then；id 自己不动。上面没有浮层就直接 then */
export function popAbove(id: number, then: () => void) {
  const at = layers.findIndex((l) => l.id === id);
  if (at < 0 || at === layers.length - 1) {
    then();
    return;
  }
  popLayer(layers[at + 1].id, then);
}

/** 关掉最上面那层全屏浮层（走历史记录，和系统返回一样）；没有浮层返回 false */
export function closeTopLayer(): boolean {
  const top = layers[layers.length - 1];
  if (!top) return false;
  if (performance.now() - leavingAt < 400) return true;
  popLayer(top.id);
  return true;
}

/** 关掉最上面那个轻浮层；没有返回 false */
export function closeTopSoft(): boolean {
  const top = soft[soft.length - 1];
  if (!top) return false;
  top.close();
  // close 一般会让组件把自己注销；万一没注销（关不掉的状态），也别让返回键卡死在它上面
  const at = soft.indexOf(top);
  if (at >= 0) soft.splice(at, 1);
  return true;
}

/** 现在有没有轻浮层开着；只要有一个是对话框或菜单就算 modal */
export const softOpen = (): SoftKind | null => (soft.some((s) => s.kind === 'modal') ? 'modal' : soft.length ? 'drawer' : null);

/** 菜单 / 抽屉 / 对话框：开着时登记成轻浮层，系统返回和 Esc 先关它（Esc 见 shortcuts.ts，组件不用自己监听） */
export function useBackClose(open: boolean, close: () => void, kind: SoftKind = 'modal') {
  const ref = useRef(close);
  ref.current = close;
  useEffect(() => {
    if (!open) return;
    const entry = { close: () => ref.current(), kind };
    soft.push(entry);
    return () => {
      const at = soft.indexOf(entry);
      if (at >= 0) soft.splice(at, 1);
    };
  }, [open, kind]);
}

