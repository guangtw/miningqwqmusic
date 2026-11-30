import { describe, expect, it } from 'vitest';
import { heightMap, sampleCells, squareGrid } from '../../src/frontend/lib/stage';

// 沉浸舞台的几何和起伏（docs/immersive-stage-spec.md 第 1、2 条）

describe('the record is a square grid of square dots', () => {
  it('is an absolutely even right-angle grid cut to a circle, with no jitter', () => {
    const g = squareGrid(140);
    expect(g.cell).toBeCloseTo(2 / 140, 9);
    // 每个点都落在格心上
    for (let i = 0; i < g.count; i++) {
      for (const v of [g.cells[i * 2], g.cells[i * 2 + 1]]) {
        const k = (v + 1) / g.cell - 0.5;
        expect(Math.abs(k - Math.round(k))).toBeLessThan(1e-4);
      }
    }
    // 一格一个点：个数约等于圆的面积 / 格面积
    const expected = (Math.PI * 1) / (g.cell * g.cell);
    expect(g.count / expected).toBeGreaterThan(0.97);
    expect(g.count / expected).toBeLessThan(1.04);
    // 关于中心对称：整张图裁成圆，没有偏到一边
    let sx = 0, sy = 0;
    for (let i = 0; i < g.count; i++) {
      sx += g.cells[i * 2];
      sy += g.cells[i * 2 + 1];
    }
    expect(Math.abs(sx / g.count)).toBeLessThan(1e-6);
    expect(Math.abs(sy / g.count)).toBeLessThan(1e-6);
  });
});

describe('relief comes from the cover brightness', () => {
  const N = 128;
  /** 一张亮的圆点在左上、其余是暗的封面 */
  function lum() {
    const a = new Float32Array(N * N);
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) a[y * N + x] = Math.hypot(x - 40, y - 40) < 18 ? 0.95 : 0.1;
    return a;
  }

  it('is blurred (neighbours rise together), higher where the cover is bright and toward the centre, and lands at zero on the label edge', () => {
    const { h } = heightMap(lum());
    const at = (x: number, y: number) => h[y * N + x];
    expect(Math.max(...h)).toBeLessThanOrEqual(1.0001);
    expect(Math.min(...h)).toBeGreaterThanOrEqual(0);
    // 亮的地方高
    expect(at(40, 40)).toBeGreaterThan(at(88, 88) + 0.3);
    // 越靠中心越高（同样暗的两处，中间那处高）
    expect(at(64, 90)).toBeGreaterThan(at(64, 120));
    // 标签沿收到 0
    expect(at(64, 0)).toBeLessThan(0.02);
    // 模糊过：相邻像素之间没有尖刺
    let jump = 0;
    for (let y = 1; y < N; y++) for (let x = 1; x < N; x++) jump = Math.max(jump, Math.abs(at(x, y) - at(x - 1, y)), Math.abs(at(x, y) - at(x, y - 1)));
    expect(jump).toBeLessThan(0.12);
  });

  it('gives every dot of the disc its height and slope from the cover; there is no vinyl ring, the whole disc is the cover', () => {
    const map = heightMap(lum());
    const grid = squareGrid(120);
    const S = 256;
    // 封面：左上一块亮的，其余暗
    const px = new Uint8ClampedArray(S * S * 4);
    for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) px.fill(Math.hypot(x - 80, y - 80) < 36 ? 240 : 40, (y * S + x) * 4, (y * S + x) * 4 + 3);
    const src = { px, soft: new Float32Array(48 * 48 * 3).fill(40), ...map, bg: document.createElement('canvas'), accent: [1, 0.8, 0.6] as [number, number, number] };
    const set = sampleCells(grid, src);
    let hMax = 0, bright = 0, outerBright = 0;
    for (let i = 0; i < grid.count; i++) {
      const x = grid.cells[i * 2], y = grid.cells[i * 2 + 1];
      hMax = Math.max(hMax, set.geo[i * 3]);
      const l = set.col[i * 3];
      if (l > 150) {
        bright++;
        // 亮块在封面左上（唱片坐标 y 朝上），一直铺到外圈：外圈不是黑胶
        expect(x).toBeLessThan(0);
        expect(y).toBeGreaterThan(0);
        if (Math.hypot(x, y) > 0.6) outerBright++;
      }
    }
    expect(hMax).toBeGreaterThan(0.5);
    expect(bright).toBeGreaterThan(50);
    expect(outerBright).toBeGreaterThan(10);
  });

  it('without a cover the whole disc is a plain warm grey', () => {
    const grid = squareGrid(120);
    const set = sampleCells(grid, null);
    for (let i = 0; i < grid.count; i++) {
      const r = Math.hypot(grid.cells[i * 2], grid.cells[i * 2 + 1]);
      const lum = (set.col[i * 3] + set.col[i * 3 + 1] + set.col[i * 3 + 2]) / 3;
      if (r < 0.85) expect(lum).toBeGreaterThan(55);
    }
  });
});
