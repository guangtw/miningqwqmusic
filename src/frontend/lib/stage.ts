// 沉浸舞台：一张 WebGL 画布，一条 rAF。设计规范见 docs/immersive-stage-spec.md。
//
// 深夜的唱片行里，一张由封面光点组成的唱片，被一盏暖灯斜着照亮。整张圆盘就是封面，没有黑胶外圈（2026-11-30 用户定）。
//
// 画面（从后往前）：
// 1. 背景（1/4 分辨率离屏缓冲）：封面缩成很小的图再放大成一层很慢的低频色场；那盏灯在唱片左上方的墙上留一片暖光，
//    唱片在右下方投一道很软的影子。唱片的光点再以模糊的大光斑叠一遍，放大到屏幕后就是一层很淡的光晕，
//    远看相邻方块融成一片。放大时加暗角和一点点颗粒（只为打散色带）。
// 2. 唱片：直角方格网，一格一个方块，裁成圆。方块在唱片平面里（实例化的小四边形），跟着唱片转、跟着唱片歪。
//    - 整张圆盘是封面（每格按面积平均取色，再压一点局部明暗跳动，远看是图、不是马赛克），外沿一道细亮圈，中间一个小轴孔。
//    - 起伏：封面亮度模糊后当高度，加一点「越靠中心越高」，峰值不超过半径的 3%。
//      起伏不靠位移让人看见，靠光：每个方块按高度图的梯度得到法线，只有一盏暖色主光从左上方斜照，
//      漫反射 + 很弱的镜面反射。
//    - 方块近看是一块块小砖：边缘抗锯齿、带一点圆角；像素够大时朝灯的那两条边亮一点、背光的两条暗一点。
// 3. 节拍只碰三处，都有上限：起伏幅度呼吸 ±15%、封面亮度 +8%、强拍时镜头前推 1.5%。
// 4. 换歌：还是这一张唱片。每个方块的颜色和高度从旧封面平滑变到新封面，从中心往外错开推进（约 0.9 秒），
//    唱片顺势多转约 120°。

export interface StageOptions {
  /** 手机：格数少一档 */
  phone: boolean;
  /** 减少动态效果：唱片不转、没有节拍、镜头不动，换歌只做一次很短的颜色过渡 */
  still: boolean;
}

/** split：宽屏，唱片在左、歌词在右；stack：竖屏，唱片在上、歌词在下 */
export type StageLayout = 'split' | 'stack';

export interface FrameInput {
  /** 鼓点包络 0~1 */
  kick: number;
  /** 强拍（小节第一拍）包络 0~1 */
  accent: number;
  /** 这一段的整体能量 0~1 */
  energy: number;
  playing: boolean;
}

/** 中心轴孔 */
const HOLE_R = 0.026;
/** 起伏峰值（唱片半径 1） */
const AMP = 0.06;
/** 法线增益：起伏让光照出来，而不是靠把方块抬高 */
const NORMAL_GAIN = 2.1;
/** 节拍上限 */
const BREATH = 0.35;
const COVER_LIFT = 0.08;
const PUSH = 0.015;
/** 换歌：从中心到外沿的错开时间 + 每格自己的过渡时间 = 0.9 秒；顺势多转 120° */
const MORPH_STAGGER = 0.4;
const MORPH_CELL = 0.5;
const MORPH_SPIN = (Math.PI * 2) / 3;
/** 基础姿态：几乎正对人，上沿往后仰一点；宽屏时朝歌词那边侧一点（四分之三侧角） */
const BASE_PITCH = -0.1;
const BASE_YAW_SPLIT = 0.16;
const BASE_YAW_STACK = 0.06;
/** 转速（弧度/秒）：慢，封面看得清 */
const SPIN = 0.17;
/** 唯一的那盏灯：从左上前方斜照（世界坐标，唱片朝 +z） */
const LIGHT: V3 = norm3([-0.62, 0.56, 0.55]);
/** 灯光的颜色：暖 */
const LAMP: V3 = [1.0, 0.92, 0.8];
/** 封面高度图的边长 */
const HMAP = 128;
/** 地板在唱片下沿再往下一点（世界坐标，唱片半径 = 1） */
const FLOOR_Y = 1.1;

// ---------------- 着色器 ----------------

const QUAD_VS = `
attribute vec2 a_p;
varying vec2 v_uv;
void main() { v_uv = a_p * 0.5 + 0.5; gl_Position = vec4(a_p, 0.0, 1.0); }`;

