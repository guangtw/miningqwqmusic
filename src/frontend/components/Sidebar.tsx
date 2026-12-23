import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import { nav, site } from '../config/site';
import { authStore, displayName } from '../lib/account';
import { socialStore } from '../lib/friends';
import { messagesStore, unreadTotal } from '../lib/messages';
import { shortDate } from '../lib/format';
import { href, useRoute } from '../lib/router';
import { getSettings, motionEnabled, subscribeSettings, updateSettings } from '../lib/settings';
import { useStore } from '../lib/store';
import { uiStore } from '../player/ui';
import { Avatar } from './Avatar';
import { Icon, type IconName } from './Icon';

/** 和手机底栏用同一套图标 */
const NAV_ICON: Record<string, IconName> = { '': 'disc', search: 'search', charts: 'chart', radio: 'radio', library: 'shelf', settings: 'tune' };

const HINT_KEY = 'qwq-login-hint-shown';

/** 手机上没登录时，右上角的空头像旁边冒一次提示（每次打开网站最多一次，几秒后自己收起） */
function useLoginHint(show: boolean) {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!show || !window.matchMedia('(max-width: 860px)').matches) return;
    try {
      if (sessionStorage.getItem(HINT_KEY)) return;
      sessionStorage.setItem(HINT_KEY, '1');
    } catch {
      // 隐私模式读不了也照样提示一次
    }
    const a = setTimeout(() => setOn(true), 1200);
    const b = setTimeout(() => setOn(false), 7200);
    return () => {
      clearTimeout(a);
      clearTimeout(b);
    };
  }, [show]);
  return [on, () => setOn(false)] as const;
}

/**
 * 收起 / 展开侧栏。版面一步到位，内容再从原来的位置滑过去，途中不反复重排。
 * 播放台会跟着变宽变窄，只平移的话右边会先冲出去再回来，所以左边和宽度一起走，里面的按键始终在它的正中
 */
