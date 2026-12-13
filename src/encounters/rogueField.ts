import * as THREE from 'three';

/**
 * Analytic wave packets shared by the GPU water surface and the CPU ocean twin: slot 0 is the rogue
 * wave group (RogueWave), slot 1 the rare monster wave (MonsterWave).
 *
 * Each packet is a long-crested, focusing wave group: a Gaussian envelope (along / across the crests)
 * travelling at the deep-water group speed cg = cp / 2, with crests running through it at the phase
 * speed (they grow at the back of the group, peak in its middle and die at its front). Second-order
 * Stokes crest/trough asymmetry plus a Gerstner (Lagrangian) horizontal displacement that sharpens
 * the crests, a forward lean (horizontal displacement in phase with the elevation: the crest is
 * carried ahead of its troughs, so the forward face is steeper than the back) and a gentle bend of
 * the crest line (s' = s + curv * l^2: the flanks trail the middle). The Jacobian of the horizontal
 * displacement feeds the existing breaking-foam term.
 *
 * Every per-frame value is written by RogueWave / MonsterWave (EncounterDirector) into the Vector4
 * uniforms below; the GLSL and the CPU evaluation read the same numbers, so boat physics, the camera
 * clearance and the drawn surface agree.
 */
export class WavePacket {
  /** dir.x, dir.z (unit, direction of travel), envelope centre along dir (m), centre across dir (m). */
  readonly a = new THREE.Vector4(1, 0, 0, 0);
  /** amplitude at the envelope centre (m, 0 = off), wavenumber k (rad/m), phase at the centre, Gerstner Q. */
  readonly b = new THREE.Vector4(0, 0.033, 0, 0.85);
  /** 1/sigma along, 1/sigma across (1/m), angular frequency omega (rad/s, -dphase/dt at a fixed point), group speed cg (m/s). */
  readonly c = new THREE.Vector4(1 / 200, 1 / 300, 0.57, 8.6);
  /** forward lean L (horizontal displacement L*A*cos), crest bend curv (1/m), whitewater strength (0..1, crest foam + spindrift), unused. */
  readonly d = new THREE.Vector4(0, 0, 0, 0);

  get live(): boolean {
    return this.b.x > 0.005;
  }

  /** Rough bound (m) of how far the packet displaces the surface (vertical crest height or horizontal shift). */
  get reach(): number {
    const A = this.b.x;
    if (A <= 0.005) return 0;
    return A * (1 + 0.5 * this.b.y * A + Math.abs(this.b.w) + Math.abs(this.d.x)) + 2;
  }

  /**
   * Adds the packet's displacement of the surface point at rest position (x, z) to out.
   * Returns false (out untouched) where the packet is negligible.
   */
  addDisplacement(x: number, z: number, out: { x: number; y: number; z: number }): boolean {
    const amp = this.b.x;
    if (amp <= 0.005) return false;
    const dx = this.a.x;
    const dz = this.a.y;
    const l = -x * dz + z * dx - this.a.w;
    const s = x * dx + z * dz - this.a.z + this.d.y * l * l;
    const es = s * this.c.x;
    const el = l * this.c.y;
    const e2 = es * es + el * el;
    if (e2 > 30) return false;
    const A = amp * Math.exp(-0.5 * e2);
    const k = this.b.y;
    const th = k * s + this.b.z;
    const cs = Math.cos(th);
    const sn = Math.sin(th);
    const hx = A * (this.d.x * cs - this.b.w * sn);
    out.x += hx * dx;
    out.z += hx * dz;
    out.y += A * cs + 0.5 * k * A * A * (2 * cs * cs - 1);
    return true;
  }

