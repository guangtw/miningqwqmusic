import * as THREE from 'three';
import type { CoverArt } from './cover';
import { BANDS } from './pulse';

/**
 * 马赛克浮雕封面：N×N 块有厚度的小方砖（tessera）嵌在一块暗色底板上。
 * - 每块砖取格内平均色，远看是封面，近看是一块块砖；
 * - 砖的高度按画面明暗起伏，侧面被左上方的主灯照出明暗，斜着看就是一块浮雕；
 * - 砖永远端正：只沿 z 轴前后起落，不倾斜、不旋转，整块封面也不摇；
 * - 律动时砖块像琴键一样起落：频谱同心环、起拍涟漪、中心鼓起；
 * - 换歌时一圈波从中心往外推，砖被推起来的那一刻换成新封面的颜色，再落回新的起伏。
 * 砖的位置只由网格决定，没有任何随机抖动。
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
uniform float uGap;
uniform vec4 uRipple[${RIPPLES}];
uniform vec3 uPointer;

attribute vec2 aCell;

varying vec3 vColor;
varying vec3 vNormal;
varying float vDepth;
varying float vTop;
varying float vRel;
varying float vGlow;

const float PI = 3.14159265;

void main() {
  vec2 uv = aCell;
  vec2 c = uv - 0.5;
  float r = length(c) * 1.4142;
  float pitch = 2.0 / uGrid;

  // 换歌：一圈波从中心往外推，m 在每块砖上从 0 走到 1，过半时换成新封面
  float m = smoothstep(r * 0.62, r * 0.62 + 0.38, uMorph);
  float swap = step(0.5, m);
  float pop = sin(m * PI);
  vec3 col = mix(texture2D(uColA, uv).rgb, texture2D(uColB, uv).rgb, swap);
  float rel = mix(texture2D(uRelA, uv).r, texture2D(uRelB, uv).r, swap);

  float h = 0.012 + rel * uRelief;
  // 频谱同心环：中心低频，往外高频
  float spec = texture2D(uSpec, vec2(clamp(r, 0.0, 1.0) * 0.94 + 0.03, 0.5)).r;
  h += spec * (0.015 + 0.06 * uLevel) * (1.0 - r * 0.3);
  // 起拍时中心整体鼓起
  h += uKick * 0.05 * exp(-r * r * 3.0);
  // 起拍涟漪：一圈砖依次弹起
  for (int i = 0; i < ${RIPPLES}; i++) {
    vec4 rp = uRipple[i];
    float age = uTime - rp.z;
    if (rp.w <= 0.0 || age < 0.0 || age > 3.2) continue;
    float d = distance(uv, rp.xy);
    float x = d - age * 0.4;
    h += rp.w * 0.06 * exp(-x * x * 260.0) * exp(-age * 1.0);
  }
  // 指针下的砖抬起来迎向观众
  vec2 dp = uv - uPointer.xy;
  h += uPointer.z * 0.08 * exp(-dot(dp, dp) / 0.008);
  // 换歌的波峰把砖推出来
  h += pop * 0.12;
  h = max(0.006, h);

  // 一块端正的砖：底在 -0.03，顶在 h
  float size = pitch * (1.0 - uGap);
  float back = -0.03;
  vec3 p = vec3(position.x * size, position.y * size, (position.z + 0.5) * (h - back) + back);
  vec3 local = vec3(c * 2.0, 0.0) + p;

  // 打开时：砖从远处一块块落回墙上，中心先到；只走直线，不转
  float k = clamp(uIntro * 1.6 - r * 0.6, 0.0, 1.0);
  float ease = 1.0 - pow(1.0 - k, 3.0);
  local.z -= (1.0 - ease) * (1.8 + r);

  vColor = col;
  vNormal = normal;
  vDepth = position.z + 0.5;
  vTop = step(0.5, normal.z);
  vRel = rel;
  float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
  // 律动只调亮度的小幅度，不闪
  vGlow = 1.0 + uKick * 0.06 + uHigh * 0.08 * smoothstep(0.45, 0.9, lum) + pop * 0.35;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(local, 1.0);
}
`;

const fragment = /* glsl */ `
uniform vec3 uLight;
varying vec3 vColor;
varying vec3 vNormal;
varying float vDepth;
varying float vTop;
varying float vRel;
varying float vGlow;
void main() {
  vec3 n = normalize(vNormal);
  // 砖面：保住封面本来的颜色，起伏高的地方略亮一点，读得出浮雕又不改画面
  vec3 top = vColor * (0.82 + 0.26 * vRel);
  // 侧面：被左上方的主灯照出明暗，越靠近底板越暗，像嵌在灰缝里
  float diff = max(dot(n, uLight), 0.0);
  vec3 side = vColor * (0.16 + 0.7 * diff) * mix(0.35, 1.0, vDepth);
  vec3 col = mix(side, top, vTop);
  gl_FragColor = vec4(col * vGlow, 1.0);
}
`;

