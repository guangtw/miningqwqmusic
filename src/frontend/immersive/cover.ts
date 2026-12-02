import * as THREE from 'three';

/**
 * 封面 → 粒子场的素材：
 * - color：N×N 马赛克色，每块砖取格内的平均色；
 * - relief：N×N 浮雕高度，按画面明暗起伏；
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
}

export interface CoverArt {
  /** N×N，每格一块马赛克的平均色 */
  color: THREE.DataTexture;
  /** N×N，每格的浮雕高度 */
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

function paletteFrom(data: Uint8ClampedArray): CoverPalette {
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

  // 马赛克：每一格取格内像素的平均色（不是取中心点，免得一格被一根细线染了色）
  const n = grid;
  const tileRgb = new Float32Array(n * n * 3);
  const tileLum = new Float32Array(n * n);
  const cnt = new Float32Array(n * n);
  for (let y = 0; y < COLOR; y++) {
    const ty = Math.min(n - 1, Math.floor((y / COLOR) * n));
    for (let x = 0; x < COLOR; x++) {
      const tx = Math.min(n - 1, Math.floor((x / COLOR) * n));
      const i = (y * COLOR + x) * 4;
      const t = ty * n + tx;
      tileRgb[t * 3] += data[i];
      tileRgb[t * 3 + 1] += data[i + 1];
      tileRgb[t * 3 + 2] += data[i + 2];
      cnt[t]++;
    }
  }
  const rgba = new Uint8Array(n * n * 4);
  for (let t = 0; t < n * n; t++) {
    const r = tileRgb[t * 3] / cnt[t];
    const g = tileRgb[t * 3 + 1] / cnt[t];
    const b = tileRgb[t * 3 + 2] / cnt[t];
    rgba[t * 4] = r;
    rgba[t * 4 + 1] = g;
    rgba[t * 4 + 2] = b;
    rgba[t * 4 + 3] = 255;
    tileLum[t] = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  }
  // 浮雕：格子亮度轻微模糊一下，让起伏顺着画面的形体走，而不是逐格乱跳；再拉开对比
  const soft = blur(tileLum, n, Math.max(0.6, n / 80));
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < soft.length; i++) {
    soft[i] = soft[i] * 0.75 + tileLum[i] * 0.25;
    lo = Math.min(lo, soft[i]);
    hi = Math.max(hi, soft[i]);
  }
  const span = Math.max(0.08, hi - lo);
  const hdata = new Uint8Array(n * n * 4);
  for (let i = 0; i < soft.length; i++) {
    const v = Math.round(Math.pow((soft[i] - lo) / span, 0.9) * 255);
    hdata[i * 4] = hdata[i * 4 + 1] = hdata[i * 4 + 2] = v;
    hdata[i * 4 + 3] = 255;
  }
  const tex = (buf: Uint8Array) => {
    const t = new THREE.DataTexture(buf, n, n, THREE.RGBAFormat);
    t.flipY = true;
    t.magFilter = THREE.NearestFilter;
    t.minFilter = THREE.NearestFilter;
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    t.needsUpdate = true;
    return t;
  };
  const relief = tex(hdata);
  const color = tex(rgba);
  color.colorSpace = THREE.SRGBColorSpace;

  return { color, relief, palette: paletteFrom(data), real };
}
