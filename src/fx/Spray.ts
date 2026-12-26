import * as THREE from 'three';
import type { OceanSim } from '../ocean/OceanSim';
import { LIGHTING_GLSL, lighting } from '../render/lighting';
import { MAX_EMITTERS, RENDER_FS, RENDER_VS, SIM_FS, SIM_TEX, SIM_VS, SPIN_ROWS } from './sprayShaders';

/**
 * 'runup': a wave climbing the topsides (continuous; strength ~ (relative rise speed - 0.6) / 2), or
 *   the gentle collar wash along the waterline (strength ~0.1-0.4).
 * 'shed': water pouring off hull that is lifting out (continuous).
 * 'port': deck water spouting from a freeing port (continuous).
 * 'impact': rain splashing on the boat's upward surfaces (continuous; pass the boat origin and the
 *   rain intensity 0..1; the GPU picks the points on roof, decks and rails).
 * 'drip': drops and pouring strings shed off an edge (roof, gantry, rail; continuous). Pass the
 *   edge direction as `axisYaw` (boat-local angle in the xz plane: 0 = along +x, PI/2 = along +z).
 */
export type SprayKind = 'slam' | 'bow' | 'green' | 'wake' | 'runup' | 'shed' | 'port' | 'drip' | 'impact';

const COUNT = SIM_TEX * SIM_TEX;
const POOL = COUNT - SPIN_ROWS * SIM_TEX;
/** Max particles (re)spawned from CPU emitters in one frame. */
const FRAME_BUDGET = 12000;

const KIND_TYPE: Record<SprayKind, number> = { slam: 0, bow: 1, green: 2, wake: 3, runup: 4, shed: 5, port: 6, drip: 7, impact: 8 };
/** Burst sizes (particles at strength 1) for one-shot events. */
const BURST: Record<SprayKind, number> = { slam: 6500, bow: 0, green: 4500, wake: 0, runup: 0, shed: 0, port: 0, drip: 0, impact: 0 };
/** Continuous rates (particles / s at strength 1) for per-frame emitters. */
const RATE: Record<SprayKind, number> = { slam: 0, bow: 1400, green: 0, wake: 200, runup: 900, shed: 700, port: 260, drip: 500, impact: 3000 };

/** A sector-screened lamp that lights nearby spray (BoatModel's BoatLamp satisfies it). */
export interface SprayLamp {
  pos: THREE.Vector3;
  dir: THREE.Vector3;
  cosHalf: number;
  color: THREE.Color;
  intensity: number;
  lantern: boolean;
}
const NAV_N = 4;

interface Emitter {
  type: number;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  strength: number;
  count: number;
  kind: SprayKind;
  axis: number;
  /** Share of the kind's burst size emitted by this entry (bursts are spread over several frames). */
  burst: number;
}

/**
 * A slam is not instantaneous: the flare drives into the crest over a couple of tenths of a second
 * and the sheet keeps tearing off it while it does. Bursts are released over SLAM_SPREAD seconds
 * (most of it up front), from a point that rides with the hull.
 */
const SLAM_SPREAD = 0.28;
const SLAM_TAU = 0.09;
const MAX_PENDING = 8;
interface PendingBurst {
  live: boolean;
  fresh: boolean;
  kind: SprayKind;
  local: THREE.Vector3;
  world: THREE.Vector3;
  vel: THREE.Vector3;
  strength: number;
  t: number;
}
/** Cumulative share of a spread burst released by time t. */
function burstCdf(t: number): number {
  if (t >= SLAM_SPREAD) return 1;
  return (1 - Math.exp(-t / SLAM_TAU)) / (1 - Math.exp(-SLAM_SPREAD / SLAM_TAU));
}

export interface SprayBoat {
  matrixWorld: THREE.Matrix4;
  deckY: number;
  deckHalfLength: number;
  deckHalfBeam: number;
  velocity: THREE.Vector3;
}

/**
 * GPU spray: 65,536 particles simulated in float textures (MRT ping-pong) and drawn as
 * camera-facing, motion-stretched sprites. Kinds: bow slam bursts, bow/hull wash, green water
 * that lands on and drains off the deck, water working the hull (run-up, shedding, freeing ports;
 * see HullSpray) and spindrift that the GPU tears off breaking crests around the camera by itself.
 */
