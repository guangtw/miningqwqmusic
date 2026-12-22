import * as THREE from 'three';
import type { LyricLine } from '../api/types';
import { wordProgress } from '../lib/lrc';

/**
 * 3D 歌词：每一行是一组「字片」，真实地摆在场景里——沿一段朝观众弯的弧排开，
 * 有自己的位置、倾角和景深，转动视角时能看见它们和点阵封面的前后关系。
 *
 * 每个字独立动画：从后方翻上来就位、唱到时被一道波峰托起并点亮、
 * 唱完一起往镜头方向漂过去散焦消失。光晕用同一张字图的高层 mip 采样，不另外做模糊。
 */

const vertex = /* glsl */ `
uniform float uTime;
uniform float uEnterAt;
uniform float uExitAt;
uniform float uProgress;
uniform float uTranslationProgress;
uniform float uSinging;
uniform float uCurve;
uniform float uBeat;
uniform float uBlur;

attribute vec4 aLayout;  // 字中心 x、y（行内，弯曲前），字片宽、高
attribute vec4 aUV;      // u0 v0 u1 v1
attribute vec2 aIdx;     // 字序、所属段（0 原文 / 1 副行）

varying vec2 vUV;
varying float vSung;
varying float vAlpha;
varying float vBlur;
varying float vCrest;
varying vec2 vQuad;

float outCubic(float t) { return 1.0 - pow(1.0 - t, 3.0); }
float inCubic(float t) { return t * t * t; }

void main() {
  float i = aIdx.x;
  float sub = aIdx.y;
  float p = (sub > 0.5 ? uTranslationProgress : uProgress) - i;
  float sung = clamp(p, 0.0, 1.0);
  float dist = p - 0.5;
  float crest = exp(-dist * dist * 2.2) * uSinging * (1.0 - sub);

  float tE = clamp((uTime - uEnterAt - i * 0.032 - sub * 0.18) / 0.75, 0.0, 1.0);
  float e = outCubic(tE);
  float tX = uExitAt > 0.0 ? clamp((uTime - uExitAt - i * 0.008) / 0.7, 0.0, 1.0) : 0.0;
  float x = 1.0 - pow(1.0 - tX, 2.0);

  vec2 corner = position.xy * aLayout.zw;
  // 入场：字从下后方翻起来
  float flip = (1.0 - e) * 1.1;
  corner.y *= cos(flip);
  float cz = sin(flip) * position.y * aLayout.w;
  float scale = (1.0 + crest * 0.085 + uBeat * 0.018) * (1.0 + x * 0.35);
  corner *= scale;

  float cx = aLayout.x;
  float cy = aLayout.y + crest * 0.014 - (1.0 - e) * 0.06 + x * 0.55;
  float lift = crest * 0.05 - (1.0 - e) * 0.65 + x * 0.7;

  // 沿圆柱面弯：两端朝观众
  float k = max(uCurve, 1e-4);
  float a = cx * k;
  float px = sin(a) / k;
  float pz = (1.0 - cos(a)) / k;
  vec3 tangent = vec3(cos(a), 0.0, sin(a));
  vec3 normal = vec3(-sin(a), 0.0, cos(a));
  vec3 pos = vec3(px, cy, pz) + tangent * corner.x + vec3(0.0, corner.y, 0.0) + normal * (lift + cz);

  vUV = mix(aUV.xy, aUV.zw, position.xy + 0.5);
  vQuad = position.xy + 0.5;
  vSung = sung;
  vCrest = crest;
  vAlpha = smoothstep(0.0, 0.55, tE) * (1.0 - smoothstep(0.0, 0.42, tX));
  vBlur = (1.0 - e) * 4.5 + x * 5.0 + uBlur;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
}
`;

const fragment = /* glsl */ `
uniform sampler2D uMap;
uniform vec3 uLit;
uniform vec3 uDim;
uniform vec3 uGlow;
uniform float uDimAlpha;
uniform float uOpacity;
uniform float uGlowAmt;
varying vec2 vUV;
varying float vSung;
varying float vAlpha;
varying float vBlur;
varying float vCrest;
varying vec2 vQuad;
void main() {
  float a = texture2D(uMap, vUV, vBlur).a;
  // 光晕取高层 mip；每个字只画在自己的字片里，所以要在字片边上渐隐，否则会露出方框
  vec2 qe = min(vQuad, 1.0 - vQuad);
  float fence = smoothstep(0.0, 0.15, qe.x) * smoothstep(0.0, 0.15, qe.y);
  float halo = texture2D(uMap, vUV, 3.6 + vBlur * 0.5).a * fence;
  float s = vSung;
  vec3 col = mix(uDim, uLit, s) * (1.0 + vCrest * 0.12);
  float A = a * mix(uDimAlpha, 1.0, s) * vAlpha * uOpacity * mix(1.0, fence, smoothstep(1.0, 3.0, vBlur));
  float G = halo * (0.18 + 0.82 * s) * uGlowAmt * vAlpha * uOpacity;
  // 光晕一半是淡淡的封面色，一半是压暗背后的阴影：字浮在亮砖上也读得清，又不像霓虹灯
  vec3 rgb = col * A + uGlow * G * (0.45 + vCrest * 0.35);
  gl_FragColor = vec4(rgb, A + G * 0.45);
}
`;

