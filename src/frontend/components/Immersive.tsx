import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { coverOf } from '../api/types';
import type { StageInput, ImmersiveStage } from '../immersive/stage';
import { libraryStore, toggleFavorite } from '../lib/account';
import { sized } from '../lib/artwork';
import { dropLayer, hasLayer, popLayer, pushLayer } from '../lib/backstack';
import { activeLineIndex, isUnsynced, type DisplayLine } from '../lib/lrc';
import { useFrame } from '../lib/motion';
import { DEFAULT_TINT, peekTint, tintOf } from '../lib/palette';
import { motionEnabled } from '../lib/settings';
import { useStore } from '../lib/store';
import { audioTime, currentTrack, jumpTo, next, playerStore, prev, toggle } from '../player/player';
import { uiStore } from '../player/ui';
import { HeartButton } from './HeartButton';
import { HeartNote } from './HeartNote';
import { Icon } from './Icon';
import { LyricText, paintLyricProgress } from './LyricText';
import { immersiveReady, toggleNowPlaying } from './PlayerBar';
import { ModeSwitch } from './ModeSwitch';
import { QualityMenu } from './QualityMenu';
import { SeekBar } from './SeekBar';

/** 没有动作多久后收起控件（毫秒） */
const IDLE_MS = 3200;
const NO_LINES: DisplayLine[] = [];

/**
 * 沉浸播放：一个可以转动的 3D 场景——点阵封面随歌律动，3D 歌词浮在它前面，
 * 远处是点阵地形和发光的地平线。控件在不动的时候淡出，一动就回来，功能一样不少。
 * 场景（three.js）按需加载，不进主包；设备没有 WebGL 时退回纯文字歌词。
 */
