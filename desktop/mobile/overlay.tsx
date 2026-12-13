import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Icon, type IconName } from '../../src/frontend/components/Icon';
import { LyricText, paintLyricProgress } from '../../src/frontend/components/LyricText';
import { wordProgress, type DisplayLine } from '../../src/frontend/lib/lrc';
import { lyricShift, shownAt, type Frame, type LyricStyle, type Shown } from './lyricFrame';

// 同一份页面装两个窗口：歌词本身，以及点歌词后出现在旁边的控制卡（#panel）。
// 拖动和点按由原生窗口识别，歌词窗口从不因为展开控制而改变大小或位置。
declare global {
  interface Window { lyricWindow: { command(action: string, value: number): void }; updateLyric(frame: Frame): void }
}
const command = (action: string, value = 0) => window.lyricWindow.command(action, value);
const INKS = ['月白', '鎏金', '朱砂', '青瓷', '墨色'];
export const SIZES = [16, 18, 20, 23, 27];

function useFrame() {
  const [frame, setFrame] = useState<Frame | null>(null);
  const clock = useRef(0);
  useEffect(() => {
    window.updateLyric = data => { clock.current = performance.now(); setFrame(data); };
    command('ready');
  }, []);
  const now = () => !frame ? 0 : frame.position + (frame.status === 'playing' ? performance.now() - clock.current : 0);
  return { frame, now };
}

function sungEdge(row: HTMLElement, line: DisplayLine, timeMs: number) {
  if (!line.words?.length) return;
  for (let i = line.words.length - 1; i >= 0; i--) {
    const word = row.children[i] as HTMLElement | undefined;
    const progress = wordProgress(line.words[i], timeMs);
    if (word && progress > 0) return word.offsetLeft + word.offsetWidth * progress;
  }
  return 0;
}

function Line({ shown, two, leaving, playing, now }: { shown: Shown; two: boolean; leaving?: boolean; playing: boolean; now: () => number }) {
  const view = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const text = useRef<HTMLDivElement>(null);
  const read = useRef(now);
  read.current = now;
  useLayoutEffect(() => {
    if (leaving) return;
    let id = 0;
    const paint = () => {
      const row = text.current!, width = view.current!.clientWidth, at = read.current();
      const overflow = track.current!.offsetWidth - width;
      view.current!.toggleAttribute('data-long', overflow > 0);
      paintLyricProgress(row, shown.line, at);
      const shift = lyricShift({ overflow, view: width, sungX: sungEdge(row, shown.line, at) },
        { startMs: shown.line.timeMs, endMs: shown.endMs }, at);
      track.current!.style.transform = shift ? `translateX(${-shift.toFixed(1)}px)` : '';
      // 既不逐字也不走字的句子没有东西要画，别白白占着屏幕刷新
      if (playing && (shown.line.words?.length || overflow > 0)) id = requestAnimationFrame(paint);
    };
    paint();
    return () => cancelAnimationFrame(id);
  });
  return <div className={leaving ? 'line out' : 'line'} aria-hidden={leaving}>
    <div className="first" ref={view}><div className="track" ref={track}>
      <div className="under" aria-hidden="true"><LyricText line={shown.line} /></div>
      <div className="over" ref={text}><LyricText line={shown.line} /></div>
    </div></div>
    {two && <div className={shown.next ? 'second next' : 'second'}>{shown.second}</div>}
  </div>;
}

function Lyrics() {
  const { frame, now } = useFrame();
  const [, turn] = useState(0);
  const last = useRef<Shown | null>(null);
  const leaving = useRef<Shown | null>(null);
  const shown = frame && shownAt(frame, now());
  if (shown && last.current?.key !== shown.key) { leaving.current = last.current; last.current = shown; }
  const playing = frame?.status === 'playing';
  const endMs = shown?.endMs;
  useEffect(() => {
    if (!playing || endMs === undefined) return;
    const timer = setTimeout(() => turn(n => n + 1), Math.max(16, endMs - now() + 4));
    return () => clearTimeout(timer);
  });
  if (!frame || !shown) return null;
  const { style } = frame;
  return <div className="lyrics" role="button" aria-label={`${shown.line.text}，桌面歌词，点按打开控制`} onClick={() => command('toggle')}
    data-ink={style.ink} data-plate={style.plate} data-open={frame.open} data-paused={frame.status === 'paused'}
    style={{ fontSize: SIZES[style.size] }}>
    {leaving.current && <Line key={'out:' + leaving.current.key} shown={leaving.current} two={style.two} leaving playing={false} now={now} />}
    <Line key={shown.key} shown={shown} two={style.two} playing={playing} now={now} />
  </div>;
}

