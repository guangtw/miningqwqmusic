import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { coverOf } from '../api';
import { libraryStore, toggleFavorite } from '../lib/account';
import { dropLayer, hasLayer, popLayer, pushLayer } from '../lib/backstack';
import { useBakedArt } from '../lib/bakedArt';
import { BeatFollower, beatMapOf, energyAt, type BeatMap } from '../lib/beats';
import { activeLineIndex, displayLines, isUnsynced, lineProgress, splitCredits, type DisplayLine } from '../lib/lrc';
import { useMedia } from '../lib/motion';
import { tintVars, useTint } from '../lib/palette';
import { motionEnabled, updateSettings } from '../lib/settings';
import { RecordStage } from '../lib/stage';
import { useStore } from '../lib/store';
import { audioSource, audioTime, currentTrack, next, playerStore, prev, toggle } from '../player/player';
import { uiStore } from '../player/ui';
import { sized } from './Cover';
import { HeartButton } from './HeartButton';
import { Icon } from './Icon';
import { toggleNowPlaying } from './PlayerBar';
import { SeekBar } from './SeekBar';

/** 歌词提前一点点亮，和普通页一致 */
const LEAD_MS = 220;
/** 控件闲置多久后隐去 */
const IDLE_MS = 2800;
/** 全屏时鼠标不动多久后藏起光标 */
const CURSOR_IDLE_MS = 1600;
/** 两下点击算双击的间隔（触屏） */
const DOUBLE_TAP_MS = 320;

/** 宽屏（唱片在左、歌词在右）；和 stage.ts 的 split 布局对应 */
const SPLIT_QUERY = '(min-width: 861px) and (min-aspect-ratio: 23/20)';

/** 歌词切成「字」：汉字（和假名、谚文）一个一块；拉丁字母按词成块、词里再按字母切，换行只在词与词之间 */
const TOKEN = /[⺀-鿿가-힯豈-﫿＀-￯]|[^\s⺀-鿿가-힯豈-﫿＀-￯]+|\s+/g;
function tokens(text: string) {
  const out: { word: string[] | null; space?: string }[] = [];
  for (const m of text.match(TOKEN) ?? []) {
    if (/^\s+$/.test(m)) out.push({ word: null, space: m });
    else out.push({ word: Array.from(m) });
  }
  return out;
}

function Chars({ text }: { text: string }) {
  let n = 0;
  return (
    <>
      {tokens(text).map((tk, i) =>
        tk.word ? (
          <span className="w" key={i}>
            {tk.word.map((ch, j) => (
              <span className="c" key={j} style={{ '--i': n++ } as React.CSSProperties}>
                {ch}
              </span>
            ))}
          </span>
        ) : (
          <span key={i}>{tk.space}</span>
        ),
      )}
    </>
  );
}

/** iOS 要用户点一下才能问陀螺仪权限：第一次在舞台上抬手时问一次（Android 不用问） */
let motionAsked = false;
function askMotion() {
  if (motionAsked || !motionEnabled()) return;
  motionAsked = true;
  const D = (window as unknown as { DeviceOrientationEvent?: { requestPermission?: () => Promise<string> } }).DeviceOrientationEvent;
  D?.requestPermission?.().catch(() => {});
}

interface Item {
  key: string;
  /** 相对当前句的位置：0 当前句，负数唱过的，正数没唱的 */
  o: number;
  line: DisplayLine | null;
  text: string;
  sub?: string;
}

/**
 * 沉浸舞台：正在播放页的默认样子。
 * 画面全在 lib/stage.ts 的一张 WebGL 画布里；这里管歌词、控件、节拍和指针。
 * 歌词进度、节拍、画面、歌词的浮动都挂在同一条 rAF 上，React 只在换句时渲染。
 */
