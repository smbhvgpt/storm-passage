import * as THREE from 'three';
import { lighting } from '../render/lighting';
import type { Spray } from './Spray';

/** What HullSpray needs from the boat model (BoatModel satisfies it). */
export interface HullSprayBoat {
  group: THREE.Object3D;
  cg: THREE.Vector3;
  hullSidePoints: THREE.Vector3[];
  hullSideNormals: THREE.Vector3[];
  dims: { deckY: number; length: number };
  /** Flare / stem points near the waterline (boat-local; BoatModel.bowSprayPoints). Optional. */
  bowSprayPoints?: THREE.Vector3[];
}

/** What HullSpray needs from the rigid body (BoatPhysics satisfies it). */
export interface HullSprayBody {
  velocity: THREE.Vector3;
  angularVelocity: THREE.Vector3;
  greenWater: { amount: number }[];
  slams: { strength: number }[];
}

/** CPU ocean (CpuOcean satisfies it). */
export interface HullSpraySea {
  heightAt(x: number, z: number): number;
  heightVelAt(x: number, z: number, out: { h: number; v: number }): void;
}

/** Smooth 2D value noise in [0, 1] (no allocation). */
function hash2(x: number, y: number): number {
  const h = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return h - Math.floor(h);
}
function vnoise2(x: number, y: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy);
  const b = hash2(ix + 1, iy);
  const c = hash2(ix, iy + 1);
  const d = hash2(ix + 1, iy + 1);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

/** Local z of the freeing ports (matches the hull texture's openings). */
const PORTS_Z = [-6.05, -4.75, -3.45, -2.15];

/**
 * Edges the boat sheds water from (boat-local x, y, z, edge direction as a yaw in the xz plane):
 * the aft edge of the wheelhouse roof (over the deck flood), the roof's side drip rails, the gantry
 * beam and the bulwark cap rail amidships.
 */
const DRIP_EDGES: [number, number, number, number][] = [
  [-1.5, 4.1, -0.97, 0], [-0.75, 4.1, -0.97, 0], [0, 4.1, -0.97, 0], [0.75, 4.1, -0.97, 0], [1.5, 4.1, -0.97, 0],
  [1.82, 3.98, 0.4, Math.PI / 2], [1.82, 3.98, 1.8, Math.PI / 2], [-1.82, 3.98, 0.4, Math.PI / 2], [-1.82, 3.98, 1.8, Math.PI / 2],
  [-1.4, 4.33, -6.72, 0], [-0.5, 4.33, -6.72, 0], [0.5, 4.33, -6.72, 0], [1.4, 4.33, -6.72, 0],
];

/** Drip strength off those edges at rain 1 and with the roof just soaked (1 = 500 drops/s at each point). */
const DRIP_RAIN = 0.012;
const DRIP_SPRAY = 0.08;

/**
 * The hull working the water: emits spray from waterline points on both topsides.
 *  - Run-up: where the sea rises past the hull faster than ~0.6 m/s (a wave hitting the side, or
 *    the hull dropping into it), an aerated sheet climbs the topsides and falls back; wherever the
 *    waterline is near the surface a gentle collar of white water boils along it regardless.
 *  - Shedding: where hull that was just under water lifts out fast, the water film pours off it.
 *  - Flare and stem: a sheet climbs the flare as the bow drops toward the sea, and pours off the
 *    stem and flare as it rears out, driven by the relative vertical speed (pitch rate included).
 *  - Freeing ports: while there is water on deck (never quite none in a gale), it spouts from the
 *    ports on the low side, gushing as each side rolls down.
 * Call update() every frame after the physics step and boat matrix update, before spray.update().
 */
export class HullSpray {
  /** Relative rise speed (m/s) at which run-up starts. */
  runupThreshold = 0.6;
  /** Strength of the gentle wash that always boils along the waterline (0 = off). */
  baseline = 0.35;
  /** Overall multiplier on all hull spray. */
  amount = 1;
  /** Current estimate of water on deck (0..~2), from green-water events; decays as it drains. */
  deckWater = 0;
  /**
   * 0..1: how hard the sea is working the hull right now (smoothed mean |relative rise speed| / 3
   * over the waterline points). Useful to boil the Wake side-wash collar: 0.22 + 0.4 * pound.
   */
  pound = 0;
  /** Rain intensity 0..1 (set from rain.intensity): sets how many drops fall off the roof and gantry. */
  rain = 0.85;
  /** 0..1: spray a hard sea has just thrown over the wheelhouse; it runs off within a second or two. */
  roofWet = 0;
  /** Rain-impact splash rate on the boat relative to the default (3000 drops/s at rain 1); 0 = off. */
  impactRate = 1;
  /** Extra run-up on the weather side (the side the wind sea comes from): 1 = double. */
  weatherBoost = 1;

