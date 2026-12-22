import * as THREE from 'three';
import type { CoverArt } from './cover';
import { BANDS } from './pulse';

/**
 * 细沙浮雕封面：几万粒细沙铺成这张封面，像一幅沙画立在夜里。
 * - 每粒沙取它那一点的封面色；沙面按画面明暗起伏成浮雕，
 *   再用起伏的坡度算一道左上方来的侧光——正面看也读得出起伏，斜着看就是一块立体的沙雕；
 * - 律动时沙面像被声波吹动：频谱同心环、起拍涟漪、中心鼓起，只改高度和一点亮度，不闪；
 * - 换歌时一道波从中心往外推，沙粒被掀起、换成新封面的颜色再落回新的起伏；
 * - 进来时整片沙先叠成一张唱片（黑胶、中间是封面标签），再带着唱片的转势散开、铺成封面；
 *   离开时原路收回，还是那张唱片。边缘不是一刀切的方框，沙粒越靠边越细，慢慢散开。
 * 沙粒的位置由网格加一点固定的错位决定（只为打散规则网格的摩尔纹），从不随机抖动。
 *
 * 局部坐标：x、y ∈ [-1, 1]，z 朝向观众。
 */

export const RIPPLES = 6;
/** 唱片标签占整张唱片的比例，和页面上画的黑胶一致 */
const LABEL = 0.38;

