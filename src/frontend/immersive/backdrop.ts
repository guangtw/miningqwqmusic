import * as THREE from 'three';

/**
 * 场景的纵深：
 * - 天空：按视线方向算的渐变，天顶压暗带封面色相，地平线一道封面强调色的光带，
 *   左上方一盏暖灯透过薄云；转动视角时天空跟着视线走，不是贴在屏幕上的图。
 * - 地面：一片整齐的点阵地形，缓坡起伏，往地平线退进雾里；
 *   封面点阵正下方被它的颜色照亮，低频沿地面往观众这边推出缓浪。
 */

const NOISE = /* glsl */ `
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 5; i++) { v += a * vnoise(p); p = p * 2.03 + vec2(17.0, 9.0); a *= 0.5; }
  return v;
}
`;

const skyVertex = /* glsl */ `
uniform mat4 uProjInv;
uniform mat4 uCamWorld;
varying vec3 vRay;
void main() {
  vec4 v = uProjInv * vec4(position.xy, 1.0, 1.0);
  vRay = (uCamWorld * vec4(v.xyz / v.w, 0.0)).xyz;
  gl_Position = vec4(position.xy, 0.99999, 1.0);
}
`;

const skyFragment = /* glsl */ `
uniform vec3 uDeep;
uniform vec3 uAccent;
uniform vec3 uHorizon;
uniform vec3 uLamp;
uniform float uTime;
uniform float uLevel;
uniform float uFade;
varying vec3 vRay;
${NOISE}
void main() {
  vec3 ray = normalize(vRay);
  float y = ray.y;
  vec3 warm = vec3(1.0, 0.78, 0.55);
  // 夜空：天顶几乎全黑、带一点封面色相；靠近地平线才慢慢亮起来
  vec3 col = mix(uHorizon * 0.55, uDeep, smoothstep(0.0, 0.16, y));
  col = mix(col, uDeep * 0.6, smoothstep(0.16, 0.6, y));
  // 地平线以下：很快沉进暗处，只留地面那层点阵
  col = mix(col, uDeep * 0.35, smoothstep(0.0, -0.08, y));
  // 地平线光带：一条细而亮的线 + 一层宽而淡的辉光
  col += uAccent * exp(-abs(y - 0.008) * 80.0) * (0.55 + 0.2 * uLevel);
  col += uAccent * exp(-abs(y - 0.02) * 14.0) * 0.06;
  // 暖灯
  float l = max(dot(ray, uLamp), 0.0);
  col += warm * (pow(l, 900.0) * 1.1 + pow(l, 90.0) * 0.16 + pow(l, 8.0) * 0.035);
  // 薄云：投到一层高处的平面上，慢慢漂；只在灯附近被照亮
  if (y > 0.0) {
    vec2 p = ray.xz / (y + 0.12) * 0.9 + vec2(uTime * 0.012, uTime * 0.004);
    float n = fbm(p);
    float d = smoothstep(0.52, 0.86, n) * smoothstep(0.01, 0.08, y) * (1.0 - smoothstep(0.2, 0.45, y));
    vec3 cloud = uDeep * 1.6 + (warm * 0.22 + uAccent * 0.1) * pow(l, 4.0);
    col = mix(col, cloud, d * 0.45);
  }
  gl_FragColor = vec4(col * uFade, 1.0);
}
`;

const groundVertex = /* glsl */ `
uniform float uTime;
uniform float uBass;
uniform float uKick;
uniform float uPx;
uniform vec3 uPool;
uniform float uIntro;
attribute vec2 aCell;
varying float vFog;
varying float vSpill;
varying float vLift;
${NOISE}
float terrain(vec2 p) {
  float h = (fbm(p * 0.09) - 0.5) * 2.6;
  // 场景中央留出一块缓地，远处起伏更大，像丘陵
  float far = smoothstep(4.0, 22.0, -p.y + abs(p.x) * 0.4);
  return h * (0.25 + far * 1.1);
}
void main() {
  vec2 p = aCell;
  float h = terrain(p);
  // 低频从远处往观众推过来的缓浪
  h += uBass * 0.11 * sin(p.y * 0.9 - uTime * 2.2 + p.x * 0.15);
  // 起拍时以封面正下方为圆心荡开一圈
  float d = distance(p, uPool.xz);
  h += uKick * 0.12 * exp(-pow(d - 2.5 - uKick * 1.5, 2.0) * 0.8);
  vec3 world = vec3(p.x, uPool.y + h - (1.0 - uIntro) * 0.6, p.y);
  vec4 mv = modelViewMatrix * vec4(world, 1.0);
  float depth = -mv.z;
  vFog = 1.0 - exp(-depth * 0.055);
  vSpill = exp(-d * d / 9.0);
  vLift = clamp(h * 0.6 + 0.5, 0.0, 1.0);
  gl_PointSize = clamp(uPx * 0.055 / max(depth, 0.1), 1.0, 7.0);
  gl_Position = projectionMatrix * mv;
}
`;