/** 背景：低频色场 + 墙上的灯光 + 唱片的软影子。画在 1/4 分辨率里 */
const BG_FS = `
precision mediump float;
varying vec2 v_uv;
uniform sampler2D u_a;
uniform sampler2D u_b;
uniform float u_mix;
uniform float u_time;
uniform float u_aspect;
uniform vec2 u_par;
uniform vec3 u_disc;
uniform vec3 u_lamp;
uniform float u_rest;
uniform float u_floor;
uniform float u_floorOn;
float h(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float n(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h(i), h(i + vec2(1.0, 0.0)), f.x), mix(h(i + vec2(0.0, 1.0)), h(i + vec2(1.0, 1.0)), f.x), f.y);
}
void main() {
  vec2 p = (v_uv - 0.5 + u_par) * vec2(u_aspect, 1.0);
  float t = u_time;
  // 封面的颜色化成一层慢慢流动的光雾：两层不同尺度的扭动叠在一起，色块在墙上缓缓游走
  vec2 q = vec2(n(p * 0.9 + vec2(0.0, t * 0.03)), n(p * 0.9 + vec2(5.2, 1.3) - t * 0.026));
  vec2 q2 = vec2(n(p * 2.1 - vec2(t * 0.04, 3.1)), n(p * 2.1 + vec2(1.7, t * 0.035)));
  float a = t * 0.012;
  mat2 R = mat2(cos(a), -sin(a), sin(a), cos(a));
  vec2 uv = R * (p * 0.42) + (q - 0.5) * 0.55 + (q2 - 0.5) * 0.12 + 0.5;
  vec3 c = mix(texture2D(u_a, uv).rgb, texture2D(u_b, uv).rgb, u_mix);
  float l = dot(c, vec3(0.299, 0.587, 0.114));
  // 颜色压暗但留住饱和度：深夜里有颜色的雾，不是灰
  vec3 cd = max(mix(vec3(l), c, 1.35), 0.0);
  float top = smoothstep(-0.1, 1.0, v_uv.y);
  vec3 col = cd * (0.07 + 0.2 * top) * (1.0 - u_rest * 0.25);

  vec2 hp = (v_uv - u_disc.xy) * vec2(u_aspect, 1.0);
  float R0 = u_disc.z;
  // 那盏灯：从唱片左上方斜照下来的一道光束，光里有很淡的、慢慢移动的光纹
  vec2 S = vec2(-1.55, 2.1) * R0;
  vec2 rel = hp - S;
  vec2 dir = normalize(-S);
  float along = dot(rel, dir);
  float perp = dot(rel, vec2(-dir.y, dir.x));
  float wdt = 0.2 * R0 + max(along, 0.0) * 0.42;
  float beam = exp(-perp * perp / (wdt * wdt) * 1.4) * smoothstep(0.0, 0.9 * R0, along) * exp(-max(along, 0.0) / (3.2 * R0));
  float ang = perp / max(along, 0.05);
  float rays = 0.7 + 0.3 * n(vec2(ang * 6.0, t * 0.05)) + 0.15 * n(vec2(ang * 15.0 + 3.0, -t * 0.04));
  vec3 lampC = mix(u_lamp, u_lamp * (0.5 + c), 0.3);
  col += lampC * beam * rays * 0.3 * (1.0 - u_rest * 0.35);
  // 灯照在墙上的一片暖光
  vec2 lp = hp - vec2(-0.75, 0.8) * R0;
  float pool = exp(-dot(lp, lp) / (R0 * R0 * 4.0));
  col += lampC * pool * 0.12 * (1.0 - u_rest * 0.3);
  // 唱片身后被光照亮的一圈（逆光的轮廓光），颜色来自封面
  float rim = exp(-pow((length(hp) - R0 * 1.02) / (R0 * 0.22), 2.0));
  col += (0.35 * lampC + 0.65 * cd * 2.4) * rim * 0.09;
  // 远处失焦的光：几颗很大、很柔的光斑，颜色取自封面，慢慢地漂（缓冲是 1/4 分辨率，边自然是软的）
  vec2 bq = (v_uv - 0.5 + u_par * 0.5) * vec2(u_aspect, 1.0);
  for (int i = 0; i < 9; i++) {
    float fi = float(i);
    vec2 sd = vec2(h(vec2(fi, 1.31)), h(vec2(fi, 7.13)));
    vec2 bp = (sd - 0.5) * vec2(u_aspect * 1.05, 1.0);
    bp += vec2(sin(t * 0.045 + fi * 1.7), cos(t * 0.037 + fi * 2.3)) * 0.07;
    float rad = 0.035 + 0.06 * h(vec2(fi, 3.7));
    float d = length(bq - bp);
    float disk = smoothstep(rad, rad * 0.86, d);
    float edge = smoothstep(rad * 0.6, rad * 0.95, d) * disk;
    vec3 bc = mix(texture2D(u_a, sd).rgb, texture2D(u_b, sd).rgb, u_mix);
    bc = mix(bc, u_lamp, 0.35);
    float tw = 0.55 + 0.45 * sin(t * 0.21 + fi * 2.1);
    col += bc * (disk * 0.55 + edge * 0.6) * 0.075 * tw * (1.0 - u_rest * 0.4);
  }
  // 唱片的影子：灯在左上，影子落在右下，很软
  vec2 sp = hp - vec2(0.16, -0.2) * R0;
  float sh = 1.0 - smoothstep(R0 * 0.6, R0 * 1.5, length(sp));
  col *= 1.0 - sh * 0.5;
  // 地面：唱片下沿往下是一块黑色的亮面地板，地平线上有一道很淡的反光
  float fy = (v_uv.y - u_floor);
  float floorM = smoothstep(0.02, -0.12, fy);
  col = mix(col, col * 0.45, floorM * u_floorOn);
  col += lampC * exp(-fy * fy / 0.0006) * 0.035 * u_floorOn * exp(-abs(hp.x) / (R0 * 2.0));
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
  c *= 1.0 - dot(d, d) * 0.9;
  // 一点点颗粒，只为把暗部 8 位色带打散，肉眼看不出
  c += (h(gl_FragCoord.xy + fract(u_time * 7.0) * 113.0) - 0.5) * 1.6 / 255.0;
  gl_FragColor = vec4(c, 1.0);
}`;

/** 换歌进度：每格从中心往外错开，ease-in-out。CPU 那边（blendSets）用同一个公式 */
const MORPH_GLSL = `
float morphK(float r) {
  float k = clamp((u_morph - r * u_stagger) / u_dur, 0.0, 1.0);
  return k * k * (3.0 - 2.0 * k);
}`;

const DISC_VS = `
precision highp float;
attribute vec2 a_corner;
attribute vec2 a_cell;
attribute vec3 a_col0;
attribute vec3 a_col1;
attribute vec3 a_geo0;
attribute vec3 a_geo1;
uniform mat4 u_vp;
uniform mat4 u_model;
uniform mat3 u_rot;
uniform vec3 u_eye;
uniform vec3 u_light;
uniform vec3 u_lamp;
uniform vec2 u_spin;
uniform float u_cell;
uniform float u_px;
uniform float u_amp;
uniform float u_lift;
uniform float u_kd;
uniform float u_morph;
uniform float u_stagger;
uniform float u_dur;
uniform float u_alpha;
varying vec3 v_col;
varying vec2 v_uv;
varying float v_sz;
varying float v_a;
varying vec2 v_lq;
${MORPH_GLSL}
void main() {
  float r = length(a_cell);
  float k = morphK(r);
  vec3 albedo = mix(a_col0, a_col1, k);
  vec3 g = mix(a_geo0, a_geo1, k);
  // 转：网格整体转，方块也跟着转
  mat2 R = mat2(u_spin.x, u_spin.y, -u_spin.y, u_spin.x);
  vec2 c = R * a_cell;
  float hgt = g.x * u_amp;
  vec4 cc = u_vp * (u_model * vec4(c, hgt, 1.0));
  // 这一格在屏幕上有多少设备像素：格小时方块占满一点，免得缝隙闪
  float cellPx = u_cell * u_px / cc.w;
  float side = mix(0.88, 0.8, smoothstep(3.5, 8.0, cellPx));
  float sz = cellPx * side;
  // 四边形比方块大一个像素，抗锯齿的边才不会被裁掉
  vec2 uv = a_corner * (0.5 + 1.0 / max(sz, 1.0));
  vec4 world = u_model * vec4(c + R * uv * (u_cell * side), hgt, 1.0);
  gl_Position = u_vp * world;

  // 光：法线来自高度图的梯度，随唱片转、随唱片歪
  vec2 grad = R * g.yz * (u_amp * ${NORMAL_GAIN.toFixed(2)});
  vec3 N = normalize(u_rot * normalize(vec3(-grad, 1.0)));
  vec3 V = normalize(u_eye - world.xyz);
  vec3 H = normalize(u_light + V);
  // 漫反射按静止时正对的样子归一：平的地方就是封面本来的颜色
  float diff = 0.34 + u_kd * max(dot(N, u_light), 0.0);
  float spec = pow(max(dot(N, H), 0.0), 28.0) * 0.12;
  // 灯是一盏灯，不是平行光：唱片左上那一片亮一点
  vec2 lp = c - vec2(-0.8, 0.85);
  float pool = 1.0 - 0.2 * smoothstep(0.2, 2.2, length(lp));
  vec3 col = albedo * diff * pool * u_lamp * (1.0 + u_lift) + u_lamp * spec * pool;
  // 换歌：过渡的前沿是一圈从中心推开的光，扫过的地方换成新封面
  float front = k * (1.0 - k) * 4.0;
  col += (albedo * 0.55 + u_lamp * 0.25) * front * front * 0.7;
  // 唱片表面的两道流光：朝着灯的方向（和背着灯的方向）各一道放射状的亮纹，固定在灯那里，唱片在它下面转过去
  vec3 Lm = u_light * u_rot;
  vec2 sd = normalize(Lm.xy + 1e-4);
  float ca = abs(dot(c / max(r, 1e-4), sd));
  float streak = (pow(ca, 60.0) + 0.35 * pow(ca, 8.0)) * smoothstep(0.08, 0.6, r) * (1.0 - 0.45 * r);
  col += u_lamp * streak * 0.11 * (0.6 + 0.4 * diff);
  // 结构线：外沿一道细亮圈
  float ring = exp(-pow((r - 1.0 + u_cell * 1.1) / (u_cell * 0.75), 2.0)) * 0.3;
  col = mix(col, vec3(0.84, 0.8, 0.74) * pool * min(diff, 1.15), ring);

  // 外沿、轴孔：按方块落在圆里的面积淡出，裁出来的圆边是顺的
  float cover = clamp((1.0 - r) / u_cell + 0.5, 0.0, 1.0) * clamp((r - ${HOLE_R.toFixed(3)}) / u_cell + 0.5, 0.0, 1.0);
  v_col = col;
  v_uv = uv;
  v_sz = sz;
  v_a = cover * u_alpha;
  // 灯在这个方块自己坐标里的方向（只要平面上的两维）：近看时朝灯的边亮一点
  vec3 Ll = u_light * u_rot;
  v_lq = normalize(Ll.xy + 1e-4) * R;
}`;