const vertex = /* glsl */ `
uniform sampler2D uColA;
uniform sampler2D uColB;
uniform sampler2D uRelA;
uniform sampler2D uRelB;
uniform sampler2D uSpec;
uniform float uTime;
uniform float uMorph;
uniform float uRelief;
uniform float uLevel;
uniform float uHigh;
uniform float uKick;
/** 0：还是一张唱片；1：铺成了封面 */
uniform float uFlow;
/** 唱片在镜头坐标里的圆心和半径 */
uniform vec3 uDiscAt;
uniform float uDiscR;
uniform float uSpin;
/** 1：正在收回去（起步快、落点柔）；0：正在散开 */
uniform float uBack;
/** 正在唱的那句在屏幕上的高度和半高（NDC）：封面从这一行往下渐渐收暗，uHushK 是收暗的程度 */
uniform vec2 uHush;
uniform float uHushK;
uniform float uGrid;
uniform float uDot;
uniform float uPx;
uniform float uTexel;
uniform vec4 uRipple[${RIPPLES}];
uniform vec3 uPointer;
uniform vec3 uLight;
/** 0：沙雕本身；> 0：地台上的倒影（物体矩阵里已经沿地台镜像过），数值是倒影的浓度 */
uniform float uReflect;
uniform float uFloorY;

attribute vec2 aCell;
attribute float aSeed;

varying vec3 vColor;
varying float vFade;

const float PI = 3.14159265;

/** 方格 → 圆盘：格子铺满整张唱片，中间的还在中间 */
vec2 toDisc(vec2 a) {
  return a * sqrt(1.0 - 0.5 * a.yx * a.yx);
}

float relAt(vec2 uv, float swap) {
  return mix(texture2D(uRelA, uv).r, texture2D(uRelB, uv).r, swap);
}

void main() {
  vec2 uv = aCell;
  vec2 c = uv - 0.5;
  float r = length(c) * 1.4142;

  // 换歌：一道波从中心往外推，m 在每粒沙上从 0 走到 1，过半时换成新封面
  float m = smoothstep(r * 0.62, r * 0.62 + 0.38, uMorph);
  float swap = step(0.5, m);
  float pop = sin(m * PI);
  vec3 col = mix(texture2D(uColA, uv).rgb, texture2D(uColB, uv).rgb, swap);
  float rel = relAt(uv, swap);

  // 沙面的坡度 → 法线 → 侧光
  float e = uTexel;
  float gx = relAt(uv + vec2(e, 0.0), swap) - relAt(uv - vec2(e, 0.0), swap);
  float gy = relAt(uv + vec2(0.0, e), swap) - relAt(uv - vec2(0.0, e), swap);
  // uv 每走 2e，局部坐标走 4e
  vec3 n = normalize(vec3(-gx * uRelief / (4.0 * e), -gy * uRelief / (4.0 * e), 1.0));
  float diff = dot(n, uLight);

  float h = rel * uRelief;
  // 频谱同心环：中心低频，往外高频
  float spec = texture2D(uSpec, vec2(clamp(r, 0.0, 1.0) * 0.94 + 0.03, 0.5)).r;
  h += spec * (0.015 + 0.06 * uLevel) * (1.0 - r * 0.3);
  // 起拍时中心整体鼓起
  h += uKick * 0.05 * exp(-r * r * 3.0);
  // 起拍涟漪
  float wave = 0.0;
  for (int i = 0; i < ${RIPPLES}; i++) {
    vec4 rp = uRipple[i];
    float age = uTime - rp.z;
    if (rp.w <= 0.0 || age < 0.0 || age > 3.2) continue;
    float d = distance(uv, rp.xy);
    float x = d - age * 0.4;
    wave += rp.w * exp(-x * x * 260.0) * exp(-age * 1.0);
  }
  h += wave * 0.06;
  // 指针下的沙面迎向观众
  vec2 dp = uv - uPointer.xy;
  float lift = uPointer.z * exp(-dot(dp, dp) / 0.008);
  h += lift * 0.08;
  // 换歌的波峰把沙掀起来，顺着波往外带一点
  h += pop * 0.1;
  vec2 out2 = r > 0.001 ? c / length(c) : vec2(0.0);
  vec3 local = vec3(c * 2.0 + out2 * pop * 0.035 * (0.4 + aSeed), h);

  // 每粒沙的行程：唱片外圈的先走，同一圈里再错开一点，看过去是一股一股散开的
  vec2 disc = toDisc(c * 2.0);
  float rr = length(disc);
  float k = clamp(uFlow * 1.5 - (1.0 - rr) * 0.22 - aSeed * 0.28, 0.0, 1.0);
  float ease = mix(1.0 - pow(1.0 - k, 3.0), k * k * (3.0 - 2.0 * k), uBack);

  // 边缘：越靠边沙粒越细，按各自的种子先后散掉，不是一刀切的方框
  float edge = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
  float keep = mix(1.0, smoothstep(0.0, 0.05, edge - aSeed * 0.025), ease);

  vec4 mv = modelViewMatrix * vec4(local, 1.0);
  float spread = 1.0;
  if (uReflect <= 0.0 && ease < 1.0) {
    // 唱片这一头：正对镜头的一张圆盘，离开的时候还带着转
    float a = uSpin - ease * 0.6;
    vec2 q = mat2(cos(a), sin(a), -sin(a), cos(a)) * disc;
    vec3 from = uDiscAt + vec3(q * uDiscR, 0.0);
    vec3 way = mv.xyz - from;
    // 路上拱起一点弧，各走各的弧，是一条流动的沙带，不是一块布
    float arc = sin(ease * PI) * (aSeed - 0.3) * 0.2;
    mv.xyz = from + way * ease + vec3(-way.y, way.x, 0.0) * arc;
    mv.z += sin(ease * PI) * 0.25 * aSeed;
    spread = mix(uDiscR, 1.0, ease);
  }
  float size = uPx * (2.0 / uGrid) * uDot * spread / max(0.05, -mv.z);
  gl_PointSize = size * keep * (0.9 + 0.2 * aSeed) * (1.0 + pop * 0.35 + wave * 0.25);
  gl_Position = projectionMatrix * mv;
  vFade = 1.0;
  if (uReflect > 0.0) {
    // 倒影：离台面越远越淡，沙粒稍微化开一点，像光滑台面上的柔反射
    float below = uFloorY - (modelMatrix * vec4(local, 1.0)).y;
    vFade = uReflect * exp(-max(below, 0.0) * 1.8) * smoothstep(0.6, 1.0, ease);
    gl_PointSize *= 1.35;
  }

  // 着色：保住封面本来的颜色；背光的坡暗下去、迎光的坡亮一点，高处再亮一点点
  float shade = 0.74 + 0.42 * max(diff, 0.0) + 0.1 * rel;
  float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
  float glow = 1.0 + uKick * 0.05 + uHigh * 0.08 * smoothstep(0.45, 0.9, lum) + pop * 0.4 + wave * 0.15 + lift * 0.1;
  vColor = col * shade * glow * (0.95 + 0.1 * aSeed);
  if (uHushK > 0.0 && uReflect <= 0.0) {
    float up = (gl_Position.y / gl_Position.w - uHush.x) / max(uHush.y, 0.05);
    float near = 1.0 - smoothstep(-0.2, 3.2, up);
    float lum = dot(vColor, vec3(0.2126, 0.7152, 0.0722));
    vColor *= 1.0 - uHushK * near * 0.7 * smoothstep(0.08, 0.5, lum);
  }
  if (ease < 1.0) {
    // 还在唱片上时是唱片的颜色：标签是封面，外圈是黑胶和两束反光；离开了才慢慢显出自己那一格的颜色
    vec3 label = texture2D(uColB, 0.5 + disc / ${LABEL.toFixed(2)} * 0.5).rgb;
    // 反光不跟着唱片转
    float ang = atan(disc.y, disc.x) + uSpin;
    float sheen = pow(abs(cos(ang - 0.87)), 16.0) * 0.045 * smoothstep(${LABEL.toFixed(2)}, 0.7, rr);
    vec3 vinyl = vec3(0.008 + sheen);
    vec3 onDisc = mix(label, vinyl, smoothstep(${(LABEL - 0.012).toFixed(3)}, ${(LABEL + 0.012).toFixed(3)}, rr));
    vColor = mix(onDisc, vColor, smoothstep(0.08, 0.6, ease));
  }
}
`;

