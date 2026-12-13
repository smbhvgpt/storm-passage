import * as THREE from 'three';
import { G, WIND_ANGLE } from '../config';
import { rogueField } from './rogueField';

const TAU = Math.PI * 2;

/**
 * Drives the monster-wave slot of rogueField through one event: a very long (610-720 m), very long-
 * crested (~1-1.5 km) wave group that forms ~1.5 km up-sea of the boat as a broad set of 20+ m
 * ridges, focuses as it runs down on the boat (dispersive focusing: the group narrows and grows,
 * amplitude ~ width^-1/2) and puts its highest crest (packet alone 30-34 m above mean sea, ~55 m
 * trough to crest; the background sea adds its own 3-6 m) on the boat's position at focus, then
 * disperses down-sea. Steep but well short of vertical: ak ~0.27, a forward lean of 0.22 (min
 * Jacobian ~0.77); the forward face is ~20 deg, ~30 deg (p99, hull scale) with the background sea
 * riding on it.
 *
 * Group speed ~15.5-17 m/s, so from 1.5 km it takes ~90-100 s to arrive (less if the boat steams to
 * meet it); its crests run through the group at twice that (~30 m/s), so the wall that reaches the
 * boat climbs out of the group's back and overtakes the ridges ahead of it, which subside.
 */
export class MonsterWave {
  private fade = 0;
  private live = false;
  private t0 = 0;
  private tFocus = 0;
  private tEnd = 0;
  private s0 = 0;
  private k = 0.0105;
  private omega = 0.32;
  private cg = 15.3;
  private amp0 = 28;
  private sig0 = 450;
  private tau = 75;
  private whitewater = 0;
  /** Seconds since the packet formed (or -1). */
  age = -1;
  /** Seconds until the envelope centre reaches the boat's starting position (negative after). */
  get eta(): number {
    return this.live ? this.tFocus - this.time : 0;
  }
  private time = 0;

  get active(): boolean {
    return this.live;
  }

  /** Peak packet amplitude right now (m). */
  get amplitude(): number {
    return rogueField.monster.b.x;
  }

  /** Wavelength (m). */
  get wavelength(): number {
    return TAU / this.k;
  }

  /** Phase speed of the crests (m/s). */
  get crestSpeed(): number {
    return this.omega / this.k;
  }

  /** Group speed (m/s). */
  get groupSpeed(): number {
    return this.cg;
  }

  /** Start a monster wave group aimed at boatPos, its envelope centre `distance` m up-sea. */
  start(time: number, boatPos: THREE.Vector3, rand: () => number, distance = 1500): void {
    const f = rogueField.monster;
    const ang = WIND_ANGLE + (rand() - 0.5) * 0.4;
    const dx = Math.cos(ang);
    const dz = Math.sin(ang);
    const lambda = 610 + rand() * 110;
    this.k = TAU / lambda;
    this.omega = Math.sqrt(G * this.k);
    this.cg = (0.5 * this.omega) / this.k;
    // Steepness at focus ak = 0.265-0.28: packet crest A (1 + ak / 2) = 29-37 m above mean sea.
    const ka = 0.265 + rand() * 0.015;
    this.amp0 = ka / this.k;
    this.sig0 = lambda * (0.72 + rand() * 0.08);
    this.tau = 70 + rand() * 15;
    this.time = time;
    const sBoat = boatPos.x * dx + boatPos.z * dz;
    const lBoat = -boatPos.x * dz + boatPos.z * dx;
    this.s0 = sBoat - distance;
    this.t0 = time;
    this.tFocus = time + distance / this.cg;
    this.tEnd = this.tFocus + 1100 / this.cg;
    // Crest bend: the flanks trail the middle (radius of curvature ~3.5-5 km).
    const curv = 1 / (2 * (3500 + rand() * 1500));
    f.a.set(dx, dz, this.s0, lBoat + (rand() - 0.5) * 100);
    // Gerstner Q*k*A = 0.05 and lean L*k*A = 0.22 at full amplitude (min Jacobian ~0.77): the crest
    // is carried ahead of its troughs, so the forward face (~20 deg) is steeper than the back (~13),
    // but the crest itself stays rounded: a sharper crest launches a boat steaming into it clear of
    // the water. (Steeper faces and the background sea, squeezed onto them, stand up past ~35 deg.)
    f.b.set(0, this.k, 0, 0.05 / ka);
    f.c.set(1 / this.sig0, 1 / (560 + rand() * 200), this.omega, this.cg);
    f.d.set(0.22 / ka, curv, 0, 0);
    this.live = true;
    this.fade = 0;
    this.whitewater = 0;
    this.age = 0;
  }

  update(dt: number, time: number, enabled: boolean): void {
    const f = rogueField.monster;
    this.time = time;
    if (!this.live) {
      f.b.x = 0;
      return;
    }
    const t = time - this.t0;
    this.age = t;
    // The sea builds over ~25 s (a dark ridge rising on the horizon), subsides at the end; disabled:
    // fades out over ~8 s.
    const ramp = Math.min(1, t / 25);
    const target = enabled ? ramp * ramp * (3 - 2 * ramp) * Math.min(1, Math.max(0, (this.tEnd - time) / 25)) : 0;
    this.fade += (target - this.fade) * Math.min(1, dt / (enabled ? 0.5 : 2.5));
    if (time > this.tEnd || (!enabled && this.fade < 0.01) || time < this.t0 - 1) {
      this.stop();
      return;
    }
    const tr = (time - this.tFocus) / this.tau;
    const widen = Math.sqrt(1 + tr * tr);
    f.c.x = 1 / (this.sig0 * widen);
    f.b.x = (this.amp0 / Math.sqrt(widen)) * this.fade;
    f.a.z = this.s0 + this.cg * t;
    // Phase at the envelope centre: zero (highest crest centred) at focus; crests overtake the group.
    const ph = (this.k * this.cg - this.omega) * (time - this.tFocus);
    f.b.z = ph - TAU * Math.floor(ph / TAU);
    // Whitewater on the crests builds once the sea has formed (the steepness gate in the shader
    // decides where it actually spills).
    this.whitewater += ((enabled ? Math.min(1, t / 30) : 0) - this.whitewater) * Math.min(1, dt / 1.5);
    f.d.z = this.whitewater * this.fade;
  }

  stop(): void {
    this.live = false;
    this.age = -1;
    this.fade = 0;
    rogueField.monster.clear();
    rogueField.monster.d.z = 0;
  }

  /**
   * Along-dir coordinate s (relative to the envelope centre, before the bend) of crest m (the
   * carrier phase is 2*PI*m there; crestIndexNearCentre() is the one nearest the group's middle) at
   * across coordinate l (relative to the envelope's across centre).
   */
  crestS(m: number, l: number): number {
    const f = rogueField.monster;
    return (TAU * m - f.b.z) / f.b.y - f.d.y * l * l;
  }

  /** Index (for crestS) of the crest nearest the envelope centre. */
  crestIndexNearCentre(): number {
    return Math.round(rogueField.monster.b.z / TAU);
  }
}