export class Spray {
  readonly mesh: THREE.Mesh;
  /** Exposure time used for motion stretching (s). */
  shutter = 1 / 60;
  /** Scales how often dead spindrift particles look for breaking crests (0 = off, default 5, ~10 = saturates). */
  spindriftDensity = 5;
  /** Jacobian below which a crest is considered breaking (spindrift source). */
  breakJ = 0.62;
  /**
   * Optional wheelhouse/superstructure box in boat-local coordinates. Soft sprites are shrunk and
   * faded near it so they don't slice visibly through it (there is no scene depth for soft particles).
   */
  readonly superstructure = new THREE.Box3(new THREE.Vector3(-1.8, 1.6, -0.95), new THREE.Vector3(1.8, 4.12, 3.45));
  /** Thin-lens focus distance (m) for sprite defocus (set from rig.focusDistance, like Rain). */
  focusDistance = 78;
  /** Radius around the camera where spindrift spawns (m). */
  spindriftRadius = 150;
  /**
   * Quality: multiplies every emitter's particle count and the spindrift spawn rate (1 = full).
   * Lower values cut overdraw (the main cost of spray) at the price of thinner sheets.
   */
  density = 1;
  /** Share of spindrift spawn attempts made on crests within ~45 m of the boat (lit by its lamps). */
  spindriftBoatShare = 0.35;

