import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { coverOf } from './api';
import { NowPlaying } from './components/NowPlaying';
import { PlayerBar } from './components/PlayerBar';
import { QueueDrawer } from './components/QueueDrawer';
import { HeartBurst } from './components/HeartBurst';
import { Sidebar } from './components/Sidebar';
import { Toast } from './components/Toast';
import { RECORD_LAND_MS } from './components/Turntable';
import { applyGlobalTint, DEFAULT_TINT, tintOf, type Tint } from './lib/palette';
import { useRoute } from './lib/router';
import { getSettings, motionEnabled, subscribeSettings } from './lib/settings';
import { useStore } from './lib/store';
import { currentTrack, playerStore } from './player/player';
import { uiStore } from './player/ui';
import { TabBar } from './components/TabBar';
import { useSwipeNav } from './lib/swipeNav';
import { installShortcuts } from './lib/shortcuts';
import { installEdgeBack } from './lib/systemBack';
import { installDesktopLyrics } from './lib/desktopLyrics';
import { RoomLight } from './components/Backdrop';
import { setNowPlayingOpen, watchThemeColor } from './lib/themeColor';
import { useMedia } from './lib/motion';

const localOnly = process.env.NEXT_PUBLIC_HARMONY_DEVICE_LIBRARY === '1';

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

  // 手机上没有单独的顶栏：站标、私信、头像放在页面最上面，跟着一起滚走。鸿蒙离线版没有底栏，导航在这一条里，照旧固定
  const flowing = useMedia('(max-width: 860px)') && !localOnly;

  // 系统返回（安卓返回键调 window.__qwqBack）+ iPhone 主屏幕 App 的左边缘返回手势
  useEffect(() => installEdgeBack(), []);
  useEffect(installDesktopLyrics, []);
  useEffect(() => installShortcuts(), []);
  useEffect(() => watchThemeColor(), []);
  const playing = useStore(uiStore, (s) => s.nowPlaying);
  useEffect(() => setNowPlayingOpen(playing), [playing]);
  // 离开页首后，状态栏底下才浮出一层渐隐（refresh.css）
  useEffect(() => {
    const main = mainRef.current;
    if (!main) return;
    const mark = () => main.parentElement?.toggleAttribute('data-scrolled', main.scrollTop > 8);
    main.addEventListener('scroll', mark, { passive: true });
    return () => main.removeEventListener('scroll', mark);
  }, []);
  useSwipeNav(mainRef, route.path, !localOnly);

  useEffect(() => {
    const root = document.documentElement;
    if (settings.theme === 'auto') root.removeAttribute('data-theme');
    else root.dataset.theme = settings.theme;
    root.dataset.motion = settings.motion;
  }, [settings.theme, settings.motion]);
  // 放在 layout effect 里：收着侧栏的人刷新页面，第一眼就是收着的
  useLayoutEffect(() => {
    document.documentElement.toggleAttribute('data-side-folded', settings.side === 'folded');
  }, [settings.side]);

  // 滚动条占了多宽（各系统不一样，有的不占）：播放台要和正文的右边对齐。
  // 短页面没有滚动条，切到长页面才冒出来，窗口没变也要重新量
  useLayoutEffect(() => {
    const el = mainRef.current;
    if (!el) return;
    const measure = () => {
      document.documentElement.style.setProperty('--sbar', `${el.offsetWidth - el.clientWidth}px`);
    };
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    return () => seen.disconnect();
  }, []);

  // 切页时回到顶部（返回时回到离开时的位置），收起浮层。
  // 用 layout effect：要在视图过渡拍新快照之前滚好
  useLayoutEffect(() => {
    mainRef.current?.scrollTo(0, route.scrollY);
    uiStore.set({ nowPlaying: false, queue: false, listen: false, menu: null, login: false, playlist: null, importing: false, share: null });
  }, [route.path]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="app">
      <GlobalTint />
      <RoomLight />
      {!flowing && <Sidebar />}
      <main className="main" ref={mainRef}>
        {/* 聊天时顶上只留对方，站标和头像让出来 */}
        {flowing && !(route.parts[0] === 'chat' && route.parts.length === 2) && <Sidebar />}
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
