// 沉浸舞台：一张 WebGL 画布，一条 rAF。舞台不分深浅色，始终是暗场里的一张光点唱片。
//
// 画面（从后往前）：
// 1. 背景：封面缩成很小的图、再放大成一片柔和的色场，极慢地流；唱片背后一圈逆光。
//    在 1/4 分辨率的离屏缓冲里画，再放大到屏幕，加一点点颗粒把暗部色带打散。
// 2. 唱片：几万个大小一样的光点，规规矩矩排在一圈圈「唱纹」上——圈距和圈上的点距相等，每圈错开一个黄金角，
//    所以整张盘的点是均匀铺开的，没有疏密、没有成团、也没有放射状的条纹，远看是一张连续的图，近看是一层细密的网点。
//    中间圆标是封面，外圈是黑胶，标签沿和外沿各一道淡淡的亮圈。
//    光点有真的光照：各向异性高光（Kajiya-Kay）沿唱纹切线算，就是黑胶上那两道跟着光走、跟着唱片歪的亮楔。
//    「正在放的那一圈」：一道很淡的细光圈，像唱针的位置，随歌曲进度从外圈慢慢走到标签边。
//    唱片差不多正对着人、只往后仰一点，慢慢转（暂停时像唱机一样慢慢停下、往后靠一点）。
//    指针悬在唱片上时那一片微微抬起、变亮；按下去唱片往里一沉，从按下的地方推出一圈波；拖动可以把唱片掰歪，松手按弹簧弹回。
//    鼓点：唱片往前轻轻一送、中心微微鼓起；强拍时一圈淡光从标签沿顺着唱纹往外走。鼓点先过弹簧，没有闪。
//    换歌：旧唱片转着滑出画面，新唱片从另一边滑进来落位，封面从中心往外显影。
// 3. 倒影（宽屏）：同一批点按台面镜像再画一遍，很淡，离台面越远越淡。

export interface StageOptions {
  /** 手机：点少一档 */
  phone: boolean;
  /** 减少动态效果：唱片不转、不起伏、镜头不动，换歌只换颜色 */
  still: boolean;
}

/** split：宽屏，唱片在左、歌词在右；stack：竖屏，唱片在上、歌词在下 */
export type StageLayout = 'split' | 'stack';

export interface FrameInput {
  /** 鼓点包络 0~1 */
  kick: number;
  /** 强拍（小节第一拍）包络 0~1 */
  accent: number;
  /** 这一段的整体能量 0~1，安静的段落动得少一点 */
  energy: number;
  /** 歌曲进度 0~1：「正在放的那一圈」的位置 */
  progress: number;
  playing: boolean;
}

const RIPPLES = 4;
/** 唱片中心离台面的高度（唱片半径 1） */
const LIFT = 1.025;
/** 基础姿态：往后仰一点（上沿离人远），宽屏时再朝歌词那边侧一点 */
const BASE_PITCH = -0.2;
const BASE_YAW_SPLIT = 0.2;
/** 圆标半径（唱片半径 1） */
const LABEL_R = 0.42;
/** 中心轴孔 */
const HOLE_R = 0.035;
/** 唱针走的范围：从引入槽到标签外一点 */
const GROOVE_OUT = 0.955;
const GROOVE_IN = LABEL_R + 0.045;
const GOLDEN = Math.PI * (3 - Math.sqrt(5));

// ---------------- 着色器 ----------------

const QUAD_VS = `
attribute vec2 a_p;
varying vec2 v_uv;
void main() { v_uv = a_p * 0.5 + 0.5; gl_Position = vec4(a_p, 0.0, 1.0); }`;

const BG_FS = `
precision mediump float;
varying vec2 v_uv;
uniform sampler2D u_a;
uniform sampler2D u_b;
uniform float u_mix;
uniform float u_time;
uniform float u_glow;
uniform float u_aspect;
uniform vec2 u_par;
uniform vec3 u_halo;
uniform float u_rest;
float h(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float n(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h(i), h(i + vec2(1.0, 0.0)), f.x), mix(h(i + vec2(0.0, 1.0)), h(i + vec2(1.0, 1.0)), f.x), f.y);
}
void main() {
  vec2 p = (v_uv - 0.5 + u_par) * vec2(u_aspect, 1.0);
  float t = u_time;
  // 只有一层很低频、很慢的扭动：色块在变，但看不出纹理
  vec2 q = vec2(n(p * 0.9 + vec2(0.0, t * 0.02)), n(p * 0.9 + vec2(5.2, 1.3) - t * 0.018));
  float a = t * 0.01;
  mat2 R = mat2(cos(a), -sin(a), sin(a), cos(a));
  vec2 uv = R * (p * 0.5) + (q - 0.5) * 0.35 + 0.5;
  vec3 c = mix(texture2D(u_a, uv).rgb, texture2D(u_b, uv).rgb, u_mix);
  float l = dot(c, vec3(0.299, 0.587, 0.114));
  vec3 cd = mix(vec3(l), c, 1.05);
  float top = smoothstep(0.0, 1.0, v_uv.y);
  vec3 col = cd * (0.05 + 0.22 * top * top);
  // 唱片背后的逆光：轮廓外一圈柔光 + 中间一团很淡的光；鼓点时只亮一点点
  vec2 hp = (v_uv - u_halo.xy) * vec2(u_aspect, 1.0);
  float hd = length(hp);
  float R0 = u_halo.z;
  float ring = exp(-pow((hd - R0) / (R0 * 0.7), 2.0));
  float core = exp(-hd * hd / (R0 * R0 * 3.0));
  col += mix(vec3(l), c, 1.25) * (ring * 0.2 + core * 0.08) * (1.0 + u_glow * 0.12) * (1.0 - u_rest * 0.3);
  gl_FragColor = vec4(col, 1.0);
}`;

const POST_FS = `
precision mediump float;
varying vec2 v_uv;
uniform sampler2D u_tex;
uniform float u_time;
float h(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
void main() {
  vec3 c = texture2D(u_tex, v_uv).rgb;
  vec2 d = v_uv - 0.5;
  c *= 1.0 - dot(d, d) * 0.85;
  // 一点点颗粒，只为把暗部 8 位色带打散，肉眼看不出
  c += (h(gl_FragCoord.xy + fract(u_time * 7.0) * 113.0) - 0.5) * 2.0 / 255.0;
  gl_FragColor = vec4(c, 1.0);
}`;

