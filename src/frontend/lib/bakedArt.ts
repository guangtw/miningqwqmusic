import { useEffect, useState } from 'react';

/**
 * 正在播放页背后那层颜色：把封面化成一片柔和的光，铺满整屏（#22：不挂 CSS 滤镜，切页和开合唱机时不掉帧）。
 *
 * 封面先缩成几十个点，自己做高斯模糊，再在感知均匀的 OKLab 里收拢：
 *   明暗  全部收到同一档附近，只留一点起伏——白封面不会刺眼，黑封面不会发脏，字压上去都看得清
 *   鲜艳  太艳的压下来，本来就素的保持素
 * 深色浅色主题共用一张，浓淡由 CSS 的透明度决定。不用画布滤镜，所以 iPhone 上也有。
 */

const W = 128;
/** 模糊半径（点）。够大才看不出原图的形状，只剩颜色的走向 */
const SIGMA = 17;
const MID = 0.76;
const SWING = 0.3;
const MAX_CHROMA = 0.092;

export interface Baked {
  src: string;
  /** 最上面一条的平均色：手机状态栏要和它接上 */
  top: string;
}

const cache = new Map<string, Promise<Baked | null>>();
const ready = new Map<string, Baked | null>();

const height = () => Math.max(48, Math.min(240, Math.round((W * innerHeight) / Math.max(1, innerWidth))));
const keyOf = (url: string) => `${url}|${height()}`;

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

function soften(px: Uint8ClampedArray, w: number, h: number) {
  const size = w * h;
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

  const kernel = Array.from({ length: SIGMA * 3 + 1 }, (_, i) => Math.exp(-(i * i) / (2 * SIGMA * SIGMA)));
  const total = kernel.reduce((a, k, i) => a + (i ? 2 * k : k), 0);
  const even = kernel.map((k) => k / total);
  const tmp = new Float32Array(size);
  for (const p of planes) {
    for (let y = 0; y < h; y++) blurLine(p, tmp, w, 1, y * w, even);
    for (let x = 0; x < w; x++) blurLine(tmp, p, h, w, x, even);
  }

  const mean = planes[0].reduce((a, v) => a + v, 0) / size;
  for (let i = 0; i < size; i++) {
    const L = MID + (planes[0][i] - mean) * SWING;
    const c = Math.hypot(planes[1][i], planes[2][i]);
    // 模糊会把颜色中和掉，先提一点再封顶
    const k = c > 1e-4 ? Math.min(c * 1.35, MAX_CHROMA) / c : 0;
    const a = planes[1][i] * k;
    const b = planes[2][i] * k;
    const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
    // 差半级的细噪：放大到整屏时，缓慢的渐变不会断成一条条
    const n = Math.random() - 0.5;
    px[i * 4] = n + toByte(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s);
    px[i * 4 + 1] = n + toByte(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s);
    px[i * 4 + 2] = n + toByte(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s);
    px[i * 4 + 3] = 255;
  }
}

function bake(url: string, key: string): Promise<Baked | null> {
  return new Promise<Baked | null>((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.onload = () => {
      try {
        const h = height();
        const canvas = document.createElement('canvas');
        canvas.width = W;
        canvas.height = h;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return resolve(null);
        const k = Math.max(W / img.naturalWidth, h / img.naturalHeight);
        const dw = img.naturalWidth * k;
        const dh = img.naturalHeight * k;
        ctx.drawImage(img, (W - dw) / 2, (h - dh) / 2, dw, dh);
        const data = ctx.getImageData(0, 0, W, h);
        soften(data.data, W, h);
        ctx.putImageData(data, 0, 0);
        const rows = W * Math.max(1, Math.round(h * 0.04));
        const sum = [0, 0, 0];
        for (let i = 0; i < rows; i++) for (let c = 0; c < 3; c++) sum[c] += data.data[i * 4 + c];
        resolve({ src: canvas.toDataURL('image/png'), top: `rgb(${sum.map((v) => Math.round(v / rows)).join(', ')})` });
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
export function useBakedArt(url: string | undefined): Baked | null | undefined {
  const key = url ? keyOf(url) : '';
  const [out, setOut] = useState<{ key: string; art: Baked | null } | null>(() => (ready.has(key) ? { key, art: ready.get(key)! } : null));
  useEffect(() => {
    if (!url) return setOut(null);
    let alive = true;
    let p = cache.get(key);
    if (!p) cache.set(key, (p = bake(url, key)));
    void p.then((art) => alive && setOut({ key, art }));
    return () => {
      alive = false;
    };
  }, [url, key]);
  return out?.key === key ? out.art : undefined;
}
