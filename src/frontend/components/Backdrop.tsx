import { useEffect, useRef, useState } from 'react';
import { useBakedArt, type Baked, type Place } from '../lib/bakedArt';
import { useRoute } from '../lib/router';
import { tintVars, useTint, type Tint } from '../lib/palette';
import { roomLight } from '../lib/roomLight';
import { motionEnabled } from '../lib/settings';
import { useStore } from '../lib/store';
import { setTopColor } from '../lib/themeColor';
import { sized } from './Cover';

interface Layer {
  key: number;
  place: Place;
  art: Baked | null;
  tint: Tint | null;
}

const FADE_MS = 1400;

/** 极淡的细颗粒（每点最多亮或暗 2/255）。几层半透明叠起来只剩两百多级亮度，大片渐变会断成横纹，这层把它打散 */
let grainUrl: string | undefined;
function grain() {
  if (grainUrl !== undefined) return grainUrl;
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const ctx = c.getContext('2d');
  if (!ctx) return (grainUrl = '');
  const d = ctx.createImageData(128, 128);
  for (let i = 0; i < d.data.length; i += 4) {
    const white = Math.random() < 0.5 ? 255 : 0;
    d.data[i] = d.data[i + 1] = d.data[i + 2] = white;
    d.data[i + 3] = Math.floor(Math.random() * 3);
  }
  ctx.putImageData(d, 0, 0);
  return (grainUrl = c.toDataURL('image/png'));
}

/**
 * 首页与日间普通唱机分区选色，和其他页面共用换色动画。
 * 换封面时新的显出来、旧的同时退下去，两条曲线对称，中途浓淡不变；连着切歌也是从当下的样子接着走。
 */
export function Backdrop({ cover, live = true, place }: { cover?: string; live?: boolean; place: Place }) {
  const layer = place === 'home' ? 'room' : place;
  const url = sized(cover, 160);
  const art = useBakedArt(url, place);
  const tint = useTint(cover);
  const seq = useRef(0);
  const [layers, setLayers] = useState<Layer[]>([]);
  const [shown, setShown] = useState(-1);
  useEffect(() => {
    // 还在算：先留着上一张的光
    if (!url || art === undefined || (art === null && !tint)) return;
    setTopColor(layer, art?.top);
    const key = seq.current++;
    const fade = key > 0 && live && motionEnabled();
    setLayers((prev) => [...(fade ? prev.slice(-3) : []), { key, place, art, tint }]);
    if (!fade) return setShown(key);
    // 先以全透明进场，下一帧再亮起来，过渡才有起点
    let raf = requestAnimationFrame(() => (raf = requestAnimationFrame(() => setShown(key))));
    const t = setTimeout(() => setLayers((prev) => prev.filter((l) => l.key >= key)), FADE_MS);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(t);
    };
  }, [art, tint, url, layer, place]); // eslint-disable-line react-hooks/exhaustive-deps
  const [noise, setNoise] = useState('');
  useEffect(() => setNoise(grain()), []);
  return (
    <div className={`glow glow-${layer}`} aria-hidden="true" style={noise ? ({ '--grain': `url("${noise}")` } as React.CSSProperties) : undefined}>
      {layers.map((l) => (
        <i
          key={l.key}
          className={l.key === shown ? 'on' : ''}
          data-surface={l.place}
          data-fallback={l.art ? undefined : ''}
          style={l.art
            ? ({ '--day': `url("${l.art.day}")`, '--night': `url("${l.art.night}")` } as React.CSSProperties)
            : { ...tintVars(l.tint), backgroundColor: 'hsl(var(--tint-h) calc(var(--tint-s) * 0.45) 68%)' }}
        />
      ))}
    </div>
  );
}

/** 整个窗口后面的那片光 */
export function RoomLight() {
  const home = useRoute().parts.length === 0 && process.env.NEXT_PUBLIC_HARMONY_DEVICE_LIBRARY !== '1';
  return <Backdrop cover={useStore(roomLight, (s) => s.cover)} place={home ? 'home' : 'room'} />;
}