  /** Vertical velocity (m/s) of the packet's surface at rest position (x, z). */
  verticalVelocity(x: number, z: number): number {
    const amp = this.b.x;
    if (amp <= 0.005) return 0;
    const dx = this.a.x;
    const dz = this.a.y;
    const l = -x * dz + z * dx - this.a.w;
    const s = x * dx + z * dz - this.a.z + this.d.y * l * l;
    const es = s * this.c.x;
    const el = l * this.c.y;
    const e2 = es * es + el * el;
    if (e2 > 30) return 0;
    const A = amp * Math.exp(-0.5 * e2);
    const k = this.b.y;
    const w = this.c.z;
    const th = k * s + this.b.z;
    const cs = Math.cos(th);
    const sn = Math.sin(th);
    // d/dt at a fixed point: the phase falls at omega, the envelope moves at cg.
    const dA = A * s * this.c.x * this.c.x * this.c.w;
    return A * w * sn + 2 * k * A * A * w * sn * cs + dA * (cs + k * A * (2 * cs * cs - 1));
  }

  /**
   * Linear orbital velocity of the water at the surface (m/s, horizontal, along dir) and the
   * packet's elevation there, at rest position (x, z). out.u / out.w are world x / z components.
   */
  addFlow(x: number, z: number, out: { h: number; u: number; w: number }): void {
    const amp = this.b.x;
    if (amp <= 0.005) return;
    const dx = this.a.x;
    const dz = this.a.y;
    const l = -x * dz + z * dx - this.a.w;
    const s = x * dx + z * dz - this.a.z + this.d.y * l * l;
    const es = s * this.c.x;
    const el = l * this.c.y;
    const e2 = es * es + el * el;
    if (e2 > 30) return;
    const A = amp * Math.exp(-0.5 * e2);
    const k = this.b.y;
    const cs = Math.cos(k * s + this.b.z);
    const eta1 = A * cs;
    out.h += eta1 + 0.5 * k * A * A * (2 * cs * cs - 1);
    // Deep water: u = omega * eta (in phase with the elevation, along the direction of travel).
    const u = this.c.z * eta1;
    out.u += u * dx;
    out.w += u * dz;
  }

  /**
   * Local envelope amplitude (m) at rest position (x, z) (0 when off): how big the packet's waves
   * are here, whatever the phase.
   */
  envelopeAt(x: number, z: number): number {
    const amp = this.b.x;
    if (amp <= 0.005) return 0;
    const dx = this.a.x;
    const dz = this.a.y;
    const l = -x * dz + z * dx - this.a.w;
    const s = x * dx + z * dz - this.a.z + this.d.y * l * l;
    const es = s * this.c.x;
    const el = l * this.c.y;
    return amp * Math.exp(-0.5 * (es * es + el * el));
  }

  /** Carrier phase (radians, wrapped to [-PI, PI]; 0 = crest, + = forward face) at rest position (x, z). */
  phaseAt(x: number, z: number): number {
    const dx = this.a.x;
    const dz = this.a.y;
    const l = -x * dz + z * dx - this.a.w;
    const s = x * dx + z * dz - this.a.z + this.d.y * l * l;
    const th = this.b.y * s + this.b.z;
    return th - Math.PI * 2 * Math.floor(th / (Math.PI * 2) + 0.5);
  }

  /**
   * d(rest + displacement)/d(rest) along dir at rest position (x, z): the packet's own horizontal
   * Jacobian (1 where it is negligible), used to invert its horizontal displacement quickly.
   */
  jacobianAt(x: number, z: number): number {
    const amp = this.b.x;
    if (amp <= 0.005) return 1;
    const dx = this.a.x;
    const dz = this.a.y;
    const l = -x * dz + z * dx - this.a.w;
    const s = x * dx + z * dz - this.a.z + this.d.y * l * l;
    const es = s * this.c.x;
    const el = l * this.c.y;
    const e2 = es * es + el * el;
    if (e2 > 30) return 1;
    const kA = this.b.y * amp * Math.exp(-0.5 * e2);
    const th = this.b.y * s + this.b.z;
    return 1 - kA * (this.b.w * Math.cos(th) + this.d.x * Math.sin(th));
  }

  /** Switch the packet off. */
  clear(): void {
    this.b.x = 0;
  }
}

/**
 * The scene's analytic packets (like `lighting`, a shared uniform bundle). `a`/`b`/`c` alias the
 * rogue slot for RogueWave; `monster` is the monster-wave slot.
 */
