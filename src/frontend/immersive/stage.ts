import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { lineProgress, type DisplayLine } from '../lib/lrc';
import { Backdrop } from './backdrop';
import { UpNextCards, type UpNext } from './cards';
import { loadCoverArt, type CoverPalette } from './cover';
import { CoverField } from './field';
import { LyricLine3D, type RunSpec } from './lyrics';
import { PulseDriver } from './pulse';

/**
 * 沉浸页的 3D 场景：点阵封面悬在一片点阵地形上方，地平线在远处发光，
 * 歌词作为真实的 3D 物体浮在封面前面，右侧斜插着「接下来」的卡片。
 * 拖动转视角、滚轮/双指缩放、点封面荡涟漪、指针下的点会迎上来；松手一会儿镜头自己回位。
 */

export interface StageInput {
  playing: boolean;
  timeMs: number;
  lines: DisplayLine[];
  /** 无时间轴的歌词由可滚动的文字层显示。 */
  plainLyrics?: boolean;
  active: number;
  upNext: UpNext[];
}

export interface StageTrack {
  id: string;
  name: string;
  artists: string;
  cover?: string;
  tint: { h: number; s: number };
}

export interface StageOptions {
  read: () => StageInput;
  tap: () => AnalyserNode | null;
  onPlayIndex: (index: number) => void;
  onDoubleTap: () => void;
  onActivity: () => void;
  reducedMotion: boolean;
}

interface Layout {
  wide: boolean;
  target: THREE.Vector3;
  dist: number;
  field: THREE.Vector3;
  fieldYaw: number;
  lyric: THREE.Vector3;
  lyricMax: number;
  lyricSize: number;
  cards: THREE.Vector3 | null;
}

interface Pose {
  x: number;
  y: number;
  z: number;
  rotY: number;
  rotZ: number;
  scale: number;
  opacity: number;
  blur: number;
}

interface LyricItem {
  key: string;
  line: LyricLine3D;
  group: THREE.Group;
  index: number;
  pose: Pose;
  slot: number;
  exitAt: number;
  title: boolean;
}

const FOV = 34;
const TAN = Math.tan(((FOV / 2) * Math.PI) / 180);

