import * as THREE from 'three';
import { WIND_SPEED } from '../config';
import { DROP_FIELD_FRAG, DROP_FIELD_VERT, DROP_NORMAL_FRAG, FS_VERT } from './shaders';

/**
 * Water drops on the camera's front lens element.
 *
 * CPU simulation of individual drops (positions in screen-height units: x in [0, aspect],
 * y in [0, 1], y up). Rain spots accumulate when the lens faces into the wind; splash events
 * splatter many drops plus a mist of tiny droplets. Small drops stay pinned and evaporate;
 * drops above a critical size slide under the lens-plane component of gravity (stick-slip),
 * swallow the drops in their path and leave a trail of small beads. When facing the wind, the
 * stagnation flow pushes drops outward across the glass.
 *
 * Rendering: drops are splatted additively into a low-res field (metaball kernel), then a
 * normal pass produces `target`: RG = surface slope, B = drop mask, A = mist density.
 * `Post` refracts the scene through it in the final composite.
 */
export class LensDrops {
  /** RG = surface slope (dh/dx, dh/dy in screen-height units), B = drop mask, A = mist. */
  readonly target: THREE.WebGLRenderTarget;
  /** Accumulated kernel field (internal; exposed for debugging). */
  readonly field: THREE.WebGLRenderTarget;
  /** Rough fraction of the lens covered by water, 0..1 (drives extra glare in Post). */
  wetness = 0;
  /**
   * Screen angle (rad, from +x toward +y) of the glare streak a wet front element throws across bright
   * sources: perpendicular to the runnels, which follow gravity plus the in-plane wind drag, with a
   * slow wander as the film re-forms.
   */
  streakAngle = 0;
  private streakWander = 0;
  /** Multiplies the rain spot rate. */
  rainScale = 1;
  /** Wind speed used for the lens wind load (m/s). */
  windSpeed = WIND_SPEED;
  enabled = true;

  private readonly max: number;
  private n = 0;
  // Struct-of-arrays drop state.
  private readonly px: Float32Array;
  private readonly py: Float32Array;
  private readonly pr: Float32Array;
  private readonly vx: Float32Array;
  private readonly vy: Float32Array;
  private readonly age: Float32Array;
  private readonly life: Float32Array;
  private readonly trail: Float32Array;
  private readonly seed: Float32Array;
  private readonly kind: Uint8Array; // 0 = drop, 1 = mist droplet, 2 = trail bead
  private readonly amp: Float32Array;

  private aspect = 16 / 9;
  private rainAcc = 0;
  private time = 0;
  private rng = 0x9e3779b9;

  private readonly geo: THREE.InstancedBufferGeometry;
  private readonly aDrop: THREE.InstancedBufferAttribute;
  private readonly aVel: THREE.InstancedBufferAttribute;
  private readonly fieldMat: THREE.ShaderMaterial;
  private readonly normalMat: THREE.ShaderMaterial;
  private readonly dropScene = new THREE.Scene();
  private readonly fsScene = new THREE.Scene();
  private readonly cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly fsMesh: THREE.Mesh;
  private readonly prevClear = new THREE.Color();
  private readonly right = new THREE.Vector3();
  private readonly up = new THREE.Vector3();
  private readonly fwd = new THREE.Vector3();