  /** Distance (m) the water has flowed aft along the hull: advects the collar's clumps. */
  private flowDist = 0;
  private clock = 0;
  private readonly wet: Float32Array; // seconds since each point was last under water
  private readonly stemWet: Float32Array; // same for the flare / stem points (bow rising out)
  private readonly stemPts: THREE.Vector3[] = [];
  private readonly stemNrm: THREE.Vector3[] = [];
  private readonly zW = new THREE.Vector3();
  private readonly hv = { h: 0, v: 0 };
  private readonly p = new THREE.Vector3();
  private readonly n = new THREE.Vector3();
  private readonly cgW = new THREE.Vector3();
  private readonly r = new THREE.Vector3();
  private readonly vp = new THREE.Vector3();
  private readonly e = new THREE.Vector3();
  private readonly up = new THREE.Vector3();
  private readonly nm = new THREE.Matrix3();

  constructor(
    private readonly boat: HullSprayBoat,
    private readonly body: HullSprayBody,
    private readonly sea: HullSpraySea,
    private readonly spray: Spray,
  ) {
    this.wet = new Float32Array(boat.hullSidePoints.length).fill(10);
    // Flare points, plus the same stations higher up the flare (where a rising bow sheds the
    // sheet it was buried in). Normals: outward and a little forward.
    for (const b of boat.bowSprayPoints ?? []) {
      // The stem point itself is covered by the flare pair; keep the emitter count modest (the
      // spray system takes 64 emitters a frame in all).
      if (Math.abs(b.x) < 0.05 || b.z < 4.0 || Math.abs(b.z - 4.8) < 0.05) continue;
      for (const dy of [0, 1.0]) {
        this.stemPts.push(new THREE.Vector3(b.x * (1 + 0.12 * dy), b.y + dy, b.z));
        this.stemNrm.push(new THREE.Vector3(Math.sign(b.x), 0, 0.35).normalize());
      }
    }
    this.stemWet = new Float32Array(this.stemPts.length).fill(10);
  }

