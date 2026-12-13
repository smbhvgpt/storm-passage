import * as THREE from 'three';
import { WIND_DIR } from '../config';
import { FX_LAYER } from '../post/Post';
import { LIGHTING_GLSL, lighting } from '../render/lighting';
import type { CpuOcean } from '../ocean/CpuOcean';
import { rogueField } from './rogueField';
import type { MonsterWave } from './MonsterWave';

const COLS = 64;
const ROWS = 3;
const RIBBONS = 2;
const VERTS = COLS * ROWS * RIBBONS;

const VS = /* glsl */ `
in vec4 aInfo; // x: height fraction (0 base .. 1 top), y: metres along the crest, z: strength, w: ribbon
out vec3 vWorld;
out vec4 vInfo;
void main() {
  vInfo = aInfo;
  vec4 w = modelMatrix * vec4(position, 1.0);
  vWorld = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}
`;

const FS = /* glsl */ `
in vec3 vWorld;
in vec4 vInfo;
layout(location = 0) out vec4 outColor;
float hashS(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float vnoiseS(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hashS(i), hashS(i + vec2(1, 0)), u.x), mix(hashS(i + vec2(0, 1)), hashS(i + vec2(1, 1)), u.x), u.y);
}
void main() {
  float v = vInfo.x;
  float u = vInfo.y;
  float str = vInfo.z;
  if (str < 0.003) discard;
  // Sheets torn off the lip in puffs every few tens of metres, rising and streaming downwind; finer
  // filaments inside them. (u along the crest, v up the plume; the pattern runs up the plume.)
  float sheets = vnoiseS(vec2(u * 0.035 + vInfo.w * 17.0, v * 1.2 - time * 0.45));
  float fil = vnoiseS(vec2(u * 0.16, v * 3.5 - time * 1.3 + vInfo.w * 5.0));
  float dens = smoothstep(0.25, 0.8, sheets * 0.75 + fil * 0.35);
  // Thick at the lip, thinning upward (and a soft root where the sheet leaves the water).
  dens *= smoothstep(0.0, 0.12, v) * (1.0 - smoothstep(0.25, 1.0, v));
  // Close to the lens the veil is no sheet but drops and spray (the particle system's job): fade.
  float dist = distance(vWorld, cameraPosition);
  dens *= smoothstep(45.0, 140.0, dist);
  float a = clamp(dens * str * 0.7, 0.0, 0.7);
  if (a < 0.003) discard;
  // Lit like the spume haze over the sea (sky + lightning scattered by fine spray), then the murk.
  vec3 V = normalize(vWorld - cameraPosition);
  vec3 mist = fogColor * 1.15 + flashInscatter(V) + ambientSky(vec3(0.0, 1.0, 0.0)) * 0.15;
  vec3 col = applyFog(mist, vWorld, cameraPosition);
  outColor = vec4(col * a, a);
}
`;

/**
 * Spindrift veil off the monster wave's breaking crest: the gale tears the spilling lip into sheets
 * of spray that rise ~10-18 m and stream downwind over the face. Seen from far off (where spray
 * particles are sub-pixel) it is a pale smoking band along the top of the dark ridge.
 *
 * Two dynamic ribbons (the two crests nearest the group's centre) of 64 x 3 vertices, rebuilt on
 * the CPU each frame from the shared packet and the CPU sea (so the veil sits on the drawn crest);
 * one draw on FX_LAYER, premultiplied alpha, depth-tested against the opaque scene.
 */
export class MonsterSpindrift {
  readonly mesh: THREE.Mesh;
  /** Draw the veil at all (a low graphics setting may turn it off; the particles near the boat stay). */
  enabled = true;
  private readonly geometry = new THREE.BufferGeometry();
  private readonly pos = new Float32Array(VERTS * 3);
  private readonly info = new Float32Array(VERTS * 4);
  private readonly posAttr: THREE.BufferAttribute;
  private readonly infoAttr: THREE.BufferAttribute;
  private readonly d = { x: 0, y: 0, z: 0 };

