import * as THREE from 'three';
import type { CpuOcean } from '../ocean/CpuOcean';
import { FX_LAYER } from '../post/Post';
import { SpriteBatch, UNDERSEA_SPRITE_VS } from './sprites';

const MAX_JELLY = 40;
const MAX_SPARK = 300;
const JELLY_R = 46; // field radius around the boat (m)

const FS = /* glsl */ `
uniform float fade;
in vec2 vUv;
in vec4 vB;
in vec3 vWorld;
in float vDepth;
in float vMu;
layout(location = 0) out vec4 outColor;
void main() {
  float r = length(vUv);
  if (r > 1.0) discard;
  // Light leaving the water: attenuated by the path in (blue-green) sea water, then the surface's
  // Fresnel transmission (low at grazing angles: seen best looking down, close to the water).
  float mu = clamp(vMu, 0.0, 1.0);
  float T = 1.0 - (0.02 + 0.98 * pow(1.0 - mu, 5.0));
  float path = vDepth / max(mu, 0.2);
  vec3 att = exp(-path * vec3(0.9, 0.18, 0.28));
  vec3 col;
  if (vB.x < 0.5) {
    // Jelly (seen through the surface): soft bell with a brighter margin and a glow in the water.
    float bell = smoothstep(0.62, 0.35, r);
    float rim = exp(-pow((r - 0.42) / 0.07, 2.0));
    float halo = exp(-r * r * 6.0) * 0.35;
    float lobes = 0.75 + 0.25 * cos(atan(vUv.y, vUv.x) * 4.0 + vB.z * 6.28);
    float shape = (bell * 0.35 + rim * 0.9 * lobes) * smoothstep(1.0, 0.6, r) + halo;
    col = vec3(0.16, 0.95, 0.62) * shape;
  } else {
    // Dinoflagellate spark: a pinpoint with a faint scattered glow.
    float core = exp(-r * r * 30.0);
    float glow = exp(-r * r * 5.0) * 0.18;
    col = vec3(0.12, 0.62, 1.0) * (core + glow);
  }
  outColor = vec4(col * att * T * vB.y * fade, 0.0);
}
`;

interface Jelly {
  x: number;
  y: number;
  z: number;
  depth: number;
  size: number;
  phase: number;
  rate: number;
  vx: number;
  vz: number;
  life: number;
  glow: number;
}

interface Spark {
  x: number;
  z: number;
  h: number;
  v: number;
  depth: number;
  age: number;
  life: number;
  peak: number;
  seed: number;
}

/**
 * Bioluminescence: drifting jellyfish just under the surface around the boat (a "bloom" level the
 * director raises now and then) and dinoflagellate sparks stirred up by the hull and propeller.
 * All of it is dim (it is only visible because the night is so dark) and is drowned where the
 * floods light the water. Rendered additively on the FX layer, depth-tested against the sea.
 */
export class Biolum {
  readonly batch: SpriteBatch;
  readonly material: THREE.ShaderMaterial;
  /** Target jelly density 0..1 (0 = none). */
  jellyDensity = 0.25;
  /** Wake-spark rate multiplier (0 = off). */
  sparkRate = 1;
  /** Global fade 0..1 (driven by the director). */
  fade = 1;
  private jellies: Jelly[] = [];
  private sparks: Spark[] = [];
  private sparkCount = 0;
  private sparkCarry = 0;
  private refresh = 0;
  private headX = 0;
  private headZ = 1;
  private hv = { h: 0, v: 0 };
  private rng = 0x9e3779b9;