  private targets: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget];
  private cur = 0;
  private simMat: THREE.RawShaderMaterial;
  private renderMat: THREE.ShaderMaterial;
  private scene = new THREE.Scene();
  private cam = new THREE.Camera();
  private emitters: Emitter[] = [];
  private emitterCount = 0;
  private readonly pending: PendingBurst[] = [];
  private ringCursor = 0;
  private frameIdx = 0;
  private time = 0;
  private needsReset = true;
  private rng = 0x2545f491;
  private prevCam = new THREE.Vector3();
  private camVel = new THREE.Vector3();
  private hasPrevCam = false;
  private tmpV = new THREE.Vector3();
  private camPos = new THREE.Vector3();
  private tmpV2 = new THREE.Vector2();
  private boatInv = new THREE.Matrix4();
  private navLamps: SprayLamp[] = [];
  private nm = new THREE.Matrix3();

  constructor(private renderer: THREE.WebGLRenderer, private sim: OceanSim) {
    const opts = {
      type: THREE.FloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
      count: 3,
    };
    this.targets = [new THREE.WebGLRenderTarget(SIM_TEX, SIM_TEX, opts), new THREE.WebGLRenderTarget(SIM_TEX, SIM_TEX, opts)];

    for (let i = 0; i < MAX_EMITTERS; i++) {
      this.emitters.push({ type: 0, pos: new THREE.Vector3(), vel: new THREE.Vector3(), strength: 0, count: 0, kind: 'slam', axis: 0, burst: 1 });
    }
    for (let i = 0; i < MAX_PENDING; i++) {
      this.pending.push({ live: false, fresh: false, kind: 'slam', local: new THREE.Vector3(), world: new THREE.Vector3(), vel: new THREE.Vector3(), strength: 0, t: 0 });
    }
    const v4 = (): THREE.Vector4[] => Array.from({ length: MAX_EMITTERS }, () => new THREE.Vector4());
    const c = sim.cascades;
    this.simMat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: SIM_VS,
      fragmentShader: SIM_FS,
      uniforms: {
        tPos: { value: null },
        tVel: { value: null },
        tInfo: { value: null },
        disp0: { value: c[0].disp },
        disp1: { value: c[1].disp },
        deriv0: { value: c[0].deriv },
        deriv1: { value: c[1].deriv },
        tiles: { value: new THREE.Vector3(c[0].size, c[1].size, 0.5 / sim.n) },
        dt: { value: 0 },
        simTime: { value: 0 },
        frameIdx: { value: 0 },
        resetAll: { value: 1 },
        camPos: { value: new THREE.Vector3() },
        camFwd: { value: new THREE.Vector3(0, 0, -1) },
        windDirS: { value: new THREE.Vector2(1, 0) },
        windSpeedS: { value: 20 },
        boatM: { value: new THREE.Matrix4() },
        boatInv: { value: new THREE.Matrix4() },
        boatVel: { value: new THREE.Vector3() },
        deckDims: { value: new THREE.Vector4(1.2, 6.5, 2.0, 1.0) },
        emCount: { value: 0 },
        emPos: { value: v4() },
        emVel: { value: v4() },
        emRange: { value: v4() },
        ringCursor: { value: 0 },
        ringTotal: { value: 0 },
        spinAttempt: { value: 0.1 },
        spinRadius: { value: 150 },
        breakJ: { value: 0.62 },
        killRadius: { value: 330 },
        camHalfFov: { value: 0.3 },
        spinBoatFrac: { value: 0.35 },
      },
      depthTest: false,
      depthWrite: false,
    });
    const quadGeo = new THREE.BufferGeometry();
    quadGeo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    const quad = new THREE.Mesh(quadGeo, this.simMat);
    quad.frustumCulled = false;
    this.scene.add(quad);

    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
    geo.setIndex([0, 1, 2, 0, 2, 3]);
    geo.instanceCount = COUNT;
    this.renderMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: {
        ...(lighting as unknown as Record<string, THREE.IUniform>),
        tPos: { value: null },
        tVel: { value: null },
        tInfo: { value: null },
        resolution: { value: new THREE.Vector2(1920, 1080) },
        shutter: { value: this.shutter },
        camVel: { value: new THREE.Vector3() },
        mistOpacity: { value: 0.05 },
        spinOpacity: { value: 0.32 },
        dropOpacity: { value: 0.9 },
        boatInvR: { value: new THREE.Matrix4() },
        deckDimsR: { value: new THREE.Vector4(1.2, 7, 2.2, 3.5) },
        houseMin: { value: new THREE.Vector3(1e5, 1e5, 1e5) },
        houseMax: { value: new THREE.Vector3(1e5, 1e5, 1e5) },
        windR: { value: new THREE.Vector2(1, 0) },
        focusDist: { value: 78 },
        aperture: { value: 0.025 },
        navPos: { value: Array.from({ length: NAV_N }, () => new THREE.Vector4(0, -1e4, 0, 0)) },
        navCol: { value: Array.from({ length: NAV_N }, () => new THREE.Vector3()) },
        navDir: { value: Array.from({ length: NAV_N }, () => new THREE.Vector4(0, 0, 1, -2)) },
      },
      vertexShader: RENDER_VS,
      fragmentShader: LIGHTING_GLSL + RENDER_FS,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    this.mesh = new THREE.Mesh(geo, this.renderMat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 40;
    this.mesh.name = 'Spray';
    this.mesh.onBeforeRender = (r) => {
      const rt = r.getRenderTarget();
      const res = this.renderMat.uniforms.resolution.value as THREE.Vector2;
      if (rt) res.set(rt.width, rt.height);
      else res.copy(r.getDrawingBufferSize(this.tmpV2));
    };
    this.bindRender();
  }

  /**
   * Lamps that light spray near the boat (boat-local; the deck lantern is skipped, it is lit through
   * lighting.lantern*). Call once with boat.lamps; positions follow the boat every frame.
   */
  setNavLamps(lamps: SprayLamp[]): void {
    this.navLamps = lamps.filter((l) => !l.lantern).slice(0, NAV_N);
  }

  private updateNavLamps(M: THREE.Matrix4): void {
    const u = this.renderMat.uniforms;
    const P = u.navPos.value as THREE.Vector4[];
    const C = u.navCol.value as THREE.Vector3[];
    const D = u.navDir.value as THREE.Vector4[];
    this.nm.setFromMatrix4(M);
    for (let i = 0; i < NAV_N; i++) {
      const l = this.navLamps[i];
      if (!l) {
        C[i].set(0, 0, 0);
        continue;
      }
      const p = this.tmpV.copy(l.pos).applyMatrix4(M);
      P[i].set(p.x, p.y, p.z, 0);
      C[i].set(l.color.r, l.color.g, l.color.b).multiplyScalar(l.intensity);
      const d = this.tmpV.copy(l.dir).applyMatrix3(this.nm).normalize();
      D[i].set(d.x, d.y, d.z, l.cosHalf);
    }
  }

  /** Opacity of mist/spindrift sprites (base, before age thinning). */
  get mistOpacity(): number {
    return this.renderMat.uniforms.mistOpacity.value as number;
  }
  set mistOpacity(v: number) {
    this.renderMat.uniforms.mistOpacity.value = v;
  }

  /** Opacity of spindrift sprites torn off breaking crests (at the crest; thins as they spread). */
  get spindriftOpacity(): number {
    return this.renderMat.uniforms.spinOpacity.value as number;
  }
  set spindriftOpacity(v: number) {
    this.renderMat.uniforms.spinOpacity.value = v;
  }

  /**
   * Queue spray for this frame. 'slam' and 'green' are one-shot bursts (call once per event);
   * 'bow' and 'wake' are continuous (call every frame, strength ~0..1.5 scales the rate).
   * worldVel is the velocity of the hull/water at the source (m/s).
   */
  emit(kind: SprayKind, worldPos: THREE.Vector3, worldVel: THREE.Vector3, strength: number, axisYaw = 0, burst = 1): void {
    if (!(strength > 0)) return;
    if (kind === 'slam' && burst === 1) {
      // Spread over the next few frames (see SLAM_SPREAD).
      let slot = this.pending.find((p) => !p.live);
      if (!slot) slot = this.pending.reduce((a, b) => (b.t > a.t ? b : a));
      slot.live = true;
      slot.fresh = true;
      slot.kind = kind;
      slot.world.copy(worldPos);
      slot.vel.copy(worldVel);
      slot.strength = strength;
      slot.t = 0;
      return;
    }
    let e: (typeof this.emitters)[number];
    if (this.emitterCount < MAX_EMITTERS) {
      e = this.emitters[this.emitterCount++];
    } else {
      // Full: displace the weakest continuous emitter rather than dropping this one, so the
      // freeing ports and drips (emitted last, right after green water) aren't the ones lost.
      let wi = -1;
      let ws = Infinity;
      for (let i = 0; i < this.emitterCount; i++) {
        const o = this.emitters[i];
        if (BURST[o.kind] > 0) continue; // never displace a one-shot burst
        if (o.strength < ws) {
          ws = o.strength;
          wi = i;
        }
      }
      if (wi < 0 || (BURST[kind] === 0 && ws >= Math.min(strength, 3))) return;
      e = this.emitters[wi];
    }
    e.burst = burst;
    e.axis = axisYaw;
    e.kind = kind;
    e.type = KIND_TYPE[kind];
    e.pos.copy(worldPos);
    e.vel.copy(worldVel);
    e.strength = Math.min(strength, 3);
    e.count = 0;
  }

  private random(): number {
    // xorshift32, deterministic
    let x = this.rng;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rng = x >>> 0;
    return this.rng / 4294967296;
  }

  private bindRender(): void {
    const t = this.targets[this.cur];
    const u = this.renderMat.uniforms;
    u.tPos.value = t.textures[0];
    u.tVel.value = t.textures[1];
    u.tInfo.value = t.textures[2];
  }

  update(dt: number, camera: THREE.Camera, boat: SprayBoat): void {
    const u = this.simMat.uniforms;
    // Camera motion (for relative motion blur).
    camera.updateMatrixWorld();
    const cp = this.camPos.setFromMatrixPosition(camera.matrixWorld);
    if (this.hasPrevCam && dt > 1e-5) {
      const k = 1 - Math.exp(-dt / 0.05);
      this.camVel.lerp(this.prevCam.sub(cp).multiplyScalar(-1 / dt), k);
    }
    this.prevCam.copy(cp);
    this.hasPrevCam = true;
    this.renderMat.uniforms.camVel.value.copy(this.camVel);
    this.renderMat.uniforms.shutter.value = this.shutter;

    if (dt <= 0) {
      this.emitterCount = 0;
      return;
    }
    this.time += dt;
    this.frameIdx++;

    // ---- emitters -> ring slots ----
    this.boatInv.copy(boat.matrixWorld).invert();
    // Spread bursts: release this frame's share from the point on the hull where they started.
    for (const pb of this.pending) {
      if (!pb.live) continue;
      if (pb.fresh) {
        pb.local.copy(pb.world).applyMatrix4(this.boatInv);
        pb.fresh = false;
      }
      const t1 = pb.t + dt;
      const share = burstCdf(t1) - burstCdf(pb.t);
      pb.t = t1;
      if (t1 >= SLAM_SPREAD) pb.live = false;
      if (share <= 0) continue;
      pb.world.copy(pb.local).applyMatrix4(boat.matrixWorld);
      // Later parts of the sheet leave a little slower (the impact is spent).
      const late = Math.min(1, (t1 - dt * 0.5) / SLAM_SPREAD);
      this.emit(pb.kind, pb.world, pb.vel, pb.strength * (1 - 0.45 * late), 0, share / (1 - 0.45 * late));
    }
    let total = 0;
    for (let i = 0; i < this.emitterCount; i++) {
      const e = this.emitters[i];
      let n = (BURST[e.kind] * e.strength * e.burst + RATE[e.kind] * e.strength * dt) * this.density;
      const whole = Math.floor(n);
      n = whole + (this.random() < n - whole ? 1 : 0);
      e.count = n;
      total += n;
    }
    const scale = total > FRAME_BUDGET ? FRAME_BUDGET / total : 1;
    const emPos = u.emPos.value as THREE.Vector4[];
    const emVel = u.emVel.value as THREE.Vector4[];
    const emRange = u.emRange.value as THREE.Vector4[];
    let start = 0;
    let used = 0;
    for (let i = 0; i < this.emitterCount; i++) {
      const e = this.emitters[i];
      const n = Math.floor(e.count * scale);
      if (n <= 0) continue;
      const local = this.tmpV.copy(e.pos).applyMatrix4(this.boatInv);
      // Hull-water kinds need the exact side (their emitters sit on the topsides).
      const side = e.type >= 4 ? (local.x >= 0 ? 1 : -1) : THREE.MathUtils.clamp(local.x / Math.max(boat.deckHalfBeam * 0.5, 0.1), -1, 1);
      emPos[used].set(e.pos.x, e.pos.y, e.pos.z, e.type);
      emVel[used].set(e.vel.x, e.vel.y, e.vel.z, e.strength);
      emRange[used].set(start, n, side, e.axis);
      start += n;
      used++;
    }
    u.emCount.value = used;
    u.ringCursor.value = this.ringCursor;
    u.ringTotal.value = start;
    this.ringCursor = (this.ringCursor + start) % POOL;
    this.emitterCount = 0;

    // ---- other uniforms ----
    const c = this.sim.cascades;
    (u.tiles.value as THREE.Vector3).z = 0.5 / this.sim.n; // FFT resolution can change (quality)
    u.disp0.value = c[0].disp;
    u.disp1.value = c[1].disp;
    u.deriv0.value = c[0].deriv;
    u.deriv1.value = c[1].deriv;
    u.dt.value = Math.min(dt, 0.1); // same cap as BoatPhysics and Wake: spray never lags the boat
    u.simTime.value = this.time;
    u.frameIdx.value = this.frameIdx;
    u.resetAll.value = this.needsReset ? 1 : 0;
    this.needsReset = false;
    (u.camPos.value as THREE.Vector3).copy(cp);
    camera.getWorldDirection(u.camFwd.value as THREE.Vector3);
    const wd = lighting.windDir.value;
    (u.windDirS.value as THREE.Vector2).copy(wd);
    const ws = lighting.windSpeed.value;
    u.windSpeedS.value = ws;
    (u.boatM.value as THREE.Matrix4).copy(boat.matrixWorld);
    (u.boatInv.value as THREE.Matrix4).copy(this.boatInv);
    (u.boatVel.value as THREE.Vector3).copy(boat.velocity);
    (u.deckDims.value as THREE.Vector4).set(boat.deckY, boat.deckHalfLength, boat.deckHalfBeam, 1.0);
    const ru = this.renderMat.uniforms;
    (ru.boatInvR.value as THREE.Matrix4).copy(this.boatInv);
    (ru.windR.value as THREE.Vector2).copy(wd);
    ru.focusDist.value = Math.max(this.focusDistance, 0.5);
    this.updateNavLamps(boat.matrixWorld);
    // Hull box for sprite clipping: a little wider than the deck (bulwarks + flare), ~3.5 m deep.
    if (this.superstructure.isEmpty()) {
      (ru.houseMin.value as THREE.Vector3).setScalar(1e5);
      (ru.houseMax.value as THREE.Vector3).setScalar(1e5);
    } else {
      (ru.houseMin.value as THREE.Vector3).copy(this.superstructure.min);
      (ru.houseMax.value as THREE.Vector3).copy(this.superstructure.max);
    }
    (ru.deckDimsR.value as THREE.Vector4).set(boat.deckY, boat.deckHalfLength + 0.3, boat.deckHalfBeam + 0.3, 3.5);
    // Spindrift grows steeply with wind: almost none below ~14 m/s (Beaufort 7), dense at 24+.
    const windK = THREE.MathUtils.clamp((ws - 13) / 11, 0, 1.6);
    // Per-frame attempt probability, normalised to 60 fps.
    u.spinAttempt.value = THREE.MathUtils.clamp(0.1 * this.spindriftDensity * this.density * windK * windK * dt * 60, 0, 1);
    u.spinRadius.value = this.spindriftRadius;
    u.spinBoatFrac.value = this.spindriftBoatShare;
    if ((camera as THREE.PerspectiveCamera).isPerspectiveCamera) {
      const pc = camera as THREE.PerspectiveCamera;
      u.camHalfFov.value = Math.atan(Math.tan(THREE.MathUtils.degToRad(pc.fov) * 0.5) * pc.aspect);
    }
    u.breakJ.value = this.breakJ;

    // ---- simulate ----
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const prevAutoClear = r.autoClear;
    r.autoClear = false;
    const src = this.targets[this.cur];
    const dst = this.targets[1 - this.cur];
    u.tPos.value = src.textures[0];
    u.tVel.value = src.textures[1];
    u.tInfo.value = src.textures[2];
    r.setRenderTarget(dst);
    r.render(this.scene, this.cam);
    r.setRenderTarget(prevTarget);
    r.autoClear = prevAutoClear;
    this.cur = 1 - this.cur;
    this.bindRender();
  }

  /** Kill every particle (e.g. after a teleport). */
  reset(): void {
    this.needsReset = true;
  }

  /** Debug only (allocates, stalls the GPU): count live particles per kind. */
  debugCounts(): number[] {
    const t = this.targets[this.cur];
    const buf = new Float32Array(COUNT * 4);
    const info = new Float32Array(COUNT * 4);
    const r = this.renderer;
    const gl = r.getContext() as WebGL2RenderingContext;
    const prev = r.getRenderTarget();
    r.setRenderTarget(t);
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    gl.readPixels(0, 0, SIM_TEX, SIM_TEX, gl.RGBA, gl.FLOAT, buf);
    gl.readBuffer(gl.COLOR_ATTACHMENT2);
    gl.readPixels(0, 0, SIM_TEX, SIM_TEX, gl.RGBA, gl.FLOAT, info);
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    r.setRenderTarget(prev);
    // [drop, blob, mist, green, hull water, spindrift (any kind, self-spawned)]
    const out = [0, 0, 0, 0, 0, 0];
    for (let i = 0; i < COUNT; i++) {
      if (buf[i * 4 + 3] < 0) continue;
      out[Math.round(info[i * 4])]++;
      if (i < SPIN_ROWS * SIM_TEX) out[5]++;
    }
    return out;
  }

  dispose(): void {
    this.targets[0].dispose();
    this.targets[1].dispose();
    this.simMat.dispose();
    this.renderMat.dispose();
    this.mesh.geometry.dispose();
  }
}