function toggleSide() {
  const main = document.querySelector<HTMLElement>('.main');
  const bar = document.querySelector<HTMLElement>('.player');
  const mainLeft = main?.getBoundingClientRect().left ?? 0;
  const from = bar?.getBoundingClientRect();
  flushSync(() => updateSettings({ side: getSettings().side === 'folded' ? 'open' : 'folded' }));
  if (!motionEnabled()) return;
  const timing: KeyframeAnimationOptions = { duration: 560, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' };
  const dx = main ? mainLeft - main.getBoundingClientRect().left : 0;
  if (dx) main?.animate([{ transform: `translateX(${dx}px)` }, { transform: 'none' }], timing);
  const to = bar?.getBoundingClientRect();
  if (!bar || !from || !to || (from.left === to.left && from.width === to.width)) return;
  const at = (r: DOMRect): Keyframe => ({ left: `${r.left}px`, width: `${r.width}px`, right: 'auto', maxWidth: 'none', marginLeft: '0px', marginRight: '0px' });
  // 连着点两下时从眼前的位置接着走，不和上一段叠在一起
  bar.getAnimations().forEach((a) => a.id === 'side' && a.cancel());
  bar.animate([at(from), at(to)], { ...timing, id: 'side' });
}

const SECTION_ALIAS: Record<string, string> = { mine: 'library', friends: 'inbox', chat: 'inbox', help: 'settings', download: 'settings' };

export function Sidebar() {
  const localOnly = process.env.NEXT_PUBLIC_HARMONY_DEVICE_LIBRARY === '1';
  const route = useRoute();
  const status = useStore(authStore, (s) => s.status);
  const user = useStore(authStore, (s) => s.user);
  // 有人加你好友、邀请你一起听：头像上亮个小点。私信有自己的按钮和数字
  const waiting = useStore(socialStore, (s) => s.requests.incoming.length + s.invites.length);
  const unread = useStore(messagesStore, unreadTotal);
  const member = useStore(authStore, (s) => !!s.playbackAuthorization?.enabled);
  const [hint, hideHint] = useLoginHint(!localOnly && status === 'guest');
  // 自建歌单归在唱片架下
  const section = localOnly && route.parts[0] !== 'settings' ? 'library' : SECTION_ALIAS[route.parts[0] ?? ''] ?? route.parts[0] ?? '';
  const folded = useSyncExternalStore(subscribeSettings, () => getSettings().side === 'folded');
  const navRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLSpanElement>(null);

  // 选中指示条滑到当前项（FLIP：直接改 transform，CSS 负责过渡）
  useLayoutEffect(() => {
    const box = navRef.current;
    const pill = pillRef.current;
    if (!box || !pill) return;
    const place = () => {
      const el = box.querySelector<HTMLElement>('a.on');
      // 当前页不在导航里，或者这一项在手机上收起来了（搜索）
      if (!el || !el.offsetWidth) {
        pill.style.opacity = '0';
        return;
      }
      const vertical = getComputedStyle(box).flexDirection === 'column';
      pill.style.opacity = '1';
      pill.style.width = `${el.offsetWidth}px`;
      pill.style.height = `${el.offsetHeight}px`;
      pill.style.transform = vertical ? `translateY(${el.offsetTop}px)` : `translateX(${el.offsetLeft}px)`;
    };
    place();
    // 手机顶栏里导航项会跟着右边的私信、头像出现与否变宽变窄，指示条要跟上
    const ro = new ResizeObserver(place);
    ro.observe(box);
    return () => ro.disconnect();
  }, [section]);

  return (
    <nav className="side" aria-label="主导航">
      <a href={href.home()} className="brand" aria-label={site.name}>
        <span className="brand-mark" aria-hidden="true" />
        <span className="brand-name" aria-hidden="true">
          <span className="brand-big">{site.brand.big}</span>
          <span className="brand-small">{site.brand.small}</span>
        </span>
      </a>
      <button className="side-fold" onClick={toggleSide} aria-expanded={!folded} aria-label={folded ? '展开侧栏' : '收起侧栏'} title={folded ? '展开侧栏' : '收起侧栏'}>
        <Icon name="side" />
      </button>
      <div className="brand-sub mono">{shortDate()}</div>

      <div className="nav" ref={navRef}>
        <span className="nav-pill" ref={pillRef} aria-hidden="true" />
        {(localOnly ? nav.filter(n => n.key === 'library' || n.key === 'settings') : nav).map((n) => (
          <a key={n.key} href={n.to} data-key={n.key || 'home'} className={section === n.key ? 'on' : ''} aria-current={section === n.key ? 'page' : undefined} title={folded ? n.label : undefined}>
            <Icon name={NAV_ICON[n.key] ?? 'disc'} />
            <span className="nav-label">{n.label}</span>
          </a>
        ))}
      </div>

      {!localOnly && <div className="side-foot">
        {status === 'authenticated' && user && (
          <a
            href={href.friends()}
            className={`inbox ${section === 'inbox' ? 'on' : ''}`}
            aria-current={section === 'inbox' ? 'page' : undefined}
            aria-label={unread > 0 ? `私信，${unread} 条未读` : '私信'}
          >
            <Icon name="chat" />
            <span className="inbox-label">私信</span>
            {unread > 0 && (
              <span className="inbox-count mono" key={unread}>
                {unread > 99 ? '99+' : unread}
              </span>
            )}
          </a>
        )}
        {status === 'authenticated' && user ? (
          <a
            href={href.account()}
            className={`who ${section === 'account' || section === 'admin' ? 'on' : ''}`}
            aria-current={section === 'account' ? 'page' : undefined}
            title="个人中心"
          >
            <span className="who-avatar">
              <Avatar user={user} size={38} />
              {waiting > 0 && <span className="who-dot" aria-label={`${waiting} 条好友动态`} />}
            </span>
            <span className="who-text">
              <span className="who-name">{displayName(user)}</span>
              <span className="who-sub">{waiting > 0 ? `${waiting} 条好友动态` : member ? '会员 · 个人中心' : '个人中心'}</span>
            </span>
          </a>
        ) : status === 'guest' || status === 'unavailable' ? (
          // 宽屏直接弹登录；手机上去个人中心那一页（登录入口和设置都在那儿）
          <a
            href={href.account()}
            className={`who is-guest ${section === 'account' ? 'on' : ''}`}
            title="登录"
            onClick={(e) => {
              hideHint();
              if (status === 'guest' && !window.matchMedia('(max-width: 860px)').matches) {
                e.preventDefault();
                uiStore.set({ login: true });
              }
            }}
          >
            <span className="who-guest" aria-hidden="true">
              <Icon name="user" />
            </span>
            <span className="who-text">
              <span className="who-name">{status === 'guest' ? '登录 / 注册' : '账户服务未开启'}</span>
              <span className="who-sub">收藏和歌单跨设备同步</span>
            </span>
          </a>
        ) : null}
        {hint && (
          <button className="login-hint" onClick={() => (hideHint(), uiStore.set({ login: true }))}>
            还没登录，点这里登录后收藏和歌单会同步
          </button>
        )}
      </div>}
    </nav>
  );
}
