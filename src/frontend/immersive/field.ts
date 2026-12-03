import * as THREE from 'three';
import type { CoverArt } from './cover';
import { BANDS } from './pulse';

/**
 * 细沙浮雕封面：几万粒细沙铺成这张封面，像一幅沙画立在夜里。
 * - 每粒沙取它那一点的封面色；沙面按画面明暗起伏成浮雕，
 *   再用起伏的坡度算一道左上方来的侧光——正面看也读得出起伏，斜着看就是一块立体的沙雕；
 * - 律动时沙面像被声波吹动：频谱同心环、起拍涟漪、中心鼓起，只改高度和一点亮度，不闪；
 * - 换歌时一道波从中心往外推，沙粒被掀起、换成新封面的颜色再落回新的起伏；
 * - 打开时沙粒从远处落回，中心先到；边缘不是一刀切的方框，沙粒越靠边越细，慢慢散开。
 * 沙粒的位置由网格加一点固定的错位决定（只为打散规则网格的摩尔纹），从不随机抖动。
 *
 * 局部坐标：x、y ∈ [-1, 1]，z 朝向观众。
 */

export const RIPPLES = 6;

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
uniform float uIntro;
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

  // 打开时：沙粒从远处落回，中心先到，每粒错开一点点
  float k = clamp(uIntro * 1.7 - r * 0.55 - aSeed * 0.15, 0.0, 1.0);
  float ease = 1.0 - pow(1.0 - k, 3.0);
  local.z -= (1.0 - ease) * (1.2 + r * 1.5);
  local.xy *= mix(1.12, 1.0, ease);

  // 边缘：越靠边沙粒越细，按各自的种子先后散掉，不是一刀切的方框
  float edge = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
  float keep = smoothstep(0.0, 0.05, edge - aSeed * 0.025);

  vec4 mv = modelViewMatrix * vec4(local, 1.0);
  float size = uPx * (2.0 / uGrid) * uDot / max(0.05, -mv.z);
  gl_PointSize = size * keep * (0.9 + 0.2 * aSeed) * (1.0 + pop * 0.35 + wave * 0.25);
  gl_Position = projectionMatrix * mv;
  vFade = 1.0;
  if (uReflect > 0.0) {
    // 倒影：离台面越远越淡，沙粒稍微化开一点，像光滑台面上的柔反射
    float below = uFloorY - (modelMatrix * vec4(local, 1.0)).y;
    vFade = uReflect * exp(-max(below, 0.0) * 1.8);
    gl_PointSize *= 1.35;
  }

  // 着色：保住封面本来的颜色；背光的坡暗下去、迎光的坡亮一点，高处再亮一点点
  float shade = 0.74 + 0.42 * max(diff, 0.0) + 0.1 * rel;
  float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
  float glow = 1.0 + uKick * 0.05 + uHigh * 0.08 * smoothstep(0.45, 0.9, lum) + pop * 0.4 + wave * 0.15 + lift * 0.1;
  vColor = col * shade * glow * (0.95 + 0.1 * aSeed);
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
      uIntro: { value: 0 },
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