/** 方块：圆角一点点，边缘按像素抗锯齿；像素够大时带一道很浅的倒角 */
const DISC_FS = `
precision mediump float;
varying vec3 v_col;
varying vec2 v_uv;
varying float v_sz;
varying float v_a;
varying vec2 v_lq;
void main() {
  vec2 a = abs(v_uv);
  const float rc = 0.14;
  float d = length(max(a - (0.5 - rc), 0.0)) - rc;
  float aa = 0.7 / max(v_sz, 1.0);
  float m = (1.0 - smoothstep(-aa, aa, d)) * v_a;
  if (m < 0.003) discard;
  vec2 e = smoothstep(0.3, 0.5, a) * sign(v_uv);
  float bev = dot(e, v_lq) * 0.16 * smoothstep(6.0, 14.0, v_sz);
  gl_FragColor = vec4(v_col * (1.0 + bev) * m, m);
}`;

/** 光晕：每格一团模糊的大光斑，加法叠进背景缓冲；放大到屏幕上就是一层柔光 */
const GLOW_VS = `
precision highp float;
attribute vec2 a_cell;
attribute vec3 a_col0;
attribute vec3 a_col1;
uniform mat4 u_vp;
uniform mat4 u_model;
uniform vec2 u_spin;
uniform float u_size;
uniform float u_gain;
uniform float u_bright;
uniform float u_floorY;
uniform float u_refl;
uniform float u_morph;
uniform float u_stagger;
uniform float u_dur;
varying vec3 v_col;
${MORPH_GLSL}
void main() {
  float r = length(a_cell);
  mat2 R = mat2(u_spin.x, u_spin.y, -u_spin.y, u_spin.x);
  vec4 w = u_model * vec4(R * a_cell, 0.0, 1.0);
  gl_Position = u_vp * w;
  gl_PointSize = u_size;
  vec3 c = mix(a_col0, a_col1, morphK(r));
  // 亮的地方才泛光：越亮的光点光晕越大越浓（像真的辉光），暗处几乎不泛
  float l = dot(c, vec3(0.299, 0.587, 0.114));
  float b = mix(1.0, 0.12 + 1.9 * smoothstep(0.3, 0.92, l), u_bright);
  // 倒影：离地板越远越淡，地板以上的不画
  float below = -u_floorY - w.y;
  float f = mix(1.0, step(0.0, below) * exp(-below * 1.5), u_refl);
  v_col = c * b * f * u_gain * clamp((1.0 - r) * 40.0, 0.0, 1.0);
}`;

const GLOW_FS = `
precision mediump float;
varying vec3 v_col;
void main() {
  float d = length(gl_PointCoord - 0.5) * 2.0;
  float m = exp(-d * d * 3.0) * (1.0 - smoothstep(0.75, 1.0, d));
  gl_FragColor = vec4(v_col * m, 0.0);
}`;

// ---------------- 小工具 ----------------

type GL = WebGLRenderingContext;
type V3 = [number, number, number];

function norm3(v: V3): V3 {
  const l = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / l, v[1] / l, v[2] / l];
}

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
  const attrs: Record<string, number> = {};
  const na = gl.getProgramParameter(prog, gl.ACTIVE_ATTRIBUTES) as number;
  for (let i = 0; i < na; i++) {
    const name = gl.getActiveAttrib(prog, i)!.name;
    attrs[name] = gl.getAttribLocation(prog, name);
  }
  return { prog, loc, attrs };
}
type Program = ReturnType<typeof compile>;

/** 实例化绘制：WebGL2 自带，WebGL1 走 ANGLE_instanced_arrays */
interface Instancing {
  divisor(loc: number, d: number): void;
  draw(mode: number, count: number, instances: number): void;
}
function instancing(gl: GL): Instancing | null {
  if (typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext) {
    const g2 = gl as WebGL2RenderingContext;
    return { divisor: (l, d) => g2.vertexAttribDivisor(l, d), draw: (m, c, n) => g2.drawArraysInstanced(m, 0, c, n) };
  }
  const ext = gl.getExtension('ANGLE_instanced_arrays');
  if (!ext) return null;
  return { divisor: (l, d) => ext.vertexAttribDivisorANGLE(l, d), draw: (m, c, n) => ext.drawArraysInstancedANGLE(m, 0, c, n) };
}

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

/** 唱片的旋转（列主序 3×3）：先绕 X 仰、再绕 Y 侧 */
function discRot(out: Float32Array, pitch: number, yaw: number) {
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  // R = Ry * Rx
  out[0] = cy; out[1] = 0; out[2] = -sy;
  out[3] = sy * sp; out[4] = cp; out[5] = cy * sp;
  out[6] = sy * cp; out[7] = -sp; out[8] = cy * cp;
}

/** 模型矩阵 = 旋转 × 缩放，再平移到 (x, y, z) */
function discModel(out: Float32Array, rot: Float32Array, s: number, x: number, y: number, z: number) {
  out[0] = rot[0] * s; out[1] = rot[1] * s; out[2] = rot[2] * s; out[3] = 0;
  out[4] = rot[3] * s; out[5] = rot[4] * s; out[6] = rot[5] * s; out[7] = 0;
  out[8] = rot[6] * s; out[9] = rot[7] * s; out[10] = rot[8] * s; out[11] = 0;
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
const smoothstep = (a: number, b: number, x: number) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const easeInOut = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
/** 橡皮筋：越往外拉越拉不动 */
const rubber = (x: number, lim: number) => (x * lim) / (lim + Math.abs(x));

/** 弹簧：固定小步长积分，掉帧时也稳。视差、拖动、节拍、镜头推拉都用它 */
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

// ---------------- 网格和封面 ----------------

interface Grid {
  /** 每边格数 */
  n: number;
  /** 格距（唱片半径 1） */
  cell: number;
  /** 圆里每格的中心 (x, y) */
  cells: Float32Array;
  count: number;
}

/** 直角方格网，绝对均匀，裁成圆（外沿、轴孔处按面积淡出，在着色器里做） */
export function squareGrid(n: number): Grid {
  const cell = 2 / n;
  const out: number[] = [];
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      const x = -1 + (i + 0.5) * cell;
      const y = -1 + (j + 0.5) * cell;
      const r = Math.hypot(x, y);
      if (r > 1 + cell * 0.5 || r < HOLE_R - cell * 0.5) continue;
      out.push(x, y);
    }
  const cells = new Float32Array(out);
  return { n, cell, cells, count: cells.length / 2 };
}

