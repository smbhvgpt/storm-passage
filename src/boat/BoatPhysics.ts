import * as THREE from 'three';
import { G, SEA, WIND_DIR, WIND_SPEED } from '../config';
import type { CpuOcean } from '../ocean/CpuOcean';
import type { BoatModel } from './BoatModel';

export interface BoatInput {
  throttle: number;
  rudder: number;
}
export interface SlamEvent {
  strength: number;
  world: THREE.Vector3;
  local: THREE.Vector3;
  relVel: number;
}
export interface GreenWaterEvent {
  amount: number;
  world: THREE.Vector3;
  local: THREE.Vector3;
}

/** What BoatPhysics.save() keeps. */
export interface BoatState {
  cg: THREE.Vector3;
  quaternion: THREE.Quaternion;
  velocity: THREE.Vector3;
  angularVelocity: THREE.Vector3;
  time: number;
  /** Per-probe state: depth, slam cooldown, time and height out of the water; per-side cooldown. */
  probes: Float64Array[];
}

const RHO = 1025;
const RHO_AIR = 1.225;
const SUB_DT = 1 / 120;
const Y_AXIS = new THREE.Vector3(0, 1, 0);

// Added-mass coefficients (fraction of displacement) per body axis, scaled by immersion.
const CA_SURGE = 0.08;
const CA_SWAY = 0.6;
const CA_HEAVE = 0.7;
const CA_ROLL = 0.25;
const CA_PITCH = 0.8;
const CA_YAW = 0.6;

// Comfort: was 0.22 (zeta ~0.07, kept rocking for many cycles); ~0.7 (zeta ~0.2) settles the roll
// in a couple of swings so the deck (and the view of it) reads steady.
const ROLL_DAMP_LIN = 0.7;
const ROLL_DAMP_QUAD = 1.0; // bilge-keel / eddy damping, grows with roll rate
const HEAVE_ZETA = 0.22; // vertical damping ratio of the probe columns
const ENTRY_DAMP = 2.2;
const EXIT_DAMP = 1.3; // water clinging to the hull as it lifts out // extra damping for hull entering the water (slamming pressure)
const FK = 1.0; // Froude-Krylov horizontal wave force (pressure gradient on each column)
const ORBITAL = 0.85; // horizontal orbital water velocity factor

// Helm tuning: a little more engine and a lot more rudder than a strictly realistic 45 t trawler,
// so the boat answers the helm within about a second (top speed ~11 kn, ~15-20 deg/s yaw at
// cruise). Buoyancy and seakeeping below are unchanged.
const THRUST = 170000; // N at full ahead (bollard): game-tuned for exploring, ~26 kn flat out, ~18 kn at half
const THRUST_FADE = 7.5; // m/s over which thrust falls by a quarter (prop advance)
const REVERSE = 0.5;
const PROP_WASH = 60; // m^2/s^2 added to the rudder's flow^2 at full ahead (steers at low speed)
const PROP_WASH_IDLE = 8; // the prop's own swirl at idle still gives a little steerage
const RUDDER_K = 0.5 * RHO * 1.3 * 1.1; // 0.5 rho A_r C_L(35 deg): a generous 1.3 m^2 high-lift rudder
const RUDDER_DRAG = 0.15; // rudder + hull drag in a turn, fraction of the side force
// The probe/drag-station hull has no hydrodynamic (Munk) turning moment or skeg lift, so on its
// own it answers the wheel far too sluggishly. The helm model adds that moment as a bounded yaw
// couple that drives the yaw rate toward what the rudder asks for, scaled by the flow over the
// rudder (speed through the water plus prop wash) and its immersion. Waves can still overpower it.
const YAW_RATE_MAX = 0.5; // rad/s (~29 deg/s) at full rudder, cruise speed (was 0.45)
const YAW_RATE_K = 2.6; // 1/s: yaw-rate response (time constant ~0.4 s)
// Arcade-friendly handling: was 1.0, which waves could overpower, so the bow wandered with every
// sea and the helm felt sluggish.
const YAW_ACC_MAX = 2.0; // rad/s^2: cap on the helm couple (per unit of yaw inertia)
// Was 0.7: with the wheel amidships the hull now holds its course against wave yaw (less wander,
// so the follow camera has less to swing with).
const YAW_STAB = 1.5; // 1/s: course-keeping of the skeg with the wheel amidships, at speed
const SPEED_FULL = 4.5; // m/s for full rudder authority