const finalShader = {
  uniforms: {
    tDiffuse: { value: null },
    uTime: { value: 0 },
    uVignette: { value: 0.9 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uTime;
    uniform float uVignette;
    varying vec2 vUv;
    float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
    void main() {
      vec4 c = texture2D(tDiffuse, vUv);
      vec2 q = vUv - 0.5;
      float v = 1.0 - smoothstep(0.32, 0.92, length(q * vec2(1.0, 1.15))) * 0.6 * uVignette;
      float g = (hash(vUv * 1024.0 + fract(uTime * 7.0) * 61.0) - 0.5) * 0.035;
      gl_FragColor = vec4(c.rgb * v + g, c.a);
    }
  `,
};

function cssVar(name: string, fallback: string) {
  if (typeof document === 'undefined') return fallback;
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

function isSoftwareRenderer(gl: WebGLRenderingContext | WebGL2RenderingContext): boolean {
  try {
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    const name = String(info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    return /swiftshader|llvmpipe|software|softpipe/i.test(name);
  } catch {
    return false;
  }
}

export function webglAvailable(): boolean {
  try {
    const c = document.createElement('canvas');
    return !!(c.getContext('webgl2') || c.getContext('webgl'));
  } catch {
    return false;
  }
}

export class ImmersiveStage {
  readonly canvas: HTMLCanvasElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly composer: EffectComposer;
  private readonly bloom: UnrealBloomPass;
  private readonly final: ShaderPass;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(FOV, 1, 0.05, 120);
  private readonly field: CoverField;
  private readonly backdrop: Backdrop;
  private readonly cards: UpNextCards;
  private readonly lyricRoot = new THREE.Group();
  private readonly pulse: PulseDriver;
  private readonly fonts: { display: string; didone: string; mono: string };

  private layout: Layout | null = null;
  private raf = 0;
  private last = 0;
  private time = 0;
  private real = 0;
  private intro = 0;
  private running = false;
  private disposed = false;
  private dpr = 1;
  private dprCap = 2;
  private software = false;
  private slowFor = 0;
  private frameMs = 16;
  /** 每帧最多推进的秒数；软件渲染截图时调大，让动画能走完 */
  maxDt = 0.1;

  // 镜头
  private yaw = 0;
  private pitch = 0;
  private yawVel = 0;
  private pitchVel = 0;
  private zoom = 1;
  private zoomTarget = 1;
  private idleFor = 10;
  private hoverX = 0;
  private hoverY = 0;
  private hx = 0;
  private hy = 0;

  // 指针
  private readonly pointers = new Map<number, { x: number; y: number }>();
  private downAt: { x: number; y: number; t: number } | null = null;
  private dragging = false;
  private pinch = 0;
  private lastTap = 0;
  private readonly ray = new THREE.Raycaster();
  private readonly ndc = new THREE.Vector2();
  private pointerUv: THREE.Vector2 | null = null;
  private pointerStrength = 0;

  // 歌曲
  private track: StageTrack | null = null;
  private trackSerial = 0;
  private palette: CoverPalette | null = null;
  private readonly tintTarget = {
    deep: new THREE.Color(0.03, 0.024, 0.024),
    accent: new THREE.Color(0.85, 0.5, 0.32),
    pool: new THREE.Color(0.32, 0.2, 0.14),
    quads: [0, 1, 2, 3].map(() => new THREE.Color(0.03, 0.025, 0.025)),
  };
  private readonly glow = new THREE.Color(1, 0.62, 0.42);
  private readonly dim = new THREE.Color(0.8, 0.72, 0.66);

  // 歌词
  private items: LyricItem[] = [];
  private linesRef: DisplayLine[] | null = null;
  private generation = 0;

  constructor(private readonly host: HTMLElement, private readonly opts: StageOptions) {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'im-canvas';
    this.canvas.setAttribute('aria-hidden', 'true');
    host.appendChild(this.canvas);

    this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: false, alpha: false, powerPreference: 'high-performance' });
    this.renderer.setClearColor(0x050404, 1);
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.renderer.toneMappingExposure = 1.0;
    // 显卡被浏览器拉黑时会退到软件渲染（SwiftShader / llvmpipe）：效果一样不少，只把内部分辨率降一半、不做多重采样，
    // 否则每帧要卡主线程几百毫秒，连按钮都点不动
    const software = isSoftwareRenderer(this.renderer.getContext());
    this.host.dataset.renderer = software ? 'software' : 'gpu';
    this.software = software;
    this.dprCap = software ? 0.5 : 2;
    this.dpr = this.budgetDpr();
    this.renderer.setPixelRatio(this.dpr);

    // 抗锯齿两道：几何边（卡片、字片的边）交给多重采样，1.5 倍以下的屏 4 倍、更细的屏 2 倍；
    // 沙粒边缘、字图、光晕这类多重采样管不到的，最后再过一道 SMAA
    const target = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: software ? 0 : this.dpr < 1.5 ? 4 : 2 });
    this.composer = new EffectComposer(this.renderer, target);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(4, 4), 0.26, 0.4, 0.96);
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());
    this.final = new ShaderPass(finalShader);
    this.composer.addPass(this.final);
    if (!software) this.composer.addPass(new SMAAPass());

    // 画布上没有 CSS 的逐字回退链那么聪明：在 system-ui 之前补上常见的思源/Noto 名字，免得落到楷体
    const cjkSans = `'Noto Sans CJK SC', 'Source Han Sans SC'`;
    const display = cssVar('--display', 'system-ui, sans-serif').replace(/\bsystem-ui\b/, `${cjkSans}, system-ui`);
    this.fonts = {
      display,
      didone: `${cssVar('--didone', 'Georgia, serif')}, ${cssVar('--serif-sc', 'serif')}`,
      mono: cssVar('--mono', 'monospace'),
    };

    const mobile = Math.min(window.innerWidth, window.innerHeight) < 600;
    // 细沙的密度：远看是那张封面，近看是一粒粒沙
    this.field = new CoverField(mobile ? 124 : 168);
    this.backdrop = new Backdrop();
    this.cards = new UpNextCards({ display: this.fonts.display, mono: this.fonts.mono });
    this.pulse = new PulseDriver(opts.tap);

    this.scene.add(this.backdrop.sky, this.field.reflection, this.field.mesh, this.lyricRoot, this.cards.group);

    this.bindPointer();
    this.resize();
    this.canvas.addEventListener('webglcontextlost', this.onContextLost);
    (window as unknown as { __immersive?: unknown }).__immersive = this;
  }

  // ---------- 生命周期 ----------

  start() {
    if (this.running || this.disposed) return;
    this.running = true;
    this.last = performance.now();
    const loop = (now: number) => {
      if (!this.running) return;
      this.raf = requestAnimationFrame(loop);
      const dt = Math.min(this.maxDt, (now - this.last) / 1000);
      this.last = now;
      this.frame(dt);
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
  }

  /**
   * 不开表先画一帧：所有着色器（沙、天空、字、卡片、泛光、SMAA）在这一下编译完。
   * 放在过渡开始之前做，过渡里的第一帧就不会卡住几百毫秒
   */
  prewarm() {
    if (this.disposed || this.running) return;
    this.frame(0);
  }

  /**
   * 每次进入（打开面板、从普通切过来）都重演一段入场：沙从深处聚拢、镜头从远处推近、空间从暗里亮起来。
   * from 是入场从哪儿开始（0 = 从头，越大越短）；正在入场的不往回倒
   */
  enter(from = 0) {
    if (this.opts.reducedMotion) return;
    this.intro = Math.min(this.intro, from);
  }

  /** 沙雕停稳时在屏幕上占的矩形（CSS 像素，相对画布）：小唱片从播放台飞进来就落在这里 */
  coverRect(): { x: number; y: number; w: number; h: number } | null {
    const L = this.layout;
    const w = this.host.clientWidth;
    const h = this.host.clientHeight;
    if (!L || !w || !h) return null;
    const cam = this.camera.clone();
    const pitch = 0.1;
    cam.position.set(L.target.x, L.target.y + Math.sin(pitch) * L.dist, L.target.z + Math.cos(pitch) * L.dist);
    cam.lookAt(L.target);
    cam.updateMatrixWorld();
    this.field.mesh.updateMatrixWorld();
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [cx, cy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      const v = new THREE.Vector3(cx, cy, 0).applyMatrix4(this.field.mesh.matrixWorld).project(cam);
      const px = (v.x * 0.5 + 0.5) * w;
      const py = (0.5 - v.y * 0.5) * h;
      x0 = Math.min(x0, px); x1 = Math.max(x1, px);
      y0 = Math.min(y0, py); y1 = Math.max(y1, py);
    }
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  dispose() {
    this.stop();
    this.disposed = true;
    for (const it of this.items) it.line.dispose();
    this.items = [];
    this.field.dispose();
    this.backdrop.dispose();
    this.cards.dispose();
    this.composer.dispose();
    this.renderer.dispose();
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.canvas.remove();
    const w = window as unknown as { __immersive?: unknown };
    if (w.__immersive === this) delete w.__immersive;
  }

  onContextLost = (e: Event) => {
    e.preventDefault();
    this.stop();
    this.host.dataset.gl = 'lost';
  };

  /** 按像素预算定分辨率：大屏不必跑满 2 倍，帧率比多出来的那点锐度重要 */
  private budgetDpr() {
    const device = window.devicePixelRatio || 1;
    const css = Math.max(1, (this.host.clientWidth || window.innerWidth) * (this.host.clientHeight || window.innerHeight));
    const budget = Math.sqrt(2_600_000 / css);
    // 不低于 1 倍：低于设备原生像素，沙粒和字边就要起锯齿了
    return Math.max(Math.min(1, this.dprCap), Math.min(device, this.dprCap, budget));
  }

  resize() {
    const w = Math.max(1, this.host.clientWidth);
    const h = Math.max(1, this.host.clientHeight);
    this.dpr = Math.min(this.dpr, this.budgetDpr());
    this.applySize();
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.layout = this.computeLayout(w, h);
    this.applyLayout();
  }

  private applySize() {
    const w = Math.max(1, this.host.clientWidth);
    const h = Math.max(1, this.host.clientHeight);
    this.renderer.setPixelRatio(this.dpr);
    this.renderer.setSize(w, h, false);
    this.composer.setPixelRatio(this.dpr);
    this.composer.setSize(w, h);
    this.field.setViewport(h * this.dpr, FOV);
  }

  private computeLayout(w: number, h: number): Layout {
    const aspect = w / h;
    if (aspect >= 1.1) {
      const visH = 2 / 0.62;
      const dist = visH / 2 / TAN;
      const visW = visH * aspect;
      const fx = -Math.min(0.62, visW * 0.1);
      const cardsRoom = visW > 4.3;
      const lyricZ = 1.0;
      return {
        wide: true,
        target: new THREE.Vector3(0, -0.02, 0),
        dist,
        field: new THREE.Vector3(fx, 0.04, 0),
        fieldYaw: 0.3,
        lyric: new THREE.Vector3(fx + 0.15, -0.14, lyricZ),
        lyricMax: Math.min(visW * 0.7, 4.2) * ((dist - lyricZ) / dist),
        lyricSize: 0.2,
        cards: cardsRoom ? new THREE.Vector3(visW / 2 - 0.62, 0.02, -0.15) : null,
      };
    }
    const visW = 2 / 0.86;
    const visH = visW / aspect;
    const dist = visH / 2 / TAN;
    const fy = visH / 2 - visH * 0.16 - 1;
    const lyricZ = 0.85;
    return {
      wide: false,
      target: new THREE.Vector3(0, 0, 0),
      dist,
      field: new THREE.Vector3(0, fy, 0),
      fieldYaw: 0.2,
      lyric: new THREE.Vector3(0, fy - 1.02, lyricZ),
      lyricMax: visW * 0.9 * ((dist - lyricZ) / dist),
      lyricSize: 0.165,
      cards: null,
    };
  }

  private applyLayout() {
    const L = this.layout;
    if (!L) return;
    // 封面摆好就不动：转视角的是镜头，不是封面
    this.field.mesh.position.copy(L.field);
    this.field.mesh.rotation.set(L.wide ? -0.04 : -0.1, L.fieldYaw, 0);
    this.lyricRoot.position.copy(L.lyric);
    // 地台在沙雕底边下面一点；倒影在宽屏上明显一些，竖屏下面是歌词，倒影收淡
    const floorY = L.field.y - 1.12;
    this.backdrop.setFloor(L.field.x, floorY, L.field.z);
    this.field.syncReflection(floorY, L.wide ? 0.34 : 0.16);
    this.cards.group.visible = !!L.cards;
    if (L.cards) this.cards.group.position.copy(L.cards);
    // 已有的歌词按新宽度重排
    if (this.linesRef) this.rebuildLyrics();
  }

  // ---------- 歌曲与歌词 ----------

  setTrack(track: StageTrack) {
    const first = !this.track;
    const same = this.track?.id === track.id;
    this.track = track;
    if (same) return;
    const serial = ++this.trackSerial;
    this.pulse.reset();
    void loadCoverArt(track.cover, track.tint, this.field.reliefRes).then((art) => {
      if (this.disposed || serial !== this.trackSerial) {
        art.color.dispose();
        art.relief.dispose();
        return;
      }
      this.field.setArt(art, !first);
      this.setPalette(art.palette);
      this.host.dataset.cover = art.real ? 'image' : 'tint';
    });
    // 标题行跟着新歌重建
    this.items.filter((i) => i.title).forEach((i) => this.retire(i));
  }

  private setPalette(p: CoverPalette) {
    this.palette = p;
    const hsl = { h: 0, s: 0, l: 0 };
    p.accent.getHSL(hsl);
    // 封面再亮再艳，场景也得是夜里：每种颜色按固定亮度归一，只保留色相和饱和度
    const atLum = (c: THREE.Color, lum: number, satCap = 1) => {
      const out = c.clone();
      const h2 = { h: 0, s: 0, l: 0 };
      out.getHSL(h2);
      out.setHSL(h2.h, Math.min(satCap, h2.s), h2.l);
      const L = 0.2126 * out.r + 0.7152 * out.g + 0.0722 * out.b;
      return L > 1e-4 ? out.multiplyScalar(lum / L) : out.setScalar(lum);
    };
    this.tintTarget.deep.copy(atLum(p.deep, 0.008, 0.6));
    this.tintTarget.accent.copy(atLum(p.accent, 0.18, 0.7));
    this.tintTarget.pool.copy(atLum(p.avg.clone().lerp(p.accent, 0.5), 0.05, 0.8));
    // 四团色雾：亮度压在中低段，保住色相和饱和度；白字放在上面永远读得清
    p.quads.forEach((q, i) => this.tintTarget.quads[i].copy(atLum(q, 0.07, 0.8)));
    this.glow.setHSL(hsl.h, Math.min(0.75, hsl.s), 0.6);
    this.glow.copy(atLum(this.glow, 0.32));
    this.dim.setRGB(0.86, 0.8, 0.72).lerp(new THREE.Color().setHSL(hsl.h, 0.35, 0.72), 0.28);
  }

  private retire(item: LyricItem) {
    if (item.exitAt < 0) {
      item.exitAt = this.real;
      item.line.uniforms.uExitAt.value = this.real;
    }
  }

  private rebuildLyrics() {
    // 版面变了（转屏、窗口缩放）：立刻换成新宽度的字片，不播入场
    for (const it of this.items) {
      this.lyricRoot.remove(it.group);
      it.line.dispose();
    }
    this.items = [];
    this.generation++;
  }

  private makeLine(key: string, index: number, runs: RunSpec[], title: boolean): LyricItem {
    const L = this.layout!;
    const line = new LyricLine3D(runs, L.lyricMax);
    line.uniforms.uEnterAt.value = this.real;
    line.uniforms.uCurve.value = title ? 0.42 : L.wide ? 0.3 : 0.22;
    const group = new THREE.Group();
    group.add(line.mesh);
    this.lyricRoot.add(group);
    const item: LyricItem = {
      key, line, group, index, title, slot: 1, exitAt: -1,
      pose: { x: 0, y: -0.4, z: -0.4, rotY: 0, rotZ: 0, scale: 0.6, opacity: 0, blur: 1 },
    };
    this.items.push(item);
    return item;
  }

  private runsFor(line: DisplayLine): RunSpec[] {
    const L = this.layout!;
    const runs: RunSpec[] = [{ text: line.text, words: line.words, weight: '600', family: this.fonts.display, size: L.lyricSize }];
    if (line.translation) runs.push({ text: line.translation, weight: '500', family: this.fonts.display, size: L.lyricSize * 0.46 });
    return runs;
  }

  private titleRuns(): RunSpec[] {
    const L = this.layout!;
    const t = this.track!;
    return [
      { text: t.name, weight: 'italic 600', family: this.fonts.didone, size: L.lyricSize * 1.12 },
      { text: t.artists, weight: '500', family: this.fonts.display, size: L.lyricSize * 0.42 },
    ];
  }

  /** 每句的落点：单双句左右错开、各自带一点倾角；下一句更小更远、略失焦 */
  private slotPose(item: LyricItem, slot: number): Pose {
    const L = this.layout!;
    const even = item.index % 2 === 0;
    const side = L.wide ? (even ? -1 : 1) : 0;
    if (item.title) {
      return { x: L.wide ? -0.05 : 0, y: 0.12, z: 0, rotY: L.wide ? 0.16 : 0, rotZ: L.wide ? 0.07 : 0.03, scale: 1, opacity: 1, blur: 0 };
    }
    if (slot === 0) {
      return {
        x: side * 0.18, y: 0, z: 0,
        rotY: L.wide ? (even ? 0.13 : -0.09) : 0,
        rotZ: L.wide ? (even ? 0.035 : -0.025) : 0,
        scale: 1, opacity: 1, blur: 0,
      };
    }
    return {
      x: -side * 0.3, y: -0.6 - (item.line.height - L.lyricSize * 1.2) * 0.5, z: -0.5,
      rotY: L.wide ? (even ? 0.15 : -0.15) : 0,
      rotZ: 0,
      scale: 0.6, opacity: 0.55, blur: 1.1,
    };
  }

  private updateLyrics(dt: number, input: StageInput, kick: number) {
    if (!this.layout || !this.track) return;
    if (input.lines !== this.linesRef) {
      this.linesRef = input.lines;
      for (const it of this.items) if (!it.title) this.retire(it);
      this.generation++;
    }
    const lines = input.lines;
    const gen = this.generation;
    const want: { key: string; index: number; slot: number; title: boolean }[] = [];
    if (!input.plainLyrics) {
      if (input.active < 0 || !lines.length) {
        want.push({ key: `title:${this.track.id}`, index: -1, slot: 0, title: true });
        if (lines.length) want.push({ key: `${gen}:0`, index: 0, slot: 1, title: false });
      } else {
        want.push({ key: `${gen}:${input.active}`, index: input.active, slot: 0, title: false });
        if (input.active + 1 < lines.length) want.push({ key: `${gen}:${input.active + 1}`, index: input.active + 1, slot: 1, title: false });
      }
    }
    const live = new Set(want.map((w) => w.key));
    for (const it of this.items) if (!live.has(it.key)) this.retire(it);
    for (const w of want) {
      let it = this.items.find((i) => i.key === w.key && i.exitAt < 0);
      if (!it) {
        const runs = w.title ? this.titleRuns() : this.runsFor(lines[w.index]);
        it = this.makeLine(w.key, w.index, runs, w.title);
        it.slot = w.slot;
        // 新出现在「下一句」位置的直接从那里入场；直接出现在当前位置的也就地入场
        const p = this.slotPose(it, w.slot);
        it.pose = { ...p, z: p.z, opacity: p.opacity };
      }
      it.slot = w.slot;
    }

    const k = 1 - Math.exp(-dt * 4.2);
    const glow = this.glow;
    for (const it of [...this.items]) {
      const u = it.line.uniforms;
      u.uTime.value = this.real;
      (u.uGlow.value as THREE.Color).copy(glow);
      (u.uDim.value as THREE.Color).copy(this.dim);
      if (it.exitAt < 0) {
        const target = this.slotPose(it, it.slot);
        const p = it.pose;
        p.x += (target.x - p.x) * k;
        p.y += (target.y - p.y) * k;
        p.z += (target.z - p.z) * k;
        p.rotY += (target.rotY - p.rotY) * k;
        p.rotZ += (target.rotZ - p.rotZ) * k;
        p.scale += (target.scale - p.scale) * k;
        p.opacity += (target.opacity - p.opacity) * k;
        p.blur += (target.blur - p.blur) * k;
      } else if (this.real - it.exitAt > 1.6) {
        this.lyricRoot.remove(it.group);
        it.line.dispose();
        this.items.splice(this.items.indexOf(it), 1);
        continue;
      }
      const p = it.pose;
      it.group.position.set(p.x, p.y, p.z);
      it.group.rotation.set(0, p.rotY, p.rotZ);
      it.group.scale.setScalar(p.scale);
      u.uOpacity.value = p.opacity;
      u.uBlur.value = p.blur;
      if (it.exitAt < 0) {
        const active = it.title || it.slot === 0;
        const sweep = active && !it.title && !lines[it.index]?.words?.length
          ? lineProgress(lines, it.index, input.timeMs) : 1;
        it.line.setLyricTime(input.timeMs, active, sweep);
        u.uBeat.value = it.title ? kick * 0.6 : active ? kick : 0;
      }
    }
    this.host.dataset.lyricLines = String(this.items.filter((i) => i.exitAt < 0).length);
  }

  // ---------- 指针 ----------

  private bindPointer() {
    const c = this.canvas;
    c.style.touchAction = 'none';
    const toNdc = (x: number, y: number) => {
      const r = c.getBoundingClientRect();
      this.ndc.set(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1);
      this.ray.setFromCamera(this.ndc, this.camera);
    };
    c.addEventListener('pointerdown', (e) => {
      this.opts.onActivity();
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.pointers.size === 2) {
        const [a, b] = [...this.pointers.values()];
        this.pinch = Math.hypot(a.x - b.x, a.y - b.y);
        this.dragging = true;
      }
      if (this.pointers.size === 1) {
        this.downAt = { x: e.clientX, y: e.clientY, t: performance.now() };
        this.dragging = false;
      }
      try { c.setPointerCapture(e.pointerId); } catch { /* 合成事件 */ }
    });
    c.addEventListener('pointermove', (e) => {
      const prev = this.pointers.get(e.pointerId);
      if (e.pointerType === 'mouse' && !prev) this.opts.onActivity();
      const r = c.getBoundingClientRect();
      this.hoverX = ((e.clientX - r.left) / r.width) * 2 - 1;
      this.hoverY = ((e.clientY - r.top) / r.height) * 2 - 1;
      if (prev) {
        this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (this.pointers.size === 2) {
          const [a, b] = [...this.pointers.values()];
          const d = Math.hypot(a.x - b.x, a.y - b.y);
          if (this.pinch > 0) this.zoomTarget = Math.min(1.45, Math.max(0.62, this.zoomTarget * (this.pinch / d)));
          this.pinch = d;
          return;
        }
        if (this.downAt && !this.dragging && Math.hypot(e.clientX - this.downAt.x, e.clientY - this.downAt.y) > 7) this.dragging = true;
        if (this.dragging) {
          const dx = e.clientX - prev.x;
          const dy = e.clientY - prev.y;
          const s = 2.6 / Math.max(320, r.width);
          this.yawVel = -dx * s * 60;
          this.pitchVel = dy * s * 40;
          this.yaw = Math.max(-0.85, Math.min(0.85, this.yaw - dx * s));
          this.pitch = Math.max(-0.12, Math.min(0.55, this.pitch + dy * s * 0.7));
          this.idleFor = 0;
        }
        return;
      }
      toNdc(e.clientX, e.clientY);
      const card = this.cards.pick(this.ray);
      this.pointerUv = card ? null : this.fieldUv();
      c.style.cursor = card ? 'pointer' : this.pointerUv ? 'crosshair' : 'grab';
    });
    const end = (e: PointerEvent) => {
      const had = this.pointers.delete(e.pointerId);
      if (this.pointers.size < 2) this.pinch = 0;
      if (!had || this.pointers.size > 0) return;
      const wasDrag = this.dragging;
      this.dragging = false;
      this.downAt = null;
      if (e.type === 'pointercancel' || wasDrag) return;
      toNdc(e.clientX, e.clientY);
      const card = this.cards.pick(this.ray);
      if (card) {
        this.opts.onPlayIndex(card.index);
        return;
      }
      const now = performance.now();
      if (now - this.lastTap < 320) {
        this.lastTap = 0;
        this.opts.onDoubleTap();
        return;
      }
      this.lastTap = now;
      const uv = this.fieldUv();
      if (uv) this.field.ripple(uv.x, uv.y, this.time, 1);
      if (e.pointerType !== 'mouse') {
        this.pointerUv = uv;
        this.pointerStrength = 1;
      }
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    c.addEventListener('pointerleave', (e) => {
      if (e.pointerType === 'mouse') {
        this.pointerUv = null;
        this.cards.clearHover();
        this.hoverX = this.hoverY = 0;
      }
    });
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.opts.onActivity();
      this.zoomTarget = Math.min(1.45, Math.max(0.62, this.zoomTarget * Math.exp(e.deltaY * 0.0012)));
      this.idleFor = 0;
    }, { passive: false });
  }

  private readonly plane = new THREE.Plane();
  private readonly hit = new THREE.Vector3();
  private readonly inv = new THREE.Matrix4();

  private fieldUv(): THREE.Vector2 | null {
    const m = this.field.mesh;
    m.updateMatrixWorld();
    const normal = new THREE.Vector3(0, 0, 1).transformDirection(m.matrixWorld);
    this.plane.setFromNormalAndCoplanarPoint(normal, m.position);
    if (!this.ray.ray.intersectPlane(this.plane, this.hit)) return null;
    this.inv.copy(m.matrixWorld).invert();
    const local = this.hit.clone().applyMatrix4(this.inv);
    const u = local.x / 2 + 0.5;
    const v = local.y / 2 + 0.5;
    if (u < -0.02 || u > 1.02 || v < -0.02 || v > 1.02) return null;
    return new THREE.Vector2(u, v);
  }

  // ---------- 每帧 ----------

  private frame(dt: number) {
    const L = this.layout;
    if (!L) return;
    const input = this.opts.read();
    const reduced = this.opts.reducedMotion;
    this.real += dt;
    // 暂停时场景放慢但不停：还在呼吸
    const speed = input.playing ? 1 : 0.3;
    this.time += dt * speed;
    this.intro = Math.min(1, this.intro + dt / 1.9);
    this.idleFor += dt;

    const p = this.pulse.update(dt, input);
    this.host.dataset.pulse = p.source;
    if (p.onset > 0.4) this.field.ripple(0.5, 0.5, this.time, p.onset * (reduced ? 0.4 : 0.85));

    // 镜头：拖动的惯性 → 松手 3 秒后弹回；平时缓慢摇移、跟一点指针视差
    if (!this.dragging) {
      this.yaw += this.yawVel * dt;
      this.pitch += this.pitchVel * dt;
      const damp = Math.exp(-dt * 5);
      this.yawVel *= damp;
      this.pitchVel *= damp;
      if (this.idleFor > 3) {
        const back = 1 - Math.exp(-dt * 1.1);
        this.yaw += (0 - this.yaw) * back;
        this.pitch += (0 - this.pitch) * back;
        this.zoomTarget += (1 - this.zoomTarget) * back * 0.6;
      }
      this.yaw = Math.max(-0.85, Math.min(0.85, this.yaw));
      this.pitch = Math.max(-0.12, Math.min(0.55, this.pitch));
    }
    this.zoom += (this.zoomTarget - this.zoom) * (1 - Math.exp(-dt * 6));
    const hk = 1 - Math.exp(-dt * 2.5);
    this.hx += (this.hoverX - this.hx) * hk;
    this.hy += (this.hoverY - this.hy) * hk;
    const sway = reduced ? 0 : 1;
    // 镜头只有极慢的漂移和一点指针视差；不跟拍子推拉，免得整个画面跟着晃
    const yaw = this.yaw + Math.sin(this.real * 0.09) * 0.025 * sway + this.hx * 0.04 * sway;
    const pitch = 0.1 + this.pitch + Math.sin(this.real * 0.06 + 1) * 0.012 * sway - this.hy * 0.025 * sway;
    const dist = L.dist * this.zoom * (1 + (1 - this.easeIntro()) * 0.35);
    this.camera.position.set(
      L.target.x + Math.sin(yaw) * Math.cos(pitch) * dist,
      L.target.y + Math.sin(pitch) * dist,
      L.target.z + Math.cos(yaw) * Math.cos(pitch) * dist,
    );
    this.camera.lookAt(L.target);
    this.camera.updateMatrixWorld();
    this.backdrop.syncCamera(this.camera);

    // 封面点阵
    const fu = this.field.uniforms;
    fu.uTime.value = this.time;
    fu.uIntro.value = this.intro;
    fu.uLevel.value = p.level;
    fu.uHigh.value = p.high;
    fu.uKick.value = p.kick * (reduced ? 0.4 : 1);
    if (this.field.morphing) fu.uMorph.value = Math.min(1, (fu.uMorph.value as number) + dt / 1.6);
    this.host.dataset.morph = this.field.morphing ? 'on' : 'off';
    this.field.setSpectrum(p.spectrum, dt);
    this.pointerStrength += ((this.pointerUv ? 1 : 0) - this.pointerStrength) * (1 - Math.exp(-dt * (this.pointerUv ? 6 : 2)));
    if (this.pointerUv) (fu.uPointer.value as THREE.Vector3).set(this.pointerUv.x, this.pointerUv.y, this.pointerStrength);
    else (fu.uPointer.value as THREE.Vector3).z = this.pointerStrength;

    // 背景
    this.backdrop.tint(this.tintTarget, 1 - Math.exp(-dt * 1.4));
    const su = this.backdrop.skyUniforms;
    su.uLevel.value = p.level;
    // 空间比沙先亮起来：入场走到三成多时背景已经全亮，从普通唱机交叉淡化过来时不会先沉到一片黑里
    su.uFade.value = Math.min(1, this.easeIntro() * 1.6);
    su.uTime.value = this.real;

    // 歌词：整组略微转向镜头，转视角时能看到它的立体感又不至于读不了
    const toCam = Math.atan2(this.camera.position.x - L.lyric.x, this.camera.position.z - L.lyric.z);
    this.lyricRoot.rotation.y = toCam * 0.55;
    this.lyricRoot.rotation.x = -pitch * 0.4;
    this.updateLyrics(dt, input, p.kick);

    // 接下来
    this.cards.set(input.upNext);
    this.cards.update(dt, this.real);

    this.final.uniforms.uTime.value = this.real;
    this.bloom.strength = 0.22 + p.level * 0.08;
    this.composer.render(dt);
    this.adapt(dt);
    if (!this.host.dataset.ready) this.host.dataset.ready = '1';
  }

  private easeIntro() {
    return 1 - Math.pow(1 - this.intro, 3);
  }

  /** 只降分辨率保帧率，不砍效果；只改像素比，不动版面和歌词 */
  private adapt(dt: number) {
    if (this.software) return;
    this.frameMs += (dt * 1000 - this.frameMs) * 0.08;
    // 下限 1：再低沙粒和字边就糊成锯齿了
    const floor = Math.min(1, this.dprCap);
    if (this.frameMs > 21 && this.dpr > floor) {
      this.slowFor += dt;
      if (this.slowFor > 1.2) {
        this.slowFor = 0;
        this.frameMs = 16;
        this.dpr = Math.max(floor, this.dpr * 0.8);
        this.applySize();
      }
    } else this.slowFor = 0;
  }

  /** 截图和调试用 */
  get debug() {
    return { time: this.time, palette: this.palette, items: this.items.map((i) => ({ key: i.key, slot: i.slot, exit: i.exitAt })) };
  }
}
