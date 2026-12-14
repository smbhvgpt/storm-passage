import * as THREE from 'three';
import { G, WIND_DIR } from '../config';
import type { Spray } from '../fx/Spray';
import type { CpuOcean } from '../ocean/CpuOcean';
import { FX_LAYER } from '../post/Post';
import { LIGHTING_GLSL, lighting } from '../render/lighting';
import { SpriteBatch } from './sprites';
import { SPECS, buildWhaleGeometry, topHeight, type WhaleSpec, type WhaleSpecies } from './whaleGeometry';

const J = 32;

const WHALE_VS = /* glsl */ `
uniform vec4 spine[${J}]; // per joint: y, z (group-local), pitch, water height
uniform float jointDu;
uniform float roll;
in float tint;
out vec3 vWorld;
out vec3 vN;
out vec3 vLocal;
out float vTint;
out float vWaterH;
void main() {
  float u = -position.z;
  float f = clamp(u / jointDu, 0.0, ${J - 1}.0 - 0.001);
  int i = int(f);
  float w = f - float(i);
  vec4 s = mix(spine[i], spine[i + 1], w);
  float cr = cos(roll), sr = sin(roll);
  vec2 xy = vec2(cr * position.x - sr * position.y, sr * position.x + cr * position.y);
  vec2 nxy = vec2(cr * normal.x - sr * normal.y, sr * normal.x + cr * normal.y);
  float cp = cos(s.z), sp = sin(s.z);
  vec3 T = vec3(0.0, sp, cp);
  vec3 Nn = vec3(0.0, cp, -sp);
  vec3 lp = vec3(0.0, s.x, s.y) + vec3(xy.x, 0.0, 0.0) + Nn * xy.y;
  vec3 ln = vec3(nxy.x, 0.0, 0.0) + Nn * nxy.y + T * normal.z;
  vec4 wp = modelMatrix * vec4(lp, 1.0);
  vWorld = wp.xyz;
  vN = normalize(mat3(modelMatrix) * ln);
  vLocal = vec3(position.x, position.y, u);
  vTint = tint;
  vWaterH = s.w;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const WHALE_FS = /* glsl */ `