export class RogueField {
  readonly rogue = new WavePacket();
  readonly monster = new WavePacket();
  readonly a = this.rogue.a;
  readonly b = this.rogue.b;
  readonly c = this.rogue.c;
  /** Spread into a ShaderMaterial's uniforms (live references). */
  readonly uniforms: Record<string, THREE.IUniform> = {
    rogueA: { value: this.rogue.a },
    rogueB: { value: this.rogue.b },
    rogueC: { value: this.rogue.c },
    rogueD: { value: this.rogue.d },
    monsterA: { value: this.monster.a },
    monsterB: { value: this.monster.b },
    monsterC: { value: this.monster.c },
    monsterD: { value: this.monster.d },
  };

  /** Either packet running. */
  get live(): boolean {
    return this.rogue.live || this.monster.live;
  }

  /** Bound (m) on the packets' vertical / horizontal displacement (frustum-culling slack). */
  get reach(): number {
    return Math.max(this.rogue.reach, this.monster.reach);
  }

  addDisplacement(x: number, z: number, out: { x: number; y: number; z: number }): boolean {
    const r = this.rogue.addDisplacement(x, z, out);
    const m = this.monster.addDisplacement(x, z, out);
    return r || m;
  }

  verticalVelocity(x: number, z: number): number {
    return this.rogue.verticalVelocity(x, z) + this.monster.verticalVelocity(x, z);
  }

  /** Packet elevation and horizontal orbital velocity at rest position (x, z) (out is overwritten). */
  flowAt(x: number, z: number, out: { h: number; u: number; w: number }): void {
    out.h = 0;
    out.u = 0;
    out.w = 0;
    this.rogue.addFlow(x, z, out);
    this.monster.addFlow(x, z, out);
  }

  /**
   * Scale (0.55..1) of the background long-wave field (cascade 0) at rest position (x, z): where
   * the monster's envelope is large the wind sea riding it is squeezed onto its steep faces and
   * breaks there, so it is flattened. (Keeps the combined slope at hull scale under ~35 deg.)
   * GLSL twin: seaScale().
   */
  seaScale(x: number, z: number): number {
    const m = this.monster;
    if (m.b.x <= 0.005) return 1;
    const e = m.envelopeAt(x, z);
    const t = Math.min(1, Math.max(0, (e - SEA_CALM_LO) / (SEA_CALM_HI - SEA_CALM_LO)));
    return 1 - SEA_CALM * t * t * (3 - 2 * t);
  }

  /** 0..1: how much the monster wave dominates the sea at (x, z) (camera assist, audio). */
  monsterNear(x: number, z: number): number {
    const e = this.monster.envelopeAt(x, z);
    return e <= 0 ? 0 : Math.min(1, e / 22);
  }
}

/** Background-sea flattening under the monster: amount, and the envelope range (m) it ramps over. */
const SEA_CALM = 0.45;
const SEA_CALM_LO = 6;
const SEA_CALM_HI = 20;

export const rogueField = new RogueField();

/**
 * GLSL twin of RogueField. rogueEval(p) returns the summed displacement of both packets for rest
 * position p (xz) and, through `slope` / `jac`, their surface slope (dh/dx, dh/dz) and the product
 * of their horizontal Jacobian factors. monsterCrest(p) gives the monster's breaking crest masks.
 */
