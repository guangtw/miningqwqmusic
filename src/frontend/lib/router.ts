import { useSyncExternalStore } from 'react';
import { browserAnimatedNav } from './backstack';
import { transition } from './motion';

// hash 路由：#/playlist/123?x=1。部署成静态文件时不需要服务端配置。

export interface Route {
  path: string;
  parts: string[];
  query: URLSearchParams;
  /** 进入这一页时主区域应该滚到哪：新页面是 0，返回时是离开时的位置 */
  scrollY: number;
}

function parse(scrollY = 0): Route {
  const raw = location.hash.replace(/^#/, '') || '/';
  const [p, qs = ''] = raw.split('?');
  return { path: p, parts: p.split('/').filter(Boolean).map((part) => {
    try { return decodeURIComponent(part); } catch { return part; }
  }), query: new URLSearchParams(qs), scrollY };
}

let route = parse();
const listeners = new Set<() => void>();

// 自己记一份浏览栈，离开一页时存下滚动位置；回到上一条记录就算「返回」，恢复当时的位置，
// 这样封面才能飞回它原来所在的那张卡片
const stack: { hash: string; y: number }[] = [{ hash: location.hash, y: 0 }];
/** 下一次 hashchange 是 location.replace 引起的：浏览栈顶换掉，不往上压 */
let replacing = false;

function track(): number {
  const top = stack[stack.length - 1];
  top.y = document.querySelector<HTMLElement>('.main')?.scrollTop ?? 0;
  if (replacing) {
    replacing = false;
    stack[stack.length - 1] = { hash: location.hash, y: 0 };
    return 0;
  }
  if (stack.length > 1 && stack[stack.length - 2].hash === location.hash) {
    stack.pop();
    return stack[stack.length - 1].y;
  }
  stack.push({ hash: location.hash, y: 0 });
  return 0;
}

window.addEventListener('hashchange', () => {
  const next = parse(track());
  // 只改了查询参数（例如搜索翻页）不做整页过渡；系统侧滑返回自己演过一遍了，也不再演
  const samePage = next.path === route.path || browserAnimatedNav();
  const apply = () => {
    route = next;
    listeners.forEach((fn) => fn());
  };
  if (samePage) apply();
  else transition(apply, 'page');
});

export function useRoute(): Route {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => route,
  );
}

export function navigate(to: string) {
  location.hash = to;
}

const norm = (h: string) => (h.replace(/^#/, '') || '/').replace(/^([^/])/, '/$1');
const pathOf = (h: string) => norm(h).split('?')[0];

/** 换掉当前这条记录，不新增一条（返回时不会退回到被换掉的那一页） */
export function replaceRoute(to: string) {
  if (norm(to) === norm(location.hash)) return;
  replacing = true;
  location.replace(`#${norm(to)}`);
}

/** 一级页面（底栏那几个）。在它们之间切换不该一条条压进历史：返回键按一次回首页，再按一次退到后台 */
export const TAB_ROOTS = ['/', '/charts', '/radio', '/library', '/search'];
export const isTabRoot = (path: string) => TAB_ROOTS.includes(path);
/** 现在这一页（按地址栏算：route 要等切页过渡开始才更新，连按返回时会落后一拍） */
const here = () => pathOf(location.hash);

/** 浏览栈里上一条是不是首页（是的话「回首页」直接退一步，栈保持干净） */
const prevIsHome = () => stack.length > 1 && pathOf(stack[stack.length - 2].hash) === '/';

/** 底栏 / 左右滑切一级页面：一级页面之间互相替换，回首页时能退就退 */
export function navigateTab(to: string) {
  const target = pathOf(to);
  if (norm(to) === norm(location.hash)) return;
  if (target === '/' && isTabRoot(here()) && prevIsHome()) history.back();
  else if (isTabRoot(here()) && here() !== '/') replaceRoute(to);
  else navigate(to);
}

/**
 * 系统返回落到页面这一级时怎么走（浮层都关完了）：
 * - 首页：交给外壳（安卓退到后台，音乐接着放）；
 * - 其他一级页面：回首页；
 * - 详情页：退回上一页；这一页是直接打开的（没有上一页）就回首页。
 * 返回 false 表示已经在首页
 */
export function backPage(): boolean {
  if (here() === '/') return false;
  if (isTabRoot(here())) {
    if (prevIsHome()) history.back();
    else replaceRoute('/');
    return true;
  }
  if (stack.length > 1) history.back();
  else replaceRoute('/');
  return true;
}

export const href = {
  home: () => '#/',
  playlist: (id: string) => `#/playlist/${encodeURIComponent(id)}`,
  toplist: (id: string) => `#/toplist/${encodeURIComponent(id)}`,
  album: (id: string) => `#/album/${encodeURIComponent(id)}`,
  artist: (id: string) => `#/artist/${encodeURIComponent(id)}`,
  search: (q?: string, type?: string) =>
    `#/search${q ? `?q=${encodeURIComponent(q)}${type ? `&type=${type}` : ''}` : ''}`,
  mine: (id: string) => `#/mine/${encodeURIComponent(id)}`,
  charts: () => '#/charts',
  radio: () => '#/radio',
  library: () => '#/library',
  settings: () => '#/settings',
  /** 问与答；topic 对应页面里的一节，进来时滚到那里 */
  help: (topic?: string) => `#/help${topic ? `?q=${encodeURIComponent(topic)}` : ''}`,
  /** 客户端下载；topic 同问与答，进来时滚到某一问 */
  download: (topic?: string) => `#/download${topic ? `?q=${encodeURIComponent(topic)}` : ''}`,
  admin: () => '#/admin',
  account: () => '#/account',
  accountSettings: () => '#/account?tab=settings',
  friends: () => '#/friends',
  chat: (userId: string) => `#/chat/${encodeURIComponent(userId)}`,
  /** 私信里别人分享的自建歌单（快照只属于这条消息） */
  shared: (userId: string, messageId: string) => `#/chat/${encodeURIComponent(userId)}/shared/${encodeURIComponent(messageId)}`,
};