const groundFragment = /* glsl */ `
uniform vec3 uDeep;
uniform vec3 uAccent;
uniform vec3 uHorizon;
uniform vec3 uPoolColor;
uniform float uLevel;
uniform float uIntro;
varying float vFog;
varying float vSpill;
varying float vLift;
void main() {
  vec2 q = gl_PointCoord * 2.0 - 1.0;
  float a = 1.0 - smoothstep(0.45, 1.0, length(q));
  if (a < 0.02) discard;
  vec3 col = uDeep * 3.0 + uAccent * (0.06 + vLift * 0.14);
  col += uPoolColor * vSpill * (1.1 + uLevel * 0.8);
  col = mix(col, uHorizon * 1.4 + uAccent * 0.1, vFog);
  float fadeFar = 1.0 - smoothstep(0.8, 0.97, vFog);
  gl_FragColor = vec4(col, a * fadeFar * (0.3 + 0.7 * (1.0 - vFog * 0.6)) * uIntro);
}
`;

export class Backdrop {
  readonly sky: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  readonly ground: THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial>;
  readonly skyUniforms: Record<string, THREE.IUniform>;
  readonly groundUniforms: Record<string, THREE.IUniform>;

  constructor(cols: number, rows: number) {
    this.skyUniforms = {
      uProjInv: { value: new THREE.Matrix4() },
      uCamWorld: { value: new THREE.Matrix4() },
      uDeep: { value: new THREE.Color(0.03, 0.025, 0.03) },
      uAccent: { value: new THREE.Color(0.8, 0.45, 0.3) },
      uHorizon: { value: new THREE.Color(0.2, 0.12, 0.1) },
      uLamp: { value: new THREE.Vector3(-0.42, 0.34, -0.84).normalize() },
      uTime: { value: 0 },
      uLevel: { value: 0 },
      uFade: { value: 0 },
    };
    this.sky = new THREE.Mesh(
      new THREE.PlaneGeometry(2, 2),
      new THREE.ShaderMaterial({
        uniforms: this.skyUniforms, vertexShader: skyVertex, fragmentShader: skyFragment, depthWrite: false, depthTest: false,
      }),
    );
    this.sky.frustumCulled = false;
    this.sky.renderOrder = -10;

    const cells = new Float32Array(cols * rows * 2);
    const x0 = -18;
    const x1 = 18;
    const z0 = -40;
    const z1 = 4;
    for (let j = 0; j < rows; j++) {
      // 行距往远处逐渐放大，近处不至于一大片点挤在一起
      const t = j / (rows - 1);
      const z = z1 + (z0 - z1) * Math.pow(t, 1.35);
      for (let i = 0; i < cols; i++) {
        const k = (j * cols + i) * 2;
        cells[k] = x0 + ((x1 - x0) * i) / (cols - 1);
        cells[k + 1] = z;
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(cols * rows * 3), 3));
    geo.setAttribute('aCell', new THREE.BufferAttribute(cells, 2));
    this.groundUniforms = {
      uTime: { value: 0 },
      uBass: { value: 0 },
      uKick: { value: 0 },
      uLevel: { value: 0 },
      uPx: { value: 800 },
      uPool: { value: new THREE.Vector3(0, -1.5, 0) },
      uPoolColor: { value: new THREE.Color(0.3, 0.2, 0.15) },
      uDeep: this.skyUniforms.uDeep,
      uAccent: this.skyUniforms.uAccent,
      uHorizon: this.skyUniforms.uHorizon,
      uIntro: { value: 0 },
    };
    this.ground = new THREE.Points(
      geo,
      new THREE.ShaderMaterial({
        uniforms: this.groundUniforms, vertexShader: groundVertex, fragmentShader: groundFragment, transparent: true, depthWrite: false,
      }),
    );
    this.ground.frustumCulled = false;
    this.ground.renderOrder = -5;
  }

  /** 色板过渡：每帧朝目标颜色靠一点 */
  tint(target: { deep: THREE.Color; accent: THREE.Color; horizon: THREE.Color; pool: THREE.Color }, k: number) {
    (this.skyUniforms.uDeep.value as THREE.Color).lerp(target.deep, k);
    (this.skyUniforms.uAccent.value as THREE.Color).lerp(target.accent, k);
    (this.skyUniforms.uHorizon.value as THREE.Color).lerp(target.horizon, k);
    (this.groundUniforms.uPoolColor.value as THREE.Color).lerp(target.pool, k);
  }

  syncCamera(camera: THREE.PerspectiveCamera) {
    (this.skyUniforms.uProjInv.value as THREE.Matrix4).copy(camera.projectionMatrixInverse);
    (this.skyUniforms.uCamWorld.value as THREE.Matrix4).copy(camera.matrixWorld);
  }

  dispose() {
    this.sky.geometry.dispose();
    this.sky.material.dispose();
    this.ground.geometry.dispose();
    this.ground.material.dispose();
  }
}