export interface RunSpec {
  text: string;
  words?: LyricLine['words'];
  /** CSS font shorthand 里除字号以外的部分，如 "600" 或 "italic 500" */
  weight: string;
  family: string;
  /** 世界单位下的字高 */
  size: number;
}

interface Glyph {
  ch: string;
  run: number;
  idx: number;
  /** 画布上的位置（含留白） */
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  /** 世界坐标（弯曲前） */
  x: number;
  y: number;
  w: number;
  h: number;
}

const FONT_PX = 104;
const PAD = 30;
const MAX_W = 2048;

const splitGraphemes = (text: string) => [...text];

/** 太宽的一行拆成两行：拉丁文在空格处断，中日文在接近一半的地方断 */
function wrap(chars: string[], widths: number[], maxW: number): number[] {
  const total = widths.reduce((s, w) => s + w, 0);
  if (total <= maxW || chars.length < 4) return [chars.length];
  let best = -1;
  let bestScore = Infinity;
  let acc = 0;
  const hasSpace = chars.includes(' ');
  for (let i = 1; i < chars.length - 1; i++) {
    acc += widths[i - 1];
    if (hasSpace && chars[i] !== ' ') continue;
    const score = Math.abs(acc - total / 2);
    if (score < bestScore) {
      bestScore = score;
      best = i;
    }
  }
  if (best < 0) best = Math.ceil(chars.length / 2);
  return [best, chars.length];
}

function glyphCues(words: RunSpec['words']) {
  let firstGlyph = 0;
  return (words ?? []).map(word => {
    const glyphCount = splitGraphemes(word.text).length;
    const cue = { word, firstGlyph, glyphCount };
    firstGlyph += glyphCount;
    return cue;
  });
}

export class LyricLine3D {
  readonly mesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  readonly uniforms: Record<string, THREE.IUniform>;
  private readonly count: number;
  private readonly translationCount: number;
  private readonly cues: ReturnType<typeof glyphCues>;
  private readonly translationCues: ReturnType<typeof glyphCues>;
  readonly width: number;
  readonly height: number;
  private readonly texture: THREE.CanvasTexture;

  constructor(runs: RunSpec[], maxWidth: number) {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d')!;
    const glyphs: Glyph[] = [];
    let y = 0;
    let rowsTotal = 0;
    const rowLines: { glyphs: Glyph[]; width: number; size: number }[] = [];

    // 先量：每段可能拆成两行
    runs.forEach((run, r) => {
      const px = FONT_PX * (run.size / runs[0].size);
      ctx.font = `${run.weight} ${px}px ${run.family}`;
      const chars = splitGraphemes(run.text);
      const advPx = chars.map((c) => ctx.measureText(c).width + px * 0.02);
      const toWorld = run.size / px;
      const breaks = wrap(chars, advPx.map((w) => w * toWorld), maxWidth);
      let start = 0;
      for (const end of breaks) {
        const row: Glyph[] = [];
        let wx = 0;
        for (let i = start; i < end; i++) {
          const w = advPx[i] * toWorld;
          row.push({ ch: chars[i], run: r, idx: i, sx: 0, sy: 0, sw: advPx[i] + PAD * 2, sh: px * 1.3 + PAD * 2, x: wx + w / 2, y: 0, w: (advPx[i] + PAD * 2) * toWorld, h: (px * 1.3 + PAD * 2) * toWorld });
          wx += w;
        }
        rowLines.push({ glyphs: row, width: wx, size: run.size });
        start = end;
      }
    });

    // 行内居中，各行自上而下排
    const gap = (s: number) => s * 1.22;
    let maxRowW = 0;
    rowLines.forEach((row) => {
      maxRowW = Math.max(maxRowW, row.width);
      rowsTotal += gap(row.size);
    });
    // 实在放不下就整体缩小
    const shrink = maxRowW > maxWidth ? maxWidth / maxRowW : 1;
    y = rowsTotal / 2;
    rowLines.forEach((row, ri) => {
      const h = gap(row.size);
      y -= h / 2;
      for (const g of row.glyphs) {
        g.x = (g.x - row.width / 2) * shrink;
        g.y = y * shrink + (ri === 0 ? 0 : 0);
        g.w *= shrink;
        g.h *= shrink;
        glyphs.push(g);
      }
      y -= h / 2;
    });
    this.width = maxRowW * shrink;
    this.height = rowsTotal * shrink;

    // 画布排字：每个字单独占一格，四周留足光晕的空白，邻字不会互相渗
    let cx = 0;
    let cy = 0;
    let shelf = 0;
    let canvasW = 0;
    for (const g of glyphs) {
      if (cx + g.sw > MAX_W) {
        cx = 0;
        cy += shelf;
        shelf = 0;
      }
      g.sx = cx;
      g.sy = cy;
      cx += g.sw;
      canvasW = Math.max(canvasW, cx);
      shelf = Math.max(shelf, g.sh);
    }
    canvas.width = Math.max(4, Math.ceil(canvasW));
    canvas.height = Math.max(4, Math.ceil(cy + shelf));
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const g of glyphs) {
      const run = runs[g.run];
      const px = FONT_PX * (run.size / runs[0].size);
      ctx.font = `${run.weight} ${px}px ${run.family}`;
      ctx.fillText(g.ch, g.sx + g.sw / 2, g.sy + g.sh / 2 + px * 0.04);
    }