  update(dt: number): void {
    if (!(dt > 0)) return;
    const M = this.boat.group.matrixWorld;
    this.nm.setFromMatrix4(M);
    this.cgW.copy(this.boat.cg).applyMatrix4(M);
    this.up.set(0, 1, 0).applyMatrix3(this.nm).normalize();
    const w = this.body.angularVelocity;
    const pts = this.boat.hullSidePoints;
    const nrm = this.boat.hullSideNormals;
    const k = this.amount;
    let work = 0;
    const speed = this.body.velocity.length();
    const wd = lighting.windDir.value;
    // Water streams aft past the hull at about the boat's speed (plus a slow drift when hove to).
    this.flowDist += (speed + 0.6) * dt;
    if (this.flowDist > 1e4) this.flowDist -= 1e4;
    this.clock += dt;
    if (this.clock > 1e4) this.clock -= 1e4;

    for (let i = 0; i < pts.length; i++) {
      const p = this.p.copy(pts[i]).applyMatrix4(M);
      const n = this.n.copy(nrm[i]).applyMatrix3(this.nm).normalize();
      this.sea.heightVelAt(p.x, p.z, this.hv);
      const h = this.hv.h;
      const gx = this.sea.heightAt(p.x + 0.75, p.z) - h;
      const gz = this.sea.heightAt(p.x, p.z + 0.75) - h;
      // Velocity of this hull point.
      this.r.subVectors(p, this.cgW);
      const vp = this.vp.crossVectors(w, this.r).add(this.body.velocity);
      // Rate at which the sea surface rises past the hull point: local rise + advection over the
      // slope - the point's own vertical motion; a hull shouldering sideways into the water piles
      // it up too.
      const rise = this.hv.v + (vp.x * gx + vp.z * gz) / 0.75 - vp.y;
      const shove = Math.max(0, vp.x * n.x + vp.z * n.z);
      const drive = rise + 0.5 * shove;
      const d = h - p.y; // water above the waterline point (m)
      // The white collar a working hull always has: present whenever the waterline is near the
      // surface, and stronger the faster sea and hull move vertically past each other (heave,
      // pitch and roll all show up in vp.y), slam or no slam.
      const near = 1 - THREE.MathUtils.smoothstep(Math.abs(d), 0.3, 0.75);
      // The collar comes and goes in clumps 2-3 m long that stream aft with the flow (a hull
      // working in a seaway throws white water in bursts with dark gaps, not a continuous skirt).
      const lz = pts[i].z;
      const sideOff = pts[i].x > 0 ? 0 : 37.0;
      const clump = THREE.MathUtils.smoothstep(vnoise2((lz + this.flowDist) * 0.4 + sideOff, this.clock * 0.6), 0.45, 0.7);
      const base = near > 0 && clump > 0
        ? near * clump * (0.12 + 0.04 * speed + 0.45 * Math.min(Math.abs(rise) / 1.5, 1)) * k * this.baseline
        : 0;
      if (d > -0.6 && d < 1.8) work += Math.min(Math.abs(drive) / 3, 1);

      if (d > 0) this.wet[i] = 0;
      else this.wet[i] += dt;

      // Emission point: on the topsides at the local water level.
      const lift = THREE.MathUtils.clamp(d, -1.5, 2.0);
      const e = this.e.copy(p).addScaledVector(this.up, lift);
      // The wind sea runs from upwind: the weather side takes the slap and climbs much higher.
      const nh = Math.hypot(n.x, n.z) || 1;
      const weather = 1 + this.weatherBoost * THREE.MathUtils.clamp(-(n.x * wd.x + n.z * wd.y) / nh, 0, 1);
      if (drive > this.runupThreshold / weather && d > -0.5 && d < 1.8) {
        const s = Math.min(1.5 * weather, ((drive * weather - this.runupThreshold) / 2) * k);
        if (s > 0.02) this.spray.emit('runup', e, vp, s + 0.5 * base);
        else if (base > 0) this.spray.emit('runup', e, vp, base);
      } else if (base > 0) {
        // A working hull always has a white collar where the topsides meet the water.
        this.spray.emit('runup', e, vp, base);
      }
      if (d < 0 && this.wet[i] < 0.9 && rise < -0.5 && -d < 2.2) {
        // Lifting out: shed the film from the water line up to where it was.
        const s = Math.min(1.5, ((-rise - 0.5) / 1.8) * (1 - this.wet[i] / 0.9) * k);
        if (s > 0.02) this.spray.emit('shed', e, vp, s);
      }
    }

    this.pound += (work / Math.max(pts.length, 1) - this.pound) * (1 - Math.exp(-dt / 0.3));

    // Flare and stem: as the bow drops toward the water a sheet is driven up the flare (before
    // any slam), and as it rears out the water it was buried in pours off the stem and flare.
    const sp = this.stemPts;
    // Run-up at the stem: only from the most deeply immersed lower-row station on each side
    // (one sheet per side, bursting into a V), not from every station and height.
    let bestP = -1;
    let bestS = -1;
    let bestDP = -0.5;
    let bestDS = -0.5;
    for (let i = 0; i < sp.length; i += 2) {
      const p = this.p.copy(sp[i]).applyMatrix4(M);
      const d = this.sea.heightAt(p.x, p.z) - p.y;
      if (d > 1.0) continue;
      if (sp[i].x > 0) {
        if (d > bestDP) { bestDP = d; bestP = i; }
      } else if (d > bestDS) { bestDS = d; bestS = i; }
    }
    for (let i = 0; i < sp.length; i++) {
      const p = this.p.copy(sp[i]).applyMatrix4(M);
      this.sea.heightVelAt(p.x, p.z, this.hv);
      const d = this.hv.h - p.y;
      this.r.subVectors(p, this.cgW);
      const vp = this.vp.crossVectors(w, this.r).add(this.body.velocity);
      const relUp = this.hv.v - vp.y; // > 0: water rising past the flare (bow dropping)
      if (d > 0) this.stemWet[i] = 0;
      else this.stemWet[i] += dt;
      const lift = THREE.MathUtils.clamp(d, -1.0, 1.2);
      const e = this.e.copy(p).addScaledVector(this.up, lift);
      if (relUp > 0.3 && d > -0.5 && d < 1.0) {
        // Only the lowest wetted station drives the sheet; the rows above are reached by it anyway.
        // axisYaw = 1 flags a stem emitter (the shader fans it outboard into a V).
        if (i === bestP || i === bestS) this.spray.emit('runup', e, vp, Math.min(1.5, (relUp - 0.3) * 0.7 + 0.08 * speed) * k, 1);
      } else if (d < 0 && d > -1.6 && this.stemWet[i] < 1.0 && relUp < -0.4) {
        const s = Math.min(1.1, (-relUp - 0.4) * 0.45 * (1 - this.stemWet[i]) * k);
        if (s > 0.02) this.spray.emit('shed', p, vp, s);
      }
    }

    // Rain splashing on the roof, decks and rails (tiny droplets that only show in the lamps).
    if (this.rain > 0.02) {
      const e = this.e.set(0, 0, 0).applyMatrix4(M);
      this.spray.emit('impact', e, this.body.velocity, this.rain * this.impactRate);
    }

    // Deck water: fed by green-water events and hard slams, drains through the freeing ports.
    for (const g of this.body.greenWater) this.deckWater += g.amount * 1.5;
    for (const s of this.body.slams) if (s.strength > 0.4) this.deckWater += s.strength * 0.4;
    this.deckWater = Math.min(this.deckWater, 2) * Math.exp(-dt / 3.5);
    // Rain, spray over the rail and the wash of every roll keep a skin of water moving on deck
    // between green-water events: the ports never quite stop running.
    this.deckWater = Math.max(this.deckWater, 0.12 * this.rain + 0.35 * this.pound);
    // The roof is 3 m above the deck: only the hardest few slams a minute throw spray that high, and
    // water on deck never gets there.
    for (const g of this.body.greenWater) this.roofWet += Math.min(1, g.amount * 2) * dt * 2;
    for (const s of this.body.slams) if (s.strength > 0.8) this.roofWet += (s.strength - 0.8) * 1.5;
    this.roofWet = Math.min(this.roofWet, 1) * Math.exp(-dt / 1.2);

    // Water off the roof edges, drip rails and gantry: a few separate drops in the rain, a short run
    // of them after spray has gone over the house. The gale bends them aft through the flood.
    const drip = (DRIP_RAIN * this.rain + DRIP_SPRAY * this.roofWet) * k;
    if (drip > 0) {
      for (let j = 0; j < DRIP_EDGES.length; j++) {
        const de = DRIP_EDGES[j];
        const e = this.e.set(de[0], de[1], de[2]).applyMatrix4(M);
        this.r.subVectors(e, this.cgW);
        const vp = this.vp.crossVectors(w, this.r).add(this.body.velocity);
        // Water collects at the low end of a heeled edge: vary the share per point.
        const s = drip * (0.6 + 0.8 * Math.abs(Math.sin(j * 2.39 + 0.7)));
        this.spray.emit('drip', e, vp, s, de[3]);
      }
    }
    if (this.deckWater > 0.05) {
      // The low side drains hardest. Vertical component of the boat's +x (port) axis ~ sin(heel):
      // > 0 when the port side is high.
      const heel = this.nm.elements[1];
      // Roll rate about the boat's fore-and-aft axis (> 0: port side rising).
      const rr = w.dot(this.zW.set(0, 0, 1).applyMatrix3(this.nm).normalize());
      for (let si = 0; si < 2; si++) {
        const side = si === 0 ? 1 : -1;
        const low = THREE.MathUtils.clamp(0.5 - side * heel * 3, 0, 1.2);
        // Each side gushes as it rolls down and the water on deck runs to it.
        const surge = 0.25 + 0.75 * THREE.MathUtils.smoothstep(-side * rr, 0.0, 0.25);
        const s = this.deckWater * low * 0.8 * surge * k;
        if (s < 0.015) continue;
        for (let j = 0; j < PORTS_Z.length; j++) {
          const e = this.e.set(side * 2.3, this.boat.dims.deckY + 0.12, PORTS_Z[j]).applyMatrix4(M);
          this.r.subVectors(e, this.cgW);
          const vp = this.vp.crossVectors(w, this.r).add(this.body.velocity);
          this.spray.emit('port', e, vp, s);
        }
      }
    }
  }
}