const backingVertex = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
`;
const backingFragment = /* glsl */ `
uniform vec3 uTint;
uniform sampler2D uCol;
varying vec2 vUv;
void main() {
  // 灰缝底板：每道缝透出它那块砖的颜色、压得很暗，远看不会像一层黑纱网
  float r = length(vUv - 0.5);
  vec3 grout = texture2D(uCol, clamp((vUv - 0.5) * (2.03 / 2.0) + 0.5, 0.0, 1.0)).rgb * 0.2;
  gl_FragColor = vec4(grout + uTint * (1.0 - r * 0.8), 1.0);
}
`;

export class CoverField {
  /** 整块马赛克（砖 + 底板），场景只摆它的位置和角度 */
  readonly mesh = new THREE.Group();
  readonly tiles: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  private readonly backing: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  readonly uniforms: Record<string, THREE.IUniform>;
  readonly spectrum: THREE.DataTexture;
  private readonly specData: Uint8Array;
  private readonly specSmooth = new Float32Array(BANDS);
  private art: CoverArt | null = null;
  private prev: CoverArt | null = null;
  private rippleSlot = 0;

  constructor(readonly grid: number) {
    const box = new THREE.BoxGeometry(1, 1, 1);
    const geo = new THREE.InstancedBufferGeometry();
    geo.setIndex(box.getIndex());
    geo.setAttribute('position', box.getAttribute('position'));
    geo.setAttribute('normal', box.getAttribute('normal'));
    const cells = new Float32Array(grid * grid * 2);
    for (let y = 0; y < grid; y++) {
      for (let x = 0; x < grid; x++) {
        const i = (y * grid + x) * 2;
        cells[i] = (x + 0.5) / grid;
        cells[i + 1] = (y + 0.5) / grid;
      }
    }
    geo.setAttribute('aCell', new THREE.InstancedBufferAttribute(cells, 2));
    geo.instanceCount = grid * grid;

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
      uRelief: { value: 0.26 },
      uLevel: { value: 0 },
      uHigh: { value: 0 },
      uKick: { value: 0 },
      uIntro: { value: 0 },
      uGrid: { value: grid },
      uGap: { value: 0.1 },
      uRipple: { value: Array.from({ length: RIPPLES }, () => new THREE.Vector4(0.5, 0.5, -10, 0)) },
      uPointer: { value: new THREE.Vector3(0.5, 0.5, 0) },
      uLight: { value: new THREE.Vector3(-0.62, 0.66, 0.42).normalize() },
    };
    this.tiles = new THREE.Mesh(geo, new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: vertex,
      fragmentShader: fragment,
    }));
    this.tiles.frustumCulled = false;

    this.backing = new THREE.Mesh(
      new THREE.PlaneGeometry(2.03, 2.03),
      new THREE.ShaderMaterial({
        uniforms: { uTint: { value: new THREE.Color(0.012, 0.01, 0.009) }, uCol: { value: blank } },
        vertexShader: backingVertex,
        fragmentShader: backingFragment,
      }),
    );
    this.backing.position.z = -0.03;
    this.mesh.add(this.backing, this.tiles);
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
    this.backing.material.uniforms.uCol.value = art.color;
    const tint = art.palette.avg.clone().lerp(art.palette.deep, 0.5);
    const L = 0.2126 * tint.r + 0.7152 * tint.g + 0.0722 * tint.b;
    (this.backing.material.uniforms.uTint.value as THREE.Color).copy(tint.multiplyScalar(L > 1e-4 ? 0.012 / L : 1));
  }

  get morphing() {
    return (this.uniforms.uMorph.value as number) < 1;
  }

  ripple(x: number, y: number, time: number, strength: number) {
    const v = (this.uniforms.uRipple.value as THREE.Vector4[])[this.rippleSlot++ % RIPPLES];
    v.set(x, y, time, strength);
  }

  /** 频谱再在时间上抹平一层：砖是缓缓起落，不是逐帧跳 */
  setSpectrum(bands: Float32Array, dt: number) {
    const k = 1 - Math.exp(-dt * 9);
    for (let i = 0; i < BANDS; i++) {
      this.specSmooth[i] += (Math.min(1, bands[i]) - this.specSmooth[i]) * k;
      this.specData[i * 4] = Math.round(this.specSmooth[i] * 255);
    }
    this.spectrum.needsUpdate = true;
  }

  /** 每帧：底板跟着打开动画出现 */
  sync(intro: number) {
    const e = 1 - Math.pow(1 - Math.min(1, intro * 1.3), 3);
    this.backing.scale.setScalar(Math.max(0.001, e));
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
    this.tiles.geometry.dispose();
    this.tiles.material.dispose();
    this.backing.geometry.dispose();
    this.backing.material.dispose();
  }
}
