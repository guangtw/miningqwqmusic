import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { coverOf } from './api';
import { NowPlaying } from './components/NowPlaying';
import { PlayerBar, toggleNowPlaying } from './components/PlayerBar';
import { QueueDrawer } from './components/QueueDrawer';
import { HeartBurst } from './components/HeartBurst';
import { Sidebar } from './components/Sidebar';
import { Toast } from './components/Toast';
import { RECORD_LAND_MS } from './components/Turntable';
import { applyGlobalTint, DEFAULT_TINT, tintOf, type Tint } from './lib/palette';
import { href, navigate, useRoute } from './lib/router';
import { getSettings, motionEnabled, subscribeSettings } from './lib/settings';
import { useStore } from './lib/store';
import { currentTrack, next, playerStore, prev, seek, toggle } from './player/player';
import { uiStore } from './player/ui';
import { TabBar } from './components/TabBar';
import { useSwipeNav } from './lib/swipeNav';
import { installEdgeBack } from './lib/systemBack';

const localOnly = process.env.NEXT_PUBLIC_HARMONY_DEVICE_LIBRARY === '1';

function useShortcuts() {
  // 系统返回（安卓返回键调 window.__qwqBack）+ iPhone 主屏幕 App 的左边缘返回手势
  useEffect(() => installEdgeBack(), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (el.closest('input, textarea, select, [contenteditable], [role="slider"]') || e.metaKey || e.ctrlKey || e.altKey) return;
      const { position } = playerStore.get();
      if (e.key === ' ' && !el.closest('button, a')) {
        e.preventDefault();
        toggle();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (e.shiftKey) next();
        else seek(position + 5000);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (e.shiftKey) prev();
        else seek(position - 5000);
      } else if (e.key === 'l' || e.key === 'L') {
        toggleNowPlaying();
      } else if (!localOnly && e.key === '/') {
        e.preventDefault();
        navigate(href.search());
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

/** 单独一个组件订阅正在放的封面：换歌时只有它重渲染，不会把整个应用（含几百行的歌单）从根上重渲染一遍 */
function GlobalTint() {
  const cover = useStore(playerStore, (s) => {
    const t = currentTrack(s);
    return t ? coverOf(t) : undefined;
  });

  // 全站强调色跟着正在播放的封面走。不在根元素上做颜色过渡：根上的继承属性一动，
  // 整页每一帧都要重算样式、重画所有用到强调色的地方，换歌时连台式机都掉帧；
  // 色相按数字插值还会从橙一路经过黄、绿才到蓝。改成一下子换掉：
  // 唱机开着时等新唱片落稳那一刻再换（和唱盘的光圈、指示灯同一拍），收着时立刻换
  useEffect(() => {
    let alive = true;
    let timer = 0;
    const landAt = performance.now() + (uiStore.get().nowPlaying && motionEnabled() ? RECORD_LAND_MS : 0);
    const apply = (t: Tint) => {
      if (!alive) return;
      timer = window.setTimeout(() => applyGlobalTint(t), Math.max(0, landAt - performance.now()));
    };
    if (!cover) apply(DEFAULT_TINT);
    else void tintOf(cover).then(apply);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [cover]);
  return null;
}

export function RecordStoreShell({ children, overlays }: { children: React.ReactNode; overlays?: React.ReactNode }) {
  const route = useRoute();
  const settings = useSyncExternalStore(subscribeSettings, getSettings);
  const mainRef = useRef<HTMLElement>(null);

  useShortcuts();
  useSwipeNav(mainRef, route.path, !localOnly);

  useEffect(() => {
    const root = document.documentElement;
    if (settings.theme === 'auto') root.removeAttribute('data-theme');
    else root.dataset.theme = settings.theme;
    root.dataset.motion = settings.motion;
  }, [settings.theme, settings.motion]);

  // 切页时回到顶部（返回时回到离开时的位置），收起浮层。
  // 用 layout effect：要在视图过渡拍新快照之前滚好
  useLayoutEffect(() => {
    mainRef.current?.scrollTo(0, route.scrollY);
    uiStore.set({ nowPlaying: false, queue: false, listen: false, menu: null });
  }, [route.path]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="app">
      <GlobalTint />
      <Sidebar />
      <main className="main" ref={mainRef}>
        {children}
      </main>
      {!localOnly && <TabBar />}
      {localOnly ? <PlayerBar /> : (
        <div className="player-slot">
          <PlayerBar />
          {/* 手机上迷你播放台的玻璃（refresh.css）：放在播放台外面，Chromium 才给它模糊下面的页面 */}
          <span className="player-skin" aria-hidden="true">
            <i className="dock-skin-fill" />
          </span>
        </div>
      )}
      <NowPlaying />
      <QueueDrawer />
      {overlays}
      <HeartBurst />
      <Toast />
    </div>
  );
}