const DISC_VS = `
precision highp float;
attribute vec2 a_polar;
attribute vec3 a_old;
attribute vec3 a_new;
uniform mat4 u_vp;
uniform mat4 u_model;
uniform vec3 u_eye;
uniform vec3 u_light;
uniform vec3 u_tint;
uniform float u_spin;
uniform float u_kick;
uniform float u_wipe;
uniform float u_assemble;
uniform float u_scale;
uniform float u_size;
uniform float u_mirror;
uniform float u_alpha;
uniform float u_rest;
uniform float u_play;
uniform vec3 u_hover;
uniform vec4 u_rip[${RIPPLES}];
varying vec3 v_col;
varying float v_alpha;
const float LR = ${LABEL_R.toFixed(3)};
void main() {
  float r = a_polar.x;
  float th = a_polar.y + u_spin;
  vec2 xy = vec2(cos(th), sin(th)) * r;
  // 鼓点时中心微微鼓起；一圈圈推出去的波（强拍从标签沿、按下从按下的那一点）
  float hgt = u_kick * 0.045 * pow(1.0 - r, 2.0);
  float glow = 0.0;
  for (int i = 0; i < ${RIPPLES}; i++) {
    vec4 rp = u_rip[i];
    if (rp.x >= 0.0) {
      bool center = rp.z == 0.0 && rp.w == 0.0;
      float d = (center ? r - LR : length(xy - rp.zw)) - rp.x * 0.55;
      float wave = rp.y * exp(-d * d * 110.0) * exp(-rp.x * 1.5);
      hgt += wave * 0.03;
      glow += wave;
    }
  }
  // 指针悬着的那一片抬起来一点
  vec2 hv = xy - u_hover.xy;
  float near = exp(-dot(hv, hv) * 6.0) * u_hover.z;
  hgt += near * 0.05;
  vec3 local = vec3(xy, hgt);

  // 入场：整张盘从略大、往回转一点、往后一点的位置旋进来落位，中心先到。不散开，没有随机
  float k = clamp(u_assemble * 1.7 - r * 0.6, 0.0, 1.0);
  float e = 1.0 - pow(1.0 - k, 3.0);
  float sw = 1.0 - e;
  float sa = th - sw * 1.1;
  float sr = r * (1.0 + sw * 0.28);
  local = mix(vec3(cos(sa) * sr, sin(sa) * sr, -sw * 0.5), local, e);

  vec4 world = u_model * vec4(local, 1.0);
  if (u_mirror > 0.0) world.y = -world.y;
  vec4 clip = u_vp * world;
  gl_Position = clip;

  // 换歌：新封面从中心往外显影
  float w = smoothstep(r - 0.06, r + 0.02, u_wipe);
  vec3 col = mix(a_old, a_new, w);
  col += vec3(1.0, 0.94, 0.84) * exp(-(r - u_wipe) * (r - u_wipe) * 400.0) * step(u_wipe, 1.1) * 0.18;

  // 光照：法线、唱纹切线都随唱片姿态转。各向异性高光是黑胶上两道跟着光走的亮楔，只在黑胶上
  mat3 m = mat3(u_model);
  vec3 N = normalize(m * vec3(0.0, 0.0, 1.0));
  vec3 T = normalize(m * vec3(-sin(th), cos(th), 0.0));
  vec3 V = normalize(u_eye - world.xyz);
  vec3 H = normalize(u_light + V);
  float tH = dot(T, H);
  float s = sqrt(max(0.0, 1.0 - tH * tH));
  float vinyl = smoothstep(LR + 0.01, LR + 0.03, r);
  float spec = (pow(s, 110.0) * 0.5 + pow(s, 14.0) * 0.045) * vinyl * (1.0 - u_rest * 0.3) * (1.0 + u_kick * 0.25);
  float diff = 0.8 + 0.2 * max(0.0, dot(N, u_light));
  vec3 sheen = mix(vec3(0.95, 0.93, 0.9), u_tint, 0.2);
  // 正在放的那一圈：唱针的位置
  float play = exp(-pow((r - u_play) / 0.008, 2.0)) * vinyl * 0.22 * (1.0 - u_rest * 0.5);
  col = col * diff * (1.0 + glow * 0.18 + near * 0.3) + sheen * (spec + glow * 0.05 + near * 0.035 + play);

  gl_PointSize = max(1.0, u_size * u_scale / clip.w);
  float a = e * u_alpha * smoothstep(${HOLE_R.toFixed(3)}, ${(HOLE_R + 0.01).toFixed(3)}, r);
  if (u_mirror > 0.0) a *= 0.12 * u_mirror * smoothstep(1.3, 0.0, -world.y);
  v_col = col;
  v_alpha = a;
}`;

/** 圆点：实心、边缘柔一点；点和点之间留一道细缝，所以是「网点」而不是糊成一片 */
const DOT_FS = `
precision mediump float;
varying vec3 v_col;
varying float v_alpha;
void main() {
  float l = length(gl_PointCoord - 0.5) * 2.0;
  float m = (1.0 - smoothstep(0.62, 1.0, l)) * v_alpha;
  if (m < 0.004) discard;
  gl_FragColor = vec4(v_col * m, m);
}`;

// ---------------- 小工具 ----------------

type GL = WebGLRenderingContext;
type V3 = [number, number, number];

function compile(gl: GL, vs: string, fs: string) {
  const prog = gl.createProgram()!;
  for (const [type, src] of [
    [gl.VERTEX_SHADER, vs],
    [gl.FRAGMENT_SHADER, fs],
  ] as const) {
    const sh = gl.createShader(type)!;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(sh) || 'shader');
    gl.attachShader(prog, sh);
  }
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(gl.getProgramInfoLog(prog) || 'link');
  const loc: Record<string, WebGLUniformLocation | null> = {};
  const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS) as number;
  for (let i = 0; i < n; i++) {
    const name = gl.getActiveUniform(prog, i)!.name.replace(/\[0\]$/, '');
    loc[name] = gl.getUniformLocation(prog, name);
  }
  const attr = (name: string) => gl.getAttribLocation(prog, name);
  return { prog, loc, attr };
}
type Program = ReturnType<typeof compile>;

/** 透视投影 + 镜头平移（sx, sy 是 NDC 里的平移量）：唱片不一定在画面正中，镜头还是正对着它，没有斜着看的变形 */
function perspective(out: Float32Array, fovy: number, aspect: number, near: number, far: number, sx: number, sy: number) {
  const f = 1 / Math.tan(fovy / 2);
  out.fill(0);
  out[0] = f / aspect;
  out[5] = f;
  out[8] = -sx;
  out[9] = -sy;
  out[10] = (far + near) / (near - far);
  out[11] = -1;
  out[14] = (2 * far * near) / (near - far);
}