/** 一张封面在 CPU 上算好的东西，和格数无关（格数变了按它重新取样） */
interface CoverSrc {
  /** 256×256 RGBA，居中裁成正方形 */
  px: Uint8ClampedArray;
  /** 48×48 的柔化版 RGB（0~255），用来压低相邻方块的明暗跳动 */
  soft: Float32Array;
  /** 128×128 高度（0~1）和它的梯度（每单位唱片半径），覆盖整张圆盘那个正方形 */
  h: Float32Array;
  gx: Float32Array;
  gy: Float32Array;
  /** 背景用的糊图（64×64） */
  bg: HTMLCanvasElement;
  accent: V3;
}

/** 每格的颜色（RGB 0~255）和起伏（高度 0~1、梯度 x、梯度 y） */
interface CellSet {
  col: Uint8Array;
  geo: Float32Array;
}

const SOFT = 48;

function bilinear(a: Float32Array, size: number, x: number, y: number, stride = 1, ch = 0) {
  x = Math.min(size - 1, Math.max(0, x));
  y = Math.min(size - 1, Math.max(0, y));
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const x1 = Math.min(size - 1, x0 + 1), y1 = Math.min(size - 1, y0 + 1);
  const fx = x - x0, fy = y - y0;
  const at = (xx: number, yy: number) => a[(yy * size + xx) * stride + ch];
  return (at(x0, y0) * (1 - fx) + at(x1, y0) * fx) * (1 - fy) + (at(x0, y1) * (1 - fx) + at(x1, y1) * fx) * fy;
}

/** 按网格取样：整张圆盘是封面（没有封面就是一张暖灰的素盘） */
export function sampleCells(grid: Grid, src: CoverSrc | null): CellSet {
  const { cells, count, cell } = grid;
  const col = new Uint8Array(count * 3);
  const geo = new Float32Array(count * 3);
  const S = 256;
  // 一格在 256 封面上占几个像素（按面积平均取色，等于做了一次 mip）
  const half = Math.max(0.5, ((cell / 2) * S) / 2);
  for (let i = 0; i < count; i++) {
    const x = cells[i * 2], y = cells[i * 2 + 1];
    const r = Math.hypot(x, y);
    let cr: number, cg: number, cb: number, h: number, gx: number, gy: number;
    // 封面居中铺满圆盘；唱片的 y 朝上，图片的 y 朝下
    const u = (x / 2 + 0.5) * S;
    const v = (0.5 - y / 2) * S;
    if (src) {
      const px = src.px;
      let sr = 0, sg = 0, sb = 0, sn = 0;
      const x0 = Math.max(0, Math.floor(u - half)), x1 = Math.min(S - 1, Math.ceil(u + half - 1));
      const y0 = Math.max(0, Math.floor(v - half)), y1 = Math.min(S - 1, Math.ceil(v + half - 1));
      for (let yy = y0; yy <= y1; yy++)
        for (let xx = x0; xx <= x1; xx++) {
          const o = (yy * S + xx) * 4;
          sr += px[o]; sg += px[o + 1]; sb += px[o + 2]; sn++;
        }
      sn = sn || 1;
      // 压低相邻方块之间的明暗跳动：和柔化版混一点，图像自己说话
      const su = (u / S) * SOFT - 0.5, sv = (v / S) * SOFT - 0.5;
      const k = 0.28;
      cr = (sr / sn) * (1 - k) + bilinear(src.soft, SOFT, su, sv, 3, 0) * k;
      cg = (sg / sn) * (1 - k) + bilinear(src.soft, SOFT, su, sv, 3, 1) * k;
      cb = (sb / sn) * (1 - k) + bilinear(src.soft, SOFT, su, sv, 3, 2) * k;
      // 方块之间有缝，整体会比原图暗：提一点回来
      cr = Math.min(255, 6 + cr * 1.18);
      cg = Math.min(255, 6 + cg * 1.18);
      cb = Math.min(255, 8 + cb * 1.18);
      const hx = (u / S) * HMAP - 0.5, hy = (v / S) * HMAP - 0.5;
      h = bilinear(src.h, HMAP, hx, hy);
      gx = bilinear(src.gx, HMAP, hx, hy);
      gy = bilinear(src.gy, HMAP, hx, hy);
    } else {
      cr = 74; cg = 69; cb = 63;
      // 素盘也有一点「越靠中心越高」
      h = 0.3 * (1 - r * r) * smoothstep(1, 0.86, r);
      const dh = -0.6 * r;
      gx = r > 1e-4 ? (dh * x) / r : 0;
      gy = r > 1e-4 ? (dh * y) / r : 0;
    }
    // 靠外沿稍暗一点，圆盘有个边
    const edge = 1 - 0.06 * smoothstep(0.88, 1, r);
    cr *= edge; cg *= edge; cb *= edge;
    col[i * 3] = cr;
    col[i * 3 + 1] = cg;
    col[i * 3 + 2] = cb;
    geo[i * 3] = h;
    geo[i * 3 + 1] = gx;
    geo[i * 3 + 2] = gy;
  }
  return { col, geo };
}

/** 换歌进度（和着色器里 morphK 同一个公式） */
function morphK(t: number, r: number, stagger: number, dur: number) {
  const k = clamp01((t - r * stagger) / dur);
  return k * k * (3 - 2 * k);
}

/** 正在过渡时又来一张：把每格「此刻看到的样子」算出来，当新过渡的起点（不跳、不闪） */
function blendSets(grid: Grid, a: CellSet, b: CellSet, t: number, stagger: number, dur: number): CellSet {
  const col = new Uint8Array(a.col.length);
  const geo = new Float32Array(a.geo.length);
  for (let i = 0; i < grid.count; i++) {
    const k = morphK(t, Math.hypot(grid.cells[i * 2], grid.cells[i * 2 + 1]), stagger, dur);
    for (let c = 0; c < 3; c++) {
      const o = i * 3 + c;
      col[o] = a.col[o] + (b.col[o] - a.col[o]) * k;
      geo[o] = a.geo[o] + (b.geo[o] - a.geo[o]) * k;
    }
  }
  return { col, geo };
}

/** 可分离的高斯模糊（就地） */
function blur(a: Float32Array, size: number, sigma: number) {
  const R = Math.ceil(sigma * 3);
  const w: number[] = [];
  let sum = 0;
  for (let i = -R; i <= R; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    w.push(v);
    sum += v;
  }
  for (let i = 0; i < w.length; i++) w[i] /= sum;
  const tmp = new Float32Array(a.length);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let s = 0;
      for (let k = -R; k <= R; k++) s += a[y * size + Math.min(size - 1, Math.max(0, x + k))] * w[k + R];
      tmp[y * size + x] = s;
    }
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let s = 0;
      for (let k = -R; k <= R; k++) s += tmp[Math.min(size - 1, Math.max(0, y + k)) * size + x] * w[k + R];
      a[y * size + x] = s;
    }
}

/**
 * 高度图：封面亮度模糊后当高度，加一点「越靠中心越高」，外沿收到 0。返回高度和梯度（每单位唱片半径）。
 * lum 是 HMAP×HMAP 的亮度（0~1），覆盖整张圆盘那个正方形
 */