export function Immersive({ open }: { open: boolean }) {
  const track = useStore(playerStore, (s) => currentTrack(s));
  const index = useStore(playerStore, (s) => s.index);
  const total = useStore(playerStore, (s) => s.queue.length);
  const playing = useStore(playerStore, (s) => s.playing);
  const loading = useStore(playerStore, (s) => s.loading);
  const lyric = useStore(playerStore, (s) => s.lyric);
  const liked = useStore(libraryStore, (s) => (track ? track.id in s.favorites : false));
  const narrow = useMedia('(max-width: 860px)');
  const split = useMedia(SPLIT_QUERY);
  const tint = useTint(track ? coverOf(track) : undefined);
  const still = !motionEnabled();

  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<RecordStage | null>(null);
  const [glFailed, setGlFailed] = useState(false);
  const floatRef = useRef<HTMLDivElement>(null);
  const linesRef = useRef<HTMLDivElement>(null);

  const { lines } = useMemo(() => splitCredits(displayLines(lyric)), [lyric]);
  const unsynced = isUnsynced(lines);
  const [active, setActive] = useState(-1);
  const [bare, setBare] = useState(false);

  // ---- 舞台 ----
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const stage = RecordStage.create(canvas, { phone: narrow, still });
    if (!stage) {
      setGlFailed(true);
      return;
    }
    stage.onLost = () => setGlFailed(true);
    stageRef.current = stage;
    if (process.env.NODE_ENV !== 'production') (window as unknown as { __stage?: RecordStage }).__stage = stage;
    const ro = new ResizeObserver(() => stage.resize());
    ro.observe(canvas);
    return () => {
      ro.disconnect();
      stage.destroy();
      stageRef.current = null;
    };
  }, [narrow]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    stageRef.current?.setLayout(split ? 'split' : 'stack', bare);
  }, [split, bare, glFailed, narrow]);

  useEffect(() => {
    if (open) stageRef.current?.intro();
  }, [open]);

  // ---- 手机陀螺仪：转动手机就是换个角度看唱片。只改视差的目标值（和鼠标同一套平滑），不多画任何东西 ----
  useEffect(() => {
    if (!open || still || typeof window === 'undefined' || !('DeviceOrientationEvent' in window) || !matchMedia('(hover: none)').matches) return;
    let base: { b: number; g: number } | null = null;
    const clamp = (v: number) => Math.max(-1, Math.min(1, v));
    const onTilt = (e: DeviceOrientationEvent) => {
      if (e.beta == null || e.gamma == null) return;
      const b = e.beta, g = e.gamma;
      if (!base) base = { b, g };
      // 基准慢慢跟着手的姿势走（约 3 秒）：换个姿势拿手机，唱片不会一直歪着
      base.b += (b - base.b) * 0.006;
      base.g += (g - base.g) * 0.006;
      const db = (b - base.b) / 16, dg = (g - base.g) / 16;
      // 横屏时两个轴对调
      const ang = (screen.orientation?.angle ?? 0) % 360;
      const [x, y] = ang === 90 ? [db, -dg] : ang === 270 ? [-db, dg] : ang === 180 ? [-dg, -db] : [dg, db];
      stageRef.current?.gyro(clamp(x), clamp(y));
    };
    window.addEventListener('deviceorientation', onTilt);
    return () => window.removeEventListener('deviceorientation', onTilt);
  }, [open, still]);

  // ---- 换歌：唱片从哪边换上来，歌名、歌词跟着同一个方向走 ----
  const coverUrl = track ? sized(coverOf(track), 300) : undefined;
  const shown = useRef<{ id: string; index: number } | null>(null);
  const [dir, setDir] = useState<1 | -1>(1);
  useEffect(() => {
    const before = shown.current;
    let d: -1 | 0 | 1 = 0;
    if (before && track && before.id !== track.id && open) d = index >= before.index ? 1 : -1;
    shown.current = track ? { id: track.id, index } : null;
    if (d) setDir(d);
    // 还是这一张唱片：光点原地变成新封面
    stageRef.current?.setCover(coverUrl, d !== 0);
  }, [coverUrl, track?.id, glFailed, narrow]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- 节拍表：放到这首、地址就绪后取（后端优先，退回前端自己算）；都取不到就用歌词换句当鼓点 ----
  const beats = useRef<{ id: string; map: BeatMap | null }>({ id: '', map: null });
  const follower = useRef(new BeatFollower());
  useEffect(() => {
    if (!open || !track || loading) return;
    if (beats.current.id === track.id) return;
    const ctl = new AbortController();
    const id = track.id;
    beats.current = { id, map: null };
    follower.current.setMap(null);
    beatMapOf(id, audioSource(), ctl.signal).then((map) => {
      if (beats.current.id !== id) return;
      beats.current = { id, map };
      follower.current.setMap(map);
      document.documentElement.dataset.beat = map ? 'kick' : 'lyric';
    });
    return () => ctl.abort();
  }, [open, track?.id, loading]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    // 被取消的话下次进来重新取
    if (!open) beats.current = { id: '', map: null };
  }, [open]);

  // ---- 一条 rAF：节拍包络 → 舞台；当前句 → 逐字点亮；歌词层跟着唱片一起浮动 ----
  const live = useRef({ lines, unsynced, active: -1, playing, chars: [] as HTMLElement[], lit: [] as number[] });
  live.current.lines = lines;
  live.current.unsynced = unsynced;
  live.current.playing = playing;
  useEffect(() => {
    if (!open) return;
    let id = 0;
    let lastT = -1;
    const loop = (now: number) => {
      id = requestAnimationFrame(loop);
      if (document.hidden) return;
      const L = live.current;
      // 换歌加载中 <audio> 还停在上一首的时间上，按新歌的 0 算
      const ps = playerStore.get();
      const t = L.playing && !ps.loading ? audioTime() : ps.position;
      const map = beats.current.map;
      const jumped = lastT < 0 || t < lastT - 60 || t > lastT + 1200;
      lastT = t;
      const f = follower.current;

      if (!L.unsynced && L.lines.length) {
        const i = activeLineIndex(L.lines, t + LEAD_MS);
        if (i !== L.active) {
          L.active = i;
          setActive(i);
          // 没有节拍表时，换句就是这首歌的「鼓点」
          if (!map && L.playing && !jumped && i >= 0) f.push(t, 0.8, true);
        }
        const p = lineProgress(L.lines, i, t + LEAD_MS);
        const cur = linesRef.current?.querySelector<HTMLElement>('.im-l.cur');
        cur?.style.setProperty('--p', `${(p * 100).toFixed(1)}%`);
        // 逐字点亮：只改变了的那几个字
        const chars = L.chars;
        if (chars.length) {
          const front = p * chars.length;
          for (let k = 0; k < chars.length; k++) {
            const v = Math.min(1, Math.max(0, front - k));
            if (Math.abs(v - (L.lit[k] ?? -1)) > 0.004) {
              L.lit[k] = v;
              chars[k].style.setProperty('--l', v.toFixed(3));
            }
          }
        }
      }

      const b = f.update(t, L.playing);
      const stage = stageRef.current;
      // 节拍只碰三处：起伏的呼吸、标签亮度、强拍时镜头轻推（都在舞台里，都有上限）
      stage?.frame({ kick: b.kick, accent: b.accent, energy: energyAt(map, t) ?? 0.6, playing: L.playing });

      // 歌词层：和唱片在同一个镜头里。整组按镜头的方位角、仰角转（每句前后错开的深度就出了视差），
      // 整组慢慢地上下浮、前后漂，强拍时跟镜头一起往前推一点。字本身不跟节拍动
      const fl = floatRef.current;
      if (fl) {
        const par = stage?.parallax ?? { x: 0, y: 0, tiltX: 0, tiltY: 0, az: 0, el: 0, push: 0 };
        const s = now / 1000;
        const m = still ? 0 : 1;
        const x = -par.x * 14 * m;
        const y = (-par.y * 8 + Math.sin(s * 0.55) * 4 + Math.sin(s * 1.35 + 1) * 1) * m;
        const z = (Math.cos(s * 0.48) * 10 + par.push * 1100) * m;
        const ry = (par.x * 4 + par.tiltY * 6) * m;
        const rx = (par.y * 2.5 - par.tiltX * 4) * m;
        const rz = Math.sin(s * 0.34) * 0.3 * m;
        fl.style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, ${z.toFixed(2)}px) rotateX(${rx.toFixed(3)}deg) rotateY(${ry.toFixed(3)}deg) rotateZ(${rz.toFixed(3)}deg)`;
      }
    };
    id = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(id);
  }, [open, still]);

  useEffect(() => {
    live.current.active = -1;
    setActive(-1);
  }, [lyric]);

  // ---- 歌词窗口：当前句前后几句，换句时整列往上滑（每句自己的位置，量出高度后用 transform 摆） ----
  const showTitle = !lines.length || unsynced;
  const items: Item[] = [];
  if (track && !showTitle) {
    if (active < 0) items.push({ key: 'pre', o: 0, line: null, text: track.name });
    for (let i = Math.max(0, active - 2); i <= Math.min(lines.length - 1, active + 2); i++) {
      const o = active < 0 ? i + 1 : i - active;
      items.push({ key: `l${i}`, o, line: lines[i], text: lines[i].text, sub: lines[i].translation });
    }
  }
  const placed = useRef(new Set<string>());
  const placedBox = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const box = linesRef.current;
    if (!box) return;
    // 换了一首（整列是新的）：整列一起滑进来，每句不再单独浮上来
    const fresh = placedBox.current !== box;
    placedBox.current = box;
    const place = (animate: boolean) => {
      const els = Array.from(box.children) as HTMLElement[];
      const view = box.closest<HTMLElement>('.im-lyrics');
      const root = rootRef.current;
      if (!view || !root) return;
      // 歌词悬在唱片旁边的空气里：一句一个深度，像挂在一只横放的鼓上——当前句在最前、正对着人，
      // 唱过的往上、往深处翻走，没唱的从下面的深处浮上来。远的句子按景深虚掉、变淡。
      // 消失点放在唱片那一侧：越远的句子越往唱片那边收，整叠看上去是从唱片里飘出来的
      const W = root.clientWidth, H = root.clientHeight;
      const vr = view.getBoundingClientRect(), rr = root.getBoundingClientRect();
      const vx = vr.left - rr.left, vy = vr.top - rr.top;
      const r = split ? Math.min(0.3 * H, 0.2 * W) : Math.min(0.39 * W, 0.2 * H);
      const disc = split ? { x: 0.31 * W, y: (bare ? 0.5 : 0.47) * H } : { x: W / 2, y: (bare ? 0.36 * H : 0.09 * H + r) };
      const P = split ? 820 : 700;
      const O = split ? { x: (disc.x + r * 0.55 - vx), y: (disc.y - r * 0.35 - vy) } : { x: vr.width / 2, y: disc.y - vy };
      view.style.perspective = `${P}px`;
      view.style.perspectiveOrigin = `${O.x.toFixed(1)}px ${O.y.toFixed(1)}px`;
      const Z = split ? [0, 190, 460, 760, 1050] : [0, 150, 360, 600, 860];
      const BLUR = [0, 1.4, 3, 4.6, 6];
      const TILT = split ? 9 : 7;
      const gap = split ? 22 : 14;
      // 错落：句子按单双行一左一右错开（每句一辈子都在自己那一侧，换句时只往前、往上走，不横着滑）
      const fs = parseFloat(getComputedStyle(box.querySelector('.im-text') ?? box).fontSize) || 40;
      const indent = (split ? 1.3 : 0.9) * fs;
      box.style.setProperty('--indent', `${indent.toFixed(1)}px`);
      const slot = (o: number) => {
        const a = Math.min(Math.abs(o), 4);
        // 唱过的翻得更远一点：往回看的东西是模糊的
        const z = -Z[a] * (o < 0 ? 1.12 : 1);
        const rx = -Math.max(-3, Math.min(3, o)) * TILT;
        return { a, z, rx, k: P / (P - z), c: Math.cos((rx * Math.PI) / 180) };
      };
      const info = els.map((el) => ({ el, o: Number(el.dataset.o), h: el.offsetHeight }));
      const cur = info.find((x) => x.o === 0);
      if (!cur) return;
      // 先按「看上去」的大小（透视放大 k、翻转后的高度 cos）一句挨一句排出每句中心在屏幕上的位置，
      // 再按透视换回 translateY：屏幕上 Y = O + (y - O)·k
      const centers = new Map<HTMLElement, number>();
      centers.set(cur.el, 0);
      let up = -cur.h / 2;
      for (const x of info.filter((x) => x.o < 0).sort((a, b) => b.o - a.o)) {
        const d = slot(x.o);
        const h = x.h * d.k * d.c;
        up -= gap * d.k;
        centers.set(x.el, up - h / 2);
        up -= h;
      }
      let down = cur.h / 2;
      for (const x of info.filter((x) => x.o > 0).sort((a, b) => a.o - b.o)) {
        const d = slot(x.o);
        const h = x.h * d.k * d.c;
        down += gap * d.k;
        centers.set(x.el, down + h / 2);
        down += h;
      }
      const seen = placed.current;
      const next = new Set<string>();
      for (const x of info) {
        const key = x.el.dataset.key!;
        next.add(key);
        const d = slot(x.o);
        const y = O.y + (centers.get(x.el)! - O.y) / d.k - x.h / 2;
        const ao = d.a;
        // 只留一两句：当前句，和在后面等着的下一句；唱完的那句一边往上翻走一边淡掉
        const a = ao === 0 ? 1 : x.o < 0 ? [1, 0, 0, 0, 0][ao] : [1, 0.48, 0, 0, 0][ao];
        const n = Number(x.el.dataset.n) || 0;
        const xs = split ? (n % 2 ? indent : 0) : (n % 2 ? indent / 2 : -indent / 2);
        const blur = BLUR[ao];
        const tf = (dy: number, dz: number, drx: number) =>
          `translate3d(${xs.toFixed(1)}px, ${(y + dy).toFixed(1)}px, ${(d.z + dz).toFixed(1)}px) rotateX(${(d.rx + drx).toFixed(2)}deg)`;
        if (!seen.has(key) && animate) {
          // 新出现的那句从更深处、更斜的地方浮上来
          x.el.style.transition = 'none';
          x.el.style.transform = tf(x.o > 0 ? 40 : -40, -260, x.o > 0 ? -TILT : TILT);
          x.el.style.setProperty('--a', '0');
          x.el.style.setProperty('--blur', `${BLUR[4]}px`);
          void x.el.offsetWidth;
          x.el.style.transition = '';
        }
        x.el.style.transitionDelay = animate ? `${Math.max(0, x.o) * 60}ms` : '0ms';
        x.el.style.transform = tf(0, 0, 0);
        x.el.style.setProperty('--a', String(a));
        x.el.style.setProperty('--blur', `${blur}px`);
      }
      placed.current = next;
    };
    place(!fresh);
    if (fresh && !still) box.closest('.im-lyrics')?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 900, delay: 150, easing: 'cubic-bezier(0.3, 0.7, 0.3, 1)', fill: 'backwards' });
    // 当前句的字
    const cur = box.querySelector('.im-l.cur');
    live.current.chars = cur ? (Array.from(cur.querySelectorAll('.c')) as HTMLElement[]) : [];
    live.current.lit = [];
    const ro = new ResizeObserver(() => place(false));
    ro.observe(box);
    if (rootRef.current) ro.observe(rootRef.current);
    return () => ro.disconnect();
  }, [active, lines, split, bare, showTitle, track?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- 控件：动一下鼠标出现，闲置后隐去；触屏上点一下切换。全屏时一概不出，只管光标 ----
  const [ui, setUi] = useState(true);
  const [cursorOff, setCursorOff] = useState(false);
  const idle = useRef(0);
  const cursorIdle = useRef(0);
  const bareRef = useRef(bare);
  bareRef.current = bare;
  const wake = () => {
    if (bareRef.current) {
      setCursorOff(false);
      clearTimeout(cursorIdle.current);
      cursorIdle.current = window.setTimeout(() => setCursorOff(true), CURSOR_IDLE_MS);
      return;
    }
    setUi(true);
    clearTimeout(idle.current);
    idle.current = window.setTimeout(() => setUi(false), IDLE_MS);
  };
  useEffect(() => {
    if (open) wake();
    return () => clearTimeout(idle.current);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  // 暂停时控件一直留着
  useEffect(() => {
    if (!playing) {
      clearTimeout(idle.current);
      setUi(true);
    } else if (open) wake();
  }, [playing]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- 全屏：只剩舞台和歌词。F 键或双击进出，Esc 退出；浏览器不给全屏（WebView）时就在页面里铺满 ----
  const [hint, setHint] = useState(false);
  // 全屏也是一层浮层（占一条历史记录）：系统返回 / iOS 侧滑先退全屏，再收起正在播放页
  const bareLayer = useRef(0);
  const enterBare = () => {
    if (bareRef.current) return;
    bareRef.current = true;
    bareLayer.current = pushLayer(() => leaveBare());
    setBare(true);
    setHint(true);
    setCursorOff(false);
    clearTimeout(cursorIdle.current);
    cursorIdle.current = window.setTimeout(() => setCursorOff(true), CURSOR_IDLE_MS);
    const el = document.documentElement;
    if (el.requestFullscreen && !document.fullscreenElement) el.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
  };
  const exitBare = () => {
    if (hasLayer(bareLayer.current)) popLayer(bareLayer.current);
    else leaveBare();
  };
  const leaveBare = () => {
    bareRef.current = false;
    setBare(false);
    setCursorOff(false);
    clearTimeout(cursorIdle.current);
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    wake();
  };
  const toggleBare = () => (bareRef.current ? exitBare() : enterBare());
  useEffect(() => {
    if (!hint) return;
    const t = setTimeout(() => setHint(false), 2600);
    return () => clearTimeout(t);
  }, [hint]);
  useEffect(() => {
    if (!open) {
      if (bareRef.current) {
        dropLayer(bareLayer.current);
        leaveBare();
      }
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      const el = e.target instanceof Element ? e.target : null;
      if (el?.closest('input, textarea, [contenteditable="true"]') || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        toggleBare();
      } else if (e.key === 'Escape' && bareRef.current) {
        // 只退全屏，不让正在播放页自己的 Esc（收起面板）也跟着响：这里在捕获阶段先接住
        e.preventDefault();
        e.stopImmediatePropagation();
        exitBare();
      }
    };
    // 浏览器自己处理全屏里的 Esc（页面收不到按键），这里跟着退
    const onFs = () => {
      if (!document.fullscreenElement && bareRef.current) exitBare();
    };
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('fullscreenchange', onFs);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('fullscreenchange', onFs);
    };
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const root = document.documentElement;
    if (bare) root.dataset.stageBare = '';
    else delete root.dataset.stageBare;
    return () => {
      delete root.dataset.stageBare;
    };
  }, [bare]);

  // ---- 指针：悬停 / 按下 / 拖动唱片交给舞台；点空白处切控件；双击进出全屏 ----
  const lastTap = useRef({ t: 0, x: 0, y: 0 });
  /** 最近一次在舞台上按下的是鼠标还是手指：触屏双击时浏览器还会补发一个 dblclick，不能再切一次 */
  const lastKind = useRef('mouse');
  const onPointerMove = (e: React.PointerEvent) => {
    const stage = stageRef.current;
    if (e.pointerType === 'mouse') {
      stage?.pointerMove(e.clientX, e.clientY);
      const root = rootRef.current;
      if (root && stage) root.dataset.over = stage.dragging ? 'drag' : stage.hit(e.clientX, e.clientY) && (e.target as HTMLElement).classList.contains('im-hit') ? 'disc' : '';
      wake();
    } else if (stage?.dragging || e.buttons) stage?.pointerMove(e.clientX, e.clientY);
  };
  const onHitDown = (e: React.PointerEvent) => {
    if (e.button > 0) return;
    lastKind.current = e.pointerType;
    if (stageRef.current?.pointerDown(e.clientX, e.clientY)) (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
  };
  const onHitUp = (e: React.PointerEvent) => {
    const stage = stageRef.current;
    const dragged = stage?.pointerUp() ?? false;
    if (e.pointerType !== 'mouse') stage?.pointerLeave();
    if (rootRef.current?.dataset.over === 'drag') rootRef.current.dataset.over = 'disc';
    if (e.pointerType !== 'mouse') askMotion();
    if (dragged || e.pointerType === 'mouse') return;
    // 触屏：点一下切控件；很快地再点一下是双击，进出全屏（控件状态回到点之前）
    const now = performance.now();
    const lt = lastTap.current;
    if (now - lt.t < DOUBLE_TAP_MS && Math.hypot(e.clientX - lt.x, e.clientY - lt.y) < 40) {
      lastTap.current = { t: 0, x: 0, y: 0 };
      toggleBare();
      return;
    }
    lastTap.current = { t: now, x: e.clientX, y: e.clientY };
    if (bareRef.current) return;
    if (ui) {
      clearTimeout(idle.current);
      setUi(false);
    } else wake();
  };

  const toClassic = () => updateSettings({ npMode: 'classic' });
  const baked = useBakedArt(track ? sized(coverOf(track), 160) : undefined);

  if (!track) return null;
  const side = `SIDE ${String.fromCharCode(65 + Math.floor(index / 6) % 26)} · ${String(index + 1).padStart(2, '0')} / ${String(total).padStart(2, '0')}`;
  const touchHint = typeof matchMedia !== 'undefined' && matchMedia('(hover: none)').matches;

  return (
    <div
      ref={rootRef}
      className={`immersive ${ui ? 'ui' : ''} ${glFailed ? 'no-gl' : ''} ${split ? 'split' : 'stack'} ${bare ? 'bare' : ''} ${cursorOff ? 'cursor-off' : ''} ${playing ? 'is-playing' : 'is-paused'}`}
      style={tintVars(tint)}
      data-dir={dir}
      onPointerMove={onPointerMove}
      onPointerLeave={(e) => e.pointerType === 'mouse' && stageRef.current?.pointerLeave()}
      // 点在控件上时续一下；点空白处由 .im-hit 自己切换显隐（这里也唤醒的话，抬手时读到的已经是「显示」，又给藏回去了）
      onPointerDown={(e) => {
        if (!(e.target as HTMLElement).classList.contains('im-hit')) wake();
      }}
    >
      <canvas ref={canvasRef} className="im-gl" aria-hidden="true" />
      {glFailed && baked && <div className="im-fallback" style={{ backgroundImage: `url("${baked}")` }} aria-hidden="true" />}
      <div
        className="im-hit"
        onPointerDown={onHitDown}
        onPointerUp={onHitUp}
        onPointerCancel={() => stageRef.current?.pointerUp()}
        onDoubleClick={(e) => {
          if (lastKind.current === 'mouse') toggleBare();
        }}
        aria-hidden="true"
      />

      <div className="im-lyrics" aria-live="off">
        <div className="im-float" ref={floatRef}>
          {showTitle ? (
            <div className="im-title-line" key={`t-${track.id}`}>
              <span className="im-text">{track.name}</span>
              <small>{lyric ? (unsynced ? '这首歌的歌词没有时间轴' : '纯音乐，安静听') : '正在找歌词…'}</small>
            </div>
          ) : (
            <div className="im-lines" ref={linesRef} key={`ls-${track.id}`}>
              {items.map((it) => (
                <div key={it.key} data-key={it.key} data-o={it.o} data-n={it.key === 'pre' ? 0 : Number(it.key.slice(1)) + 1} className={`im-l ${it.o === 0 ? 'cur' : it.o < 0 ? 'past' : 'future'} ${it.key === 'pre' ? 'im-prelude' : ''}`}>
                  {/* .im-l 和 .im-bob 都是 3D 的一环，不能带 opacity / filter（会把 3D 压扁）：淡出和景深虚化放在最里层的 .im-face */}
                  <div className="im-bob" style={{ '--n': it.key === 'pre' ? 0 : Number(it.key.slice(1)) } as React.CSSProperties}>
                    {it.o === 0 && (
                      // 当前句身后墙上的一圈暖光：在更深的地方，镜头一动就和字错开，字是浮在空气里的
                      <div className="im-halo" aria-hidden="true">
                        <span className="im-ghost">{it.text}</span>
                      </div>
                    )}
                    <div className="im-face">
                      <span className="im-text">{it.o === 0 && it.line ? <Chars text={it.text} /> : it.text}</span>
                      {/* 这句开始唱时，一道光从字上扫过去 */}
                      {it.o === 0 && it.line && (
                        <span className="im-ghost im-sheen" aria-hidden="true">
                          {it.text}
                        </span>
                      )}
                      {it.sub && <small>{it.sub}</small>}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* 宽屏：歌名像唱片内页的题签，挂在歌词上方、和唱片上沿齐平；控件隐去后也留着 */}
      <div className="im-liner" key={`ln-${track.id}`} aria-hidden={!split}>
        <span className="im-liner-no mono">{side}</span>
        <div className="im-liner-name">{track.name}</div>
        <div className="im-liner-by">
          {track.artists.map((a) => a.name).join(' / ')}
          {track.album?.name && <span> — {track.album.name}</span>}
        </div>
      </div>

      <header className="im-top">
        <button className="im-btn" onClick={() => toggleNowPlaying(false)} aria-label="收起">
          <Icon name="down" size={20} />
        </button>
        <span className="im-side mono">{side}</span>
        <div className="im-top-r">
          <button className="im-btn" onClick={enterBare} aria-label="全屏" title="全屏（F）">
            <Icon name="expand" size={18} />
          </button>
          <button className="im-mode" onClick={toClassic} title="切换到普通唱机页">
            <Icon name="disc" size={15} />
            <span>普通</span>
          </button>
        </div>
      </header>

      <footer className="im-bottom">
        <div className="im-meta" key={`m-${track.id}`}>
          <div className="im-name">{track.name}</div>
          <div className="im-by">
            {track.artists.map((a) => a.name).join(' / ')}
            {track.album?.name && <span className="im-album"> · {track.album.name}</span>}
          </div>
        </div>
        <div className="im-center">
          <div className="im-seek">
            <SeekBar />
          </div>
          <div className="im-transport">
            <button className="im-btn im-skip" onClick={() => prev()} aria-label="上一首">
              <Icon name="prev" size={20} />
            </button>
            <button className={`im-play ${playing ? 'on' : ''} ${loading ? 'busy' : ''}`} onClick={() => toggle()} aria-label={playing ? '暂停' : '播放'}>
              <span className="ic ic-play">
                <Icon name="play" size={24} />
              </span>
              <span className="ic ic-pause">
                <Icon name="pause" size={24} />
              </span>
            </button>
            <button className="im-btn im-skip" onClick={() => next()} aria-label="下一首">
              <Icon name="next" size={20} />
            </button>
          </div>
        </div>
        <div className="im-tools">
          <HeartButton className="im-btn" liked={liked} onToggle={() => toggleFavorite(track)} />
          <button className="im-btn" onClick={() => uiStore.set({ queue: !uiStore.get().queue, listen: false })} aria-label="播放队列">
            <Icon name="queue" size={20} />
          </button>
        </div>
      </footer>

      {bare && (
        <div className={`im-hint ${hint ? 'show' : ''}`} role="status">
          {touchHint ? '双击退出全屏' : '双击或按 Esc 退出全屏'}
        </div>
      )}
    </div>
  );
}