const fragment = /* glsl */ `
varying vec3 vColor;
varying float vFade;
void main() {
  // 一粒细沙：中心实、边缘柔柔地化开，相邻的沙粒彼此融在一起，不留硬边和黑缝
  vec2 q = gl_PointCoord * 2.0 - 1.0;
  float d = dot(q, q);
  if (d > 1.0) discard;
  float a = 1.0 - smoothstep(0.18, 1.0, d);
  gl_FragColor = vec4(vColor, a * vFade);
}
`;

/** 固定的伪随机：同一格永远同一个值 */
function hash(x: number, y: number) {
  const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return s - Math.floor(s);
}

export class CoverField {
  /** 整片细沙，场景只摆它的位置和角度 */
  readonly mesh = new THREE.Group();
  readonly points: THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial>;
  /** 地台上的倒影，挂在场景根上 */
  readonly reflection: THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private readonly reflectUniforms: Record<string, THREE.IUniform>;
  readonly uniforms: Record<string, THREE.IUniform>;
  readonly spectrum: THREE.DataTexture;
  /** 浮雕高度图的分辨率 */
  readonly reliefRes = 128;
  private readonly specData: Uint8Array;
  private readonly specSmooth = new Float32Array(BANDS);
  private art: CoverArt | null = null;
  private prev: CoverArt | null = null;
  private rippleSlot = 0;