// Hull resistance (whole hull, distributed over the drag stations)
const SURGE_LIN = 1400;
const SURGE_QUAD = 600;
const SWAY_LIN = 22000;
const SWAY_QUAD = 11000;

// Windage
const A_SIDE = 34;
const A_FRONT = 14;
const CD_SIDE = 0.95;
const CD_FRONT = 0.75;

/** Lateral-resistance stations along the keel line: [z, y, weight]. Aft-heavy (skeg + rudder). */
const DRAG_ST: [number, number, number][] = [
  [-6.5, -0.7, 0.24],
  [-4.2, -0.7, 0.2],
  [-1.6, -0.7, 0.17],
  [1.0, -0.7, 0.15],
  [3.4, -0.6, 0.13],
  [5.4, -0.3, 0.11],
];

const SLAM_V = 4.2; // m/s normal impact speed before a slam registers
const SLAM_MIN_OUT = 0.25; // s the probe must have been clear of the water
const SLAM_MIN_RISE = 0.2; // m it must have risen above the surface
const SLAM_COOLDOWN = 1.0;

/**
 * 6-DOF rigid body floated by probe columns sampled from the CPU ocean.
 * Call step(dt) after `cpu.update(t)` for the frame time t.
 */
export class BoatPhysics {
  /** Boat origin (waterline, midships) in world space. */
  readonly position = new THREE.Vector3();
  readonly quaternion = new THREE.Quaternion();
  /** Velocity of the centre of gravity (m/s, world). */
  readonly velocity = new THREE.Vector3();
  /** Angular velocity (rad/s, world). */
  readonly angularVelocity = new THREE.Vector3();
  readonly slams: SlamEvent[] = [];
  readonly greenWater: GreenWaterEvent[] = [];
  /** Forward speed through the water (m/s). */
  speed = 0;
  /** 0 = propeller in the air (racing), 1 = fully immersed. */
  propImmersion = 1;
  /** Displaced volume / design displacement. */
  immersion = 1;
  /** Simulated time (s). */
  time = 0;
  /** Multiplier on the config wind speed (0 = no wind). */
  windScale = 1;

  readonly mass: number;
  private readonly inertia = new THREE.Vector3(); // body diag: x = pitch, y = yaw, z = roll
  private readonly cgLocal: THREE.Vector3;
  private readonly cg = new THREE.Vector3(); // world CG
  private readonly n: number;
  private readonly rLocal: THREE.Vector3[]; // probe - cg (body)
  private readonly rLocalC: THREE.Vector3[]; // same, moved to the centreline (heave/pitch damping)
  private readonly areas: Float64Array;
  private readonly maxDepth: Float64Array;
  private readonly isBow: Uint8Array;
  private readonly candImpact = new Float64Array(2);
  private readonly candIdx = new Int32Array(2);
  private readonly candWater = new Float64Array(2);
  private readonly sideCooldown = new Float64Array(2);
  private readonly rake: Float64Array;
  private readonly outTime: Float64Array; // time each probe has been out of the water
  private readonly outHeight: Float64Array; // max height reached above the water while out
  private readonly sprayIndex: Int16Array;
  private readonly cArea: number;
  private readonly v0: number;
  // water samples (per step)
  private readonly wH: Float64Array;
  private readonly wV: Float64Array;
  private readonly wGx: Float64Array;
  private readonly wGz: Float64Array;
  private readonly wX: Float64Array;
  private readonly wZ: Float64Array;
  private readonly depth: Float64Array;
  private readonly cooldown: Float64Array;
  private propH = 0;
  private propV = 0;
  private waterVelX = 0;
  private waterVelZ = 0;
  private readonly pf = { h: 0, u: 0, w: 0 };
  private readonly propLocal = new THREE.Vector3(0, -1.03, -6.42);
  private readonly rudderLocal = new THREE.Vector3(0, -1.0, -6.95);
  private readonly windLocal = new THREE.Vector3(0, 2.7, 0.6);
  private readonly dragLocal: THREE.Vector3[];
  private readonly orbitalW: number;
  /** Estimated direction of travel of the dominant sea (unit, XZ). */
  waveDirX: number;
  waveDirZ: number;
  private readonly slamPool: SlamEvent[] = [];
  private readonly greenPool: GreenWaterEvent[] = [];
  private readonly hv = { h: 0, v: 0 };