export function heightMap(lum: Float32Array) {
  const N = HMAP;
  const h = new Float32Array(lum);
  blur(h, N, 3);
  // 按 2%~98% 分位拉开：暗封面、亮封面都有起伏
  const sorted = Float32Array.from(h).sort();
  const lo = sorted[Math.floor(sorted.length * 0.02)];
  const hi = sorted[Math.floor(sorted.length * 0.98)];
  const span = Math.max(0.04, hi - lo);
  for (let y = 0; y < N; y++)
    for (let x = 0; x < N; x++) {
      const i = y * N + x;
      const rr = Math.hypot((x + 0.5) / N - 0.5, (y + 0.5) / N - 0.5) * 2;
      const l = clamp01((h[i] - lo) / span);
      h[i] = (0.72 * l + 0.28 * (1 - rr * rr)) * smoothstep(1, 0.84, rr);
    }
  // 梯度：像素距 = 唱片直径 / N；图片的 y 朝下，唱片的 y 朝上
  const px = 2 / N;
  const gx = new Float32Array(N * N);
  const gy = new Float32Array(N * N);
  const at = (x: number, y: number) => h[Math.min(N - 1, Math.max(0, y)) * N + Math.min(N - 1, Math.max(0, x))];
  for (let y = 0; y < N; y++)
    for (let x = 0; x < N; x++) {
      gx[y * N + x] = (at(x + 1, y) - at(x - 1, y)) / (2 * px);
      gy[y * N + x] = -(at(x, y + 1) - at(x, y - 1)) / (2 * px);
    }
  return { h, gx, gy };
}

// ---------------- 舞台 ----------------

export class RecordStage {
  private gl: GL;
  private inst: Instancing;
  private bg!: Program;
  private post!: Program;
  private disc!: Program;
  private glow!: Program;
  private quad!: WebGLBuffer;
  private corner!: WebGLBuffer;
  private cellBuf!: WebGLBuffer;
  private col0!: WebGLBuffer;
  private col1!: WebGLBuffer;
  private geo0!: WebGLBuffer;
  private geo1!: WebGLBuffer;
  private bgTexA!: WebGLTexture;
  private bgTexB!: WebGLTexture;
  private fbo!: WebGLFramebuffer;
  private fboTex!: WebGLTexture;
  private fboSize = [0, 0];

  private grid!: Grid;
  /** 过渡的起点、终点（CPU 留一份：格数变了、过渡中又换歌时要用） */
  private setA!: CellSet;
  private setB!: CellSet;
  /** 现在这张封面（没有就是素标） */
  private src: CoverSrc | null = null;
  private morphAt = -1e9;
  /** 换歌时多转的那 120°：从哪一刻开始、上一帧转到了多少 */
  private boostAt = -1e9;
  private boostDone = 0;

  private dpr: number;
  private width = 1;
  private height = 1;
  private proj = new Float32Array(16);
  private view = new Float32Array(16);
  private vp = new Float32Array(16);
  private rot = new Float32Array(9);
  private restRot = new Float32Array(9);
  private model = new Float32Array(16);
  private mirror = new Float32Array(16);
  private mirrorM = new Float32Array(16);

  private start = performance.now();
  private last = 0;
  private spin = 0;
  private spinV = 0;
  private bgMix = 1;
  /** 打开面板时淡入 */
  private fade = 1;
  /** 鼓点、强拍再过一道弹簧：输入怎么跳，画面都是顺的 */
  private kickS = new Spring(90, 0.85);
  private accentS = new Spring(60, 0.9);
  private energyS = 0.6;
  private rest = 0;
  /** 背景流动用的「舞台时间」：暂停时走得慢 */
  private flowT = 0;
  private accent: V3 = [1, 0.8, 0.55];
  private coverSeq = 0;

  // ---- 交互 ----
  private layout: StageLayout = 'split';
  private bare = false;
  /** 布局参数平滑过渡：横移、竖移、大小 */
  private lay = { sx: 0, sy: 0, ry: 0.6, yaw: BASE_YAW_SPLIT, init: false };
  /** 指针 / 陀螺仪（-1~1，y 向下）和它的平滑值，用来做视差 */
  private pointer = { x: 0, y: 0, tx: 0, ty: 0 };
  private px = new Spring(26, 0.9);
  private py = new Spring(26, 0.9);
  private press = new Spring(220, 0.7);
  private pressOn = false;
  private tiltX = new Spring(70, 0.55);
  private tiltY = new Spring(70, 0.55);
  private drag: { on: boolean; x0: number; y0: number; px: number; py: number; lx: number; ly: number; lt: number; vx: number; vy: number } | null = null;
  /** 屏幕上唱片的中心、两条半轴（NDC），命中测试和背景用 */
  private screenDisc = { cx: 0, cy: 0, ax: [1, 0], ay: [0, 1], r: 0.3 };
  /** 镜头的方位角、仰角（弧度）和强拍时的前推量，给 DOM 那一层（歌词）用，和唱片同一个镜头 */
  private cam = { az: 0, el: 0, push: 0 };

  // 自适应画质：前几秒按帧时间先降像素比、再降格数，只降不升
  private perf = { frames: 0, sum: 0, done: false, gridScale: 1 };

  lost = false;
  /** 调试：单独关掉某一层 */
  debug: { noBg?: boolean; noDisc?: boolean; noGlow?: boolean; /** 换歌过渡放慢几倍（截图用） */ morphScale?: number } = {};
  onLost?: () => void;

  static create(canvas: HTMLCanvasElement, opts: StageOptions): RecordStage | null {
    const attrs: WebGLContextAttributes = { alpha: false, antialias: false, depth: false, stencil: false, premultipliedAlpha: true, powerPreference: 'high-performance', preserveDrawingBuffer: false };
    const gl = (canvas.getContext('webgl2', attrs) || canvas.getContext('webgl', attrs)) as GL | null;
    if (!gl) return null;
    const inst = instancing(gl);
    if (!inst) return null;
    try {
      return new RecordStage(canvas, gl, inst, opts);
    } catch (e) {
      console.warn('[stage] init failed', e);
      return null;
    }
  }