    this.texture = new THREE.CanvasTexture(canvas);
    this.texture.anisotropy = 8;
    this.texture.minFilter = THREE.LinearMipmapLinearFilter;

    const n = glyphs.length;
    const layout = new Float32Array(n * 4);
    const uv = new Float32Array(n * 4);
    const idx = new Float32Array(n * 2);
    const W = canvas.width;
    const H = canvas.height;
    glyphs.forEach((g, i) => {
      layout.set([g.x, g.y, g.w, g.h], i * 4);
      // CanvasTexture 默认 flipY：画布顶部是 v=1
      uv.set([g.sx / W, 1 - (g.sy + g.sh) / H, (g.sx + g.sw) / W, 1 - g.sy / H], i * 4);
      idx.set([g.idx, g.run], i * 2);
    });
    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]), 3));
    geo.setIndex([0, 1, 2, 0, 2, 3]);
    geo.setAttribute('aLayout', new THREE.InstancedBufferAttribute(layout, 4));
    geo.setAttribute('aUV', new THREE.InstancedBufferAttribute(uv, 4));
    geo.setAttribute('aIdx', new THREE.InstancedBufferAttribute(idx, 2));
    geo.instanceCount = n;
    this.count = splitGraphemes(runs[0].text).length;
    this.translationCount = splitGraphemes(runs[1]?.text ?? '').length;
    this.cues = glyphCues(runs[0].words);
    this.translationCues = glyphCues(runs[1]?.words);

    this.uniforms = {
      uMap: { value: this.texture },
      uTime: { value: 0 },
      uEnterAt: { value: 0 },
      uExitAt: { value: -1 },
      uProgress: { value: 0 },
      uTranslationProgress: { value: 0 },
      uSinging: { value: 0 },
      uCurve: { value: 0.32 },
      uBeat: { value: 0 },
      uBlur: { value: 0 },
      uLit: { value: new THREE.Color(0.93, 0.925, 0.91) },
      uDim: { value: new THREE.Color(0.78, 0.78, 0.8) },
      uGlow: { value: new THREE.Color(1, 0.6, 0.4) },
      uDimAlpha: { value: 0.5 },
      uOpacity: { value: 1 },
      uGlowAmt: { value: 0.26 },
    };
    const mat = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: vertex,
      fragmentShader: fragment,
      transparent: true,
      depthWrite: false,
      premultipliedAlpha: true,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 10;
  }

  setLyricTime(timeMs: number, active: boolean) {
    const u = this.uniforms;
    u.uProgress.value = active ? this.count : 0;
    u.uTranslationProgress.value = active ? this.translationCount : 0;
    u.uSinging.value = 0;
    if (!active) return;
    for (const { word, firstGlyph, glyphCount } of this.cues) {
      if (timeMs >= word.endMs) continue;
      u.uProgress.value = firstGlyph + glyphCount * wordProgress(word, timeMs);
      u.uSinging.value = timeMs >= word.startMs ? 1 : 0;
      break;
    }
    for (const { word, firstGlyph, glyphCount } of this.translationCues) {
      if (timeMs >= word.endMs) continue;
      u.uTranslationProgress.value = firstGlyph + glyphCount * wordProgress(word, timeMs);
      break;
    }
  }

  dispose() {
    this.texture.dispose();
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}