export const ROGUE_GLSL = /* glsl */ `
uniform vec4 rogueA;
uniform vec4 rogueB;
uniform vec4 rogueC;
uniform vec4 rogueD;
uniform vec4 monsterA;
uniform vec4 monsterB;
uniform vec4 monsterC;
uniform vec4 monsterD;
vec3 packetEval(vec4 pA, vec4 pB, vec4 pC, vec4 pD, vec2 p, inout vec2 slope, inout float jac) {
  if (pB.x < 0.005) return vec3(0.0);
  vec2 dir = pA.xy;
  vec2 perp = vec2(-dir.y, dir.x);
  float l = dot(p, perp) - pA.w;
  float s = dot(p, dir) - pA.z + pD.y * l * l;
  float e2 = s * s * pC.x * pC.x + l * l * pC.y * pC.y;
  if (e2 > 30.0) return vec3(0.0);
  float A = pB.x * exp(-0.5 * e2);
  float k = pB.y;
  float kA = k * A;
  float th = k * s + pB.z;
  float cs = cos(th);
  float sn = sin(th);
  float c2 = 2.0 * cs * cs - 1.0;
  float hx = A * (pD.x * cs - pB.w * sn);
  float y = A * cs + 0.5 * kA * A * c2;
  float j = 1.0 - kA * (pB.w * cs + pD.x * sn);
  jac *= j;
  // Slope along / across the crests (with the envelope's own gradient), per unit displaced distance.
  float stokes = cs + kA * c2;
  float dyds = -kA * sn - 2.0 * kA * kA * sn * cs - A * s * pC.x * pC.x * stokes;
  float dydl = -A * l * pC.y * pC.y * stokes;
  float gs = dyds / max(j, 0.35);
  slope += dir * gs + perp * (dydl + gs * 2.0 * pD.y * l);
  return vec3(hx * dir.x, y, hx * dir.y);
}
vec3 rogueEval(vec2 p, out vec2 slope, out float jac) {
  slope = vec2(0.0);
  jac = 1.0;
  vec3 D = packetEval(rogueA, rogueB, rogueC, rogueD, p, slope, jac);
  D += packetEval(monsterA, monsterB, monsterC, monsterD, p, slope, jac);
  return D;
}
// Scale of the background long-wave field at rest position p (see RogueField.seaScale).
float seaScale(vec2 p) {
  if (monsterB.x < 0.005) return 1.0;
  vec2 dir = monsterA.xy;
  vec2 perp = vec2(-dir.y, dir.x);
  float l = dot(p, perp) - monsterA.w;
  float s = dot(p, dir) - monsterA.z + monsterD.y * l * l;
  float e2 = s * s * monsterC.x * monsterC.x + l * l * monsterC.y * monsterC.y;
  float e = monsterB.x * exp(-0.5 * min(e2, 60.0));
  return 1.0 - ${SEA_CALM.toFixed(3)} * smoothstep(${SEA_CALM_LO.toFixed(1)}, ${SEA_CALM_HI.toFixed(1)}, e);
}
// Crest frame of the last monsterCrest() call: x = distance ahead of the nearest crest (m, along the
// direction of travel), y = across the crests (m).
vec2 mcFrame = vec2(0.0);
// Monster wave's breaking crest at rest position p: x = local envelope amplitude (m), y = spilling
// whitewater along the crest and down the top of the forward face, z = the foam it leaves on the
// back as the crest runs on.
vec3 monsterCrest(vec2 p) {
  if (monsterB.x < 0.005) return vec3(0.0);
  vec2 dir = monsterA.xy;
  vec2 perp = vec2(-dir.y, dir.x);
  float l = dot(p, perp) - monsterA.w;
  float s = dot(p, dir) - monsterA.z + monsterD.y * l * l;
  float e2 = s * s * monsterC.x * monsterC.x + l * l * monsterC.y * monsterC.y;
  if (e2 > 30.0) return vec3(0.0);
  float A = monsterB.x * exp(-0.5 * e2);
  float kA = monsterB.y * A;
  float th = monsterB.y * s + monsterB.z;
  th -= 6.2831853 * floor(th / 6.2831853 + 0.5);
  mcFrame = vec2(th / monsterB.y, l);
  // Spilling starts once the crest is steep (ak ~0.2) and is fully developed by ak ~0.27.
  float brk = monsterD.z * smoothstep(0.17, 0.26, kA);
  float lip = smoothstep(-0.14, 0.02, th) * (1.0 - smoothstep(0.12, 0.8, th));
  float trail = smoothstep(-1.7, -0.25, th) * (1.0 - smoothstep(-0.25, -0.02, th));
  return vec3(A, brk * lip, brk * trail * 0.75);
}
`;
