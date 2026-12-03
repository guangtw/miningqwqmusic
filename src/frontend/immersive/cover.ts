import * as THREE from 'three';

/**
 * 封面 → 细沙浮雕的素材：
 * - color：256² 封面本身，线性采样；
 * - relief：N×N 浮雕高度，按画面明暗起伏，柔化过；
 * - palette：给天空、地平线、歌词光晕用的几种颜色。
 * 图床不给跨域读像素时，用封面主色合成一张渐变，场景照常成形。
 */

export interface CoverPalette {
  /** 封面的平均色 */
  avg: THREE.Color;
  /** 最饱满、偏亮的颜色：地平线和歌词光晕 */
  accent: THREE.Color;
  /** 压得很暗、带封面色相的颜色：天顶 */
  deep: THREE.Color;
  /** 封面左上、右上、左下、右下四块的平均色：背景的四团色雾 */
  quads: THREE.Color[];
}

export interface CoverArt {
  /** 256² 封面色 */
  color: THREE.DataTexture;
  /** N×N 浮雕高度 */
  relief: THREE.DataTexture;
  palette: CoverPalette;
  /** true：真的读到了封面像素 */
  real: boolean;
}

const COLOR = 256;

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('cover'));
    img.src = url;
  });
}

function blur(src: Float32Array, n: number, sigma: number) {
  const r = Math.ceil(sigma * 2.5);
  const k: number[] = [];
  let sum = 0;
  for (let i = -r; i <= r; i++) {
    const w = Math.exp(-(i * i) / (2 * sigma * sigma));
    k.push(w);
    sum += w;
  }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  const tmp = new Float32Array(n * n);
  const out = new Float32Array(n * n);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      let v = 0;
      for (let i = -r; i <= r; i++) v += src[y * n + Math.min(n - 1, Math.max(0, x + i))] * k[i + r];
      tmp[y * n + x] = v;
    }
  }
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      let v = 0;
      for (let i = -r; i <= r; i++) v += tmp[Math.min(n - 1, Math.max(0, y + i)) * n + x] * k[i + r];
      out[y * n + x] = v;
    }
  }
  return out;
}

function quadsFrom(data: Uint8ClampedArray): THREE.Color[] {
  const sum = [0, 1, 2, 3].map(() => [0, 0, 0, 0]);
  for (let y = 0; y < COLOR; y += 2) {
    for (let x = 0; x < COLOR; x += 2) {
      const q = (y < COLOR / 2 ? 0 : 2) + (x < COLOR / 2 ? 0 : 1);
      const i = (y * COLOR + x) * 4;
      sum[q][0] += data[i];
      sum[q][1] += data[i + 1];
      sum[q][2] += data[i + 2];
      sum[q][3]++;
    }
  }
  return sum.map(([r, g, b, n]) => new THREE.Color().setRGB(r / n / 255, g / n / 255, b / n / 255, THREE.SRGBColorSpace));
}

function paletteFrom(data: Uint8ClampedArray): Omit<CoverPalette, 'quads'> {
  let r = 0;
  let g = 0;
  let b = 0;
  let best = -1;
  const accent = new THREE.Color(0.9, 0.55, 0.35);
  const hsl = { h: 0, s: 0, l: 0 };
  const c = new THREE.Color();
  let n = 0;
  // 隔几个像素取一次就够定色板，免得换歌时在主线程上逐像素算 HSL
  for (let i = 0; i < data.length; i += 4 * 7) {
    n++;
    r += data[i];
    g += data[i + 1];
    b += data[i + 2];
    c.setRGB(data[i] / 255, data[i + 1] / 255, data[i + 2] / 255, THREE.SRGBColorSpace);
    c.getHSL(hsl, THREE.SRGBColorSpace);
    const score = hsl.s * (1 - Math.abs(hsl.l - 0.55) * 1.6);
    if (score > best) {
      best = score;
      accent.copy(c);
    }
  }
  const avg = new THREE.Color().setRGB(r / n / 255, g / n / 255, b / n / 255, THREE.SRGBColorSpace);
  // 封面几乎没颜色（黑白照）时，地平线退回唱片行的暖灯色
  accent.getHSL(hsl, THREE.SRGBColorSpace);
  if (best < 0.12) accent.setHSL(0.07, 0.62, 0.6, THREE.SRGBColorSpace);
  else accent.setHSL(hsl.h, Math.min(0.85, Math.max(0.45, hsl.s)), Math.min(0.66, Math.max(0.5, hsl.l)), THREE.SRGBColorSpace);
  avg.getHSL(hsl, THREE.SRGBColorSpace);
  const deep = new THREE.Color().setHSL(hsl.h, Math.min(0.5, hsl.s * 0.8 + 0.08), 0.045, THREE.SRGBColorSpace);
  return { avg, accent, deep };
}

