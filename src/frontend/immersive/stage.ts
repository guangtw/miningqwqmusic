import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import type { DisplayLine } from '../lib/lrc';
import type { Disc } from '../lib/stageMove';
import { Backdrop } from './backdrop';
import { UpNextCards, type UpNext } from './cards';
import { loadCoverArt, type CoverPalette } from './cover';
import { CoverField } from './field';
import { inkReady, loadInk } from './ink';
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
    /** 进出时露出来的那一圈：圆心（uv）、半径、边缘有多软（都以画面高度为 1） */
    uLit: { value: new THREE.Vector4(0.5, 0.5, 9, 1) },
    uLitK: { value: 1 },
    uAspect: { value: 1 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uTime;
    uniform float uVignette;
    uniform vec4 uLit;
    uniform float uLitK;
    uniform float uAspect;
    varying vec2 vUv;
    float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
    void main() {
      vec4 c = texture2D(tDiffuse, vUv);
      vec2 q = vUv - 0.5;
      float v = 1.0 - smoothstep(0.32, 0.92, length(q * vec2(1.0, 1.15))) * 0.6 * uVignette;
      float g = (hash(vUv * 1024.0 + fract(uTime * 7.0) * 61.0) - 0.5) * 0.035;
      // 进来时光从唱片那里漾开，离开时收回到唱片上；圈外是透明的，底下的页面原样露着
      float a = 1.0;
      if (uLitK < 1.0) {
        float d = length((vUv - uLit.xy) * vec2(uAspect, 1.0));
        a = (1.0 - smoothstep(uLit.z - uLit.w, uLit.z + uLit.w, d)) * smoothstep(0.0, 0.45, uLitK);
      }
      gl_FragColor = vec4((c.rgb * v + g) * a, a);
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
  private readonly fonts: { display: string };

  private layout: Layout | null = null;
  private raf = 0;
  private last: number | null = null;
  private width = 0;
  private height = 0;
  private time = 0;
  private real = 0;
  /** 0 = 沙还叠成一张唱片，1 = 铺成了封面。见 pour / gather */
  private flow = 1;
  private flowTo = 1;
  private flowMs = 1;
  private disc: Disc | null = null;
  /** 正在收回去：外面已经关了，等收完才停表 */
  leaving = false;
  /** 光漾开了多少：0 = 只剩唱片那一点，1 = 铺满整屏 */
  private lit = 1;
  private litWait = 0;
  private litMs = 1;
  /** 歌词等沙铺得差不多了再出来（this.real 的时刻） */
  private lyricsFrom = 0;
  private running = false;
  private disposed = false;
  private dpr = 1;
  private dprCap = 2;
  private software = false;
  private slowFor = 0;
  private back = 0;
  private readonly v = new THREE.Vector3();
  private readonly v2 = new THREE.Vector3();
  /** 空间的亮度：播放时 1，暂停时收暗 */
  private lamp = 1;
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
  private readonly dim = new THREE.Color(0.78, 0.78, 0.8);

  // 歌词
  private items: LyricItem[] = [];
  private linesRef: DisplayLine[] | null = null;
  private generation = 0;

  constructor(private readonly host: HTMLElement, private readonly opts: StageOptions) {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'im-canvas';
    this.canvas.setAttribute('aria-hidden', 'true');
    // 直接用这块画布探测，避免冷启动时为探测单独创建一次图形上下文。
    const context = this.canvas.getContext('webgl2', { alpha: true, antialias: false, powerPreference: 'high-performance' });
    if (!context) throw new Error('WebGL 2 unavailable');
    this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, context, alpha: true });
    host.appendChild(this.canvas);
    this.renderer.setClearColor(0x0a0a0b, 1);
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
    this.fonts = { display };

    const mobile = Math.min(window.innerWidth, window.innerHeight) < 600;
    // 细沙的密度：远看是那张封面，近看是一粒粒沙
    this.field = new CoverField(mobile ? 124 : 168);
    this.backdrop = new Backdrop();
    this.cards = new UpNextCards({ display: this.fonts.display });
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
    this.last = null;
    const loop = (now: number) => {
      if (!this.running) return;
      this.raf = requestAnimationFrame(loop);
      // 只比较同一个时钟上的两帧。编译完的首个 rAF 时间戳可能早于调用 start 的时刻。
      const real = this.last === null ? 0 : Math.max(0, (now - this.last) / 1000);
      this.last = now;
      this.frame(Math.min(this.maxDt, real), real);
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
  }

  /** 按合成器实际使用的离屏目标预编译场景，和封面加载并行。 */
  compile() {
    // 先请求卡片的文字和封面，及时带上贴图编译，避免进场途中切换材质。
    this.cards.set(this.opts.read().upNext);
    const target = this.renderer.getRenderTarget();
    this.renderer.setRenderTarget(this.composer.readBuffer);
    try {
      return this.renderer.compileAsync(this.scene, this.camera);
    } finally {
      this.renderer.setRenderTarget(target);
    }
  }

  /** 试画后等 GPU 完成首批指令，避免把首次贴图上传和合成开销算进进场时间。 */
  async prewarm() {
    if (this.disposed || this.running) return;
    this.frame(0);
    // 第一帧触发字形的异步加载，给浏览器一帧处理它，再把带字的效果也画进预热帧。
    await new Promise(requestAnimationFrame);
    if (this.disposed || this.running) return;
    this.frame(0);
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!sync) return;
    gl.flush();
    const deadline = performance.now() + 350;
    do {
      await new Promise(requestAnimationFrame);
    } while (!this.disposed && performance.now() < deadline && gl.clientWaitSync(sync, 0, 0) === gl.TIMEOUT_EXPIRED);
    gl.deleteSync(sync);
  }

  /**
   * 进来：沙先叠成屏幕上那张唱片（播放台的小唱片，或者唱机上的大唱片），再散开铺成封面，镜头同时推近一点。
   * 没有唱片可接的时候，就从封面中间的一张唱片散开
   */
  pour(from: Disc | null) {
    // 正收着又回来：从收到的这一步接着散开，不先跳回唱片
    const resume = this.leaving && this.flow > 0;
    this.leaving = false;
    this.start();
    if (this.opts.reducedMotion) {
      this.flow = this.flowTo = this.lit = 1;
      return;
    }
    this.flowTo = 1;
    this.flowMs = 1250;
    this.litWait = 0;
    this.litMs = 640;
    if (resume) {
      this.lyricsFrom = this.real + 0.5 * (1 - this.flow);
      return;
    }
    this.disc = from;
    // 预热留下的是已经铺满的封面。下一帧画好唱片之前，画布不能露出来。
    this.canvas.style.visibility = 'hidden';
    this.flow = 0;
    this.lit = 0;
    this.back = 0;
    // 停着的时候换过歌：颜色直接就位，不在眼前慢慢变过来
    if (this.palette) this.backdrop.tint(this.tintTarget, 1);
    this.lyricsFrom = this.real + 0.5;
    this.cards.presence = 0;
    for (const it of this.items) if (it.exitAt < 0) it.line.uniforms.uEnterAt.value = this.lyricsFrom;
  }

  /** 离开：歌词先散，沙收拢成那张唱片。正散到一半时从那一半收回去 */
  gather(to: Disc | null, ms: number) {
    this.leaving = true;
    this.start();
    this.disc = to;
    this.flowTo = 0;
    // 沙先落回唱片，光最后才灭
    this.flowMs = ms * 0.86;
    this.litWait = ms * 0.12;
    this.litMs = ms * 0.88;
    for (const it of this.items) this.retire(it);
  }

  /** 收完了：停表，场景留在铺好的样子，下次打开再从唱片散开 */
  rest() {
    if (!this.leaving) return;
    this.leaving = false;
    this.stop();
    this.flow = this.flowTo = this.lit = 1;
    this.back = 0;
    this.rebuildLyrics();
  }

  /** 唱片在镜头坐标里的位置：正对镜头、和沙雕差不多远的一张圆盘，不管镜头怎么动都压在屏幕上同一处 */
  private placeDisc(dist: number) {
    const u = this.field.uniforms;
    const w = this.width;
    const h = this.height;
    const unit = (2 * TAN * dist) / h;
    if (this.disc) {
      (u.uDiscAt.value as THREE.Vector3).set((this.disc.x - w / 2) * unit, (h / 2 - this.disc.y) * unit, -dist);
      u.uDiscR.value = (this.disc.d / 2) * unit;
      return;
    }
    (u.uDiscAt.value as THREE.Vector3).setFromMatrixPosition(this.field.mesh.matrixWorld).applyMatrix4(this.camera.matrixWorldInverse);
    u.uDiscR.value = 0.42;
  }

  /** 封面从唱到的那一行往下渐渐收暗，只收亮的沙：白封面上白字也读得清，暗封面不受影响 */
  private hush(dt: number) {
    const u = this.field.uniforms;
    const box = u.uHush.value as THREE.Vector2;
    const it = this.items.find((i) => i.slot === 0 && i.exitAt < 0);
    const on = it && this.flow > 0.5 ? 1 : 0;
    u.uHushK.value += (on - (u.uHushK.value as number)) * (1 - Math.exp(-dt * 3.5));
    if (!it) return;
    it.group.updateWorldMatrix(true, false);
    const at = this.v.setFromMatrixPosition(it.group.matrixWorld);
    const depth = Math.max(0.1, -this.v2.copy(at).applyMatrix4(this.camera.matrixWorldInverse).z);
    at.project(this.camera);
    const k = u.uHushK.value < 0.05 ? 1 : 1 - Math.exp(-dt * 5);
    const hy = (it.line.height * it.pose.scale) / 2 / (TAN * depth);
    box.x += (at.y - box.x) * k;
    box.y += (hy - box.y) * k;
  }

  /** 光圈：从唱片的边沿开始往外漾，越大边越软，直到盖过最远的那个角 */
  private shine(ms: number) {
    const u = this.final.uniforms;
    if (this.flowTo > 0) this.lit = Math.min(1, this.lit + ms / this.litMs);
    else if ((this.litWait -= ms) <= 0) this.lit = Math.max(0, this.lit - ms / this.litMs);
    u.uLitK.value = this.lit;
    if (this.lit >= 1) return;
    const w = this.width;
    const h = this.height;
    const x = this.disc?.x ?? w / 2;
    const y = this.disc?.y ?? h / 2;
    const r0 = (this.disc?.d ?? 0) / 2 / h;
    const far = Math.hypot(Math.max(x, w - x), Math.max(y, h - y)) / h;
    // 起头慢、收尾也慢：离开时光先走远处，最后才轻轻落在唱片上
    const e = Math.pow(this.lit * this.lit * (3 - 2 * this.lit), 1.35);
    const soft = 0.004 + 0.5 * Math.min(1, e * 2.4);
    u.uAspect.value = w / h;
    (u.uLit.value as THREE.Vector4).set(x / w, 1 - y / h, r0 + soft + (far - r0) * e, soft);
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
    const dpr = Math.min(this.dpr, this.budgetDpr());
    // ResizeObserver 首次回调也会报一次现有尺寸，重复 setSize 会清空刚画好的画布。
    if (w === this.width && h === this.height && dpr === this.dpr) return;
    this.width = w;
    this.height = h;
    this.dpr = dpr;
    this.applySize();
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.layout = this.computeLayout(w, h);
    this.applyLayout();
  }

  private applySize() {
    const w = this.width;
    const h = this.height;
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
      const fresh = !this.palette;
      this.setPalette(art.palette);
      if (fresh) this.backdrop.tint(this.tintTarget, 1);
      this.artIn();
      this.host.dataset.cover = art.real ? 'image' : 'tint';
    });
    // 标题行跟着新歌重建
    this.items.filter((i) => i.title).forEach((i) => this.retire(i));
  }

  private artIn: () => void = () => {};
  /** 第一张封面已经铺进沙里（或者等够了 ms）：进场第一帧就该是这张唱片的颜色 */
  dressed(ms = 700) {
    if (this.palette) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.artIn = () => { clearTimeout(timer); resolve(); };
    });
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
    this.dim.setRGB(0.8, 0.8, 0.82).lerp(new THREE.Color().setHSL(hsl.h, Math.min(0.4, hsl.s), 0.74), 0.35);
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
    line.uniforms.uEnterAt.value = Math.max(this.real, this.lyricsFrom);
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
    if (line.translation) runs.push({ text: line.translation, words: line.translationWords, weight: '500', family: this.fonts.display, size: L.lyricSize * 0.46 });
    return runs;
  }

  private titleRuns(): RunSpec[] {
    const L = this.layout!;
    const t = this.track!;
    return [
      { text: t.name, weight: '600', family: this.fonts.display, size: L.lyricSize * 1.12 },
      { text: t.artists, weight: '500', family: this.fonts.display, size: L.lyricSize * 0.42 },
    ];
  }

  /** 每句的落点：单双句左右错开、各自朝里转一点，字的底边始终是平的；下一句更小更远、略失焦 */
  private slotPose(item: LyricItem, slot: number): Pose {
    const L = this.layout!;
    const even = item.index % 2 === 0;
    const side = L.wide ? (even ? -1 : 1) : 0;
    if (item.title) {
      return { x: L.wide ? -0.05 : 0, y: 0.12, z: 0, rotY: L.wide ? 0.1 : 0, rotZ: 0, scale: 1, opacity: 1, blur: 0 };
    }
    if (slot === 0) {
      return {
        x: side * 0.18, y: 0, z: 0,
        rotY: L.wide ? (even ? 0.1 : -0.08) : 0,
        rotZ: 0,
        scale: 1, opacity: 1, blur: 0,
      };
    }
    return {
      x: -side * 0.3, y: -0.6 - (item.line.height - L.lyricSize * 1.2) * 0.5, z: -0.5,
      rotY: L.wide ? (even ? 0.15 : -0.15) : 0,
      rotZ: 0,
      scale: 0.6, opacity: 0.62, blur: 0.3,
    };
  }

  private updateLyrics(dt: number, input: StageInput, kick: number) {
    if (!this.layout || !this.track) return;
    if (input.lines !== this.linesRef) {
      this.linesRef = input.lines;
      for (const it of this.items) if (!it.title) this.retire(it);
      this.generation++;
      // 整首歌的字一次要齐，唱到哪句都不用等
      void loadInk(`600 40px ${this.fonts.display}`, input.lines.map((l) => l.text + (l.translation ?? '')).join(''));
    }
    const lines = input.lines;
    const gen = this.generation;
    const want: { key: string; index: number; slot: number; title: boolean }[] = [];
    if (!input.plainLyrics && !this.leaving) {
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
        if (!runs.every((r) => inkReady(`${r.weight} 40px ${r.family}`, r.text))) continue;
        it = this.makeLine(w.key, w.index, runs, w.title);
        it.slot = w.slot;
        // 新出现在「下一句」位置的直接从那里入场；直接出现在当前位置的也就地入场
        const p = this.slotPose(it, w.slot);
        it.pose = { ...p, z: p.z, opacity: p.opacity };
      }
      it.slot = w.slot;
    }

    // 预热和唱片刚散开时歌词还没入场，跨句就直接摆到新的位置。
    const k = this.real <= this.lyricsFrom ? 1 : 1 - Math.exp(-dt * 4.2);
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
      } else if (it.exitAt <= u.uEnterAt.value || this.real - it.exitAt > 1.6) {
        // 入场前已经唱完的行没有退场动画，否则会把预热帧的旧歌词又画出来。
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
        it.line.setLyricTime(input.timeMs, active);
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

  /** real 是这一帧真正过去的秒数：进出的行程按它走，机器再慢也和外面的淡入淡出同时结束 */
  private frame(dt: number, real = dt) {
    const L = this.layout;
    if (!L) return;
    const input = this.opts.read();
    const reduced = this.opts.reducedMotion;
    this.real += dt;
    // 暂停时场景放慢但不停：还在呼吸
    const speed = input.playing ? 1 : 0.3;
    this.time += dt * speed;
    const step = (real * 1000) / this.flowMs;
    this.flow = this.flowTo > this.flow ? Math.min(this.flowTo, this.flow + step) : Math.max(this.flowTo, this.flow - step);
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
    const settled = 1 - Math.pow(1 - this.flow, 3);
    const dist = L.dist * this.zoom * (1 + (1 - settled) * 0.14);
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
    fu.uFlow.value = this.flow;
    // 散到一半又收回去时，步子也是渐渐换过来的，沙不会跳
    this.back += ((this.leaving ? 1 : 0) - this.back) * (1 - Math.exp(-real * 14));
    if (this.flow < 1) {
      fu.uBack.value = this.back;
      // 和页面上那张唱片转到同一个角度，交接的时候对得上
      fu.uSpin.value = -(this.disc?.turn() ?? 0);
      this.placeDisc(dist);
    }
    this.shine(real * 1000);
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
    // 暂停时整个空间收暗一点，像关小了灯；继续放再亮回来
    this.lamp += ((input.playing ? 1 : 0.72) - this.lamp) * (1 - Math.exp(-dt * 1.6));
    su.uFade.value = this.lamp;
    su.uTime.value = this.real;

    // 歌词：整组略微转向镜头，转视角时能看到它的立体感又不至于读不了
    const toCam = Math.atan2(this.camera.position.x - L.lyric.x, this.camera.position.z - L.lyric.z);
    this.lyricRoot.rotation.y = toCam * 0.55;
    this.lyricRoot.rotation.x = -pitch * 0.4;
    this.updateLyrics(dt, input, p.kick);
    this.hush(dt);

    // 接下来
    this.cards.set(input.upNext);
    const show = this.leaving ? 0 : this.flow > 0.55 ? 1 : 0;
    this.cards.presence += (show - this.cards.presence) * (1 - Math.exp(-dt * (show ? 3 : 14)));
    this.cards.update(dt, this.real);

    this.final.uniforms.uTime.value = this.real;
    this.bloom.strength = 0.22 + p.level * 0.08;
    // 降分辨率会清空缓冲区，必须在绘制前完成。
    this.adapt(dt);
    this.composer.render(dt);
    if (this.canvas.style.visibility) this.canvas.style.visibility = '';
    if (!this.host.dataset.ready) this.host.dataset.ready = '1';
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