  constructor(maxDrops = 700) {
    this.max = maxDrops;
    this.px = new Float32Array(maxDrops);
    this.py = new Float32Array(maxDrops);
    this.pr = new Float32Array(maxDrops);
    this.vx = new Float32Array(maxDrops);
    this.vy = new Float32Array(maxDrops);
    this.age = new Float32Array(maxDrops);
    this.life = new Float32Array(maxDrops);
    this.trail = new Float32Array(maxDrops);
    this.seed = new Float32Array(maxDrops);
    this.kind = new Uint8Array(maxDrops);
    this.amp = new Float32Array(maxDrops);

    const opts = {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    };
    this.field = new THREE.WebGLRenderTarget(4, 4, opts);
    this.target = new THREE.WebGLRenderTarget(4, 4, opts);

    const quad = new THREE.BufferGeometry();
    quad.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
    quad.setIndex([0, 1, 2, 0, 2, 3]);
    this.geo = new THREE.InstancedBufferGeometry();
    this.geo.index = quad.index;
    this.geo.setAttribute('position', quad.getAttribute('position'));
    this.aDrop = new THREE.InstancedBufferAttribute(new Float32Array(maxDrops * 4), 4);
    this.aVel = new THREE.InstancedBufferAttribute(new Float32Array(maxDrops * 3), 3);
    this.aDrop.setUsage(THREE.DynamicDrawUsage);
    this.aVel.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('iDrop', this.aDrop);
    this.geo.setAttribute('iVel', this.aVel);
    this.geo.instanceCount = 0;

    this.fieldMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: { aspect: { value: this.aspect } },
      vertexShader: DROP_FIELD_VERT,
      fragmentShader: DROP_FIELD_FRAG,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      blendEquationAlpha: THREE.AddEquation,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneFactor,
    });
    const drops = new THREE.Mesh(this.geo, this.fieldMat);
    drops.frustumCulled = false;
    this.dropScene.add(drops);

    this.normalMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: {
        tField: { value: this.field.texture },
        texel: { value: new THREE.Vector2(0.25, 0.25) },
        aspect: { value: this.aspect },
        threshold: { value: 0.35 },
      },
      vertexShader: FS_VERT,
      fragmentShader: DROP_NORMAL_FRAG,
      depthTest: false,
      depthWrite: false,
    });
    this.fsMesh = new THREE.Mesh(fullscreenTriangle(), this.normalMat);
    this.fsMesh.frustumCulled = false;
    this.fsScene.add(this.fsMesh);
  }

  /** For the shader warm-up: a dry lens draws nothing, so the first splash would compile them. */
  get materials(): THREE.Material[] {
    return [this.fieldMat, this.normalMat];
  }

  /** Number of live drops (debug). */
  get count(): number {
    return this.n;
  }

  /** No water on the glass: `target` would be all zero, so neither drawing nor sampling it changes anything. */
  get dry(): boolean {
    return this.n === 0;
  }

  /** Full output resolution; the drop targets run at half resolution (max 720 rows). */
  setSize(w: number, h: number): void {
    this.aspect = w / Math.max(h, 1);
    const s = Math.min(0.5, 720 / Math.max(h, 1));
    const fw = Math.max(4, Math.round(w * s));
    const fh = Math.max(4, Math.round(h * s));
    this.field.setSize(fw, fh);
    this.target.setSize(fw, fh);
    (this.normalMat.uniforms.texel.value as THREE.Vector2).set(1 / fw, 1 / fh);
    this.normalMat.uniforms.aspect.value = this.aspect;
    this.fieldMat.uniforms.aspect.value = this.aspect;
  }

  /** Remove every drop. */
  clear(): void {
    this.n = 0;
    this.wetness = 0;
  }

  /**
   * A wave/spray hit throws water at the lens. strength ~0.2 (a few drops) .. 1 (heavy
   * splatter) .. 2 (lens drenched).
   */
  addSplash(strength: number): void {
    const s = Math.max(0, strength);
    if (s <= 0) return;
    const a = this.aspect;
    // Spray arrives as one or two clumps plus scattered drops.
    const clumps = 1 + Math.floor(this.rand() * 2.2);
    const cx0 = this.rand() * a;
    const cy0 = 0.15 + this.rand() * 0.7;
    const cx1 = this.rand() * a;
    const cy1 = this.rand();
    const nDrops = Math.round(22 * s + 18 * s * s);
    for (let i = 0; i < nDrops; i++) {
      let x: number;
      let y: number;
      const u = this.rand();
      if (u < 0.55) {
        const useSecond = clumps > 1 && this.rand() < 0.4;
        const sig = 0.12 + 0.18 * s;
        x = (useSecond ? cx1 : cx0) + this.gauss() * sig * 1.3;
        y = (useSecond ? cy1 : cy0) + this.gauss() * sig;
      } else {
        x = this.rand() * a;
        y = this.rand();
      }
      const q = this.rand();
      // Mostly small drops, a few big blobs (heavier splashes make bigger blobs).
      const r = 0.0045 + 0.017 * q * q * q + (this.rand() < 0.1 * s ? 0.018 + 0.022 * this.rand() : 0);
      // Comfort: splash water evaporates / is blown off in ~2-4 s (was 6-20 s blurring the view).
      this.spawn(x, y, r, 2 + 2 * this.rand(), 0, true);
    }
    // Fine mist: a haze of droplets too small to refract visibly (fewer and shorter-lived: comfort).
    const nMist = Math.round(60 * s);
    for (let i = 0; i < nMist; i++) {
      const x = this.rand() < 0.6 ? cx0 + this.gauss() * 0.35 : this.rand() * a;
      const y = this.rand() < 0.6 ? cy0 + this.gauss() * 0.3 : this.rand();
      this.spawn(x, y, 0.005 + 0.008 * this.rand(), 1.5 + 1.5 * this.rand(), 1, false);
    }
  }

  /**
   * Advance the simulation.
   * @param windDir unit vector the wind blows toward (world).
   * @param rain rain intensity 0..1.
   */
  update(dt: number, camera: THREE.Camera, windDir: THREE.Vector3, rain: number): void {
    if (dt <= 0) return;
    dt = Math.min(dt, 0.1);
    this.time += dt;
    const e = camera.matrixWorld.elements;
    this.right.set(e[0], e[1], e[2]).normalize();
    this.up.set(e[4], e[5], e[6]).normalize();
    this.fwd.set(-e[8], -e[9], -e[10]).normalize();

    // Wind relative to the lens: facing = how much the lens points into the wind.
    const wlen = windDir.length() || 1;
    const facing = Math.max(0, -this.fwd.dot(windDir) / wlen);
    const wx = this.right.dot(windDir) / wlen;
    const wy = this.up.dot(windDir) / wlen;
    // Gravity in the lens plane (screen units, y up).
    const gx = -this.right.y;
    const gy = -this.up.y;
    const gmag = Math.hypot(gx, gy);
    const windK = this.windSpeed / 24;
    {
      // Runnel direction on the glass: gravity plus the in-plane wind drag (lens-plane units).
      const fx = gx + wx * 0.35 * windK;
      const fy = gy + wy * 0.35 * windK;
      this.streakWander += this.gauss() * 0.12 * Math.sqrt(dt) - this.streakWander * 0.08 * dt;
      const target = Math.atan2(fy, fx) + Math.PI * 0.5 + THREE.MathUtils.clamp(this.streakWander, -0.25, 0.25);
      let dA = target - this.streakAngle;
      dA = Math.atan2(Math.sin(dA), Math.cos(dA));
      this.streakAngle += dA * (1 - Math.exp(-dt * 0.8));
    }

    // Rain spots: wind-driven rain is nearly horizontal, so a lens facing the wind collects it.
    // Comfort: ~3x fewer spots than before (0.15 + 5 f^2 k): lens water should come mainly from
    // slams and spray (addSplash), not a steady build-up that keeps the view smeared.
    const rate = rain * this.rainScale * (0.05 + 1.5 * facing * facing * windK);
    this.rainAcc += rate * dt;
    while (this.rainAcc >= 1) {
      this.rainAcc -= 1;
      const q = this.rand();
      const r = 0.004 + 0.016 * q * q;
      if (r < 0.005 && this.rand() < 0.5) {
        this.spawn(this.rand() * this.aspect, this.rand(), 0.005 + 0.005 * this.rand(), 1.5 + 1.5 * this.rand(), 1, false);
      } else {
        this.spawn(this.rand() * this.aspect, this.rand(), r, 2 + 2 * this.rand(), 0, true);
      }
    }

    const a = this.aspect;
    const cxs = a * 0.5;
    const rCrit = 0.02; // pinning vs weight: drops larger than this slide on a vertical lens
    let wet = 0;
    for (let i = 0; i < this.n; i++) {
      this.age[i] += dt;
      const r = this.pr[i];
      const k = this.kind[i];
      // Evaporation / being blown off: fade over the second half of life (the drop flattens), so a
      // 2-4 s drop thins out gradually instead of popping.
      const life = this.life[i];
      const ag = this.age[i];
      const fadeIn = Math.min(1, ag / 0.06);
      const fadeOut = 1 - smooth(life * 0.5, life, ag);
      this.amp[i] = fadeIn * fadeOut;

      let tvx = 0;
      let tvy = 0;
      if (k !== 1) {
        // Weight vs contact-line pinning (stick-slip motion for drops above critical size).
        const drive = gmag * smooth(rCrit * 0.9, rCrit * 1.7, r);
        if (drive > 0.02) {
          const s = this.seed[i];
          // Stick-slip: the contact line catches on dirt, then releases.
          const slip = Math.max(0, Math.sin(this.time * (2.2 + s * 2.5) + s * 40) * 0.8 + Math.sin(this.time * (5.1 + s) + s * 13) * 0.5 + 0.35);
          const sp = drive * (0.05 + 2.5 * (r - rCrit * 0.9)) * slip;
          tvx = (gx / (gmag + 1e-6)) * sp + Math.sin(this.time * 1.3 + s * 21) * 0.012 * sp * 10;
          tvy = (gy / (gmag + 1e-6)) * sp;
        }
        // Wind load: in-plane component drags larger drops; facing wind -> stagnation flow
        // pushes drops radially outward.
        const wl = windK * smooth(0.008, 0.03, r);
        tvx += (wx * 0.04 + (this.px[i] - cxs) * 0.12 * facing) * wl;
        tvy += (wy * 0.04 + (this.py[i] - 0.5) * 0.12 * facing) * wl;
      }
      const resp = 1 - Math.exp(-dt * 10);
      this.vx[i] += (tvx - this.vx[i]) * resp;
      this.vy[i] += (tvy - this.vy[i]) * resp;
      const dx = this.vx[i] * dt;
      const dy = this.vy[i] * dt;
      this.px[i] += dx;
      this.py[i] += dy;

      // Trails: a sliding drop leaves small beads behind it.
      const moved = Math.hypot(dx, dy);
      if (k === 0 && moved > 0) {
        this.trail[i] += moved;
        if (this.trail[i] > r * 1.4 && r > rCrit * 0.85) {
          this.trail[i] = 0;
          const rt = r * (0.22 + 0.14 * this.rand());
          const inv = 1 / moved;
          const nr = Math.cbrt(Math.max(r * r * r - rt * rt * rt, 1e-12));
          this.pr[i] = nr;
          this.spawn(this.px[i] - dx * inv * r * 1.1, this.py[i] - dy * inv * r * 1.1, rt, 1.5 + 1.5 * this.rand(), 2, false);
        }
        // Coalescence with drops ahead on the path.
        if (moved > 1e-6) this.absorbAhead(i, dx, dy);
      }
      wet += this.pr[i] * this.pr[i] * this.amp[i] * (k === 1 ? 0.3 : 1);
    }
    this.wetness = Math.min(1, (wet * Math.PI) / a * 1.5);

    // Remove dead / off-lens drops (swap-remove).
    for (let i = this.n - 1; i >= 0; i--) {
      const r = this.pr[i];
      if (this.age[i] >= this.life[i] || this.py[i] < -2 * r || this.py[i] > 1 + 2 * r || this.px[i] < -2 * r || this.px[i] > a + 2 * r) {
        this.removeAt(i);
      }
    }
  }

  /** Draw the drops into `field`, then derive `target`. Leaves the render target unset. */
  render(renderer: THREE.WebGLRenderer): void {
    const n = this.n;
    const d = this.aDrop.array as Float32Array;
    const v = this.aVel.array as Float32Array;
    for (let i = 0; i < n; i++) {
      d[i * 4] = this.px[i];
      d[i * 4 + 1] = this.py[i];
      d[i * 4 + 2] = this.pr[i];
      // Mist amplitude 0.3 (was 0.55): the composite mixes in mist * 0.75, so a lone mist patch now
      // softens the view by at most ~0.25 instead of ~0.4 (comfort: no milky blotches).
      d[i * 4 + 3] = this.amp[i] * (this.kind[i] === 1 ? 0.3 : 1);
      v[i * 3] = this.vx[i];
      v[i * 3 + 1] = this.vy[i];
      // z = mist flag * 2 + seed (the seed shapes the drop's irregular contact line).
      v[i * 3 + 2] = (this.kind[i] === 1 ? 2 : 0) + Math.min(this.seed[i], 0.999);
    }
    this.aDrop.clearUpdateRanges();
    this.aVel.clearUpdateRanges();
    this.aDrop.addUpdateRange(0, Math.max(n, 1) * 4);
    this.aVel.addUpdateRange(0, Math.max(n, 1) * 3);
    this.aDrop.needsUpdate = true;
    this.aVel.needsUpdate = true;
    this.geo.instanceCount = n;

    renderer.getClearColor(this.prevClear);
    const prevAlpha = renderer.getClearAlpha();
    renderer.setRenderTarget(this.field);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, false, false);
    if (n > 0) renderer.render(this.dropScene, this.cam);
    renderer.setClearColor(this.prevClear, prevAlpha);

    renderer.setRenderTarget(this.target);
    renderer.clear(true, false, false); // overwritten in full: a clear spares tile GPUs reading it back
    renderer.render(this.fsScene, this.cam);
  }

  dispose(): void {
    this.field.dispose();
    this.target.dispose();
    this.geo.dispose();
    this.fieldMat.dispose();
    this.normalMat.dispose();
    this.fsMesh.geometry.dispose();
  }

  // -------------------------------------------------------------------------------------------

  private spawn(x: number, y: number, r: number, life: number, kind: number, merge: boolean): void {
    if (merge) {
      // Beading: a new drop landing on an existing one coalesces with it.
      for (let j = 0; j < this.n; j++) {
        if (this.kind[j] === 1) continue;
        const rj = this.pr[j];
        const ddx = this.px[j] - x;
        const ddy = this.py[j] - y;
        const rr = (rj + r) * 0.8;
        if (ddx * ddx + ddy * ddy < rr * rr) {
          const vj = rj * rj * rj;
          const v = r * r * r;
          const inv = 1 / (vj + v);
          this.px[j] = (this.px[j] * vj + x * v) * inv;
          this.py[j] = (this.py[j] * vj + y * v) * inv;
          this.pr[j] = Math.min(Math.cbrt(vj + v), 0.06);
          this.life[j] = Math.max(this.life[j], this.age[j] + life);
          this.kind[j] = 0;
          return;
        }
      }
    }
    let i = this.n;
    if (i >= this.max) {
      // Full: recycle a random slot (prefer old ones).
      i = Math.floor(this.rand() * this.max);
    } else {
      this.n++;
    }
    this.px[i] = x;
    this.py[i] = y;
    this.pr[i] = r;
    this.vx[i] = 0;
    this.vy[i] = 0;
    this.age[i] = 0;
    this.life[i] = life;
    this.trail[i] = 0;
    this.seed[i] = this.rand();
    this.kind[i] = kind;
    this.amp[i] = 0;
  }

  private absorbAhead(i: number, dx: number, dy: number): void {
    let r = this.pr[i];
    for (let j = 0; j < this.n; j++) {
      if (j === i || this.kind[j] === 1) continue;
      const ox = this.px[j] - this.px[i];
      const oy = this.py[j] - this.py[i];
      if (ox * dx + oy * dy <= 0) continue; // only drops ahead
      const rj = this.pr[j];
      const rr = (r + rj) * 0.75;
      if (ox * ox + oy * oy < rr * rr) {
        r = Math.min(Math.cbrt(r * r * r + rj * rj * rj), 0.06);
        this.pr[i] = r;
        this.life[i] = Math.max(this.life[i], this.age[i] + 2);
        // Kill j: mark for removal by expiring it.
        this.life[j] = 0;
        this.pr[j] = 0.0001;
        this.amp[j] = 0;
      }
    }
  }

  private removeAt(i: number): void {
    const l = --this.n;
    if (i !== l) {
      this.px[i] = this.px[l];
      this.py[i] = this.py[l];
      this.pr[i] = this.pr[l];
      this.vx[i] = this.vx[l];
      this.vy[i] = this.vy[l];
      this.age[i] = this.age[l];
      this.life[i] = this.life[l];
      this.trail[i] = this.trail[l];
      this.seed[i] = this.seed[l];
      this.kind[i] = this.kind[l];
      this.amp[i] = this.amp[l];
    }
  }

  private rand(): number {
    // xorshift32
    let x = this.rng;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rng = x >>> 0;
    return this.rng / 4294967296;
  }

  private gauss(): number {
    return (this.rand() + this.rand() + this.rand() + this.rand() - 2) * 1.732;
  }
}

function smooth(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

/** Full-screen triangle with uv. */
export function fullscreenTriangle(): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));
  return g;
}