  constructor(scene: THREE.Scene, private ocean: CpuOcean) {
    this.material = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: { fade: { value: 1 } },
      vertexShader: UNDERSEA_SPRITE_VS,
      fragmentShader: FS,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      // Pure additive light (premultiplied, destination alpha untouched).
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneFactor,
    });
    this.batch = new SpriteBatch(MAX_JELLY + MAX_SPARK, this.material);
    this.batch.mesh.layers.set(FX_LAYER);
    this.batch.mesh.renderOrder = 2;
    scene.add(this.batch.mesh);
    for (let i = 0; i < MAX_JELLY; i++) {
      this.jellies.push({ x: 0, y: 0, z: 0, depth: 1, size: 0.3, phase: 0, rate: 1, vx: 0, vz: 0, life: -1, glow: 0 });
    }
    for (let i = 0; i < MAX_SPARK; i++) this.sparks.push({ x: 0, z: 0, h: 0, v: 0, depth: 0.3, age: 1, life: 0, peak: 0, seed: 0 });
  }

  private random(): number {
    let x = this.rng;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rng = x >>> 0;
    return this.rng / 4294967296;
  }

  private spawnJelly(j: Jelly, bx: number, bz: number, initial: boolean): void {
    const ang = this.random() * Math.PI * 2;
    // Fill the disc at start; afterwards new ones enter on the far side ahead of the boat's track.
    let rad: number;
    if (initial) rad = 9 + Math.sqrt(this.random()) * (JELLY_R - 9);
    else rad = JELLY_R * (0.8 + 0.2 * this.random());
    let dx = Math.cos(ang);
    let dz = Math.sin(ang);
    if (!initial && dx * this.headX + dz * this.headZ < 0 && this.random() < 0.7) {
      dx = -dx;
      dz = -dz;
    }
    j.x = bx + dx * rad;
    j.z = bz + dz * rad;
    j.depth = 0.35 + this.random() * this.random() * 2.6;
    j.size = 0.16 + this.random() * 0.26;
    j.phase = this.random() * 10;
    j.rate = 0.6 + this.random() * 0.6;
    j.vx = (this.random() - 0.5) * 0.15;
    j.vz = (this.random() - 0.5) * 0.15;
    j.life = 0;
    j.glow = 0;
  }

  update(dt: number, time: number, boatPos: THREE.Vector3, boatVel: THREE.Vector3, boatLength = 14, boatBeam = 4.6): void {
    this.material.uniforms.fade.value = this.fade;
    const bx = boatPos.x;
    const bz = boatPos.z;
    const sp = Math.hypot(boatVel.x, boatVel.z);
    if (sp > 0.5) {
      const k = Math.min(1, dt * 2);
      this.headX += (boatVel.x / sp - this.headX) * k;
      this.headZ += (boatVel.z / sp - this.headZ) * k;
      const hl = Math.hypot(this.headX, this.headZ) || 1;
      this.headX /= hl;
      this.headZ /= hl;
    }
    const b = this.batch;
    let n = 0;
    const A = b.a;
    const B = b.b;

    // ---- Jellies ----
    const want = Math.round(this.jellyDensity * MAX_JELLY * (this.fade > 0.01 ? 1 : 0));
    let liveJ = 0;
    for (let i = 0; i < MAX_JELLY; i++) if (this.jellies[i].life >= 0) liveJ++;
    // A thin field (bloom just arriving, or the start) fills the whole disc; otherwise they drift in.
    const fill = liveJ < want * 0.5;
    for (let i = 0; i < MAX_JELLY; i++) {
      const j = this.jellies[i];
      if (j.life < 0) {
        if (i < want) this.spawnJelly(j, bx, bz, fill);
        else continue;
      }
      j.life += dt;
      j.x += j.vx * dt;
      j.z += j.vz * dt;
      const ddx = j.x - bx;
      const ddz = j.z - bz;
      const d2 = ddx * ddx + ddz * ddz;
      const away = d2 > JELLY_R * JELLY_R * 1.1;
      // Fade in after spawning, out when left behind (or when there should be fewer).
      const fadeIn = Math.min(1, j.life / 4);
      if (away || i >= want) {
        j.glow -= dt / 3;
        if (j.glow <= 0) {
          j.life = -1;
          continue;
        }
      } else j.glow = Math.min(fadeIn, j.glow + dt / 4);
      // Swept along / pushed down by the hull: brighter flashes when stirred (mechanical stimulation).
      const near = Math.sqrt(d2) - boatLength * 0.5;
      const stir = near < 6 ? (1 - Math.max(near, 0) / 6) * (0.5 + Math.min(sp, 6) * 0.25) : 0;
      this.ocean.heightVelAt(j.x, j.z, this.hv);
      const h = this.hv.h;
      j.y = h - j.depth;
      const pulse = 0.55 + 0.45 * Math.pow(0.5 + 0.5 * Math.sin((time + j.phase) * j.rate * Math.PI * 2), 3);
      const o = n * 4;
      A[o] = j.x;
      A[o + 1] = j.y;
      A[o + 2] = j.z;
      A[o + 3] = j.size * (0.92 + 0.08 * pulse);
      B[o] = 0;
      B[o + 1] = 0.2 * j.glow * pulse * (1 + 4 * stir);
      B[o + 2] = j.phase;
      B[o + 3] = h;
      n++;
    }

    // ---- Wake / hull sparks ----
    const rate = this.sparkRate * this.fade * (25 + 70 * Math.min(sp, 8));
    this.sparkCarry += rate * dt;
    const L2 = boatLength * 0.5;
    const W2 = boatBeam * 0.5;
    while (this.sparkCarry >= 1) {
      this.sparkCarry -= 1;
      if (this.sparkCount >= MAX_SPARK) {
        this.sparkCarry = 0;
        break;
      }
      const s = this.sparks[this.sparkCount++];
      // Mostly in the propeller wash behind the stern, the rest along the hull sides.
      let lx: number;
      let lz: number;
      if (this.random() < 0.6) {
        lz = -L2 - this.random() * (2 + sp * 1.5);
        lx = (this.random() - 0.5) * (W2 * 1.4 + (-lz - L2) * 0.25);
      } else {
        lz = (this.random() - 0.45) * boatLength;
        lx = (this.random() < 0.5 ? -1 : 1) * (W2 + 0.2 + this.random() * 0.9);
      }
      // Boat frame from the track direction (fwd = head, side = left of it).
      s.x = bx + this.headX * lz - this.headZ * lx;
      s.z = bz + this.headZ * lz + this.headX * lx;
      this.ocean.heightVelAt(s.x, s.z, this.hv);
      s.h = this.hv.h;
      s.v = this.hv.v;
      s.depth = 0.12 + this.random() * 0.6;
      s.age = 0;
      s.life = 0.5 + this.random() * 1.8;
      s.peak = 0.5 + this.random() * 1.5;
      s.seed = this.random() * 100;
    }
    // Keep each spark on the moving surface: refresh a third of them per frame, extrapolate the rest.
    this.refresh = (this.refresh + 1) % 3;
    for (let i = 0; i < this.sparkCount; ) {
      const s = this.sparks[i];
      s.age += dt;
      if (s.age >= s.life) {
        // Swap-remove.
        const last = this.sparks[--this.sparkCount];
        this.sparks[i] = last;
        this.sparks[this.sparkCount] = s;
        continue;
      }
      if (i % 3 === this.refresh) {
        this.ocean.heightVelAt(s.x, s.z, this.hv);
        s.h = this.hv.h;
        s.v = this.hv.v;
      } else s.h += s.v * dt;
      const t = s.age / s.life;
      const env = Math.min(1, s.age / 0.06) * Math.exp(-3.2 * t) * (1 - t);
      const flick = 0.7 + 0.3 * Math.sin(s.seed + s.age * 31);
      const o = n * 4;
      A[o] = s.x;
      A[o + 1] = s.h - s.depth;
      A[o + 2] = s.z;
      A[o + 3] = 0.07 + 0.05 * (s.seed % 1);
      B[o] = 1;
      B[o + 1] = 4.5 * s.peak * env * flick;
      B[o + 2] = s.seed;
      B[o + 3] = s.h;
      n++;
      i++;
    }
    b.count = n;
    b.commit();
  }
}