  private constructor(private canvas: HTMLCanvasElement, gl: GL, inst: Instancing, private opts: StageOptions) {
    this.gl = gl;
    this.inst = inst;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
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
    this.disc = compile(gl, DISC_VS, DISC_FS);
    this.glow = compile(gl, GLOW_VS, GLOW_FS);

    this.quad = this.buffer(new Float32Array([-1, -1, 3, -1, -1, 3]));
    this.corner = this.buffer(new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]));
    this.cellBuf = gl.createBuffer()!;
    this.col0 = gl.createBuffer()!;
    this.col1 = gl.createBuffer()!;
    this.geo0 = gl.createBuffer()!;
    this.geo1 = gl.createBuffer()!;

    const dark = document.createElement('canvas');
    dark.width = dark.height = 4;
    const c = dark.getContext('2d')!;
    c.fillStyle = '#1d1b20';
    c.fillRect(0, 0, 4, 4);
    this.bgTexA = this.texture(dark);
    this.bgTexB = this.texture(dark);

    this.fbo = gl.createFramebuffer()!;
    this.fboTex = gl.createTexture()!;
    this.resize();
    this.rebuild(this.targetGrid());
  }

  private buffer(data: ArrayBufferView, usage: number = this.gl.STATIC_DRAW, b = this.gl.createBuffer()!) {
    const gl = this.gl;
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

  /** 唱片在屏幕上的半径和中心（设备像素）。和 immersive.css 的 --disc-r 是同一套公式 */
  private discPx() {
    const W = this.width, H = this.height;
    if (this.layout === 'split') return { r: Math.min(0.3 * H, 0.2 * W) * (this.bare ? 1.1 : 1), cx: 0.31 * W, cy: (this.bare ? 0.5 : 0.47) * H };
    const r = Math.min(0.39 * W, 0.2 * H) * (this.bare ? 1.08 : 1);
    return { r, cx: 0.5 * W, cy: this.bare ? 0.36 * H : 0.09 * H + r };
  }

  /** 按唱片实际显示多大定格数：桌面直径上 120~160 格，手机 90~110 格，单格不小于 3 个设备像素 */
  private targetGrid() {
    const diamDev = this.discPx().r * 2;
    const diamCss = diamDev / this.dpr;
    const [lo, hi, per] = this.opts.phone ? [90, 110, 3] : [120, 160, 4];
    let n = Math.round(Math.min(hi, Math.max(lo, diamCss / per)) * this.perf.gridScale);
    n = Math.min(n, Math.floor(diamDev / 3));
    return Math.max(48, n);
  }

  /** 换格数：按现在的封面重新取样，正在进行的过渡直接走完 */
  private rebuild(n: number) {
    const gl = this.gl;
    this.grid = squareGrid(n);
    this.buffer(this.grid.cells, gl.STATIC_DRAW, this.cellBuf);
    const set = sampleCells(this.grid, this.src);
    this.setA = set;
    this.setB = set;
    this.morphAt = -1e9;
    this.upload();
  }

  private upload() {
    const gl = this.gl;
    this.buffer(this.setA.col, gl.DYNAMIC_DRAW, this.col0);
    this.buffer(this.setB.col, gl.DYNAMIC_DRAW, this.col1);
    this.buffer(this.setA.geo, gl.DYNAMIC_DRAW, this.geo0);
    this.buffer(this.setB.geo, gl.DYNAMIC_DRAW, this.geo1);
  }

  private morphTiming() {
    const k = this.debug.morphScale ?? 1;
    return this.opts.still ? { stagger: 0, dur: 0.3 } : { stagger: MORPH_STAGGER * k, dur: MORPH_CELL * k };
  }

  /** 正在过渡吗（换歌那 0.9 秒） */
  get morphing() {
    const { stagger, dur } = this.morphTiming();
    return this.now() - this.morphAt < stagger + dur;
  }

  /**
   * 换封面。还是这一张唱片：每个方块的颜色和高度从旧封面平滑变到新封面，从中心往外推进。
   * change 为 true（换歌）时唱片顺势多转约 120°；第一次、同一首换了封面只做原地过渡
   */
  setCover(url: string | undefined, change = false) {
    const seq = ++this.coverSeq;
    if (!url) {
      this.morphTo(null, change);
      return;
    }
    loadCover(url).then((data) => {
      if (seq !== this.coverSeq || this.lost) return;
      this.morphTo(data, change);
    });
  }

  private morphTo(src: CoverSrc | null, change: boolean) {
    const t = this.now();
    const { stagger, dur } = this.morphTiming();
    // 上一次还没走完：此刻看到的样子就是新过渡的起点
    const from = t - this.morphAt < stagger + dur ? blendSets(this.grid, this.setA, this.setB, t - this.morphAt, stagger, dur) : this.setB;
    this.src = src;
    if (src) this.applyBackground(src);
    this.setA = from;
    this.setB = sampleCells(this.grid, src);
    this.upload();
    this.morphAt = t;
    if (change && !this.opts.still) {
      // 多转的那一段：还没转完的部分接着转，不会一下跳
      this.boostAt = t;
      this.boostDone = 0;
    }
  }

  private applyBackground(data: CoverSrc) {
    [this.bgTexA, this.bgTexB] = [this.bgTexB, this.bgTexA];
    this.texture(data.bg, this.bgTexB);
    this.accent = data.accent;
    this.bgMix = this.opts.still ? 1 : 0;
  }

  /** 打开面板：唱片从往后仰一点的样子弹回来，同时淡入 */
  intro() {
    if (this.opts.still) return;
    this.fade = 0;
    this.tiltX.x = BASE_PITCH - 0.4;
    this.tiltX.v = 0;
    this.tiltY.x = this.lay.yaw;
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

  /** 指针移动（像素）。没按着时只做视差 */
  pointerMove(clientX: number, clientY: number) {
    const rect = this.canvas.getBoundingClientRect();
    const nx = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ny = 1 - ((clientY - rect.top) / rect.height) * 2;
    this.pointer.tx = nx;
    this.pointer.ty = -ny;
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
    this.pointer.tx = 0;
    this.pointer.ty = 0;
  }

  /** 手机陀螺仪（-1~1，y 向下）：只改视差的目标值，和指针走同一套弹簧。拖着唱片时以手指为准 */
  gyro(x: number, y: number) {
    if (this.drag || this.opts.still) return;
    this.pointer.tx = x;
    this.pointer.ty = y;
  }

  /** 按下：在唱片上就开始拖；返回是否命中唱片 */
  pointerDown(clientX: number, clientY: number) {
    if (!this.hit(clientX, clientY)) return false;
    this.pressOn = true;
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

  /** 视差量（-1~1）、唱片的额外倾角、镜头方位角/仰角/前推：给 DOM 那一层（歌词）用，和唱片同一个镜头 */
  get parallax() {
    const c = this.cam;
    return { x: this.px.x, y: this.py.x, tiltX: this.tiltX.x - this.basePitch(), tiltY: this.tiltY.x - this.lay.yaw, az: c.az, el: c.el, push: c.push };
  }

  private basePitch() {
    return BASE_PITCH - this.rest * 0.06;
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

    // 唱机一样：放歌时慢慢转起来，暂停时慢慢停下、往后靠一点；起伏的呼吸跟着减弱、恢复
    this.rest = smooth(this.rest, playing ? 0 : 1, dt, playing ? 0.4 : 0.8);
    this.spinV = smooth(this.spinV, playing && !still ? SPIN : 0, dt, playing ? 0.9 : 1.3);
    this.spin += this.spinV * dt;
    // 换歌时顺势多转 120°（ease-in-out，和颜色过渡同时走完）
    if (this.boostAt > 0) {
      const { stagger, dur } = this.morphTiming();
      const b = MORPH_SPIN * easeInOut(clamp01((t - this.boostAt) / (stagger + dur)));
      this.spin += b - this.boostDone;
      this.boostDone = b;
      if (b >= MORPH_SPIN) this.boostAt = -1e9;
    }
    this.flowT += dt * (still ? 0 : 1 - this.rest * 0.6);
    if (this.bgMix < 1) this.bgMix = Math.min(1, this.bgMix + dt / 1.4);
    if (this.fade < 1) this.fade = Math.min(1, this.fade + dt / 0.7);
    const live = still ? 0 : 1 - this.rest;
    const kick = clamp01(this.kickS.step(input.kick * live, dt));
    const accent = clamp01(this.accentS.step(input.accent * live, dt));
    this.energyS = smooth(this.energyS, input.energy, dt, 1.5);
    const p = this.pointer;
    const par = still ? 0 : 1;
    this.px.step(p.tx * par, dt);
    this.py.step(p.ty * par, dt);

    // ---- 布局：宽屏唱片在左偏中、竖屏唱片在上半；全屏时唱片大一点。先按像素算，再换成镜头平移和距离 ----
    const aspect = this.width / this.height;
    const split = this.layout === 'split';
    const L = this.lay;
    const D = this.discPx();
    const target = { sx: (D.cx * 2) / this.width - 1, sy: 1 - (D.cy * 2) / this.height, ry: (D.r * 2) / this.height, yaw: split ? BASE_YAW_SPLIT : BASE_YAW_STACK };
    if (!L.init) Object.assign(L, target, { init: true });
    const lt = 0.45;
    L.sx = smooth(L.sx, target.sx, dt, lt);
    L.sy = smooth(L.sy, target.sy, dt, lt);
    L.ry = smooth(L.ry, target.ry, dt, lt);
    L.yaw = smooth(L.yaw, target.yaw, dt, lt);
    // 显示大小变了不少（换布局、全屏、窗口拉伸）：格数跟着换
    const n = this.targetGrid();
    if (Math.abs(n - this.grid.n) >= 6 && !this.morphing) this.rebuild(n);

    // ---- 姿态：基础姿态 + 视差（没拖时）/ 手拖（拖着时），松手弹簧回位 ----
    const d = this.drag;
    if (d?.on) {
      this.tiltX.x = d.px + rubber(d.lx, 0.75);
      this.tiltY.x = d.py + rubber(d.ly, 0.95);
      this.tiltX.v = this.tiltY.v = 0;
    } else {
      this.tiltX.step(this.basePitch() + this.py.x * 0.1, dt);
      this.tiltY.step(L.yaw + this.px.x * 0.14, dt);
    }
    this.press.step(this.pressOn ? 1 : 0, dt);
    const pitch = this.tiltX.x;
    const yaw = this.tiltY.x;

    // ---- 镜头：几乎平视，跟视差轻轻反向偏一点；只在强拍时往前推一点点，再回原位 ----
    const fov = 30 * (Math.PI / 180);
    const tanH = Math.tan(fov / 2);
    let dist = 1 / (L.ry * tanH);
    const push = accent * PUSH;
    dist *= 1 + (1 - easeInOut(this.fade)) * 0.06 - push;
    const az = -this.px.x * 0.04;
    const el = 0.05 + this.py.x * 0.03;
    this.cam.az = az;
    this.cam.el = el - 0.05;
    this.cam.push = push;
    const center: V3 = [0, 0, 0];
    const eye = [dist * Math.cos(el) * Math.sin(az), dist * Math.sin(el), dist * Math.cos(el) * Math.cos(az)];
    perspective(this.proj, fov, aspect, 0.05, 60, L.sx, L.sy);
    lookAt(this.view, eye, center);
    multiply(this.vp, this.proj, this.view);

    // ---- 唱片：按下往里沉一点 ----
    const s = 1 - 0.015 * this.press.x;
    discRot(this.rot, pitch, yaw);
    discModel(this.model, this.rot, s, 0, 0, -0.04 * this.press.x);
    // 地板（世界坐标 y = -FLOOR_Y）上的镜像：y → -2·FLOOR_Y - y
    const M = this.mirrorM;
    M.fill(0);
    M[0] = 1;
    M[5] = -1;
    M[10] = 1;
    M[13] = -2 * FLOOR_Y;
    M[15] = 1;
    multiply(this.mirror, M, this.model);

    // 屏幕上的唱片：中心 + 两条半轴（NDC），给命中测试和背景用
    const c0 = project(this.vp, apply(this.model, [0, 0, 0]));
    const cx1 = project(this.vp, apply(this.model, [1, 0, 0]));
    const cy1 = project(this.vp, apply(this.model, [0, 1, 0]));
    const SD = this.screenDisc;
    SD.cx = c0[0];
    SD.cy = c0[1];
    SD.ax = [cx1[0] - c0[0], cx1[1] - c0[1]];
    SD.ay = [cy1[0] - c0[0], cy1[1] - c0[1]];
    SD.r = Math.abs(SD.ay[1]) / 2;

    // 漫反射归一：静止姿态下正对的平面亮度 = 1（倾斜时朝灯的那边自然亮一点、背灯的暗一点）
    discRot(this.restRot, BASE_PITCH, L.yaw);
    const r = this.restRot;
    // 灯跟着指针（陀螺仪）稍稍挪一点：手一动，起伏的明暗和流光都跟着变
    const Lt = norm3([LIGHT[0] + this.px.x * 0.32, LIGHT[1] - this.py.x * 0.26, LIGHT[2]]);
    const nDotL = r[6] * Lt[0] + r[7] * Lt[1] + r[8] * Lt[2];
    const kd = 0.66 / Math.max(0.2, nDotL);

    // 1. 背景 + 光晕：画到小缓冲里
    gl.disable(gl.BLEND);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, this.fboSize[0], this.fboSize[1]);
    if (!this.debug.noBg) {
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
      gl.uniform1f(B.u_aspect, aspect);
      gl.uniform2f(B.u_par, this.px.x * 0.01, -this.py.x * 0.008);
      gl.uniform3f(B.u_disc, (c0[0] + 1) / 2, (c0[1] + 1) / 2, SD.r);
      gl.uniform3f(B.u_lamp, ...LAMP);
      gl.uniform1f(B.u_rest, this.rest);
      const fl = project(this.vp, [0, -FLOOR_Y, 0]);
      gl.uniform1f(B.u_floor, (fl[1] + 1) / 2);
      gl.uniform1f(B.u_floorOn, split ? 1 : 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      this.off(this.bg);
    } else {
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    // 顺时针转，和唱机一样
    const spinC = Math.cos(-this.spin), spinS = Math.sin(-this.spin);
    const { stagger, dur } = this.morphTiming();
    const morphT = Math.min(1e3, t - this.morphAt);
    // 一格在屏幕上多少设备像素
    const cellPx = this.grid.cell * s * (this.height / 2) / tanH / dist;
    if (!this.debug.noDisc && !this.debug.noGlow) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      const G = this.glow;
      gl.useProgram(G.prog);
      this.attrib(G, 'a_cell', this.cellBuf, 2, gl.FLOAT, false, 0);
      this.attrib(G, 'a_col0', this.col0, 3, gl.UNSIGNED_BYTE, true, 0);
      this.attrib(G, 'a_col1', this.col1, 3, gl.UNSIGNED_BYTE, true, 0);
      const U = G.loc;
      gl.uniformMatrix4fv(U.u_vp, false, this.vp);
      gl.uniform2f(U.u_spin, spinC, spinS);
      gl.uniform1f(U.u_morph, morphT);
      gl.uniform1f(U.u_stagger, stagger);
      gl.uniform1f(U.u_dur, dur);
      gl.uniform1f(U.u_floorY, FLOOR_Y);
      // 小缓冲里一格多大。每一遍按叠在一起的光斑个数归一，gain 就是这一遍相对方块本身的亮度
      const cellF = Math.max((cellPx * this.fboSize[1]) / this.height, 0.01);
      const pass = (model: Float32Array, cells: number, gain: number, bright: number, refl: number) => {
        const size = Math.max(2, cellF * cells);
        gl.uniformMatrix4fv(U.u_model, false, model);
        gl.uniform1f(U.u_size, size);
        gl.uniform1f(U.u_gain, gain / Math.max(1, (size / cellF) ** 2 * 0.33));
        gl.uniform1f(U.u_bright, bright);
        gl.uniform1f(U.u_refl, refl);
        gl.drawArrays(gl.POINTS, 0, this.grid.count);
      };
      const lift = this.fade * (1 + kick * COVER_LIFT * 2);
      // 地板上的倒影：画在 1/4 分辨率的缓冲里，放大上屏时自然是糊的，像打了蜡的黑地板
      if (split) pass(this.mirror, 1.8, 0.42 * this.fade, 0, 1);
      // 辉光：一层紧的、一层散的，只有亮的光点泛光
      pass(this.model, 3, 0.5 * lift, 1, 0);
      pass(this.model, 9, 0.55 * lift, 1, 0);
      this.off(G);
      gl.disable(gl.BLEND);
    }

    // 2. 放大到屏幕 + 暗角 + 颗粒
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.width, this.height);
    this.useQuad(this.post);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.fboTex);
    gl.uniform1i(this.post.loc.u_tex, 0);
    gl.uniform1f(this.post.loc.u_time, t);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.off(this.post);

    // 3. 唱片：一格一个方块，预乘 alpha 叠上去
    let discs = 0;
    if (!this.debug.noDisc) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      const P = this.disc;
      gl.useProgram(P.prog);
      this.attrib(P, 'a_corner', this.corner, 2, gl.FLOAT, false, 0);
      this.attrib(P, 'a_cell', this.cellBuf, 2, gl.FLOAT, false, 1);
      this.attrib(P, 'a_col0', this.col0, 3, gl.UNSIGNED_BYTE, true, 1);
      this.attrib(P, 'a_col1', this.col1, 3, gl.UNSIGNED_BYTE, true, 1);
      this.attrib(P, 'a_geo0', this.geo0, 3, gl.FLOAT, false, 1);
      this.attrib(P, 'a_geo1', this.geo1, 3, gl.FLOAT, false, 1);
      const U = P.loc;
      gl.uniformMatrix4fv(U.u_vp, false, this.vp);
      gl.uniformMatrix4fv(U.u_model, false, this.model);
      gl.uniformMatrix3fv(U.u_rot, false, this.rot);
      gl.uniform3f(U.u_eye, eye[0], eye[1], eye[2]);
      gl.uniform3f(U.u_light, ...Lt);
      gl.uniform3f(U.u_lamp, ...LAMP);
      gl.uniform2f(U.u_spin, spinC, spinS);
      gl.uniform1f(U.u_cell, this.grid.cell);
      gl.uniform1f(U.u_px, (s * (this.height / 2)) / tanH);
      // 节拍：起伏呼吸 ±15%、封面亮度 +8%，安静的段落再收一点
      const beat = kick * (0.6 + 0.4 * this.energyS);
      gl.uniform1f(U.u_amp, AMP * (1 + BREATH * beat));
      gl.uniform1f(U.u_lift, COVER_LIFT * beat);
      gl.uniform1f(U.u_kd, kd);
      gl.uniform1f(U.u_morph, morphT);
      gl.uniform1f(U.u_stagger, stagger);
      gl.uniform1f(U.u_dur, dur);
      gl.uniform1f(U.u_alpha, this.fade);
      this.inst.draw(gl.TRIANGLE_STRIP, 4, this.grid.count);
      discs++;
      this.off(P);
    }
    // 给测试看：这一帧画了几张唱片、是不是在过渡
    const ds = this.canvas.dataset;
    if (ds.discs !== String(discs)) ds.discs = String(discs);
    const m = this.morphing ? 'on' : 'off';
    if (ds.morph !== m) ds.morph = m;
  }

  private useQuad(p: Program) {
    const gl = this.gl;
    gl.useProgram(p.prog);
    this.attrib(p, 'a_p', this.quad, 2, gl.FLOAT, false, 0);
  }

  private attrib(p: Program, name: string, buf: WebGLBuffer, size: number, type: number, norm: boolean, divisor: number) {
    const loc = p.attrs[name];
    if (loc == null || loc < 0) return;
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, size, type, norm, 0, 0);
    this.inst.divisor(loc, divisor);
  }

  /** 画完关掉这个程序用过的属性，并把除数归零：下一个程序可能用同一个位置 */
  private off(p: Program) {
    for (const loc of Object.values(p.attrs)) {
      if (loc < 0) continue;
      this.inst.divisor(loc, 0);
      this.gl.disableVertexAttribArray(loc);
    }
  }

  /** 前几秒里每 45 帧看一次平均帧时间，超过 22ms 先降像素比，降到 1 以后再降格数（最多降到 70%） */
  private adapt(dt: number) {
    const p = this.perf;
    if (p.done || document.hidden) return;
    p.frames++;
    if (p.frames < 20) return; // 头几帧有编译、上传，不算
    p.sum += dt;
    if (p.frames < 65) return;
    const avg = p.sum / 45;
    p.frames = 20;
    p.sum = 0;
    if (avg < 0.022) {
      p.done = true; // 够流畅，不再看了
      return;
    }
    if (this.dpr > 1) {
      this.dpr = Math.max(1, this.dpr - 0.5);
      this.resize();
    } else if (p.gridScale > 0.72) {
      p.gridScale -= 0.14;
      if (!this.morphing) this.rebuild(this.targetGrid());
    } else p.done = true;
  }

  destroy() {
    this.canvas.removeEventListener('webglcontextlost', this.handleLost);
    this.coverSeq++;
    // 不 loseContext：同一张画布再建舞台时（StrictMode 的二次挂载、换窄屏）拿到的还是这个上下文，丢了就再也画不出来
    const gl = this.gl;
    if (gl.isContextLost()) return;
    for (const p of [this.bg, this.post, this.disc, this.glow]) gl.deleteProgram(p.prog);
    for (const b of [this.quad, this.corner, this.cellBuf, this.col0, this.col1, this.geo0, this.geo1]) gl.deleteBuffer(b);
    for (const t of [this.bgTexA, this.bgTexB, this.fboTex]) gl.deleteTexture(t);
    gl.deleteFramebuffer(this.fbo);
    // 真卸载（画布已经离开页面）时把上下文还给浏览器，来回切普通页 / 沉浸页不会攒下一堆上下文
    const canvas = this.canvas;
    setTimeout(() => {
      if (!canvas.isConnected) gl.getExtension('WEBGL_lose_context')?.loseContext();
    }, 0);
  }
}