function lookAt(out: Float32Array, e: number[], c: number[]) {
  let zx = e[0] - c[0], zy = e[1] - c[1], zz = e[2] - c[2];
  let l = Math.hypot(zx, zy, zz);
  zx /= l; zy /= l; zz /= l;
  let xx = zz, xz = -zx;
  const xy = 0;
  l = Math.hypot(xx, xz) || 1;
  xx /= l; xz /= l;
  const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
  out[0] = xx; out[1] = yx; out[2] = zx; out[3] = 0;
  out[4] = xy; out[5] = yy; out[6] = zy; out[7] = 0;
  out[8] = xz; out[9] = yz; out[10] = zz; out[11] = 0;
  out[12] = -(xx * e[0] + xy * e[1] + xz * e[2]);
  out[13] = -(yx * e[0] + yy * e[1] + yz * e[2]);
  out[14] = -(zx * e[0] + zy * e[1] + zz * e[2]);
  out[15] = 1;
}

function multiply(out: Float32Array, a: Float32Array, b: Float32Array) {
  for (let i = 0; i < 4; i++)
    for (let j = 0; j < 4; j++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + j] * b[i * 4 + k];
      out[i * 4 + j] = s;
    }
}

/** 唱片的模型矩阵：先绕 X 仰、再绕 Y 侧、再绕视线方向微微转，缩放后平移到 (x, y, z) */
function discModel(out: Float32Array, pitch: number, yaw: number, roll: number, s: number, x: number, y: number, z: number) {
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const cr = Math.cos(roll), sr = Math.sin(roll);
  // R = Ry * Rx * Rz
  const r00 = cy * cr + sy * sp * sr, r01 = -cy * sr + sy * sp * cr, r02 = sy * cp;
  const r10 = cp * sr, r11 = cp * cr, r12 = -sp;
  const r20 = -sy * cr + cy * sp * sr, r21 = sy * sr + cy * sp * cr, r22 = cy * cp;
  out[0] = r00 * s; out[1] = r10 * s; out[2] = r20 * s; out[3] = 0;
  out[4] = r01 * s; out[5] = r11 * s; out[6] = r21 * s; out[7] = 0;
  out[8] = r02 * s; out[9] = r12 * s; out[10] = r22 * s; out[11] = 0;
  out[12] = x; out[13] = y; out[14] = z; out[15] = 1;
}

function project(vp: Float32Array, p: V3): [number, number] {
  const x = vp[0] * p[0] + vp[4] * p[1] + vp[8] * p[2] + vp[12];
  const y = vp[1] * p[0] + vp[5] * p[1] + vp[9] * p[2] + vp[13];
  const w = vp[3] * p[0] + vp[7] * p[1] + vp[11] * p[2] + vp[15];
  return [x / w, y / w];
}

function apply(m: Float32Array, p: V3): V3 {
  return [m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13], m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14]];
}

const smooth = (from: number, to: number, dt: number, tau: number) => to + (from - to) * Math.exp(-dt / tau);
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const easeIn = (x: number) => x * x * x;
const easeOut = (x: number) => 1 - Math.pow(1 - x, 3);
/** 带一点点过冲的落位 */
const easeOutBack = (x: number) => {
  const c = 0.9;
  return 1 + (c + 1) * Math.pow(x - 1, 3) + c * Math.pow(x - 1, 2);
};
/** 橡皮筋：越往外拉越拉不动 */
const rubber = (x: number, lim: number) => (x * lim) / (lim + Math.abs(x));

/** 弹簧（阻尼比 < 1，松手会略微过冲再回来）：固定小步长积分，掉帧时也稳 */
class Spring {
  x = 0;
  v = 0;
  constructor(public k: number, public zeta: number) {}
  step(target: number, dt: number) {
    const c = 2 * this.zeta * Math.sqrt(this.k);
    let left = dt;
    while (left > 1e-4) {
      const h = Math.min(left, 1 / 240);
      this.v += (this.k * (target - this.x) - c * this.v) * h;
      this.x += this.v * h;
      left -= h;
    }
    return this.x;
  }
}


interface CoverData {
  /** 每个点的颜色 RGB */
  colors: Uint8Array;
  /** 背景用的糊图（64×64） */
  bg: HTMLCanvasElement;
  accent: [number, number, number];
}

interface Swap {
  start: number;
  dir: 1 | -1;
}

const SWAP_OUT = 0.75;
const SWAP_IN_DELAY = 0.2;
const SWAP_IN = 1.05;

/** 点阵：一圈圈唱纹，圈距 = 圈上的点距 = step；每圈的起点错开一个黄金角，整张盘的点均匀、不成辐条 */
function grooveLattice(step: number) {
  const out: number[] = [];
  let ring = 0;
  for (let r = HOLE_R + step * 0.5; r <= 1 + 1e-6; r += step, ring++) {
    const n = Math.max(6, Math.round((Math.PI * 2 * r) / step));
    const off = ring * GOLDEN;
    for (let j = 0; j < n; j++) out.push(r, off + (j / n) * Math.PI * 2);
  }
  return new Float32Array(out);
}

/** 唱片上每个点的底色（0~255）：label 是 256×256 的封面像素（没有就是素标） */
function discColors(polar: Float32Array, label: Uint8ClampedArray | null, tint: V3): Uint8Array {
  const n = polar.length / 2;
  const out = new Uint8Array(n * 3);
  const S = 256;
  for (let i = 0; i < n; i++) {
    const r = polar[i * 2];
    const th = polar[i * 2 + 1];
    let cr: number, cg: number, cb: number;
    if (r < LABEL_R) {
      if (label) {
        // 封面居中铺满圆标；唱片的 y 朝上，图片的 y 朝下
        const u = (Math.cos(th) * r) / (2 * LABEL_R) + 0.5;
        const v = 0.5 - (Math.sin(th) * r) / (2 * LABEL_R);
        const x = Math.min(S - 1, Math.max(0, Math.round(u * (S - 1))));
        const y = Math.min(S - 1, Math.max(0, Math.round(v * (S - 1))));
        const o = (y * S + x) * 4;
        // 点和点之间有缝，整体会比原图暗一点，这里提回来一些
        cr = Math.min(255, 8 + label[o] * 1.08);
        cg = Math.min(255, 8 + label[o + 1] * 1.08);
        cb = Math.min(255, 10 + label[o + 2] * 1.08);
      } else {
        cr = cg = 46;
        cb = 50;
      }
      // 标签靠外沿稍暗，像纸贴在胶上
      const edge = 1 - 0.16 * Math.max(0, (r / LABEL_R - 0.82) / 0.18);
      cr *= edge; cg *= edge; cb *= edge;
    } else {
      // 黑胶：几圈很宽、很淡的明暗（宽到点阵采得住，不会出摩尔纹）+ 三道曲目间的空白槽；靠标签那几圈带一点封面色
      const g = (r - LABEL_R) / (1 - LABEL_R);
      let v = 17 + 5 * Math.sin(g * Math.PI * 2 * 9) + 3 * Math.sin(g * Math.PI * 2 * 3.3 + 1.1);
      for (const gap of [0.62, 0.74, 0.86]) if (Math.abs(r - gap) < 0.006) v *= 0.55;
      const warm = 0.22 * Math.max(0, 1 - g * 3);
      cr = v * (1 - warm) + tint[0] * 90 * warm;
      cg = v * (1 - warm) + tint[1] * 90 * warm;
      cb = (v + 3) * (1 - warm) + tint[2] * 90 * warm;
    }
    // 标签沿、外沿各一道淡淡的亮圈；外沿那道带一点厚度感
    const ring = Math.max(Math.exp(-(((r - LABEL_R) / 0.008) ** 2)) * 0.5, Math.exp(-(((r - 0.992) / 0.01) ** 2)) * 0.36);
    out[i * 3] = cr + (215 - cr) * ring;
    out[i * 3 + 1] = cg + (212 - cg) * ring;
    out[i * 3 + 2] = cb + (206 - cb) * ring;
  }
  return out;
}