uniform samplerCube envMap;
uniform float bodyLen;
uniform float humpback;
uniform float sheen;
in vec3 vWorld;
in vec3 vN;
in vec3 vLocal;
in float vTint;
in float vWaterH;
layout(location = 0) out vec4 outColor;
float hashS(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.x + p.y) * p.z);
}
float noiseS(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(hashS(i), hashS(i + vec3(1, 0, 0)), f.x), mix(hashS(i + vec3(0, 1, 0)), hashS(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(hashS(i + vec3(0, 0, 1)), hashS(i + vec3(1, 0, 1)), f.x), mix(hashS(i + vec3(0, 1, 1)), hashS(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
void main() {
  vec3 N = normalize(vN);
  vec3 V = normalize(cameraPosition - vWorld);
  float t = vLocal.z / bodyLen;
  vec3 q = vec3(vLocal.x, vLocal.y, vLocal.z);
  float n1 = noiseS(q * 1.3);
  float n2 = noiseS(q * 5.5 + 7.1);
  float n3 = noiseS(q * 17.0 + 3.7);
  // Skin relief: fine wrinkles, and on a humpback the tubercles (knobs) on the head and jaw plus
  // barnacle clusters; scars are pale streaks.
  float h = n2 * 0.4 + n3 * 0.25;
  float knobs = 0.0;
  if (humpback > 0.5 && t < 0.24) {
    vec2 g = vec2(vLocal.x * 3.2, vLocal.z * 2.6);
    vec2 c = floor(g) + 0.5;
    float r = length(g - c - (vec2(hashS(c.xyy), hashS(c.yxx)) - 0.5) * 0.4);
    knobs = smoothstep(0.32, 0.12, r) * step(0.35, hashS(c.xyx + 1.7)) * smoothstep(-0.2, 0.3, vLocal.y);
    h += knobs * 1.6;
  }
  // Barnacle clusters: humpback head / jaw and the tail stock only.
  float barnZone = max(1.0 - smoothstep(0.22, 0.3, t), smoothstep(0.85, 0.95, t));
  float barn = humpback > 0.5 ? smoothstep(0.8, 0.86, noiseS(q * 2.1 + 11.0)) * smoothstep(0.5, 0.8, n3) * barnZone : 0.0;
  h += barn * 0.8;
  vec3 dpx = dFdx(vWorld), dpy = dFdy(vWorld);
  float dhx = dFdx(h), dhy = dFdy(h);
  vec3 r1 = cross(dpy, N), r2 = cross(N, dpx);
  float det = dot(dpx, r1);
  vec3 grad = sign(det) * (dhx * r1 + dhy * r2) * 0.05;
  N = normalize(abs(det) * N - grad);
  if (dot(N, V) < 0.0) N = normalize(N + V * (0.02 - dot(N, V)));

  vec3 skin = vec3(0.026, 0.029, 0.032) * (0.75 + 0.5 * n1);
  vec3 alb = mix(skin, vec3(0.40, 0.41, 0.41) * (0.8 + 0.3 * n2), clamp(vTint, 0.0, 1.0));
  float scar = smoothstep(0.93, 0.97, noiseS(vec3(vLocal.x * 2.0, vLocal.y * 2.0, vLocal.z * 0.25) + 5.0)) * 0.7;
  alb = mix(alb, vec3(0.16, 0.16, 0.16), scar + barn * 0.6 + knobs * 0.15);
  // Water sheeting off the back and broken white water where the body cuts the surface.
  float above = vWorld.y - vWaterH;
  float film = 1.0 - smoothstep(0.0, 0.9, above);
  // A ragged collar of white water right where the body breaks the surface.
  float wline = (1.0 - smoothstep(0.02, 0.1 + 0.12 * n1, above)) * smoothstep(-0.25, -0.05, above);
  float foam = wline * smoothstep(0.5, 0.8, n2 * 0.7 + n3 * 0.5) * sheen;
  alb = mix(alb, vec3(0.7, 0.72, 0.72), foam);
  float rough = mix(0.2, 0.36, n1) + barn * 0.3;
  rough = mix(rough, 0.1, film * sheen * 0.7);
  rough = mix(rough, 0.6, foam);

  vec3 L;
  vec3 col = alb * ambientSky(N);
  vec3 rad = lanternLight(vWorld, L);
  col += rad * (alb / PI * saturate1(dot(N, L))) + ggxSpec(N, V, L, rough, rad, 0.028);
  rad = floodLight(vWorld, L);
  col += rad * (alb / PI * saturate1(dot(N, L))) + ggxSpec(N, V, L, rough, rad, 0.028);
  rad = spotLight(vWorld, L);
  col += rad * (alb / PI * saturate1(dot(N, L))) + ggxSpec(N, V, L, rough, rad, 0.028);
  col += flashColor * (alb / PI * saturate1(dot(N, flashDir))) + ggxSpec(N, V, flashDir, rough, flashColor, 0.028);
  // Sky reflection in the wet skin.
  float NdV = saturate1(dot(N, V));
  float F = 0.028 + 0.972 * pow(1.0 - NdV, 5.0);
  float mip = log2(float(textureSize(envMap, 0).x)) * (0.25 + rough);
  col += textureLod(envMap, reflect(-V, N), mip).rgb * F * (1.0 - foam);
  col = applyFog(col, vWorld, cameraPosition);
  outColor = vec4(col, 1.0);
}
`;

const BLOW_VS = /* glsl */ `
in vec4 iA;
in vec4 iB;
out vec2 vUv;
out vec4 vB;
out vec3 vWorld;
void main() {
  vec3 right = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 up = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  float a = iB.z;
  vec2 p = vec2(cos(a) * position.x - sin(a) * position.y, sin(a) * position.x + cos(a) * position.y);
  vec3 W = iA.xyz + (right * p.x + up * p.y) * iA.w;
  vUv = position.xy;
  vB = iB;
  vWorld = iA.xyz;
  gl_Position = projectionMatrix * viewMatrix * vec4(W, 1.0);
}
`;

const BLOW_FS = /* glsl */ `
in vec2 vUv;
in vec4 vB;
in vec3 vWorld;
layout(location = 0) out vec4 outColor;
float hashB(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float nB(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hashB(i), hashB(i + vec2(1, 0)), f.x), mix(hashB(i + vec2(0, 1)), hashB(i + vec2(1, 1)), f.x), f.y);
}
void main() {
  float r = length(vUv);
  if (r > 1.0) discard;
  // Billowing vapour/droplet puff: soft disc broken up by noise.
  float n = nB(vUv * 2.3 + vB.w * 13.0) * 0.6 + nB(vUv * 5.1 + vB.w * 7.0) * 0.4;
  float a = smoothstep(1.0, 0.25, r) * smoothstep(0.2, 0.65, n + 0.35 * (1.0 - r)) * vB.x;
  if (a < 0.002) discard;
  vec3 V = normalize(cameraPosition - vWorld);
  // Mie-like forward scattering of the lamps and the flash by the droplets.
  vec3 L;
  vec3 E = vec3(0.0);
  vec3 rad = lanternLight(vWorld, L);
  E += rad * (0.6 + 2.0 * pow(saturate1(dot(-V, L) * 0.5 + 0.5), 6.0));
  rad = floodLight(vWorld, L);
  E += rad * (0.6 + 2.0 * pow(saturate1(dot(-V, L) * 0.5 + 0.5), 6.0));
  rad = spotLight(vWorld, L);
  E += rad * (0.6 + 2.0 * pow(saturate1(dot(-V, L) * 0.5 + 0.5), 6.0));
  E += flashColor * (0.4 + 1.6 * pow(saturate1(dot(-V, flashDir) * 0.5 + 0.5), 6.0));
  vec3 col = 0.85 * (E / PI + ambientSky(vec3(0.0, 1.0, 0.0)) * 1.2);
  col = applyFog(col, vWorld, cameraPosition);
  outColor = vec4(col * a, a);
}
`;

const MAX_BLOW = 420;

interface Puff {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  age: number;
  life: number;
  size: number;
  dens: number;
  rot: number;
  seed: number;
}

interface Splash {
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  strength: number;
  t: number;
  live: boolean;
}

export type WhaleMode = 'roll' | 'breach';

/** Path of one surfacing: the spine centreline peaks at `top` (relative to the sea) at s = s0. */
interface Surfacing {
  s0: number;
  radius: number;
  top: number;
  flukes: boolean;
  blown: boolean;
}

/**
 * A large whale surfacing near the boat: procedural humpback or fin whale skinned onto a 32-joint
 * spine that follows a breathing path (head rises, blow, back rolls through, dorsal fin, tail stock
 * arches; the last roll may lift the flukes) or a ballistic breach that ends in a huge splash.
 * The body is opaque and depth-tested against the water surface, so the sea cuts it; heights come
 * from the CPU ocean so it rides the swell, with a wet film and white water where it breaks the
 * surface. The blow is a burst of lit vapour that the gale tears downwind.
 */
export class Whale {
  readonly group = new THREE.Group();
  readonly blow: SpriteBatch;
  active = false;
  mode: WhaleMode = 'roll';
  species: WhaleSpecies = 'humpback';
  /** Splash events this frame (world point, strength) e.g. for the wake map / audio. */
  readonly events: { world: THREE.Vector3; strength: number }[] = [];
  private eventPool = Array.from({ length: 6 }, () => ({ world: new THREE.Vector3(), strength: 0 }));
  private meshes: Record<WhaleSpecies, THREE.Mesh>;
  private spineLen: Record<WhaleSpecies, number>;
  private spec: WhaleSpec = SPECS.humpback;
  private material: THREE.ShaderMaterial;
  private spine: THREE.Vector4[];
  private jy = new Float32Array(J);
  private jz = new Float32Array(J);
  private jp = new Float32Array(J);
  private jh = new Float32Array(J);
  private py = new Float32Array(J);
  private ps = new Float32Array(J);
  private wf = new Float32Array(J);
  private du = 0.5;
  private origin = new THREE.Vector3();
  private fwd = new THREE.Vector3(0, 0, 1);
  private t = 0;
  private sHead = 0;
  private surfacings: Surfacing[] = [];
  private nSurf = 0;
  private dismissed = false;
  // Breach state.
  private cm = new THREE.Vector3();
  private cmVel = new THREE.Vector3();
  private pitch = 0;
  private roll = 0;
  private stage = 0;
  private airT = 0;
  private puffs: Puff[] = [];
  private nPuff = 0;
  private blowLeft = 0;
  private blowPos = new THREE.Vector3();
  private blowTall = false;
  private blowGain = 1;
  private splashes: Splash[] = [];
  private tmp = new THREE.Vector3();
  private tmp2 = new THREE.Vector3();
  private rng = 0x2545f491;

  constructor(scene: THREE.Scene, private ocean: CpuOcean, private spray: Pick<Spray, 'emit'> | null = null) {
    this.spine = Array.from({ length: J }, () => new THREE.Vector4());
    this.material = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: {
        ...(lighting as unknown as Record<string, THREE.IUniform>),
        spine: { value: this.spine },
        jointDu: { value: 0.5 },
        roll: { value: 0 },
        bodyLen: { value: 13 },
        humpback: { value: 1 },
        sheen: { value: 1 },
      },
      vertexShader: WHALE_VS,
      fragmentShader: LIGHTING_GLSL + WHALE_FS,
    });
    const mk = (sp: WhaleSpecies): [THREE.Mesh, number] => {
      const { geometry, spineLength } = buildWhaleGeometry(SPECS[sp]);
      const m = new THREE.Mesh(geometry, this.material);
      m.frustumCulled = false;
      m.visible = false;
      this.group.add(m);
      return [m, spineLength];
    };
    const [mh, lh] = mk('humpback');
    const [mf, lf] = mk('fin');
    this.meshes = { humpback: mh, fin: mf };
    this.spineLen = { humpback: lh, fin: lf };
    this.group.visible = false;
    scene.add(this.group);

    const blowMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: { ...(lighting as unknown as Record<string, THREE.IUniform>) },
      vertexShader: BLOW_VS,
      fragmentShader: LIGHTING_GLSL + BLOW_FS,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    this.blow = new SpriteBatch(MAX_BLOW, blowMat);
    this.blow.mesh.layers.set(FX_LAYER);
    scene.add(this.blow.mesh);
    for (let i = 0; i < MAX_BLOW; i++) this.puffs.push({ x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, age: 0, life: 1, size: 1, dens: 0, rot: 0, seed: 0 });
    for (let i = 0; i < 12; i++) this.splashes.push({ pos: new THREE.Vector3(), vel: new THREE.Vector3(), strength: 0, t: 0, live: false });
  }

  private random(): number {
    let x = this.rng;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rng = x >>> 0;
    return this.rng / 4294967296;
  }

  /** Whale length incl. flukes (m). */
  get length(): number {
    return this.spineLen[this.species];
  }

  get swimSpeed(): number {
    return this.spec.swimSpeed;
  }

  /** Planned run length along the heading (m) for a roll sequence of n surfacings. */
  static rollSpan(species: WhaleSpecies, n: number): number {
    const sp = SPECS[species];
    return 22 + (n - 1) * sp.swimSpeed * 13 + sp.length * 2 + 25;
  }

  /**
   * Start an encounter. Roll: `pos` is where the first surfacing peaks, the whale swims along
   * `heading` (radians, atan2(x, z)) and surfaces `surfacings` times. Breach: `pos` is the exit point.
   */
  start(species: WhaleSpecies, mode: WhaleMode, pos: THREE.Vector3, heading: number, surfacings = 3): void {
    this.species = species;
    this.spec = SPECS[species];
    this.mode = mode;
    this.active = true;
    this.dismissed = false;
    this.t = 0;
    this.fwd.set(Math.sin(heading), 0, Math.cos(heading));
    this.group.rotation.set(0, heading, 0);
    this.meshes.humpback.visible = species === 'humpback';
    this.meshes.fin.visible = species === 'fin';
    this.group.visible = true;
    const u = this.material.uniforms;
    const Ls = this.spineLen[species];
    this.du = Ls / (J - 1);
    u.jointDu.value = this.du;
    u.bodyLen.value = this.spec.length;
    u.humpback.value = species === 'humpback' ? 1 : 0;
    u.roll.value = 0;
    if (mode === 'roll') {
      // Head starts 22 m before the first peak (well down), surfacing every ~11-15 s of swimming.
      this.origin.copy(pos).addScaledVector(this.fwd, -22);
      this.sHead = 0;
      this.nSurf = Math.max(1, Math.min(5, surfacings));
      this.surfacings.length = 0;
      let s = 22;
      const midTop = topHeight(this.spec, 0.45);
      for (let i = 0; i < this.nSurf; i++) {
        const last = i === this.nSurf - 1;
        const flukes = last && (species === 'humpback' ? this.random() < 0.8 : this.random() < 0.15);
        this.surfacings.push({
          s0: s,
          radius: last ? (flukes ? 12 : 18) : species === 'humpback' ? 26 + this.random() * 6 : 36 + this.random() * 8,
          // Back shows 0.6-0.95 m (more as it arches for the dive).
          top: -midTop + (last ? 1.1 : 0.6 + this.random() * 0.35),
          flukes,
          blown: false,
        });
        s += this.spec.swimSpeed * (11 + this.random() * 4);
      }
    } else {
      // Breach: launched from ~14 m down at 70-78 degrees, ~9 m/s at the surface.
      const ang = 1.22 + this.random() * 0.14;
      const v0 = 8.6 + this.random() * 1.2;
      const depth = 14;
      const run = depth / Math.tan(ang);
      const h = this.ocean.heightAt(pos.x, pos.z);
      this.cm.set(pos.x, h - depth, pos.z).addScaledVector(this.fwd, -run);
      this.cmVel.copy(this.fwd).multiplyScalar(v0 * Math.cos(ang));
      this.cmVel.y = v0 * Math.sin(ang);
      this.pitch = ang;
      this.roll = 0;
      this.stage = 0;
      this.airT = 0;
      this.rollDir = this.random() < 0.5 ? -1 : 1;
    }
  }
  private rollDir = 1;

  /** Stop surfacing: the whale finishes what it is doing and sounds (dives away). */
  dismiss(): void {
    this.dismissed = true;
  }

  private path(s: number, out: { y: number; dy: number; idx: number }): void {
    let best = -1e9;
    let dy = 0;
    let idx = 0;
    for (let i = 0; i < this.surfacings.length; i++) {
      const e = this.surfacings[i];
      const d = s - e.s0;
      const y = e.top - (d * d) / (2 * e.radius);
      if (y > best) {
        best = y;
        dy = -d / e.radius;
        idx = i;
      }
    }
    // Between breaths it cruises at ~8-30 m; the slope eases off as the dive levels out.
    if (best < -18) {
      const k = Math.exp((best + 18) / 6);
      best = -18 - (1 - k) * 6;
      dy *= k;
    }
    out.y = best;
    out.dy = dy;
    out.idx = idx;
  }
  private pOut = { y: 0, dy: 0, idx: 0 };

  update(dt: number, enabled: boolean): void {
    this.events.length = 0;
    this.updatePuffs(dt);
    this.updateSplashes(dt);
    if (!this.active) return;
    if (!enabled) this.dismiss();
    this.t += dt;
    if (this.mode === 'roll') this.updateRoll(dt);
    else this.updateBreach(dt);
    const u = this.material.uniforms;
    for (let i = 0; i < J; i++) this.spine[i].set(this.jy[i], this.jz[i], this.jp[i], this.jh[i]);
    u.roll.value = this.mode === 'breach' ? this.roll : 0;
  }

  private updateRoll(dt: number): void {
    const sp = this.spec;
    this.sHead += sp.swimSpeed * dt;
    const surf = this.surfacings;
    // Dismissed: drop the breaths not yet started, and make the current one the last.
    if (this.dismissed) {
      for (let i = surf.length - 1; i > 0; i--) {
        if (surf[i - 1].s0 + 6 < this.sHead) break;
        if (surf[i].s0 - 18 > this.sHead) surf.pop();
      }
    }
    const lastS = surf[surf.length - 1].s0;
    const Ls = this.spineLen[this.species];
    if (this.sHead > lastS + Ls * 1.8 + 25) {
      this.end();
      return;
    }
    const du = this.du;
    const ox = this.origin.x;
    const oz = this.origin.z;
    const fx = this.fwd.x;
    const fz = this.fwd.z;
    const p = this.pOut;
    for (let i = 0; i < J; i++) {
      const s = this.sHead - i * du;
      this.path(s, p);
      this.py[i] = p.y;
      this.ps[i] = p.dy;
      this.jh[i] = this.ocean.heightAt(ox + fx * s, oz + fz * s);
      // Near the surface the whale rides the swell; deep down it ignores it.
      this.wf[i] = THREE.MathUtils.smoothstep(p.y, -12, -1.5);
    }
    // Fluke lift on the terminal dive: tail stock arches up as the head goes down.
    const last = surf[surf.length - 1];
    let lift = 0;
    if (last.flukes) {
      const d = this.sHead - last.s0;
      lift = THREE.MathUtils.smoothstep(d, 0.25 * Ls, 0.75 * Ls) * (1 - THREE.MathUtils.smoothstep(d, 1.25 * Ls, 1.7 * Ls));
    }
    for (let i = 0; i < J; i++) {
      const i0 = Math.max(0, i - 1);
      const i1 = Math.min(J - 1, i + 1);
      const dhds = (this.jh[i0] - this.jh[i1]) / ((i1 - i0) * du);
      const ut = (i * du) / Ls;
      this.jp[i] = Math.atan(this.ps[i] + this.wf[i] * dhds) - 1.35 * lift * THREE.MathUtils.smoothstep(ut, 0.55, 0.95);
    }
    // Integrate the spine back from the head (fixed segment length).
    this.jy[0] = this.py[0] + this.wf[0] * this.jh[0];
    this.jz[0] = 0;
    for (let i = 1; i < J; i++) {
      const pa = 0.5 * (this.jp[i - 1] + this.jp[i]);
      this.jy[i] = this.jy[i - 1] - Math.sin(pa) * du;
      this.jz[i] = this.jz[i - 1] - Math.cos(pa) * du;
    }
    this.group.position.set(ox + fx * this.sHead, 0, oz + fz * this.sHead);
    // Blow when the blowhole reaches the surface on each breath.
    const ib = Math.round((sp.blowAt * sp.length) / du);
    for (const e of surf) {
      if (e.blown) continue;
      const sb = this.sHead - ib * du;
      if (sb > e.s0 - 2.5 && sb < e.s0 + 3) {
        const rel = this.jy[ib] + topHeight(sp, sp.blowAt) * Math.cos(this.jp[ib]) - this.jh[ib];
        if (rel > -0.15) {
          e.blown = true;
          this.localToWorld(ib, topHeight(sp, sp.blowAt), this.blowPos);
          this.startBlow();
        }
      } else if (sb >= e.s0 + 3) e.blown = true;
    }
  }

  private updateBreach(dt: number): void {
    const Ls = this.spineLen[this.species];
    const uCm = 0.42 * this.spec.length;
    const hCm = this.ocean.heightAt(this.cm.x, this.cm.z);
    const rel = this.cm.y - hCm;
    if (this.stage === 0) {
      // Ascending at constant speed until the centre of mass clears the surface.
      this.cm.addScaledVector(this.cmVel, dt);
      // Water streaming off the head as it bursts out.
      if (rel > -uCm * Math.sin(this.pitch) - 0.5 && this.airT === 0) {
        this.airT = 1e-4;
        this.tmp.copy(this.cm).addScaledVector(this.tmp2.set(this.fwd.x * Math.cos(this.pitch), Math.sin(this.pitch), this.fwd.z * Math.cos(this.pitch)), uCm);
        this.tmp.y = hCm;
        this.queueSplash(this.tmp, 1.4);
      }
      if (rel > 0) this.stage = 1;
    } else if (this.stage === 1) {
      this.airT += dt;
      this.cmVel.y -= G * dt;
      this.cm.addScaledVector(this.cmVel, dt);
      // Rotates back and over onto its side.
      this.pitch -= dt * (0.55 + 0.35 * this.airT);
      this.roll += this.rollDir * dt * 1.1;
      if (this.cmVel.y < 0 && rel < 0.9) {
        this.stage = 2;
        // The body slams down along its length: one big splash, sheeting out both sides.
        for (let k = 0; k < 4; k++) {
          const ju = Math.round(((0.08 + 0.24 * k) * this.spec.length) / this.du);
          this.localToWorld(Math.min(J - 1, ju), 0, this.tmp);
          this.tmp.y = this.ocean.heightAt(this.tmp.x, this.tmp.z);
          this.queueSplash(this.tmp, k === 1 || k === 2 ? 3 : 2.2);
        }
      }
    } else {
      // Under again: water drag, slow sink away.
      this.airT += dt;
      const k = Math.exp(-1.6 * dt);
      this.cmVel.multiplyScalar(k);
      this.cmVel.y -= 0.8 * dt;
      this.cm.addScaledVector(this.cmVel, dt);
      this.pitch += (-0.35 - this.pitch) * Math.min(1, dt * 0.8);
      if (rel < -16 || this.airT > 14) {
        this.end();
        return;
      }
    }
    // Rigid body with a slight arch, laid out from the head.
    const cp = Math.cos(this.pitch);
    const spn = Math.sin(this.pitch);
    const headX = this.cm.x + this.fwd.x * cp * uCm;
    const headZ = this.cm.z + this.fwd.z * cp * uCm;
    this.group.position.set(headX, 0, headZ);
    const arch = this.stage === 1 ? 0.22 : 0.08;
    this.jy[0] = this.cm.y + spn * uCm;
    this.jz[0] = 0;
    for (let i = 0; i < J; i++) this.jp[i] = this.pitch + arch * ((i * this.du) / Ls - 0.42);
    for (let i = 1; i < J; i++) {
      const pa = 0.5 * (this.jp[i - 1] + this.jp[i]);
      this.jy[i] = this.jy[i - 1] - Math.sin(pa) * this.du;
      this.jz[i] = this.jz[i - 1] - Math.cos(pa) * this.du;
    }
    for (let i = 0; i < J; i++) this.jh[i] = this.ocean.heightAt(headX + this.fwd.x * this.jz[i], headZ + this.fwd.z * this.jz[i]);
  }

  /** World position of a point `up` metres above joint i's spine (no roll). */
  private localToWorld(i: number, up: number, out: THREE.Vector3): THREE.Vector3 {
    const p = this.jp[i];
    const z = this.jz[i] - Math.sin(p) * up;
    out.set(this.group.position.x + this.fwd.x * z, this.jy[i] + Math.cos(p) * up, this.group.position.z + this.fwd.z * z);
    return out;
  }

  private end(): void {
    this.active = false;
    this.group.visible = false;
  }

  /** Blow (exhalation): ~0.9 s burst of vapour; fin whale tall and narrow, humpback bushy. */
  private startBlow(): void {
    this.blowLeft = 0.9;
    this.blowTall = this.species === 'fin';
    this.blowGain = 1;
  }

  /**
   * A blow at a world point with no body in view (a whale just under the surface exhaling): the
   * warning spout the director sends up a few seconds before the whale itself surfaces there.
   * `gain` scales the puff density (a distant blow reads better a little denser).
   */
  spout(pos: THREE.Vector3, tall = false, gain = 1): void {
    this.blowPos.copy(pos);
    this.blowTall = tall;
    this.blowGain = gain;
    this.blowLeft = 0.9;
  }

  private updatePuffs(dt: number): void {
    // Emit.
    if (this.blowLeft > 0) {
      const n = Math.min(MAX_BLOW - this.nPuff, Math.round(dt * 220));
      const tall = this.blowTall;
      const k = this.blowLeft / 0.9; // strongest at the start
      for (let i = 0; i < n; i++) {
        const pf = this.puffs[this.nPuff++];
        const spread = tall ? 0.1 : 0.3;
        const up = (tall ? 15 : 10.5) * (0.65 + 0.5 * this.random()) * (0.5 + 0.5 * k);
        pf.x = this.blowPos.x + (this.random() - 0.5) * 0.3;
        pf.y = this.blowPos.y + 0.1;
        pf.z = this.blowPos.z + (this.random() - 0.5) * 0.3;
        pf.vx = (this.random() - 0.5) * 2 * spread * up;
        pf.vz = (this.random() - 0.5) * 2 * spread * up;
        pf.vy = up;
        pf.age = 0;
        pf.life = 2.2 + this.random() * 2.2;
        pf.size = 0.25 + this.random() * 0.25;
        pf.dens = (0.12 + this.random() * 0.12) * this.blowGain;
        pf.rot = this.random() * 6.283;
        pf.seed = this.random();
      }
      this.blowLeft -= dt;
    }
    // Advect: droplets/vapour are entrained by the gale within a second or so, and spread.
    const wx = WIND_DIR.x * 17;
    const wz = WIND_DIR.z * 17;
    const kd = 1 - Math.exp(-1.3 * dt);
    const A = this.blow.a;
    const B = this.blow.b;
    let n = 0;
    for (let i = 0; i < this.nPuff; ) {
      const pf = this.puffs[i];
      pf.age += dt;
      if (pf.age >= pf.life) {
        const last = this.puffs[--this.nPuff];
        this.puffs[i] = last;
        this.puffs[this.nPuff] = pf;
        continue;
      }
      pf.vx += (wx - pf.vx) * kd;
      pf.vz += (wz - pf.vz) * kd;
      pf.vy += (0 - pf.vy) * kd * 0.8 - 1.2 * dt;
      pf.x += pf.vx * dt;
      pf.y += pf.vy * dt;
      pf.z += pf.vz * dt;
      const t = pf.age / pf.life;
      const o = n * 4;
      A[o] = pf.x;
      A[o + 1] = pf.y;
      A[o + 2] = pf.z;
      A[o + 3] = pf.size + 2.2 * Math.pow(pf.age, 0.75);
      B[o] = pf.dens * Math.min(1, pf.age / 0.08) * Math.pow(1 - t, 1.6);
      B[o + 1] = 0;
      B[o + 2] = pf.rot + pf.age * 0.3;
      B[o + 3] = pf.seed;
      n++;
      i++;
    }
    this.blow.count = n;
    this.blow.commit();
  }

  private queueSplash(pos: THREE.Vector3, strength: number): void {
    const s = this.splashes.find((x) => !x.live);
    if (!s) return;
    s.live = true;
    s.pos.copy(pos);
    s.vel.set(this.cmVel.x * 0.4, 1.5, this.cmVel.z * 0.4);
    s.strength = strength;
    s.t = 0;
    if (this.events.length < this.eventPool.length) {
      const e = this.eventPool[this.events.length];
      e.world.copy(pos);
      e.strength = strength;
      this.events.push(e);
    }
  }

  /** Splashes released over ~0.3 s from a fixed world point (not riding with the boat). */
  private updateSplashes(dt: number): void {
    for (const s of this.splashes) {
      if (!s.live) continue;
      const c0 = splashCdf(s.t);
      s.t += dt;
      const c1 = splashCdf(s.t);
      if (this.spray && c1 > c0) this.spray.emit('slam', s.pos, s.vel, s.strength, 0, Math.max(1e-3, Math.min(0.999, c1 - c0)));
      if (s.t >= 0.32) s.live = false;
    }
  }
}

function splashCdf(t: number): number {
  if (t >= 0.32) return 1;
  return (1 - Math.exp(-t / 0.1)) / (1 - Math.exp(-0.32 / 0.1));
}
