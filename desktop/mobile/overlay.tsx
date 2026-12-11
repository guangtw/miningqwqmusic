import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Icon, type IconName } from '../../src/frontend/components/Icon';
import { LyricText, paintLyricProgress } from '../../src/frontend/components/LyricText';
import type { DisplayLine } from '../../src/frontend/lib/lrc';

interface Frame {
  line?: DisplayLine; nextTime?: number; title: string; status: string; position: number; locked: boolean; opacity: number;
}
declare global { interface Window { lyricWindow: { command(action: string, value: number): void; drag(x: number, y: number, begin: boolean): void }; updateLyric(frame: Frame): void; } }
const command = (action: string, value = 0) => window.lyricWindow.command(action, value);
document.documentElement.dataset.theme = 'night';
function Overlay() {
  const [frame, setFrame] = useState<Frame | null>(null);
  const clock = useRef(0);
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    window.updateLyric = data => { clock.current = performance.now(); setFrame(data); };
    command('ready');
  }, []);
  useLayoutEffect(() => {
    if (!frame?.line) return;
    const lines = [frame.line];
    if (frame.nextTime != null) lines.push({ text: '', timeMs: frame.nextTime });
    let id = 0;
    const paint = () => {
      const elapsed = frame.status === 'playing' ? performance.now() - clock.current : 0;
      paintLyricProgress(row.current, lines, 0, frame.position + elapsed);
      if (frame.status === 'playing') id = requestAnimationFrame(paint);
    };
    paint();
    return () => cancelAnimationFrame(id);
  }, [frame]);
  if (!frame) return null;
  const button = (action: string, label: string, icon: IconName) => <button className="icon-btn" aria-label={label}
    onClick={() => command(action)}><Icon name={icon} size={18} /></button>;
  return <section className="panel" style={{ '--opacity': frame.opacity / 100 } as React.CSSProperties}>
    <div className="lyric-line active" ref={row}>{frame.line ? <LyricText line={frame.line} /> : frame.title}</div>
    {!frame.locked && <div className="field-inline">
      <button className="icon-btn" aria-label="移动歌词" style={{ touchAction: 'none' }}
        onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); window.lyricWindow.drag(e.screenX, e.screenY, true); }}
        onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) window.lyricWindow.drag(e.screenX, e.screenY, false); }}><Icon name="grip" size={18} /></button>
      {button('previous', '上一首', 'prev')}
      {frame.status === 'paused' ? button('play', '播放', 'play') : button('pause', '暂停', 'pause')}
      {button('next', '下一首', 'next')}
      <button className="np-chip" onClick={() => command('lock')}>锁定</button>
      <input type="range" aria-label="背景不透明度" min={0} max={100} value={frame.opacity} onChange={e => command('opacity', Number(e.target.value))} />
      {button('close', '关闭桌面歌词', 'close')}
    </div>}
  </section>;
}
createRoot(document.getElementById('root')!).render(<Overlay />);