// ---------------- 舞台 ----------------

export class RecordStage {
  private gl: GL;
  private bg!: Program;
  private post!: Program;
  private disc!: Program;
  private quad!: WebGLBuffer;
  private polar!: WebGLBuffer;
  /** 正在显示（或换歌时正在滑走）的那张 */
  private colOut!: WebGLBuffer;
  /** 新封面 */
  private colNew!: WebGLBuffer;
  /** 一张素标的唱片：换歌时新唱片先以它滑进来，封面到了再显影 */
  private colBase!: WebGLBuffer;
  /** 素标唱片的颜色（WebGL1 读不回缓冲，留一份） */
  private blank!: Uint8Array;
  /** 换歌后新唱片的显影从素标开始，显影完之前一直这样 */
  private newFromBase = false;
  private bgTexA!: WebGLTexture;
  private bgTexB!: WebGLTexture;
  private fbo!: WebGLFramebuffer;
  private fboTex!: WebGLTexture;
  private fboSize = [0, 0];

  private count = 0;
  /** 点距（唱片半径 1） */
  private step: number;
  /** 唱片上每个点的 (r, θ)，算封面颜色时要用 */
  private polarData!: Float32Array;

  private dpr: number;
  private width = 1;
  private height = 1;
  private proj = new Float32Array(16);
  private view = new Float32Array(16);
  private vp = new Float32Array(16);
  private model = new Float32Array(16);
  private modelOut = new Float32Array(16);

  private start = performance.now();
  private last = 0;
  private spin = 0;
  private spinV = 0;
  private wipe = 2;
  private bgMix = 1;
  private assemble = 0;
  /** 鼓点、强拍再过一道弹簧：输入怎么跳，画面都是顺的 */
  private kickS = new Spring(90, 0.85);
  private accentS = new Spring(60, 0.9);
  private energyS = 0.6;
  private playR = GROOVE_OUT;
  private rest = 0;
  /** 背景流动用的「舞台时间」：暂停时走得慢 */
  private flowT = 0;
  private ripples = new Float32Array(RIPPLES * 4);
  private noRipples = new Float32Array(RIPPLES * 4).fill(-1);
  private rippleAt: number[] = Array(RIPPLES).fill(-1e9);
  private rippleStrength: number[] = Array(RIPPLES).fill(0);
  private rippleXY: number[] = Array(RIPPLES * 2).fill(0);
  private rippleNext = 0;
  private accent: V3 = [1, 0.8, 0.55];
  private coverSeq = 0;
  private swap: Swap | null = null;
  /** 换歌途中到的封面先放着，等新唱片落位后再显影 */
  private pendingCover: CoverData | null = null;

  // ---- 交互 ----
  private layout: StageLayout = 'split';
  private bare = false;
  /** 布局参数平滑过渡：横移、竖移、大小 */
  private lay = { sx: 0, sy: 0, ry: 0.6, yaw: BASE_YAW_SPLIT, init: false };
  /** 台面倒影：宽屏有，竖屏没有（倒影会落在歌词后面） */
  private reflect = 1;
  /** 指针（-1~1，y 向下）和它的平滑值，用来做视差 */
  private pointer = { x: 0, y: 0, tx: 0, ty: 0, inside: false };
  private hover = { x: 0, y: 0, amt: 0, on: false };
  private press = new Spring(220, 0.5);
  private pressOn = false;
  private tiltX = new Spring(70, 0.52);
  private tiltY = new Spring(70, 0.52);
  private drag: { on: boolean; x0: number; y0: number; px: number; py: number; lx: number; ly: number; lt: number; vx: number; vy: number } | null = null;
  /** 屏幕上唱片的中心、两条半轴（NDC），命中测试和背景光晕用 */
  private screenDisc = { cx: 0, cy: 0, ax: [1, 0], ay: [0, 1], r: 0.3 };
  /** 镜头的方位角、仰角（弧度）和强拍时的前推量，给 DOM 那一层（歌词）用，和唱片同一个镜头 */
  private cam = { az: 0, el: 0, push: 0 };

  // 自适应画质：前几秒按帧时间降像素比，只降不升
  private perf = { frames: 0, sum: 0, level: 0 };

  lost = false;
  /** 调试：单独关掉某一层 */
  debug: { noBg?: boolean; noDisc?: boolean } = {};
  onLost?: () => void;

  static create(canvas: HTMLCanvasElement, opts: StageOptions): RecordStage | null {
    const attrs: WebGLContextAttributes = { alpha: false, antialias: false, depth: false, stencil: false, premultipliedAlpha: true, powerPreference: 'high-performance', preserveDrawingBuffer: false };
    const gl = (canvas.getContext('webgl2', attrs) || canvas.getContext('webgl', attrs)) as GL | null;
    if (!gl) return null;
    try {
      return new RecordStage(canvas, gl, opts);
    } catch (e) {
      console.warn('[stage] init failed', e);
      return null;
    }
  }

  private constructor(private canvas: HTMLCanvasElement, gl: GL, private opts: StageOptions) {
    this.gl = gl;
    // 直径上约 180 / 130 个点：点距在桌面上约 3 像素，手机上约 2.5 个 CSS 像素
    this.step = 2 / (opts.phone ? 130 : 180);
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (opts.still) this.assemble = 1;
    this.init();
    canvas.addEventListener('webglcontextlost', this.handleLost);
  }

  private handleLost = (e: Event) => {
    e.preventDefault();
    this.lost = true;
    this.onLost?.();
  };

  private init() {
    const gl = this.gl;
    this.bg = compile(gl, QUAD_VS, BG_FS);
    this.post = compile(gl, QUAD_VS, POST_FS);
    this.disc = compile(gl, DISC_VS, DOT_FS);

    this.quad = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);