  // scratch
  private readonly F = new THREE.Vector3();
  private readonly T = new THREE.Vector3();
  private readonly r = new THREE.Vector3();
  private readonly r2 = new THREE.Vector3();
  private readonly vp = new THREE.Vector3();
  private readonly f = new THREE.Vector3();
  private readonly tq = new THREE.Vector3();
  private readonly ex = new THREE.Vector3();
  private readonly ey = new THREE.Vector3();
  private readonly ez = new THREE.Vector3();
  private readonly qi = new THREE.Quaternion();
  private readonly wb = new THREE.Vector3();
  private readonly tb = new THREE.Vector3();
  private readonly tmp = new THREE.Vector3();

  constructor(
    private readonly model: BoatModel,
    private readonly ocean: CpuOcean,
    start?: THREE.Vector3,
  ) {
    const m = model;
    this.n = m.probes.length;
    this.cgLocal = m.cg.clone();
    this.mass = m.dims.mass;
    this.rLocal = m.probes.map((p) => p.clone().sub(this.cgLocal));
    this.rLocalC = this.rLocal.map((p) => new THREE.Vector3(0, p.y, p.z));
    this.areas = Float64Array.from(m.probeAreas);
    this.maxDepth = Float64Array.from(m.probeMaxDepth);
    this.isBow = Uint8Array.from(m.probes.map((p) => (p.z > 2.5 ? 1 : 0)));
    this.rake = Float64Array.from(m.probeRake);
    this.outTime = new Float64Array(this.n);
    this.outHeight = new Float64Array(this.n);
    this.sprayIndex = Int16Array.from(
      m.probes.map((p) => {
        let best = -1;
        let bd = 1e9;
        m.bowSprayPoints.forEach((s, k) => {
          if (Math.sign(s.x) !== Math.sign(p.x) && Math.abs(s.x) > 0.01) return;
          const d = Math.abs(s.z - p.z);
          if (d < bd) {
            bd = d;
            best = k;
          }
        });
        return best;
      }),
    );
    this.dragLocal = DRAG_ST.map(([z, y]) => new THREE.Vector3(0, y, z).sub(this.cgLocal));
    this.propLocal.sub(this.cgLocal);
    this.rudderLocal.sub(this.cgLocal);
    this.windLocal.sub(this.cgLocal);

    // displacement & stiffness
    this.v0 = this.mass / RHO;
    const awp = m.waterplaneArea;
    const k = RHO * G * awp;
    this.cArea = (2 * HEAVE_ZETA * Math.sqrt(k * this.mass * (1 + CA_HEAVE))) / awp;

    // box-approximation inertia (L x B x H), mass concentrated a little toward the middle
    const L = m.dims.length;
    const B = m.dims.beam;
    const H = 3.2;
    this.inertia.set(
      ((this.mass * (L * L + H * H)) / 12) * 0.85, // pitch (about X)
      ((this.mass * (L * L + B * B)) / 12) * 0.85, // yaw (about Y)
      (this.mass * (B * B + H * H)) / 12, // roll (about Z)
    );

    const n = this.n;
    this.wH = new Float64Array(n);
    this.wV = new Float64Array(n);
    this.wGx = new Float64Array(n);
    this.wGz = new Float64Array(n);
    this.wX = new Float64Array(n);
    this.wZ = new Float64Array(n);
    this.depth = new Float64Array(n);
    this.cooldown = new Float64Array(n);

    const sea = SEA[0];
    this.orbitalW = (2 * Math.PI) / sea.tp;
    this.waveDirX = Math.cos(sea.angle);
    this.waveDirZ = Math.sin(sea.angle);

    for (let i = 0; i < 8; i++) {
      this.slamPool.push({ strength: 0, world: new THREE.Vector3(), local: new THREE.Vector3(), relVel: 0 });
    }
    for (let i = 0; i < m.deckEdgePoints.length; i++) {
      this.greenPool.push({ amount: 0, world: new THREE.Vector3(), local: new THREE.Vector3() });
    }

    this.reset(start ?? new THREE.Vector3(), 0);
  }