export function Immersive({ open, lines, hasLyric, preparing = false }: { open: boolean; lines: DisplayLine[]; hasLyric: boolean; preparing?: boolean }) {
  const track = useStore(playerStore, currentTrack);
  const playing = useStore(playerStore, (s) => s.playing);
  const liked = useStore(libraryStore, (s) => !!track && track.id in s.favorites);
  const unsynced = isUnsynced(lines);
  const active = useStore(playerStore, (s) => (open && !unsynced ? activeLineIndex(lines, s.position) : -1));

  const hostRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<ImmersiveStage | null>(null);
  const [gl, setGl] = useState<'loading' | 'on' | 'off'>('loading');
  const timeline = useRef({ lines, unsynced });
  timeline.current = { lines, unsynced };

  // ---------- 全屏：同一返回栈压一层 ----------
  const [fullscreen, setFullscreen] = useState(false);
  const layer = useRef<number | null>(null);
  const nativeFullscreen = useRef(false);
  const leaveFullscreen = useCallback(() => {
    layer.current = null;
    setFullscreen(false);
    if (nativeFullscreen.current && document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    nativeFullscreen.current = false;
  }, []);
  const exitFullscreen = useCallback(() => {
    if (layer.current != null && hasLayer(layer.current)) popLayer(layer.current);
  }, []);
  const enterFullscreen = useCallback(() => {
    if (layer.current != null) return;
    const id = pushLayer(leaveFullscreen);
    layer.current = id;
    setFullscreen(true);
    const root = document.documentElement;
    if (!root.requestFullscreen || document.fullscreenElement) return;
    void root.requestFullscreen({ navigationUI: 'hide' }).then(() => {
      if (layer.current === id) nativeFullscreen.current = true;
      else if (document.fullscreenElement === root) void document.exitFullscreen().catch(() => {});
    }).catch(() => {
      // WebView 可能不支持原生全屏，仍可通过返回栈退出页内全屏。
    });
  }, [leaveFullscreen]);
  const toggleFullscreen = useCallback(() => {
    if (layer.current == null) enterFullscreen();
    else exitFullscreen();
  }, [enterFullscreen, exitFullscreen]);

  // ---------- 控件自动隐藏 ----------
  const [idle, setIdle] = useState(false);
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const swallow = useRef(false);
  const wake = useCallback(() => {
    setIdle(false);
    if (idleTimer.current) clearTimeout(idleTimer.current);
    idleTimer.current = setTimeout(() => {
      // 焦点在控件上（键盘操作中）时不收
      if (sectionRef.current?.querySelector('.im-chrome :focus-visible')) return;
      setIdle(true);
    }, IDLE_MS);
  }, []);
  useEffect(() => {
    if (!open || !playing) {
      setIdle(false);
      if (idleTimer.current) clearTimeout(idleTimer.current);
      return;
    }
    wake();
    return () => {
      if (idleTimer.current) clearTimeout(idleTimer.current);
    };
  }, [open, playing, wake]);

  // ---------- 键盘 ----------
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      wake();
      if (event.key === 'Escape' && layer.current != null) {
        event.preventDefault();
        event.stopImmediatePropagation();
        exitFullscreen();
        return;
      }
      if (event.key.toLowerCase() !== 'f' || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.target instanceof Element && event.target.closest('input, textarea, [contenteditable="true"]')) return;
      event.preventDefault();
      toggleFullscreen();
    };
    const onFullscreenChange = () => {
      if (nativeFullscreen.current && !document.fullscreenElement) exitFullscreen();
    };
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      if (layer.current == null) return;
      dropLayer(layer.current);
      leaveFullscreen();
    };
  }, [open, exitFullscreen, toggleFullscreen, leaveFullscreen, wake]);

  // ---------- 场景 ----------
  const handlers = useRef({ toggleFullscreen, wake });
  handlers.current = { toggleFullscreen, wake };
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    let stage: ImmersiveStage | null = null;
    let ro: ResizeObserver | null = null;
    void import('../immersive/stage').then((mod) => {
      if (disposed) return;
      if (!mod.webglAvailable()) {
        setGl('off');
        immersiveReady();
        return;
      }
      const read = (): StageInput => {
        const s = playerStore.get();
        const timeMs = s.playing ? audioTime() : s.position;
        const plainLyrics = timeline.current.unsynced;
        const ls = plainLyrics ? NO_LINES : timeline.current.lines;
        const upNext = s.mode === 'one' ? [] : s.queue.slice(s.index + 1, s.index + 4).map((t, i) => ({
          index: s.index + 1 + i,
          id: t.id,
          name: t.name,
          artists: t.artists.map((a) => a.name).join(' / '),
          cover: sized(coverOf(t), 360),
        }));
        return { playing: s.playing, timeMs, lines: ls, active: activeLineIndex(ls, timeMs), plainLyrics, upNext };
      };
      try {
        stage = new mod.ImmersiveStage(host, {
          read,
          tap: () => null,
          onPlayIndex: (i) => jumpTo(i),
          onDoubleTap: () => handlers.current.toggleFullscreen(),
          onActivity: () => handlers.current.wake(),
          reducedMotion: !motionEnabled(),
        });
      } catch {
        setGl('off');
        immersiveReady();
        return;
      }
      stageRef.current = stage;
      // 先画一帧把着色器都编译掉，再告诉外面可以开始过渡了：编译那几百毫秒落在过渡之前，不卡在动画里
      stage.prewarm();
      setGl('on');
      immersiveReady();
      ro = new ResizeObserver(() => stage?.resize());
      ro.observe(host);
    }).catch(() => {
      setGl('off');
      immersiveReady();
    });
    return () => {
      disposed = true;
      ro?.disconnect();
      stage?.dispose();
      stageRef.current = null;
    };
  }, []);

  // 面板收起、页面切到后台时停表。每次从收着到打开，场景重演一段短的入场（沙聚拢、镜头推近），
  // 和面板升起同时发生，不是一张停住的旧画面滑上来
  const wasOpen = useRef(open);
  useLayoutEffect(() => {
    const opened = open && !wasOpen.current;
    wasOpen.current = open;
    if (opened) stageRef.current?.enter(0.3);
  }, [open]);
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const sync = () => {
      if (open && !document.hidden) stage.start();
      else stage.stop();
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, [open, gl]);

  // 小唱片的落点：开合面板时播放台上的小唱片飞到沙雕中间一块唱片大小的地方（收起时从这里飞回去），
  // 这块本身是空的，唱片一路放大一路淡掉，像是化进了正在聚拢的沙里。只在面板开着时挂名字，
  // 免得和播放台上的小唱片同名
  const discRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = discRef.current;
    if (!el) return;
    const place = () => {
      const r = open && !preparing ? stageRef.current?.coverRect() : null;
      if (!r) {
        el.style.viewTransitionName = '';
        return;
      }
      const d = Math.min(r.w, r.h) * 0.42;
      Object.assign(el.style, {
        left: `${r.x + r.w / 2 - d / 2}px`,
        top: `${r.y + r.h / 2 - d / 2}px`,
        width: `${d}px`,
        height: `${d}px`,
        viewTransitionName: 'np-disc',
      });
    };
    place();
    if (!open) return;
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open, gl, preparing]);

  // 换歌：封面换形、标题行重建
  const cover = track ? sized(coverOf(track), 512) : undefined;
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || !track) return;
    const artists = track.artists.map((a) => a.name).join(' / ');
    let cancelled = false;
    const push = (tint: { h: number; s: number }) => {
      if (!cancelled) stage.setTrack({ id: track.id, name: track.name, artists, cover, tint });
    };
    const known = peekTint(cover);
    if (known) push(known);
    else void tintOf(cover).then(push).catch(() => push(DEFAULT_TINT));
    return () => {
      cancelled = true;
    };
  }, [track, cover, gl]);

  if (!track) return null;
  const artists = track.artists.map((artist) => artist.name).join(' / ');
  const excerpt = gl === 'off' && !unsynced;
  // 前奏和纯音乐时场景里浮着 3D 的歌名，左上角的落款先让开，免得重复
  const titleInScene = gl === 'on' && !unsynced && (lines.length === 0 || active < 0);
  return (
    <section
      ref={sectionRef}
      className={`immersive ${fullscreen ? 'bare' : ''} ${idle ? 'idle' : ''} ${preparing ? 'preparing' : ''} gl-${gl}`}
      aria-hidden={preparing || undefined}
      aria-label="沉浸播放"
      onPointerMove={(e) => { if (e.pointerType === 'mouse') wake(); }}
      onPointerDownCapture={(e) => {
        // 控件淡出时，手指的第一下只负责把它们叫回来，不直接按到看不见的键上
        swallow.current = idle && e.pointerType !== 'mouse' && !!(e.target as Element).closest('.im-chrome');
        wake();
      }}
      onClickCapture={(e) => {
        if (!swallow.current) return;
        swallow.current = false;
        e.preventDefault();
        e.stopPropagation();
      }}
      onFocus={wake}
    >
      <div className="im-stage" ref={hostRef} />
      <div className="im-disc" ref={discRef} aria-hidden="true" />

      <section className={`im-lyrics${unsynced ? ' im-plain' : ''}`} aria-label="歌词" aria-live="off" tabIndex={unsynced ? 0 : undefined}>
        {lines.length === 0 ? (
          <p>{hasLyric ? '暂无歌词' : '正在找歌词…'}</p>
        ) : excerpt ? (
          <FallbackLyrics lines={lines} open={open} />
        ) : (
          lines.map((line, i) => {
            return (
              <p key={i} aria-current={i === active ? 'true' : undefined}>
                {line.text}
                {line.translation && <small>{line.translation}</small>}
              </p>
            );
          })
        )}
      </section>

      <div className="im-chrome">
        <header className="im-head">
          {fullscreen ? (
            <button className="im-btn" onClick={exitFullscreen}>
              <Icon name="close" /> 退出全屏
            </button>
          ) : (
            <>
              {/* 顶栏只放两样：「普通 / 沉浸」和「收起」，和普通唱机页同一个位置，两种样子换来换去，手的位置不变。
                  全屏靠双击场景或 F 键；音质挪到底部走带键左边（右边是收藏和队列），和播放有关的都在一处 */}
              <div className="im-tools">
                <ModeSwitch className="dark" cover={track ? sized(coverOf(track), 96) : undefined} />
                <button className="im-btn" onClick={() => toggleNowPlaying(false)}>收起 <Icon name="down" /></button>
              </div>
            </>
          )}
        </header>

        {!fullscreen && (
          <div className={`im-title ${titleInScene ? 'yield' : ''}`}>
            <span className="im-kicker">正在播放 · 沉浸</span>
            <h2>{track.name}</h2>
            <p className="im-artists">{artists}</p>
          </div>
        )}

        {!fullscreen && (
          <footer className="im-dock">
            <HeartNote id={track.id} />
            <SeekBar />
            <div className="im-transport">
              <div className="im-side">
                <QualityMenu className="im-quality" />
              </div>
              <button className="im-key" onClick={prev} aria-label="上一首"><Icon name="prev" /></button>
              <button className="im-key play" onClick={toggle} aria-label={playing ? '暂停' : '播放'}><Icon name={playing ? 'pause' : 'play'} size={22} /></button>
              <button className="im-key" onClick={() => next()} aria-label="下一首"><Icon name="next" /></button>
              <div className="im-side end">
                <HeartButton liked={liked} onToggle={() => toggleFavorite(track)} />
                <button className="im-key" onClick={() => uiStore.set({ queue: true, listen: false })} aria-label="播放队列"><Icon name="queue" /></button>
              </div>
            </div>
          </footer>
        )}
        <p className="im-hint" aria-hidden="true">拖动转视角 · 滚轮缩放 · 点封面荡开涟漪 · 双击全屏</p>
      </div>
    </section>
  );
}

/** 无 WebGL 的可见歌词也读取解码器时间。只有换行才需要重新渲染。 */
function FallbackLyrics({ lines, open }: { lines: DisplayLine[]; open: boolean }) {
  const pausedAt = useStore(playerStore, s => s.playing ? null : s.position);
  const [index, setIndex] = useState(-1);
  const row = useRef<HTMLParagraphElement>(null);
  const sync = useCallback(() => {
    if (!open) return;
    const timeMs = pausedAt ?? audioTime();
    const next = activeLineIndex(lines, timeMs);
    if (next !== index) setIndex(next);
    else paintLyricProgress(row.current, lines, index, timeMs);
  }, [open, pausedAt, lines, index]);
  useFrame(sync, open && pausedAt === null);
  useLayoutEffect(sync, [sync]);
  const first = Math.max(index, 0);
  return lines.slice(first, first + 2).map((line, offset) => {
    const current = first + offset === index;
    return (
      <p key={first + offset} ref={current ? row : undefined} aria-current={current || undefined}>
        <LyricText line={line} />
      </p>
    );
  });
}
