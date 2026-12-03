import * as THREE from 'three';

/**
 * 场景的纵深：背景从封面里长出来。
 * - 空间：封面左上、右上、左下、右下四块的颜色化成四团很大、很柔的色雾，
 *   围在沙雕四周，极慢地流动、彼此融在一起（一圈要一两分钟）；封面背后再透一团光。
 *   亮度压在中低段，白色歌词永远读得清；没有地平线、没有网格。
 * - 地台：脚下一块光滑的台面，倒映着这些色雾，沙雕正下方被它自己的颜色映亮一圈，
 *   往远处融进空间里；沙雕的倒影另由 field 画（见 CoverField.reflection）。
 * 按视线方向逐像素算，转动视角时空间跟着视线走，不是贴在屏幕上的图。
 */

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
uniform vec3 uPoolColor;
uniform vec3 uQuad[4];
uniform vec3 uLamp;
uniform vec3 uCamPos;
uniform vec3 uPool;
uniform float uTime;
uniform float uLevel;
uniform float uFade;
varying vec3 vRay;

// 视线方向 → 一张展开的「天幕」坐标：x 是水平方位，y 是仰角
vec2 dome(vec3 r) {
  return vec2(atan(r.x, -r.z), asin(clamp(r.y, -1.0, 1.0)) * 1.3);
}

vec3 mist(vec3 r) {
  vec2 p = dome(r);
  float t = uTime;
  // 四团色雾各自绕着自己的位置慢慢转，彼此的周期不同，不会同步
  vec2 c0 = vec2(-0.75, 0.42) + 0.22 * vec2(sin(t * 0.05), cos(t * 0.043));
  vec2 c1 = vec2(0.85, 0.35) + 0.22 * vec2(cos(t * 0.039 + 1.0), sin(t * 0.051 + 2.0));
  vec2 c2 = vec2(-0.55, -0.35) + 0.2 * vec2(sin(t * 0.047 + 3.0), cos(t * 0.036 + 1.0));
  vec2 c3 = vec2(0.6, -0.4) + 0.2 * vec2(cos(t * 0.042 + 4.0), sin(t * 0.055));
  float w0 = exp(-dot(p - c0, p - c0) * 2.3);
  float w1 = exp(-dot(p - c1, p - c1) * 2.3);
  float w2 = exp(-dot(p - c2, p - c2) * 2.3);
  float w3 = exp(-dot(p - c3, p - c3) * 2.3);
  float W = w0 + w1 + w2 + w3;
  vec3 blend = (uQuad[0] * w0 + uQuad[1] * w1 + uQuad[2] * w2 + uQuad[3] * w3) / max(W, 1e-4);
  float cover = 1.0 - exp(-W * 1.4);
  vec3 col = mix(uDeep, blend, cover);
  // 封面背后一团光：像墙上打的射灯
  float l = max(dot(r, uLamp), 0.0);
  col += uAccent * (pow(l, 5.0) * 0.05 + pow(l, 26.0) * 0.04) * (0.9 + 0.25 * uLevel);
  // 正上方、正后方收暗一点，空间有顶
  col *= 1.0 - 0.45 * smoothstep(0.35, 0.95, r.y);
  return col;
}

void main() {
  vec3 ray = normalize(vRay);
  vec3 col = mist(ray);
  // 地台：视线打到 y = uPool.y 这一层上
  if (ray.y < 0.0) {
    float t = (uPool.y - uCamPos.y) / min(ray.y, -1e-4);
    vec3 hit = uCamPos + ray * t;
    float d = distance(hit.xz, uPool.xz);
    // 光滑台面：倒映着空间（视线对着台面翻上去），越往下看反射越弱
    float fres = 0.18 + 0.5 * pow(1.0 - clamp(-ray.y * 2.2, 0.0, 1.0), 4.0);
    vec3 floorCol = uDeep * 0.6 + mist(vec3(ray.x, -ray.y, ray.z)) * fres;
    // 沙雕正下方映亮一圈
    floorCol += uPoolColor * exp(-d * d * 0.4) * (0.5 + 0.25 * uLevel);
    // 远处融进空间里，看不出接缝
    col = mix(floorCol, col, 1.0 - exp(-t * 0.06));
  }
  gl_FragColor = vec4(col * uFade, 1.0);
}
`;

export interface BackdropTint {
  deep: THREE.Color;
  accent: THREE.Color;
  pool: THREE.Color;
  quads: THREE.Color[];
}

export class Backdrop {
  readonly sky: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  readonly skyUniforms: Record<string, THREE.IUniform>;

  constructor() {
    this.skyUniforms = {
      uProjInv: { value: new THREE.Matrix4() },
      uCamWorld: { value: new THREE.Matrix4() },
      uCamPos: { value: new THREE.Vector3() },
      uDeep: { value: new THREE.Color(0.006, 0.005, 0.006) },
      uAccent: { value: new THREE.Color(0.8, 0.45, 0.3) },
      uPoolColor: { value: new THREE.Color(0.06, 0.04, 0.03) },
      uQuad: { value: [0, 1, 2, 3].map(() => new THREE.Color(0.03, 0.025, 0.025)) },
      uLamp: { value: new THREE.Vector3(-0.12, 0.1, -1).normalize() },
      uPool: { value: new THREE.Vector3(0, -1.2, 0) },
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
  }

  /** 地台的高度和沙雕在地台上的落点 */
  setFloor(x: number, y: number, z: number) {
    (this.skyUniforms.uPool.value as THREE.Vector3).set(x, y, z);
  }

  /** 色板过渡：每帧朝目标颜色靠一点 */
  tint(target: BackdropTint, k: number) {
    const u = this.skyUniforms;
    (u.uDeep.value as THREE.Color).lerp(target.deep, k);
    (u.uAccent.value as THREE.Color).lerp(target.accent, k);
    (u.uPoolColor.value as THREE.Color).lerp(target.pool, k);
    (u.uQuad.value as THREE.Color[]).forEach((c, i) => c.lerp(target.quads[i], k));
  }

  syncCamera(camera: THREE.PerspectiveCamera) {
    (this.skyUniforms.uProjInv.value as THREE.Matrix4).copy(camera.projectionMatrixInverse);
    (this.skyUniforms.uCamWorld.value as THREE.Matrix4).copy(camera.matrixWorld);
    (this.skyUniforms.uCamPos.value as THREE.Vector3).setFromMatrixPosition(camera.matrixWorld);
  }

  dispose() {
    this.sky.geometry.dispose();
    this.sky.material.dispose();
  }
}