  /** Place the boat upright at `pos` (boat origin) with heading `yaw` (radians about +Y; 0 = bow toward +Z). */
  reset(pos: THREE.Vector3, yaw: number): void {
    const px = pos.x, py = pos.y, pz = pos.z;
    this.quaternion.setFromAxisAngle(Y_AXIS, yaw);
    this.cg.copy(this.cgLocal).applyQuaternion(this.quaternion);
    this.cg.x += px;
    this.cg.y += py;
    this.cg.z += pz;
    this.velocity.set(0, 0, 0);
    this.angularVelocity.set(0, 0, 0);
    this.depth.fill(0);
    this.cooldown.fill(0);
    this.outTime.fill(0);
    this.outHeight.fill(0);
    this.updatePose();
  }

  /** Copy of the hull's motion, for restore(). */
  save(): BoatState {
    return {
      cg: this.cg.clone(),
      quaternion: this.quaternion.clone(),
      velocity: this.velocity.clone(),
      angularVelocity: this.angularVelocity.clone(),
      time: this.time,
      probes: [this.depth, this.cooldown, this.outTime, this.outHeight, this.sideCooldown].map((a) => a.slice()),
    };
  }

  /** Puts the boat back exactly as it was at save(). */
  restore(s: BoatState): void {
    this.cg.copy(s.cg);
    this.quaternion.copy(s.quaternion);
    this.velocity.copy(s.velocity);
    this.angularVelocity.copy(s.angularVelocity);
    this.time = s.time;
    [this.depth, this.cooldown, this.outTime, this.outHeight, this.sideCooldown].forEach((a, i) => a.set(s.probes[i]));
    this.slams.length = 0;
    this.greenWater.length = 0;
    this.updatePose();
  }

  probeSubmersion(i: number): number {
    return this.depth[i];
  }

  step(dt: number, input: BoatInput): void {
    this.slams.length = 0;
    this.greenWater.length = 0;
    if (!(dt > 0)) return;
    dt = Math.min(dt, 0.1);
    this.sampleWater(dt);
    // A little slack: a 16.68 ms frame is two substeps, not three, so frames cost the same.
    const n = Math.max(1, Math.ceil(dt / SUB_DT - 0.15));
    const h = dt / n;
    for (let k = 0; k < n; k++) this.substep(h, (k + 1) * h - dt, input);
    this.time += dt;
    this.guard();
    this.updatePose();
    this.detectGreenWater();
  }

  private updatePose(): void {
    this.tmp.copy(this.cgLocal).applyQuaternion(this.quaternion);
    this.position.subVectors(this.cg, this.tmp);
    this.ez.set(0, 0, 1).applyQuaternion(this.quaternion);
    this.speed = this.velocity.dot(this.ez);
  }

  private sampleWater(dt: number): void {
    const q = this.quaternion;
    const E = 1.0;
    let hs = 0;
    let sx = 0;
    let sz = 0;
    for (let i = 0; i < this.n; i++) {
      this.r.copy(this.rLocal[i]).applyQuaternion(q).add(this.cg);
      const x = this.r.x;
      const z = this.r.z;
      this.ocean.heightVelAt(x, z, this.hv);
      const h0 = this.hv.h;
      this.wH[i] = h0;
      this.wV[i] = this.hv.v;
      this.wGx[i] = (this.ocean.heightAt(x + E, z) - h0) / E;
      this.wGz[i] = (this.ocean.heightAt(x, z + E) - h0) / E;
      this.wX[i] = x;
      this.wZ[i] = z;
      hs += h0;
      sx -= this.hv.v * this.wGx[i];
      sz -= this.hv.v * this.wGz[i];
    }
    this.r.copy(this.propLocal).applyQuaternion(q).add(this.cg);
    this.ocean.heightVelAt(this.r.x, this.r.z, this.hv);
    this.propH = this.hv.h;
    this.propV = this.hv.v;
    // Estimate the direction the sea travels from the field itself: for linear waves
    // dh/dt = -c (grad h . k^), so E[-v grad h] points along k^. Slow EMA, seeded from config.
    if (sx * sx + sz * sz > 0) {
      const a = Math.min(1, dt / Math.min(25, 2 + this.time));
      const len = Math.hypot(sx, sz);
      this.waveDirX += (sx / len - this.waveDirX) * a;
      this.waveDirZ += (sz / len - this.waveDirZ) * a;
      const l2 = Math.hypot(this.waveDirX, this.waveDirZ) || 1;
      this.waveDirX /= l2;
      this.waveDirZ /= l2;
    }
    // Horizontal orbital velocity of the dominant sea: in phase with elevation (deep-water linear wave).
    // The analytic rogue / monster packets are much longer, slower waves: they carry their own
    // orbital velocity (omega_packet * eta along their direction), not the peak sea's.
    this.ocean.packetFlowAt(this.cg.x, this.cg.z, this.pf);
    const u = (hs / this.n - this.pf.h) * this.orbitalW * ORBITAL;
    this.waterVelX = u * this.waveDirX + this.pf.u * ORBITAL;
    this.waterVelZ = u * this.waveDirZ + this.pf.w * ORBITAL;
  }