    const pd = grooveLattice(this.step);
    this.count = pd.length / 2;
    this.polarData = pd;
    this.polar = this.buffer(pd);
    const blank = discColors(pd, null, this.accent);
    this.blank = blank;
    this.colOut = this.buffer(blank, gl.DYNAMIC_DRAW);
    this.colNew = this.buffer(blank, gl.DYNAMIC_DRAW);
    this.colBase = this.buffer(blank);

    const dark = document.createElement('canvas');
    dark.width = dark.height = 4;
    const c = dark.getContext('2d')!;
    c.fillStyle = '#26242a';
    c.fillRect(0, 0, 4, 4);
    this.bgTexA = this.texture(dark);
    this.bgTexB = this.texture(dark);

    this.fbo = gl.createFramebuffer()!;
    this.fboTex = gl.createTexture()!;
    this.resize();
  }

  private buffer(data: ArrayBufferView, usage: number = this.gl.STATIC_DRAW) {
    const gl = this.gl;
    const b = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, data, usage);
    return b;
  }

  private texture(src: TexImageSource, tex = this.gl.createTexture()!) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    // 64×64 是 2 的幂，WebGL1 也能镜像重复：流场把采样点推到封面外面时不会出硬边
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.MIRRORED_REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.MIRRORED_REPEAT);
    return tex;
  }

  resize() {
    const gl = this.gl;
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width * this.dpr));
    const h = Math.max(1, Math.round(rect.height * this.dpr));
    if (w === this.width && h === this.height && this.fboSize[0]) return;
    this.width = this.canvas.width = w;
    this.height = this.canvas.height = h;
    const fw = Math.max(32, Math.round(rect.width / 4));
    const fh = Math.max(32, Math.round(rect.height / 4));
    this.fboSize = [fw, fh];
    gl.bindTexture(gl.TEXTURE_2D, this.fboTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, fw, fh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.fboTex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  setLayout(layout: StageLayout, bare: boolean) {
    this.layout = layout;
    this.bare = bare;
  }

  /**
   * 换封面。dir 不为 0 时是换歌：旧唱片朝 -dir 方向转着滑走，新唱片从 dir 那边滑进来落位，
   * 封面到了以后从中心往外显影；dir 为 0（第一次、同一首换了封面）只在原地显影
   */
  setCover(url: string | undefined, dir: -1 | 0 | 1 = 0) {
    const seq = ++this.coverSeq;
    if (dir && !this.opts.still && this.assemble >= 1) this.beginSwap(dir);
    if (!url) return;
    loadCover(url, this.polarData).then((data) => {
      if (!data || seq !== this.coverSeq || this.lost) return;
      if (this.swap && this.now() - this.swap.start < SWAP_IN_DELAY + SWAP_IN * 0.35) {
        // 新唱片还在半路：先换背景，封面等它快落位时再显影
        this.pendingCover = data;
        this.applyBackground(data);
        return;
      }
      this.applyCover(data);
    });
  }

  private beginSwap(dir: 1 | -1) {
    const gl = this.gl;
    this.pendingCover = null;
    // 正在显示的那张拿去滑走（上一张还没显影完就又换了，就当它显影完了）；新唱片先是一张素标
    if (!this.newFromBase) [this.colOut, this.colNew] = [this.colNew, this.colOut];
    gl.bindBuffer(gl.ARRAY_BUFFER, this.colNew);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.blank);
    this.newFromBase = true;
    this.swap = { start: this.now(), dir };
    this.wipe = -0.05;
  }

  private applyBackground(data: CoverData) {
    [this.bgTexA, this.bgTexB] = [this.bgTexB, this.bgTexA];
    this.texture(data.bg, this.bgTexB);
    this.accent = data.accent;
    this.bgMix = this.opts.still ? 1 : 0;
  }

  private applyCover(data: CoverData, background = true) {
    const gl = this.gl;
    if (!this.newFromBase) [this.colOut, this.colNew] = [this.colNew, this.colOut];
    gl.bindBuffer(gl.ARRAY_BUFFER, this.colNew);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, data.colors);
    if (background) this.applyBackground(data);
    this.wipe = this.opts.still ? 2 : -0.05;
  }

  /** 打开面板：唱片从后仰着、略大、往回转一点的样子旋进来落位 */
  intro() {
    if (this.opts.still) return;
    this.assemble = 0;
    this.tiltX.x = -0.55;
    this.tiltX.v = 0;
    this.tiltY.x = 0;
  }

  /** 从中心（或唱片上的某一点）推出一圈波 */
  pulse(strength: number, x = 0, y = 0) {
    if (this.opts.still) return;
    const i = this.rippleNext++ % RIPPLES;
    this.rippleAt[i] = this.now();
    this.rippleStrength[i] = strength;
    this.rippleXY[i * 2] = x;
    this.rippleXY[i * 2 + 1] = y;
  }

  /** NDC → 唱片上的局部坐标（按屏幕上的椭圆近似，唱片基本正对人，够准） */
  private toDisc(nx: number, ny: number): [number, number] {
    const s = this.screenDisc;
    const dx = nx - s.cx, dy = ny - s.cy;
    const det = s.ax[0] * s.ay[1] - s.ax[1] * s.ay[0] || 1e-6;
    return [(dx * s.ay[1] - dy * s.ay[0]) / det, (s.ax[0] * dy - s.ax[1] * dx) / det];
  }

  /** 屏幕坐标（像素）是不是落在唱片上 */
  hit(clientX: number, clientY: number) {
    const rect = this.canvas.getBoundingClientRect();
    const [u, v] = this.toDisc(((clientX - rect.left) / rect.width) * 2 - 1, 1 - ((clientY - rect.top) / rect.height) * 2);
    return Math.hypot(u, v) < 1.04;
  }

  /** 指针移动（像素）。没按着时只做视差和悬停 */
  pointerMove(clientX: number, clientY: number) {
    const rect = this.canvas.getBoundingClientRect();
    const nx = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ny = 1 - ((clientY - rect.top) / rect.height) * 2;
    this.pointer.tx = nx;
    this.pointer.ty = -ny;
    this.pointer.inside = true;
    const [u, v] = this.toDisc(nx, ny);
    this.hover.on = Math.hypot(u, v) < 1.05;
    if (this.hover.on) {
      this.hover.x = u;
      this.hover.y = v;
    }
    const d = this.drag;
    if (d) {
      const now = performance.now();
      const dt = Math.max(1, now - d.lt) / 1000;
      const ax = ((clientY - d.y0) / rect.height) * 2.4;
      const ay = ((clientX - d.x0) / rect.width) * 2.8;
      // 这一帧的角速度，松手时当惯性
      d.vx = d.vx * 0.5 + ((ax - d.lx) / dt) * 0.5;
      d.vy = d.vy * 0.5 + ((ay - d.ly) / dt) * 0.5;
      d.lx = ax;
      d.ly = ay;
      d.lt = now;
      if (Math.hypot(clientX - d.x0, clientY - d.y0) > 4) d.on = true;
    }
  }

  pointerLeave() {
    this.pointer.inside = false;
    this.pointer.tx = 0;
    this.pointer.ty = 0;
    this.hover.on = false;
  }

  /** 手机陀螺仪（-1~1，y 向下）：只改视差的目标值，和指针走同一套平滑，不多画任何东西。拖着唱片时以手指为准 */
  gyro(x: number, y: number) {
    if (this.drag) return;
    this.pointer.tx = x;
    this.pointer.ty = y;
  }

  /** 按下：在唱片上就开始拖；返回是否命中唱片 */
  pointerDown(clientX: number, clientY: number) {
    if (!this.hit(clientX, clientY)) return false;
    this.pressOn = true;
    const rect = this.canvas.getBoundingClientRect();
    const [u, v] = this.toDisc(((clientX - rect.left) / rect.width) * 2 - 1, 1 - ((clientY - rect.top) / rect.height) * 2);
    this.pulse(0.7, u, v);
    this.drag = { on: false, x0: clientX, y0: clientY, px: this.tiltX.x, py: this.tiltY.x, lx: 0, ly: 0, lt: performance.now(), vx: 0, vy: 0 };
    return true;
  }

  /** 松手：带着拖动的角速度弹回基础姿态。返回这次是不是拖动（不是的话算一次点击） */
  pointerUp() {
    this.pressOn = false;
    const d = this.drag;
    this.drag = null;
    if (!d) return false;
    if (d.on) {
      this.tiltX.v = Math.max(-6, Math.min(6, d.vx));
      this.tiltY.v = Math.max(-6, Math.min(6, d.vy));
    }
    return d.on;
  }

  get dragging() {
    return !!this.drag?.on;
  }

  /** 视差量（-1~1）、镜头方位角/仰角/前推：给 DOM 那一层（歌词）用，和唱片同一个镜头 */
  get parallax() {
    const c = this.cam;
    return { x: this.pointer.x, y: this.pointer.y, tiltX: this.tiltX.x - this.basePitch(), tiltY: this.tiltY.x - this.lay.yaw, az: c.az, el: c.el, push: c.push };
  }

  private basePitch() {
    return BASE_PITCH - this.rest * 0.09;
  }

  private now() {
    return (performance.now() - this.start) / 1000;
  }


  /** 画一帧 */
  frame(input: FrameInput) {
    if (this.lost) return;
    const gl = this.gl;
    const t = this.now();
    const dt = Math.min(0.1, Math.max(0.001, t - (this.last || t - 1 / 60)));
    this.last = t;
    this.adapt(dt);
    const still = this.opts.still;
    const playing = input.playing;

    // 唱机一样：放歌时慢慢转起来，暂停时慢慢停下、往后靠一点、暗一点
    this.rest = smooth(this.rest, playing ? 0 : 1, dt, playing ? 0.35 : 0.8);
    this.spinV = smooth(this.spinV, playing && !still ? 0.2 : 0, dt, playing ? 0.9 : 1.6);
    this.spin += this.spinV * dt;
    this.flowT += dt * (still ? 0 : 1 - this.rest * 0.6);
    if (this.wipe < 1.3) this.wipe += dt / 1.3;
    if (this.bgMix < 1) this.bgMix = Math.min(1, this.bgMix + dt / 1.6);
    if (this.assemble < 1) this.assemble = Math.min(1, this.assemble + dt / 1.5);
    const kick = Math.max(0, this.kickS.step(still ? 0 : input.kick, dt));
    const accent = Math.max(0, this.accentS.step(still ? 0 : input.accent, dt));
    this.energyS = smooth(this.energyS, input.energy, dt, 1.5);
    // 唱针的位置：从外圈走到标签边；换歌回到外圈时也是滑过去的
    this.playR = smooth(this.playR, GROOVE_OUT - (GROOVE_OUT - GROOVE_IN) * clamp01(input.progress), dt, 0.6);
    const p = this.pointer;
    p.x = smooth(p.x, p.tx, dt, 0.45);
    p.y = smooth(p.y, p.ty, dt, 0.45);
    this.hover.amt = smooth(this.hover.amt, this.hover.on && !this.drag?.on && !still ? 1 : 0, dt, 0.25);

    // ---- 布局：宽屏唱片在左偏中、竖屏唱片在上半；全屏时唱片大一点。先按像素算，再换成镜头平移和距离 ----
    const aspect = this.width / this.height;
    const split = this.layout === 'split';
    const L = this.lay;
    const W = this.width, Hh = this.height;
    let rPx: number, cxPx: number, cyPx: number;
    if (split) {
      rPx = Math.min(0.3 * Hh, 0.2 * W) * (this.bare ? 1.1 : 1);
      cxPx = 0.31 * W;
      cyPx = (this.bare ? 0.5 : 0.47) * Hh;
    } else {
      rPx = Math.min(0.39 * W, 0.2 * Hh) * (this.bare ? 1.08 : 1);
      cxPx = 0.5 * W;
      cyPx = this.bare ? 0.36 * Hh : 0.09 * Hh + rPx;
    }
    const target = { sx: (cxPx * 2) / W - 1, sy: 1 - (cyPx * 2) / Hh, ry: (rPx * 2) / Hh, yaw: split ? BASE_YAW_SPLIT : 0 };
    if (!L.init) Object.assign(L, target, { init: true });
    const lt = 0.45;
    L.sx = smooth(L.sx, target.sx, dt, lt);
    L.sy = smooth(L.sy, target.sy, dt, lt);
    L.ry = smooth(L.ry, target.ry, dt, lt);
    L.yaw = smooth(L.yaw, target.yaw, dt, lt);
    this.reflect = smooth(this.reflect, split ? 1 : 0, dt, lt);

    // ---- 姿态：基础姿态 + 指针视差（没拖时）/ 手拖（拖着时），松手弹簧回位 ----
    const d = this.drag;
    if (d?.on) {
      this.tiltX.x = d.px + rubber(d.lx, 0.75);
      this.tiltY.x = d.py + rubber(d.ly, 0.95);
      this.tiltX.v = this.tiltY.v = 0;
    } else {
      const par = still ? 0 : 1;
      this.tiltX.step(this.basePitch() + p.y * 0.07 * par, dt);
      this.tiltY.step(L.yaw + p.x * 0.11 * par, dt);
    }
    this.press.step(this.pressOn ? 1 : 0, dt);
    const pitch = this.tiltX.x;
    const yaw = this.tiltY.x;
    const roll = still ? 0 : Math.sin(t * 0.13) * 0.01;

    // ---- 镜头：几乎平视，跟指针轻轻反向偏一点；强拍时往前推一点点 ----
    const fov = 30 * (Math.PI / 180);
    const tanH = Math.tan(fov / 2);
    let dist = 1 / (L.ry * tanH);
    const intro = 1 - easeOut(this.assemble);
    const push = accent * 0.01 * (0.6 + this.energyS * 0.6);
    dist *= 1 + intro * 0.12 - push;
    const az = still ? 0 : -p.x * 0.05 + Math.sin(this.flowT * 0.05) * 0.02;
    const el = 0.1 + (still ? 0 : p.y * 0.035);
    this.cam.az = az;
    this.cam.el = el - 0.1;
    this.cam.push = push;
    const center: V3 = [0, LIFT, 0];
    const eye = [center[0] + dist * Math.cos(el) * Math.sin(az), center[1] + dist * Math.sin(el), center[2] + dist * Math.cos(el) * Math.cos(az)];
    perspective(this.proj, fov, aspect, 0.05, 60, L.sx, L.sy);
    lookAt(this.view, eye, center);
    multiply(this.vp, this.proj, this.view);

    // ---- 唱片的模型矩阵：鼓点往前轻轻一送、按下往里沉 ----
    const beat = (kick * 0.7 + accent * 0.3) * (0.55 + this.energyS * 0.6);
    const s = 1 + 0.008 * beat - 0.02 * this.press.x;
    const zPush = 0.03 * beat - 0.07 * this.press.x;
    let inX = 0, inYaw = 0, inAlpha = 1, outX = 0, outYaw = 0, outAlpha = 0, outSpin = 0, outDrop = 0;
    const sw = this.swap;
    if (sw) {
      const age = t - sw.start;
      const po = clamp01(age / SWAP_OUT);
      const pi = clamp01((age - SWAP_IN_DELAY) / SWAP_IN);
      const SW = split ? 2.9 : 2.6;
      outX = -sw.dir * SW * easeIn(po);
      outYaw = -sw.dir * 0.8 * easeIn(po);
      outDrop = -0.25 * easeIn(po);
      outSpin = 1.8 * po * po;
      outAlpha = 1 - clamp01((po - 0.55) / 0.45);
      inX = sw.dir * SW * (1 - easeOutBack(pi));
      inYaw = sw.dir * 0.7 * (1 - easeOut(pi));
      inAlpha = clamp01(pi / 0.3);
      if (this.pendingCover && pi > 0.35) {
        const c = this.pendingCover;
        this.pendingCover = null;
        this.applyCover(c, false);
      }
      if (po >= 1 && pi >= 1) this.swap = null;
    }
    if (!this.swap && this.newFromBase && this.wipe >= 1.25) this.newFromBase = false;
    discModel(this.model, pitch, yaw + inYaw, roll, s, center[0] + inX, center[1], center[2] + zPush);
    if (sw) discModel(this.modelOut, pitch, yaw + outYaw, roll, 1, center[0] + outX, center[1] + outDrop, center[2]);

    // 屏幕上的唱片：中心 + 两条半轴（NDC），给命中测试和背景光晕用
    const c0 = project(this.vp, apply(this.model, [0, 0, 0]));
    const cx1 = project(this.vp, apply(this.model, [1, 0, 0]));
    const cy1 = project(this.vp, apply(this.model, [0, 1, 0]));
    const SD = this.screenDisc;
    SD.cx = c0[0];
    SD.cy = c0[1];
    SD.ax = [cx1[0] - c0[0], cx1[1] - c0[1]];
    SD.ay = [cy1[0] - c0[0], cy1[1] - c0[1]];
    SD.r = Math.abs(SD.ay[1]) / 2;

    // 光从左上前方来；高光不随唱片转，随唱片歪
    const light: V3 = [-0.45, 0.75, 0.5];
    const ll = Math.hypot(...light);
    light[0] /= ll; light[1] /= ll; light[2] /= ll;

    // 1. 背景：画到小缓冲里
    gl.disable(gl.BLEND);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, this.fboSize[0], this.fboSize[1]);
    this.useQuad(this.bg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.bgTexA);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.bgTexB);
    const B = this.bg.loc;
    gl.uniform1i(B.u_a, 0);
    gl.uniform1i(B.u_b, 1);
    gl.uniform1f(B.u_mix, this.bgMix * this.bgMix * (3 - 2 * this.bgMix));
    gl.uniform1f(B.u_time, still ? 0 : this.flowT);
    gl.uniform1f(B.u_glow, beat);
    gl.uniform1f(B.u_aspect, aspect);
    gl.uniform2f(B.u_par, still ? 0 : p.x * 0.012, still ? 0 : -p.y * 0.01);
    // 光晕跟着唱片走（换歌时留在原位，不追着滑走的唱片跑）
    const hx = sw ? (L.sx + 1) / 2 : (c0[0] + 1) / 2;
    const hy = sw ? (L.sy + 1) / 2 : (c0[1] + 1) / 2;
    gl.uniform3f(B.u_halo, hx, hy, SD.r);
    gl.uniform1f(B.u_rest, this.rest);
    if (!this.debug.noBg) gl.drawArrays(gl.TRIANGLES, 0, 3);
    else { gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT); }

    // 2. 放大到屏幕 + 颗粒
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.width, this.height);
    this.useQuad(this.post);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.fboTex);
    gl.uniform1i(this.post.loc.u_tex, 0);
    gl.uniform1f(this.post.loc.u_time, t);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 3. 唱片和倒影：预乘 alpha 叠上去（普通混合，点和点不会叠成一团亮斑）
    if (this.debug.noDisc) return;
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const D = this.disc;
    gl.useProgram(D.prog);
    this.attrib(D.attr('a_polar'), this.polar, 2, gl.FLOAT, false);
    const U = D.loc;
    gl.uniformMatrix4fv(U.u_vp, false, this.vp);
    gl.uniform3f(U.u_eye, eye[0], eye[1], eye[2]);
    gl.uniform3f(U.u_light, ...light);
    gl.uniform3f(U.u_tint, ...this.accent);
    gl.uniform1f(U.u_rest, this.rest);
    gl.uniform1f(U.u_assemble, this.assemble);
    gl.uniform1f(U.u_scale, (1 / tanH) * (this.height / 2));
    // 点的直径和点距差不多，边缘柔一点：点和点之间只留一道细缝
    gl.uniform1f(U.u_size, this.step * 0.95);
    for (let i = 0; i < RIPPLES; i++) {
      const age = t - this.rippleAt[i];
      this.ripples[i * 4] = age < 2.5 ? age : -1;
      this.ripples[i * 4 + 1] = this.rippleStrength[i];
      this.ripples[i * 4 + 2] = this.rippleXY[i * 2];
      this.ripples[i * 4 + 3] = this.rippleXY[i * 2 + 1];
    }
    // 滑走的那张：只用旧颜色，不鼓、不起波
    if (sw && outAlpha > 0.002) {
      this.attrib(D.attr('a_old'), this.colOut, 3, gl.UNSIGNED_BYTE, true);
      this.attrib(D.attr('a_new'), this.colOut, 3, gl.UNSIGNED_BYTE, true);
      gl.uniformMatrix4fv(U.u_model, false, this.modelOut);
      gl.uniform1f(U.u_spin, this.spin + outSpin);
      gl.uniform1f(U.u_kick, 0);
      gl.uniform1f(U.u_wipe, 2);
      gl.uniform1f(U.u_alpha, outAlpha);
      gl.uniform1f(U.u_play, -1);
      gl.uniform3f(U.u_hover, 0, 0, 0);
      gl.uniform4fv(U.u_rip, this.noRipples);
      this.drawDisc();
    }
    this.attrib(D.attr('a_old'), this.newFromBase ? this.colBase : this.colOut, 3, gl.UNSIGNED_BYTE, true);
    this.attrib(D.attr('a_new'), this.colNew, 3, gl.UNSIGNED_BYTE, true);
    gl.uniformMatrix4fv(U.u_model, false, this.model);
    gl.uniform1f(U.u_spin, this.spin);
    gl.uniform1f(U.u_kick, beat);
    gl.uniform1f(U.u_wipe, this.wipe);
    gl.uniform1f(U.u_alpha, inAlpha);
    gl.uniform1f(U.u_play, sw ? -1 : this.playR);
    // 悬停点是唱片平面上（不随唱片转）的位置，着色器里比的也是转过之后的位置
    gl.uniform3f(U.u_hover, this.hover.x, this.hover.y, this.hover.amt);
    gl.uniform4fv(U.u_rip, this.ripples);
    this.drawDisc();
    gl.disableVertexAttribArray(D.attr('a_old'));
    gl.disableVertexAttribArray(D.attr('a_new'));
    gl.disableVertexAttribArray(D.attr('a_polar'));
  }

  /** 倒影 + 本体 */
  private drawDisc() {
    const gl = this.gl;
    const U = this.disc.loc;
    if (this.reflect > 0.01) {
      gl.uniform1f(U.u_mirror, this.reflect);
      gl.drawArrays(gl.POINTS, 0, this.count);
    }
    gl.uniform1f(U.u_mirror, 0);
    gl.drawArrays(gl.POINTS, 0, this.count);
  }

  private useQuad(p: Program) {
    const gl = this.gl;
    gl.useProgram(p.prog);
    this.attrib(p.attr('a_p'), this.quad, 2, gl.FLOAT, false);
  }

  private attrib(loc: number, buf: WebGLBuffer, size: number, type: number, norm: boolean) {
    if (loc < 0) return;
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, size, type, norm, 0, 0);
  }

  /** 前几秒里每 45 帧看一次平均帧时间，超过 22ms 就降一档像素比 */
  private adapt(dt: number) {
    const p = this.perf;
    if (p.level >= 5 || document.hidden) return;
    p.frames++;
    if (p.frames < 20) return; // 头几帧有编译、上传，不算
    p.sum += dt;
    if (p.frames < 65) return;
    const avg = p.sum / 45;
    p.frames = 20;
    p.sum = 0;
    if (avg < 0.022) {
      p.level = 5; // 够流畅，不再看了
      return;
    }
    p.level++;
    if (this.dpr > 1) {
      this.dpr = Math.max(1, this.dpr - 0.5);
      this.resize();
    } else p.level = 5;
  }

  destroy() {
    this.canvas.removeEventListener('webglcontextlost', this.handleLost);
    this.coverSeq++;
    // 不 loseContext：同一张画布再建舞台时（StrictMode 的二次挂载、换窄屏）拿到的还是这个上下文，丢了就再也画不出来
    const gl = this.gl;
    if (gl.isContextLost()) return;
    for (const p of [this.bg, this.post, this.disc]) gl.deleteProgram(p.prog);
    for (const b of [this.quad, this.polar, this.colOut, this.colNew, this.colBase]) gl.deleteBuffer(b);
    for (const t of [this.bgTexA, this.bgTexB, this.fboTex]) gl.deleteTexture(t);
    gl.deleteFramebuffer(this.fbo);
    // 真卸载（画布已经离开页面）时把上下文还给浏览器，来回切普通页 / 沉浸页不会攒下一堆上下文
    const canvas = this.canvas;
    setTimeout(() => {
      if (!canvas.isConnected) gl.getExtension('WEBGL_lose_context')?.loseContext();
    }, 0);
  }
}

