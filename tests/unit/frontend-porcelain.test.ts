import { describe, expect, it } from 'vitest';
import { porcelain, selectPalette } from '@/src/frontend/lib/porcelain';

type Lab = [number, number, number];
const sea: Lab = [0.79, -0.064, -0.028];
const sand: Lab = [0.74, 0.04, 0.09];
const gray: Lab = [0.6, 0, 0];

function sample(pixel: (x: number, y: number) => Lab | null) {
  const width = 64;
  const rgba = new Uint8ClampedArray(width * width * 4);
  const planes = Array.from({ length: 3 }, () => new Float32Array(width * width));
  for (let i = 0; i < width * width; i++) {
    const color = pixel(i % width, Math.floor(i / width));
    rgba[4 * i + 3] = color ? 255 : 0;
    (color ?? sand).forEach((v, j) => planes[j][i] = v);
  }
  return selectPalette(planes, rgba, width);
}

describe('日间普通唱机 · 青瓷', () => {
  it('保留连成片的小面积辅色，不采透明像素和孤立噪点', () => {
    const palette = sample((x, y) => x < 16 ? null : x >= 60 && y < 8 ? sand : sea);
    expect(palette.main[1]).toBeCloseTo(sea[1]);
    expect(palette.accent?.[2]).toBeCloseTo(sand[2]);
    const scattered = sample((x, y) => x < 16 ? null : x % 3 === 0 && y % 3 === 0 ? sand : sea);
    expect(scattered.accent).toBeUndefined();
  });

  it('灰阶和全透明封面只保留明暗', () => {
    for (const input of [gray, null]) {
      const colors: Lab[] = [];
      porcelain(sample(() => input), 16, 20, (i, c) => { colors[i] = c; });
      expect(colors).toHaveLength(320);
      expect(colors.every(([, a, b]) => a === 0 && b === 0)).toBe(true);
      expect(colors[0][0]).toBeLessThan(colors[8][0]);
    }
  });

  it('相同配色重排后不复制封面的图案，横竖屏中心保持一致', () => {
    const a = sample(x => x < 8 ? sand : sea);
    const b = sample(x => x >= 56 ? sand : sea);
    expect(a).toEqual(b);
    const render = (width: number, height: number) => {
      const colors: Lab[] = [];
      porcelain(a, width, height, (i, c) => { colors[i] = c; });
      expect(colors.every(([l]) => l >= 0.84 && l < 1)).toBe(true);
      return colors[(colors.length - 1) / 2];
    };
    expect(render(65, 41)).toEqual(render(41, 65));
  });
});
