/** 日间唱机 · 青瓷。OKLab 里选色、调色，封面不参与背景的形状。 */
type Lab = [number, number, number];
type Swatch = { count: number; weight: number; color: Lab };
type Palette = { main: Lab; accent?: Lab };

const chroma = ([, a, b]: Lab) => Math.hypot(a, b);
const hue = ([, a, b]: Lab) => Math.atan2(b, a);

/** 在整张封面上投票。避开边缘的孤立色点，也不让一小行高饱和度的字抢掉主色。 */
export function selectPalette([l, a, b]: Float32Array[], rgba: Uint8ClampedArray, width: number): Palette {
  const bins = new Map<number, Swatch>();
  const solid = (i: number) => rgba[i * 4 + 3] >= 144;
  const similar = (i: number, j: number) =>
    solid(j) && (l[i] - l[j]) ** 2 + 1.8 * ((a[i] - a[j]) ** 2 + (b[i] - b[j]) ** 2) < 0.0048;
  for (let i = 0; i < l.length; i++) {
    if (!solid(i) || l[i] < 0.28 || l[i] > 0.957) continue;
    const c = Math.hypot(a[i], b[i]);
    if (c < 0.016) continue;
    let neighbors = 0;
    if (i % width && similar(i, i - 1)) neighbors++;
    if (i % width !== width - 1 && similar(i, i + 1)) neighbors++;
    if (i >= width && similar(i, i - width)) neighbors++;
    if (i + width < l.length && similar(i, i + width)) neighbors++;
    if (neighbors < 2) continue;
    // 20° 一组，跨过 ±180° 的颜色归入同一个桶。
    const key = (Math.round(Math.atan2(b[i], a[i]) * 9 / Math.PI) + 18) % 18;
    const bin = bins.get(key) ?? { count: 0, weight: 0, color: [0, 0, 0] };
    const weight = neighbors * c ** 1.7 * (1 - 0.42 * Math.abs(l[i] - 0.665));
    bin.count++;
    bin.weight += weight;
    bin.color[0] += l[i] * weight;
    bin.color[1] += a[i] * weight;
    bin.color[2] += b[i] * weight;
    bins.set(key, bin);
  }
  const swatches = [...bins.values()].filter(bin => bin.count >= l.length * 0.002);
  for (const { color, weight } of swatches) {
    for (let j = 0; j < 3; j++) color[j] /= weight;
  }
  const main = swatches.sort((x, y) => y.weight - x.weight)[0]?.color;
  if (!main) return { main: [0.65, 0, 0] };

  // 辅色允许很小，但与主色至少隔约 60°，只用在明亮的留白里。
  const score = (s: Swatch) => chroma(s.color) * s.count ** 0.19;
  const accent = swatches
    .filter(s => s.color[0] > 0.58 && Math.cos(hue(s.color) - hue(main)) < 0.5)
    .sort((x, y) => score(y) - score(x))[0]?.color;
  return { main, accent };
}

function ramp(t: number) {
  const x = Math.min(1, Math.max(0, t));
  return x * x * (3 - 2 * x);
}

function mix(x: Lab, y: Lab, t: number): Lab {
  return [x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t];
}

function curve(a: Lab, b: Lab, c: Lab, d: Lab, t: number) {
  const mid = mix(b, c, t);
  return mix(mix(mix(a, b, t), mid, t), mix(mid, mix(c, d, t), t), t);
}

function pigments(sample: Lab | undefined, limit: number) {
  const angle = sample ? hue(sample) : 0;
  const gain = sample ? Math.min(1, chroma(sample) / limit) : 0;
  return (light: number, saturation: number, offset = 0): Lab => [
    light, saturation * gain * Math.cos(angle + offset), saturation * gain * Math.sin(angle + offset),
  ];
}

/** 首页。封套的主色往侧栏和右缘展开，明亮的辅色留给标题一侧。
 * 列表方向的渐隐仍由房间原有的天光层完成。夜间留深底色，避免压暗封面本身。
 */
export function homeLight({ main, accent }: Palette, width: number, height: number, night: boolean, write: (i: number, color: Lab) => void) {
  const base = pigments(main, 0.072);
  const echo = pigments(accent, 0.075);
  const side = night ? base(0.243, 0.038, 0.32) : base(0.889, 0.048, 0.34);
  const sleeve = night ? base(0.358, 0.083, 0.1) : base(0.789, 0.089, 0.09);
  const paper = night ? base(0.215, 0.019) : base(0.969, 0.014);
  const text = night ? echo(0.265, 0.036) : echo(0.948, 0.032);
  const edge = night ? base(0.312, 0.058, -0.35) : base(0.862, 0.065, -0.34);
  for (let row = 0; row < height; row++) {
    const y = row / (height - 1);
    const left = curve(side, sleeve, paper, paper, y);
    const record = curve(sleeve, sleeve, edge, paper, y);
    const title = curve(paper, text, text, paper, y);
    const right = curve(edge, paper, edge, side, y);
    for (let col = 0; col < width; col++) {
      const x = col / (width - 1);
      const color = x < 0.33 ? mix(left, record, ramp(x / 0.33))
        : x < 0.72 ? mix(record, title, ramp((x - 0.33) / 0.39))
        : mix(title, right, ramp((x - 0.72) / 0.28));
      write(row * width + col, color);
    }
  }
}

/** 沿着唱片、留白、歌词、外侧各走一条平滑的明暗曲线，再横向衔接。没有局部光源。 */
export function porcelain({ main, accent }: Palette, width: number, height: number, write: (i: number, color: Lab) => void) {
  const base = pigments(main, 0.073);
  const light = pigments(accent, 0.065);
  const chalk = light(0.986, 0.011), milk = light(0.968, 0.026, -0.11);
  const sky = base(0.893, 0.056, 0.155), blue = base(0.845, 0.073, 0.04), aqua = base(0.902, 0.053, -0.24);
  const mint = base(0.947, 0.033, -0.32), ice = base(0.967, 0.023), cloud = base(0.976, 0.012), pool = base(0.874, 0.054, -0.22);
  const columns = Array.from({ length: width }, (_, col) => {
    const x = col / (width - 1);
    return {
      left: ramp((x + 0.03) / 0.64), right: ramp((x - 0.49) / 0.61), join: ramp((x - 0.32) / 0.33),
      reflected: curve(ice, cloud, sky, aqua, ramp(x * 0.95 + 0.015)),
    };
  });
  for (let row = 0; row < height; row++) {
    const y = row / (height - 1);
    const v = ramp(y * 0.81 + 0.08);
    const deck = curve(sky, blue, ice, ice, v);
    const space = curve(cloud, ice, milk, cloud, y);
    const words = curve(mix(ice, chalk, 0.25), chalk, mix(milk, chalk, 0.45), mint, v);
    const edge = curve(ice, sky, mint, pool, y);
    for (let col = 0; col < width; col++) {
      const { left, right, join, reflected } = columns[col];
      const surface = mix(mix(deck, space, left), mix(words, edge, right), join);
      write(row * width + col, mix(surface, reflected, 0.11 + 0.13 * v));
    }
  }
}