  constructor(scene: THREE.Scene, private ocean: CpuOcean, private monster: MonsterWave) {
    this.posAttr = new THREE.BufferAttribute(this.pos, 3);
    this.posAttr.setUsage(THREE.DynamicDrawUsage);
    this.infoAttr = new THREE.BufferAttribute(this.info, 4);
    this.infoAttr.setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('position', this.posAttr);
    this.geometry.setAttribute('aInfo', this.infoAttr);
    const idx: number[] = [];
    for (let r = 0; r < RIBBONS; r++) {
      for (let c = 0; c < COLS - 1; c++) {
        for (let j = 0; j < ROWS - 1; j++) {
          const a = r * COLS * ROWS + c * ROWS + j;
          const b = a + ROWS;
          idx.push(a, b, a + 1, b, b + 1, a + 1);
        }
      }
    }
    this.geometry.setIndex(idx);
    const material = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: { ...(lighting as unknown as Record<string, THREE.IUniform>) },
      vertexShader: VS,
      fragmentShader: LIGHTING_GLSL + FS,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    this.mesh = new THREE.Mesh(this.geometry, material);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.layers.set(FX_LAYER);
    scene.add(this.mesh);
  }

  update(): void {
    const f = rogueField.monster;
    const str0 = f.d.z;
    if (!this.enabled || !this.monster.active || !(f.b.x > 1) || str0 < 0.01) {
      this.mesh.visible = false;
      return;
    }
    this.mesh.visible = true;
    const dx = f.a.x;
    const dz = f.a.y;
    const k = f.b.y;
    const sigL = 1 / f.c.y;
    const half = 1.7 * sigL;
    // The two crests nearest the envelope centre: m0 within half a wavelength of it, and its
    // neighbour on the side the centre is on.
    const m0 = this.monster.crestIndexNearCentre();
    const m1 = this.monster.crestS(m0, 0) > 0 ? m0 - 1 : m0 + 1;
    const wx = WIND_DIR.x;
    const wz = WIND_DIR.z;
    const d = this.d;
    for (let r = 0; r < RIBBONS; r++) {
      const m = r === 0 ? m0 : m1;
      for (let c = 0; c < COLS; c++) {
        const l = -half + (2 * half * c) / (COLS - 1);
        const s = this.monster.crestS(m, l);
        // Rest position of the crest point, then the displaced surface point there.
        const rx = dx * (f.a.z + s) - dz * (f.a.w + l);
        const rz = dz * (f.a.z + s) + dx * (f.a.w + l);
        this.ocean.displacementAt(rx, rz, d);
        const cx = rx + d.x;
        const cy = d.y;
        const cz = rz + d.z;
        // Same steepness gate as the shader's whitewater (monsterCrest).
        const ka = k * f.envelopeAt(rx, rz);
        const g = Math.min(1, Math.max(0, (ka - 0.17) / 0.09));
        const str = str0 * g * g * (3 - 2 * g);
        const H = 7 + 11 * str;
        for (let j = 0; j < ROWS; j++) {
          const v = j / (ROWS - 1);
          const o = ((r * COLS + c) * ROWS + j);
          // Rises and leans downwind (top ~1.6 H downwind of the lip).
          const lean = v * v * H * 1.6 + v * H * 0.3;
          this.pos[o * 3] = cx + wx * lean;
          this.pos[o * 3 + 1] = cy - 1.2 + v * H;
          this.pos[o * 3 + 2] = cz + wz * lean;
          this.info[o * 4] = v;
          this.info[o * 4 + 1] = l;
          this.info[o * 4 + 2] = str;
          this.info[o * 4 + 3] = r;
        }
      }
    }
    this.posAttr.needsUpdate = true;
    this.infoAttr.needsUpdate = true;
  }

  dispose(): void {
    this.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
  }
}