function Tool({ action, label, icon, value, big }: { action: string; label: string; icon: IconName; value?: number; big?: boolean }) {
  return <button type="button" className={big ? 'tool big' : 'tool'} aria-label={label} onClick={() => command(action, value)}>
    <Icon name={icon} size={big ? 24 : 20} />
  </button>;
}
const Toggle = ({ action, on, children }: { action: string; on: boolean; children: string }) =>
  <button type="button" className="pill" role="switch" aria-checked={on} onClick={() => command(action, on ? 0 : 1)}>{children}</button>;

function StylePage({ style, back }: { style: LyricStyle; back: () => void }) {
  return <>
    <div className="row">
      <button type="button" className="tool" aria-label="返回播放控制" onClick={back}><Icon name="left" size={20} /></button>
      <div className="inks" role="radiogroup" aria-label="歌词颜色">{INKS.map((name, i) =>
        <button key={name} type="button" role="radio" aria-label={name} aria-checked={style.ink === i} data-ink={i}
          onClick={() => command('ink', i)}><i /></button>)}</div>
    </div>
    <div className="row">
      <div className="sizer">
        <button type="button" className="tool" aria-label="缩小歌词" disabled={style.size === 0}
          onClick={() => command('size', style.size - 1)}><span style={{ fontSize: 14 }}>A</span></button>
        <span className="steps" aria-hidden="true">{SIZES.map((size, i) => <i key={size} className={i <= style.size ? 'on' : ''} />)}</span>
        <button type="button" className="tool" aria-label="放大歌词" disabled={style.size === SIZES.length - 1}
          onClick={() => command('size', style.size + 1)}><span style={{ fontSize: 20 }}>A</span></button>
      </div>
      <Toggle action="two" on={style.two}>双行</Toggle>
      <Toggle action="plate" on={style.plate}>底色</Toggle>
    </div>
  </>;
}

function Panel() {
  const { frame } = useFrame();
  const [styling, setStyling] = useState(false);
  const open = !!frame?.open;
  useEffect(() => { if (open) setStyling(false); }, [open]);
  if (!frame) return null;
  return <section className="card" data-open={open} data-above={frame.above}>
    {frame.locked ? <div className="row notice" role="status">
      <Icon name="lock" size={20} />
      <span><b>歌词已锁定</b><small>触摸会穿过歌词，在通知栏可解锁</small></span>
      <button type="button" className="pill strong" onClick={() => command('unlock')}>撤销</button>
    </div> : styling ? <StylePage style={frame.style} back={() => setStyling(false)} /> : <>
      <div className="row">
        <button type="button" className="now" aria-label="回到唱片行" onClick={() => command('app')}>
          <b>{frame.title}</b>
          <small>{frame.intro ? '按住歌词拖动，点一下收起这里' : frame.artist || '回到唱片行'}</small>
        </button>
        <Tool action="close" label="关闭桌面歌词" icon="close" />
      </div>
      <div className="row keys">
        <button type="button" className="tool" aria-label="歌词样式" onClick={() => setStyling(true)}><Icon name="type" size={20} /></button>
        <Tool action="previous" label="上一首" icon="prev" />
        {frame.status === 'paused' ? <Tool action="play" label="播放" icon="play" big /> : <Tool action="pause" label="暂停" icon="pause" big />}
        <Tool action="next" label="下一首" icon="next" />
        <Tool action="lock" label="锁定歌词" icon="lock" />
      </div>
    </>}
  </section>;
}

createRoot(document.getElementById('root')!).render(location.hash === '#panel' ? <Panel /> : <Lyrics />);