  /** Adds force f (world) applied at world offset r from the CG. */
  private apply(r: THREE.Vector3, f: THREE.Vector3): void {
    this.F.add(f);
    this.tq.crossVectors(r, f);
    this.T.add(this.tq);
  }

  private pointVel(r: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    return out.crossVectors(this.angularVelocity, r).add(this.velocity);
  }

  private substep(h: number, tau: number, input: BoatInput): void {
    const q = this.quaternion;
    const M = this.mass;
    this.F.set(0, -M * G, 0);
    this.T.set(0, 0, 0);
    this.ex.set(1, 0, 0).applyQuaternion(q);
    this.ey.set(0, 1, 0).applyQuaternion(q);
    this.ez.set(0, 0, 1).applyQuaternion(q);

    // ---- buoyancy columns, wave pressure gradient, vertical damping, slams
    let vol = 0;
    this.candImpact[0] = this.candImpact[1] = 0;
    if (this.sideCooldown[0] > 0) this.sideCooldown[0] -= h;
    if (this.sideCooldown[1] > 0) this.sideCooldown[1] -= h;
    for (let i = 0; i < this.n; i++) {
      const r = this.r.copy(this.rLocal[i]).applyQuaternion(q);
      const px = this.cg.x + r.x;
      const py = this.cg.y + r.y;
      const pz = this.cg.z + r.z;
      const water = this.wH[i] + this.wV[i] * tau + this.wGx[i] * (px - this.wX[i]) + this.wGz[i] * (pz - this.wZ[i]);
      const d = water - py;
      const prev = this.depth[i];
      this.depth[i] = d;
      this.pointVel(r, this.vp);
      // Surface rate seen by the moving probe: local rise rate plus advection over the slope.
      const vrel = this.vp.y - (this.wV[i] + this.vp.x * this.wGx[i] + this.vp.z * this.wGz[i]);
      if (this.cooldown[i] > 0) this.cooldown[i] -= h;
      if (d <= 0) {
        this.outTime[i] += h;
        if (-d > this.outHeight[i]) this.outHeight[i] = -d;
      } else if (prev <= 0) {
        // Re-entry. Impact speed normal to the raked forefoot/flare: vertical closing speed plus
        // forward speed through the water times the bottom's rise angle.
        if (this.isBow[i] && this.outTime[i] > SLAM_MIN_OUT && this.outHeight[i] > SLAM_MIN_RISE && this.cooldown[i] <= 0) {
          const uf = (this.vp.x - this.waterVelX) * this.ez.x + (this.vp.z - this.waterVelZ) * this.ez.z;
          const impact = -vrel + this.rake[i] * Math.max(0, uf) * 0.5;
          const side = this.rLocal[i].x >= 0 ? 0 : 1;
          if (impact > SLAM_V && impact > this.candImpact[side]) {
            this.candImpact[side] = impact;
            this.candIdx[side] = i;
            this.candWater[side] = water;
          }
        }
        this.outTime[i] = 0;
        this.outHeight[i] = 0;
      }
      if (d <= 0) continue;
      // Columns run along the body's up axis (from the probe up to the local deck), so a heeled
      // hull's immersed topsides carry buoyancy outboard: proper form stability at large angles.
      const dc = Math.min(d / Math.max(this.ey.y, 0.25), this.maxDepth[i]);
      const A = this.areas[i];
      const v = A * dc;
      // Radiation damping acts on heave and pitch; a rolling hull barely radiates (round bilge),
      // so damp the column with the vertical velocity of its centreline point.
      this.pointVel(this.r2.copy(this.rLocalC[i]).applyQuaternion(q), this.vp);
      const vrelC = this.vp.y - (this.wV[i] + this.vp.x * this.wGx[i] + this.vp.z * this.wGz[i]);
      vol += v;
      const fb = RHO * G * v;
      const fs = Math.min(1, d / 0.35);
      const c = this.cArea * A * fs * (vrelC < 0 ? ENTRY_DAMP : EXIT_DAMP);
      this.f.set(-fb * this.wGx[i] * FK, fb - c * vrelC, -fb * this.wGz[i] * FK);
      r.addScaledVector(this.ey, dc * 0.5); // act at the centre of the submerged column
      this.apply(r, this.f);
    }
    // one slam per side per impact (several probes usually re-enter together)
    for (let side = 0; side < 2; side++) {
      if (this.candImpact[side] > 0 && this.sideCooldown[side] <= 0) {
        this.sideCooldown[side] = SLAM_COOLDOWN;
        this.cooldown[this.candIdx[side]] = SLAM_COOLDOWN;
        this.emitSlam(this.candIdx[side], -this.candImpact[side], this.candWater[side]);
      }
    }
    const imm = Math.min(1.3, vol / this.v0);
    this.immersion = vol / this.v0;
    const wetF = Math.min(1, imm);

    // ---- hull resistance (relative to the orbital water motion)
    for (let k = 0; k < DRAG_ST.length; k++) {
      const w = DRAG_ST[k][2];
      const r = this.r.copy(this.dragLocal[k]).applyQuaternion(q);
      this.pointVel(r, this.vp);
      this.vp.x -= this.waterVelX;
      this.vp.z -= this.waterVelZ;
      const lat = this.vp.dot(this.ex);
      const lon = this.vp.dot(this.ez);
      const fl = -(SWAY_LIN * lat + SWAY_QUAD * lat * Math.abs(lat)) * w * wetF;
      // going astern the blunt transom leads: much higher resistance
      const fo = -(SURGE_LIN * lon + SURGE_QUAD * lon * Math.abs(lon)) * w * (0.6 + 0.4 * imm) * (lon < 0 ? 1.8 : 1);
      this.f.copy(this.ex).multiplyScalar(fl).addScaledVector(this.ez, fo);
      this.apply(r, this.f);
    }

    // ---- propeller & rudder
    {
      const r = this.r.copy(this.propLocal).applyQuaternion(q);
      const water = this.propH + this.propV * tau;
      const depthProp = water - (this.cg.y + r.y);
      const t = Math.min(1, Math.max(0, (depthProp + 0.1) / 0.6));
      this.propImmersion = t * t * (3 - 2 * t);
      this.pointVel(r, this.vp);
      const u = this.vp.dot(this.ez);
      const thr = Math.max(-1, Math.min(1, input.throttle));
      const thrust = THRUST * thr * (thr < 0 ? REVERSE : 1) * (1 - 0.25 * Math.min(1, Math.max(0, u / THRUST_FADE))) * this.propImmersion;
      this.f.copy(this.ez).multiplyScalar(thrust);
      this.apply(r, this.f);

      const rr = this.r.copy(this.rudderLocal).applyQuaternion(q);
      this.pointVel(rr, this.vp);
      const ur = this.vp.dot(this.ez);
      const flow2 = ur * Math.abs(ur) + (PROP_WASH * Math.max(0, thr) + PROP_WASH_IDLE) * this.propImmersion;
      const rud = Math.max(-1, Math.min(1, input.rudder));
      const lift = -RUDDER_K * rud * flow2 * this.propImmersion;
      this.f.copy(this.ex).multiplyScalar(lift).addScaledVector(this.ez, -RUDDER_DRAG * Math.abs(lift));
      this.apply(rr, this.f);

      // Helm couple (see YAW_RATE_MAX). Astern the rudder works backwards and weakly.
      // Floor raised 0.3 -> 0.6: steering no longer collapses whenever the stern lifts in a sea.
      const wet = 0.6 + 0.4 * this.propImmersion;
      const auth = Math.min(1, Math.max(0, Math.abs(ur) / SPEED_FULL) + 0.4 * Math.max(0, thr)) * wet;
      const dir = ur < -0.3 ? -0.5 : 1;
      const yawRate = this.angularVelocity.dot(this.ey);
      const Iy = this.inertia.y * (1 + CA_YAW * wetF);
      const hold = Math.min(1, Math.abs(rud) * 4);
      const want = rud * YAW_RATE_MAX * auth * dir;
      let acc = (want - yawRate) * YAW_RATE_K * hold - yawRate * YAW_STAB * (1 - hold) * Math.min(1, Math.abs(ur) / SPEED_FULL);
      acc = Math.max(-YAW_ACC_MAX, Math.min(YAW_ACC_MAX, acc)) * wetF;
      this.T.addScaledVector(this.ey, acc * Iy);
    }

    // ---- wind on the topsides and superstructure (steady + gusts)
    {
      const t = this.time + tau;
      const gust = 1 + 0.16 * Math.sin(0.23 * t) + 0.1 * Math.sin(0.61 * t + 1.7) + 0.07 * Math.sin(1.37 * t + 0.4) + 0.04 * Math.sin(3.1 * t + 2.2);
      const ws = WIND_SPEED * this.windScale * gust;
      const rwx = WIND_DIR.x * ws - this.velocity.x;
      const rwz = WIND_DIR.z * ws - this.velocity.z;
      const lat = rwx * this.ex.x + rwz * this.ex.z;
      const lon = rwx * this.ez.x + rwz * this.ez.z;
      const k = 0.5 * RHO_AIR;
      this.f.copy(this.ex).multiplyScalar(k * CD_SIDE * A_SIDE * lat * Math.abs(lat));
      this.f.addScaledVector(this.ez, k * CD_FRONT * A_FRONT * lon * Math.abs(lon));
      this.f.y = 0;
      const r = this.r.copy(this.windLocal).applyQuaternion(q);
      this.apply(r, this.f);
    }

    // ---- reserve stability at large heel. The probe columns stop at the deck edge, so past ~40 deg
    // the hull alone loses its righting arm; the watertight wheelhouse, the bulwarks and the deep
    // ballast keep a real trawler's range of stability past 90 deg. A righting couple growing from
    // ~35 deg (strongest when on her beam ends and beyond: self-righting) and extra roll damping
    // stand in for them, so a boat thrown on her side by a breaking crest (or launched off the
    // monster wave) comes back up instead of capsizing for good. Only while there is water under her.
    {
      // Roll angle (about the bow axis): which way and how far the deck is tipped from upright.
      const rollS = -this.ey.z * this.ez.x + this.ey.x * this.ez.z;
      const phi = Math.atan2(rollS, this.ey.y);
      const a = Math.abs(phi);
      if (a > 0.5 && wetF > 0) {
        const t = Math.min(1, (a - 0.5) / 0.8);
        const wet = Math.min(1, 0.5 + wetF);
        const gz = (0.6 + 0.9 * Math.min(1, Math.max(0, (a - 1.2) / 1.0))) * t * t * (3 - 2 * t);
        this.T.addScaledVector(this.ez, Math.sign(phi) * M * G * gz * wet);
        const wr = this.angularVelocity.dot(this.ez);
        this.T.addScaledVector(this.ez, -wr * this.inertia.z * 3.0 * t * wet);
      }
    }

    // ---- integrate linear motion (added mass per body axis)
    {
      const fx = this.F.dot(this.ex);
      const fy = this.F.dot(this.ey);
      const fz = this.F.dot(this.ez);
      const ax = fx / (M * (1 + CA_SWAY * wetF));
      const ay = fy / (M * (1 + CA_HEAVE * wetF));
      const az = fz / (M * (1 + CA_SURGE * wetF));
      this.velocity.addScaledVector(this.ex, ax * h).addScaledVector(this.ey, ay * h).addScaledVector(this.ez, az * h);
      this.cg.addScaledVector(this.velocity, h);
    }

    // ---- integrate rotation in the body frame (Euler's equations)
    {
      this.qi.copy(q).invert();
      const wb = this.wb.copy(this.angularVelocity).applyQuaternion(this.qi);
      const tb = this.tb.copy(this.T).applyQuaternion(this.qi);
      const Ix = this.inertia.x * (1 + CA_PITCH * wetF);
      const Iy = this.inertia.y * (1 + CA_YAW * wetF);
      const Iz = this.inertia.z * (1 + CA_ROLL * wetF);
      // small linear radiation damping (roll lightly damped, as real hulls are)
      tb.x -= 0.3 * Ix * wb.x * wetF;
      tb.y -= 0.3 * Iy * wb.y * wetF; // was 0.05: damps wave-driven yaw wander (steadier heading)
      tb.z -= (ROLL_DAMP_LIN + ROLL_DAMP_QUAD * Math.abs(wb.z)) * Iz * wb.z * wetF;
      // gyroscopic term: w x (I w)
      const lx = Ix * wb.x;
      const ly = Iy * wb.y;
      const lz = Iz * wb.z;
      const gx = wb.y * lz - wb.z * ly;
      const gy = wb.z * lx - wb.x * lz;
      const gz = wb.x * ly - wb.y * lx;
      wb.x += ((tb.x - gx) / Ix) * h;
      wb.y += ((tb.y - gy) / Iy) * h;
      wb.z += ((tb.z - gz) / Iz) * h;
      this.angularVelocity.copy(wb).applyQuaternion(q);
      const w = this.angularVelocity;
      const len = w.length();
      if (len > 4) w.multiplyScalar(4 / len);
      // q += 0.5 * (0, w) * q * h
      const hx = 0.5 * h * w.x, hy = 0.5 * h * w.y, hz = 0.5 * h * w.z;
      const qx = q.x, qy = q.y, qz = q.z, qw = q.w;
      q.set(
        qx + hx * qw + hy * qz - hz * qy,
        qy + hy * qw + hz * qx - hx * qz,
        qz + hz * qw + hx * qy - hy * qx,
        qw - hx * qx - hy * qy - hz * qz,
      ).normalize();
    }
  }