/** 取封面：256 像素的正方形 + 柔化版 + 高度图 + 背景糊图 + 主色 */
function loadCover(url: string): Promise<CoverSrc | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.onload = () => {
      try {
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
        // 柔化版（每通道单独模糊）
        const soft = new Float32Array(SOFT * SOFT * 3);
        const down = (size: number) => {
          const c = document.createElement('canvas');
          c.width = c.height = size;
          const cx = c.getContext('2d', { willReadFrequently: true })!;
          cx.imageSmoothingQuality = 'high';
          cx.drawImage(label, 0, 0, size, size);
          return cx.getImageData(0, 0, size, size).data;
        };
        const sp = down(SOFT);
        for (let ch = 0; ch < 3; ch++) {
          const a = new Float32Array(SOFT * SOFT);
          for (let i = 0; i < a.length; i++) a[i] = sp[i * 4 + ch];
          blur(a, SOFT, 0.9);
          for (let i = 0; i < a.length; i++) soft[i * 3 + ch] = a[i];
        }
        // 高度图：128 像素的亮度（按感知亮度，线性化后再算）
        const hp = down(HMAP);
        const lum = new Float32Array(HMAP * HMAP);
        const lin = (v: number) => Math.pow(v / 255, 2.2);
        for (let i = 0; i < lum.length; i++) lum[i] = Math.pow(0.2126 * lin(hp[i * 4]) + 0.7152 * lin(hp[i * 4 + 1]) + 0.0722 * lin(hp[i * 4 + 2]), 1 / 2.2);
        const { h, gx, gy } = heightMap(lum);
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
        resolve({ px, soft, h, gx, gy, bg, accent });
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}
