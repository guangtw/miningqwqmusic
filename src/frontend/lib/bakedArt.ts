import { useEffect, useState } from 'react';
import { homeLight, porcelain, selectPalette } from './porcelain';

/**
 * 正在播放页背后那层颜色：把封面化成一片柔和的光，铺满整屏（#22：不挂 CSS 滤镜，切页和开合唱机时不掉帧）。
 *
 * 首页和日间普通唱机从整张封面选色。其余页面和夜间唱机沿用原来的处理：
 * 封面先缩成几十个点，自己做高斯模糊，再在感知均匀的 OKLab 里收拢：
 *   明暗  全部收到同一档附近，只留一点起伏——白封面不会刺眼，黑封面不会发脏，字压上去都看得清
 *   鲜艳  太艳的压下来，本来就素的保持素；通透靠亮度，不靠加颜色
 * 日夜各出一张。不用画布滤镜，所以 iPhone 上也有。
 */

const W = 128;
/** 模糊半径（点）。够大才看不出原图的形状，只剩颜色的走向 */
const SIGMA = 17;
interface Tone {
  /** 明暗收到哪一档；往暗处、往亮处各留多少起伏 */
  mid: number;
  dark: number;
  light: number;
  /** 模糊会把颜色中和掉，先提多少；最艳到哪里 */
  lift: number;
  max: number;
}
/** 白天收到很亮的一档，亮处放开、暗处不往下沉：叠在浅底上是透的，压到中灰就发闷 */
const DAY: Tone = { mid: 0.89, dark: 0.19, light: 0.3, lift: 1, max: 0.056 };
/** 夜里叠在近黑的底上，太亮太素会像蒙了层雾：暗一点、颜色留住，明暗拉开 */
const NIGHT: Tone = { mid: 0.72, dark: 0.42, light: 0.42, lift: 1.35, max: 0.092 };

export interface Baked {
  day: string;
  night: string;
  /** 最上面一条的平均色：手机状态栏要和它接上 */
  top: { day: string; night: string; home: boolean };
}

const cache = new Map<string, Promise<Baked | null>>();
const ready = new Map<string, Baked | null>();

const height = () => Math.max(48, Math.min(240, Math.round((W * innerHeight) / Math.max(1, innerWidth))));
export type Place = 'np' | 'room' | 'home';

const toLinear = (v: number) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const toByte = (v: number) => 255 * Math.min(1, Math.max(0, v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055));

/** 一维高斯，边上取最近的点（不往外渗白） */
function blurLine(src: Float32Array, dst: Float32Array, n: number, step: number, start: number, kernel: number[]) {
  const r = kernel.length - 1;
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let k = -r; k <= r; k++) sum += src[start + Math.min(n - 1, Math.max(0, i + k)) * step] * kernel[Math.abs(k)];
    dst[start + i * step] = sum;
  }
}

/** [明暗, a, b]。选色读原始值，模糊只在需要的视图里做。 */
function readLab(px: Uint8ClampedArray) {
  const size = px.length / 4;
  const planes = [new Float32Array(size), new Float32Array(size), new Float32Array(size)];
  for (let i = 0; i < size; i++) {
    const r = toLinear(px[i * 4]);
    const g = toLinear(px[i * 4 + 1]);
    const b = toLinear(px[i * 4 + 2]);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    planes[0][i] = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
    planes[1][i] = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
    planes[2][i] = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  }

  return planes;
}

function soften(planes: Float32Array[], w: number, h: number) {
  const kernel = Array.from({ length: SIGMA * 3 + 1 }, (_, i) => Math.exp(-(i * i) / (2 * SIGMA * SIGMA)));
  const total = kernel.reduce((a, k, i) => a + (i ? 2 * k : k), 0);
  const even = kernel.map((k) => k / total);
  const tmp = new Float32Array(w * h);
  for (const p of planes) {
    for (let y = 0; y < h; y++) blurLine(p, tmp, w, 1, y * w, even);
    for (let x = 0; x < w; x++) blurLine(tmp, p, h, w, x, even);
  }
}