  private emitSlam(i: number, vrel: number, water: number): void {
    if (this.slams.length >= this.slamPool.length) return;
    const e = this.slamPool[this.slams.length];
    e.relVel = vrel;
    e.strength = Math.min(1.5, 0.25 + (-vrel - SLAM_V) / 2.5);
    const si = this.sprayIndex[i];
    if (si >= 0) e.local.copy(this.model.bowSprayPoints[si]);
    else e.local.copy(this.model.probes[i]);
    e.world.copy(e.local).sub(this.cgLocal).applyQuaternion(this.quaternion).add(this.cg);
    e.world.y = Math.max(e.world.y, water);
    this.slams.push(e);
  }

  private detectGreenWater(): void {
    const pts = this.model.deckEdgePoints;
    for (let k = 0; k < pts.length; k++) {
      const w = this.r.copy(pts[k]).sub(this.cgLocal).applyQuaternion(this.quaternion).add(this.cg);
      const hgt = this.ocean.heightAt(w.x, w.z);
      const amount = hgt - w.y;
      if (amount > 0.02) {
        const e = this.greenPool[this.greenWater.length];
        e.amount = amount;
        e.world.copy(w);
        e.local.copy(pts[k]);
        this.greenWater.push(e);
      }
    }
  }

  /** Recover from numerical blow-ups or being driven under (never sink permanently). */
  private guard(): void {
    const bad =
      !Number.isFinite(this.cg.x + this.cg.y + this.cg.z) ||
      !Number.isFinite(this.velocity.x + this.velocity.y + this.velocity.z) ||
      !Number.isFinite(this.quaternion.x + this.quaternion.y + this.quaternion.z + this.quaternion.w) ||
      !Number.isFinite(this.angularVelocity.x + this.angularVelocity.y + this.angularVelocity.z);
    const water = this.ocean.heightAt(Number.isFinite(this.cg.x) ? this.cg.x : 0, Number.isFinite(this.cg.z) ? this.cg.z : 0);
    if (bad || this.cg.y < water - 6 || this.cg.y > water + 12) {
      const x = Number.isFinite(this.cg.x) ? this.cg.x : 0;
      const z = Number.isFinite(this.cg.z) ? this.cg.z : 0;
      this.ez.set(0, 0, 1).applyQuaternion(this.quaternion);
      const yaw = Number.isFinite(this.ez.x) ? Math.atan2(this.ez.x, this.ez.z) : 0;
      this.reset(this.tmp.set(x, water, z), yaw);
      return;
    }
    const sp = this.velocity.length();
    if (sp > 25) this.velocity.multiplyScalar(25 / sp);
  }
}