/** 取封面：每个唱片点的颜色 + 背景糊图 + 一个主色 */
function loadCover(url: string, polar: Float32Array): Promise<CoverData | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.onload = () => {
      try {
        // 圆标：居中裁成正方形
        const S = 256;
        const label = document.createElement('canvas');
        label.width = label.height = S;
        const ctx = label.getContext('2d', { willReadFrequently: true })!;
        const iw = img.naturalWidth || S, ih = img.naturalHeight || S;
        const side = Math.min(iw, ih);
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, (iw - side) / 2, (ih - side) / 2, side, side, 0, 0, S, S);
        const px = ctx.getImageData(0, 0, S, S).data;
        // 主色：按饱和度加权的平均色
        let ar = 0, ag = 0, ab = 0, aw = 0;
        for (let o = 0; o < px.length; o += 4 * 37) {
          const mx = Math.max(px[o], px[o + 1], px[o + 2]);
          const mn = Math.min(px[o], px[o + 1], px[o + 2]);
          const w = (mx - mn) / 255 + 0.02;
          ar += px[o] * w; ag += px[o + 1] * w; ab += px[o + 2] * w; aw += w;
        }
        const m = Math.max(ar, ag, ab) / aw || 1;
        const accent: V3 = [ar / aw / m, ag / aw / m, ab / aw / m];
        const colors = discColors(polar, px, accent);
        // 背景：先缩到 6×6 再放大到 64×64，放大时的插值就是一次很便宜的大半径模糊
        const six = document.createElement('canvas');
        six.width = six.height = 6;
        six.getContext('2d')!.drawImage(label, 0, 0, 6, 6);
        const bg = document.createElement('canvas');
        bg.width = bg.height = 64;
        const bctx = bg.getContext('2d')!;
        bctx.imageSmoothingEnabled = true;
        bctx.imageSmoothingQuality = 'high';
        bctx.drawImage(six, 0, 0, 64, 64);
        resolve({ colors, bg, accent });
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}