/** 收拢明暗和鲜艳，写回像素 */
function tone(planes: Float32Array[], px: Uint8ClampedArray, { mid, dark, light, lift, max }: Tone) {
  const size = planes[0].length;
  const mean = planes[0].reduce((a, v) => a + v, 0) / size;
  for (let i = 0; i < size; i++) {
    const d = planes[0][i] - mean;
    const L = mid + d * (d < 0 ? dark : light);
    const c = Math.hypot(planes[1][i], planes[2][i]);
    const k = c > 1e-4 ? Math.min(c * lift, max) / c : 0;
    const a = planes[1][i] * k;
    const b = planes[2][i] * k;
    writePixel(px, i, L, a, b);
  }
}

function writePixel(px: Uint8ClampedArray, i: number, L: number, a: number, b: number, fit = false) {
  for (let pass = 0; ; pass++) {
    const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
    const r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
    const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
    const blue = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
    // 青瓷的亮色超出屏幕色域时，只收彩度，保住明暗和色相。
    if (fit && pass < 11 && (Math.min(r, g, blue) < -0.0004 || Math.max(r, g, blue) > 1.0004)) {
      a *= 0.92;
      b *= 0.92;
      continue;
    }
    const n = fit ? 0 : Math.random() - 0.5;
    px[i * 4] = n + toByte(r);
    px[i * 4 + 1] = n + toByte(g);
    px[i * 4 + 2] = n + toByte(blue);
    px[i * 4 + 3] = 255;
    return;
  }
}

function bake(url: string, key: string, place: Place, h: number): Promise<Baked | null> {
  return new Promise<Baked | null>((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = W;
        canvas.height = W;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return resolve(null);
        // 选色保持整幅封面，竖屏不丢两侧的小面积辅色。
        const pick = () => {
          ctx.drawImage(img, 0, 0, W, W);
          const cover = ctx.getImageData(0, 0, W, W).data;
          return selectPalette(readLab(cover), cover, W);
        };
        const palette = place === 'room' ? null : pick();
        canvas.height = h;
        const data = ctx.createImageData(W, h);
        const write = (i: number, [L, a, b]: [number, number, number]) => writePixel(data.data, i, L, a, b, true);
        const rows = W * Math.max(1, Math.round(h * 0.04));
        const print = () => {
          ctx.putImageData(data, 0, 0);
          const sum = [0, 0, 0];
          for (let i = 0; i < rows; i++) for (let c = 0; c < 3; c++) sum[c] += data.data[i * 4 + c];
          return { src: canvas.toDataURL('image/png'), top: `rgb(${sum.map((v) => Math.round(v / rows)).join(', ')})` };
        };
        const finish = (day: ReturnType<typeof print>, night: ReturnType<typeof print>) =>
          resolve({ day: day.src, night: night.src, top: { day: day.top, night: night.top, home: place === 'home' } });
        if (place === 'home' && palette) {
          homeLight(palette, W, h, false, write);
          const day = print();
          homeLight(palette, W, h, true, write);
          return finish(day, print());
        }
        const k = Math.max(W / img.naturalWidth, h / img.naturalHeight);
        const dw = img.naturalWidth * k;
        const dh = img.naturalHeight * k;
        ctx.drawImage(img, (W - dw) / 2, (h - dh) / 2, dw, dh);
        const planes = readLab(ctx.getImageData(0, 0, W, h).data);
        soften(planes, W, h);
        if (palette) porcelain(palette, W, h, write);
        else tone(planes, data.data, DAY);
        const day = print();
        tone(planes, data.data, NIGHT);
        finish(day, print());
      } catch {
        // 图床不让跨域读像素：退回封面的主色
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  }).then((out) => {
    ready.set(key, out);
    return out;
  });
}

/** 化开的封面。undefined = 还在算；null = 算不了，调用方只用主色 */
export function useBakedArt(url: string | undefined, place: Place): Baked | null | undefined {
  const h = url ? height() : 0;
  const key = url ? `${place}|${url}|${h}` : '';
  const [out, setOut] = useState<{ key: string; art: Baked | null } | null>(() => (ready.has(key) ? { key, art: ready.get(key)! } : null));
  useEffect(() => {
    if (!url) return setOut(null);
    let alive = true;
    let p = cache.get(key);
    if (!p) cache.set(key, (p = bake(url, key, place, h)));
    void p.then((art) => alive && setOut({ key, art }));
    return () => {
      alive = false;
    };
  }, [url, key, place, h]);
  return out?.key === key ? out.art : undefined;
}