/** 读不到封面像素时：用主色合成一张有层次的渐变，保证点阵依然有浮雕 */
function synth(tint: { h: number; s: number }) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = COLOR;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  const g = ctx.createRadialGradient(COLOR * 0.38, COLOR * 0.34, 4, COLOR * 0.5, COLOR * 0.5, COLOR * 0.75);
  g.addColorStop(0, `hsl(${tint.h} ${tint.s}% 72%)`);
  g.addColorStop(0.45, `hsl(${tint.h} ${tint.s}% 42%)`);
  g.addColorStop(1, `hsl(${(tint.h + 18) % 360} ${Math.max(20, tint.s - 20)}% 12%)`);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, COLOR, COLOR);
  return canvas;
}

export async function loadCoverArt(url: string | undefined, tint: { h: number; s: number }, grid: number): Promise<CoverArt> {
  let canvas: HTMLCanvasElement | null = null;
  let real = false;
  if (url) {
    try {
      const img = await loadImage(url);
      canvas = document.createElement('canvas');
      canvas.width = canvas.height = COLOR;
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      // 非正方形封面取中间的正方形
      const s = Math.min(img.naturalWidth, img.naturalHeight) || 1;
      ctx.drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, 0, 0, COLOR, COLOR);
      ctx.getImageData(0, 0, 1, 1); // 跨域被污染时这里抛错
      real = true;
    } catch {
      canvas = null;
    }
  }
  if (!canvas) canvas = synth(tint);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  const data = ctx.getImageData(0, 0, COLOR, COLOR).data;

  // 颜色：整张 256² 封面，线性采样，每粒沙取它所在那一点的颜色
  const rgba = new Uint8Array(COLOR * COLOR * 4);
  rgba.set(data);
  // 浮雕：先缩到 n×n 取每格平均亮度，再柔化一下，让起伏顺着画面的形体走，而不是跟着噪点乱跳；再拉开对比
  const n = grid;
  const lum = new Float32Array(n * n);
  const cnt = new Float32Array(n * n);
  for (let y = 0; y < COLOR; y++) {
    const ty = Math.min(n - 1, Math.floor((y / COLOR) * n));
    for (let x = 0; x < COLOR; x++) {
      const tx = Math.min(n - 1, Math.floor((x / COLOR) * n));
      const i = (y * COLOR + x) * 4;
      lum[ty * n + tx] += (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255;
      cnt[ty * n + tx]++;
    }
  }
  for (let i = 0; i < lum.length; i++) lum[i] /= cnt[i];
  const broad = blur(lum, n, n / 28);
  const fine = blur(lum, n, 0.8);
  const soft = new Float32Array(n * n);
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < soft.length; i++) {
    soft[i] = broad[i] * 0.6 + fine[i] * 0.4;
    lo = Math.min(lo, soft[i]);
    hi = Math.max(hi, soft[i]);
  }
  const span = Math.max(0.08, hi - lo);
  const hdata = new Uint8Array(n * n * 4);
  for (let i = 0; i < soft.length; i++) {
    const v = Math.round(Math.pow((soft[i] - lo) / span, 0.85) * 255);
    hdata[i * 4] = hdata[i * 4 + 1] = hdata[i * 4 + 2] = v;
    hdata[i * 4 + 3] = 255;
  }
  const tex = (buf: Uint8Array, size: number) => {
    const t = new THREE.DataTexture(buf, size, size, THREE.RGBAFormat);
    t.flipY = true;
    t.magFilter = THREE.LinearFilter;
    t.minFilter = THREE.LinearFilter;
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    t.needsUpdate = true;
    return t;
  };
  const relief = tex(hdata, n);
  const color = tex(rgba, COLOR);
  color.colorSpace = THREE.SRGBColorSpace;

  return { color, relief, palette: { ...paletteFrom(data), quads: quadsFrom(data) }, real };
}