  constructor(readonly grid: number) {
    const count = grid * grid;
    const cells = new Float32Array(count * 2);
    const seeds = new Float32Array(count);
    for (let y = 0; y < grid; y++) {
      for (let x = 0; x < grid; x++) {
        const i = y * grid + x;
        // 格心加一点固定错位，打散规则网格
        cells[i * 2] = (x + 0.5 + (hash(x, y) - 0.5) * 0.55) / grid;
        cells[i * 2 + 1] = (y + 0.5 + (hash(y + 17.3, x) - 0.5) * 0.55) / grid;
        seeds[i] = hash(x + 3.1, y + 7.7);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(count * 3), 3));
    geo.setAttribute('aCell', new THREE.BufferAttribute(cells, 2));
    geo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));

    this.specData = new Uint8Array(BANDS * 4);
    this.spectrum = new THREE.DataTexture(this.specData, BANDS, 1, THREE.RGBAFormat);
    this.spectrum.magFilter = THREE.LinearFilter;
    this.spectrum.minFilter = THREE.LinearFilter;
    this.spectrum.needsUpdate = true;

    const one = (r: number, g: number, b: number) => {
      const t = new THREE.DataTexture(new Uint8Array([r, g, b, 255]), 1, 1, THREE.RGBAFormat);
      t.needsUpdate = true;
      return t;
    };
    const blank = one(40, 30, 26);
    const flat = one(90, 90, 90);

    this.uniforms = {
      uColA: { value: blank },
      uColB: { value: blank },
      uRelA: { value: flat },
      uRelB: { value: flat },
      uSpec: { value: this.spectrum },
      uTime: { value: 0 },
      uMorph: { value: 1 },
      uRelief: { value: 0.3 },
      uLevel: { value: 0 },
      uHigh: { value: 0 },
      uKick: { value: 0 },
      uFlow: { value: 1 },
      uDiscAt: { value: new THREE.Vector3(0, 0, -5) },
      uDiscR: { value: 0.4 },
      uSpin: { value: 0 },
      uBack: { value: 0 },
      uHush: { value: new THREE.Vector2(0, 0.2) },
      uHushK: { value: 0 },
      uGrid: { value: grid },
      uDot: { value: 1.5 },
      uPx: { value: 800 },
      uTexel: { value: 1.5 / this.reliefRes },
      uRipple: { value: Array.from({ length: RIPPLES }, () => new THREE.Vector4(0.5, 0.5, -10, 0)) },
      uPointer: { value: new THREE.Vector3(0.5, 0.5, 0) },
      uLight: { value: new THREE.Vector3(-0.55, 0.6, 0.58).normalize() },
      uReflect: { value: 0 },
      uFloorY: { value: -1.2 },
    };
    this.points = new THREE.Points(geo, new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: vertex,
      fragmentShader: fragment,
      transparent: true,
      depthWrite: false,
    }));
    this.points.frustumCulled = false;
    this.mesh.add(this.points);

    // 倒影：同一批沙粒、同一套参数，只是物体矩阵沿地台镜像，浓度另给
    this.reflectUniforms = { ...this.uniforms, uReflect: { value: 0.2 } };
    this.reflection = new THREE.Points(geo, new THREE.ShaderMaterial({
      uniforms: this.reflectUniforms,
      vertexShader: vertex,
      fragmentShader: fragment,
      transparent: true,
      depthWrite: false,
    }));
    this.reflection.frustumCulled = false;
    this.reflection.matrixAutoUpdate = false;
    this.reflection.renderOrder = -1;
  }

  /** 地台的高度变了或沙雕挪了位置：把倒影的矩阵重新算一遍（沿 y = floorY 镜像） */
  syncReflection(floorY: number, strength: number) {
    this.mesh.updateMatrixWorld();
    this.uniforms.uFloorY.value = floorY;
    this.reflectUniforms.uReflect.value = strength;
    const m = new THREE.Matrix4().makeTranslation(0, floorY, 0)
      .multiply(new THREE.Matrix4().makeScale(1, -1, 1))
      .multiply(new THREE.Matrix4().makeTranslation(0, -floorY, 0));
    this.reflection.matrix.copy(m.multiply(this.mesh.matrixWorld));
    this.reflection.matrixWorldNeedsUpdate = true;
  }

  /** 换封面：旧的作 A、新的作 B，morph 从 0 走到 1；第一次直接就位 */
  setArt(art: CoverArt, animate: boolean) {
    const u = this.uniforms;
    if (!this.art || !animate) {
      this.disposeArt(this.prev);
      if (this.art !== art) this.disposeArt(this.art);
      this.prev = null;
      u.uColA.value = u.uColB.value = art.color;
      u.uRelA.value = u.uRelB.value = art.relief;
      u.uMorph.value = 1;
    } else {
      this.disposeArt(this.prev);
      this.prev = this.art;
      u.uColA.value = this.art.color;
      u.uRelA.value = this.art.relief;
      u.uColB.value = art.color;
      u.uRelB.value = art.relief;
      u.uMorph.value = 0;
    }
    this.art = art;
  }

  get morphing() {
    return (this.uniforms.uMorph.value as number) < 1;
  }

  ripple(x: number, y: number, time: number, strength: number) {
    const v = (this.uniforms.uRipple.value as THREE.Vector4[])[this.rippleSlot++ % RIPPLES];
    v.set(x, y, time, strength);
  }

  /** 频谱再在时间上抹平一层：沙面是缓缓起伏，不是逐帧跳 */
  setSpectrum(bands: Float32Array, dt: number) {
    const k = 1 - Math.exp(-dt * 9);
    for (let i = 0; i < BANDS; i++) {
      this.specSmooth[i] += (Math.min(1, bands[i]) - this.specSmooth[i]) * k;
      this.specData[i * 4] = Math.round(this.specSmooth[i] * 255);
    }
    this.spectrum.needsUpdate = true;
  }

  /** 画布像素高度变了：沙粒的像素大小跟着变 */
  setViewport(heightPx: number, fovDeg: number) {
    this.uniforms.uPx.value = heightPx / (2 * Math.tan(((fovDeg / 2) * Math.PI) / 180));
  }

  private disposeArt(a: CoverArt | null) {
    if (!a) return;
    a.color.dispose();
    a.relief.dispose();
  }

  dispose() {
    this.disposeArt(this.prev);
    this.disposeArt(this.art);
    this.prev = this.art = null;
    this.spectrum.dispose();
    this.points.geometry.dispose();
    this.points.material.dispose();
    this.reflection.material.dispose();
  }
}
