import { useEffect, useRef, useState } from 'react';
import { heartStore } from '../lib/heartMode';
import { motionEnabled } from '../lib/settings';

// 开启心动模式的一下：从点的地方「咚、咚」跳两下，两圈涟漪推满整页，页面中央浮出字标，
// 两秒内全部散掉。退出时一圈涟漪收回模式键。只动 transform / opacity，不碰毛玻璃。

type Burst = { key: number; kind: 'in' | 'out'; x: number; y: number; r: number; name: string };

let lastPointer = { x: 0, y: 0, t: -Infinity };
if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', (e) => { lastPointer = { x: e.clientX, y: e.clientY, t: performance.now() }; }, { capture: true, passive: true });
}

/** 动画从哪儿发出：刚点过的位置；不是点出来的（快捷键、恢复）就从模式键 */
function origin() {
  if (performance.now() - lastPointer.t < 1500) return { x: lastPointer.x, y: lastPointer.y };
  const btn = document.querySelector('.t-mode')?.getBoundingClientRect();
  if (btn && btn.width) return { x: btn.left + btn.width / 2, y: btn.top + btn.height / 2 };
  return { x: window.innerWidth / 2, y: window.innerHeight / 2 };
}

const farthestCorner = (x: number, y: number) =>
  Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));

export function HeartBurst() {
  const [burst, setBurst] = useState<Burst | null>(null);
  const prev = useRef(heartStore.get().phase);
  const seq = useRef(0);

  useEffect(() => heartStore.subscribe(() => {
    const { phase, startName } = heartStore.get();
    const was = prev.current;
    prev.current = phase;
    if ((was === 'off') === (phase === 'off') || !motionEnabled() || document.hidden) return;
    if (phase !== 'off') {
      const { x, y } = origin();
      setBurst({ key: ++seq.current, kind: 'in', x, y, r: farthestCorner(x, y), name: startName });
    } else {
      // 退出：收回模式键（要等 React 把心形换回模式图标后再量，位置一样）
      const btn = document.querySelector('.t-mode')?.getBoundingClientRect();
      if (!btn?.width) return;
      setBurst({ key: ++seq.current, kind: 'out', x: btn.left + btn.width / 2, y: btn.top + btn.height / 2, r: 120, name: '' });
    }
  }), []);

  useEffect(() => {
    if (!burst) return;
    const id = setTimeout(() => setBurst((b) => (b?.key === burst.key ? null : b)), burst.kind === 'in' ? 2600 : 800);
    return () => clearTimeout(id);
  }, [burst]);

  if (!burst) return null;
  const style = { '--x': `${burst.x}px`, '--y': `${burst.y}px`, '--r': `${burst.r}px` } as React.CSSProperties;
  if (burst.kind === 'out') {
    return <div className="hb-layer hb-out" style={style} aria-hidden="true" key={burst.key}><i className="hb-ring" /></div>;
  }
  return (
    <div className="hb-layer hb-in" style={style} key={burst.key}>
      <i className="hb-wash" aria-hidden="true" />
      <i className="hb-ring" aria-hidden="true" />
      <i className="hb-ring hb-ring-2" aria-hidden="true" />
      <i className="hb-veil" aria-hidden="true" />
      <svg className="hb-heart" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 20s-7.5-4.6-7.5-10A4.3 4.3 0 0 1 12 7.4 4.3 4.3 0 0 1 19.5 10c0 5.4-7.5 10-7.5 10z" />
      </svg>
      <div className="hb-mark" role="status">
        <span className="hb-kicker mono">Heartbeat</span>
        <span className="hb-title">心动模式</span>
        {burst.name && <span className="hb-sub">从《{burst.name}》出发</span>}
        <span className="hb-rule" aria-hidden="true" />
      </div>
    </div>
  );
}
