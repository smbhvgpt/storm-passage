import * as THREE from 'three';
import { G, WIND_ANGLE } from '../config';
import { rogueField } from './rogueField';

const TAU = Math.PI * 2;

/**
 * Drives the shared rogue packet (rogueField) through one event: it forms ~650 m up-sea of the boat
 * as a broad, low group, focuses (dispersive focusing of a chirped group: width shrinks, amplitude
 * ~ width^-1/2) as it reaches the boat, with its highest crest timed to the boat's position, then
 * disperses again down-sea. Crest at focus ~11 m from the packet alone (plus the background sea).
 */
export class RogueWave {
  /** 0..1 fade (enable/disable, start/end ramps). */
  private fade = 0;
  private live = false;
  private t0 = 0;
  private tFocus = 0;
  private tEnd = 0;
  private s0 = 0;
  private k = 0.033;
  private omega = 0.57;
  private cg = 8.6;
  private amp0 = 10;
  private sig0 = 200;
  private tau = 45;
  /** Seconds since the packet formed (or -1). */
  age = -1;

  get active(): boolean {
    return this.live;
  }

  /** Peak packet amplitude right now (m). */
  get amplitude(): number {
    return rogueField.b.x;
  }

  /** Start a rogue packet aimed at boatPos (rand: a 0..1 generator). */
  start(time: number, boatPos: THREE.Vector3, rand: () => number, distance = 650): void {
    const ang = WIND_ANGLE + (rand() - 0.5) * 0.5;
    const dx = Math.cos(ang);
    const dz = Math.sin(ang);
    const lambda = 165 + rand() * 45;
    this.k = TAU / lambda;
    this.omega = Math.sqrt(G * this.k);
    this.cg = (0.5 * this.omega) / this.k;
    // ak at focus 0.30-0.34 for the packet alone: steep, crest/trough asymmetric, below breaking (~0.44).
    this.amp0 = (0.3 + rand() * 0.04) / this.k;
    this.sig0 = lambda * (0.85 + rand() * 0.25);
    this.tau = 40 + rand() * 15;
    const sBoat = boatPos.x * dx + boatPos.z * dz;
    const lBoat = -boatPos.x * dz + boatPos.z * dx;
    this.s0 = sBoat - distance;
    this.t0 = time;
    this.tFocus = time + distance / this.cg;
    this.tEnd = this.tFocus + 520 / this.cg;
    const f = rogueField;
    f.a.set(dx, dz, this.s0, lBoat + (rand() - 0.5) * 60);
    f.b.set(0, this.k, 0, 0.85);
    f.c.set(1 / this.sig0, 1 / (260 + rand() * 120), this.omega, this.cg);
    this.live = true;
    this.fade = 0;
    this.age = 0;
  }

  update(dt: number, time: number, enabled: boolean): void {
    const f = rogueField;
    if (!this.live) {
      f.b.x = 0;
      return;
    }
    const t = time - this.t0;
    this.age = t;
    // Ramp in as it forms, out as it disperses; disabled: fade out over ~6 s.
    const target = enabled ? Math.min(1, t / 15) * Math.min(1, Math.max(0, (this.tEnd - time) / 20)) : 0;
    this.fade += (target - this.fade) * Math.min(1, dt / (enabled ? 0.5 : 2.0));
    if (time > this.tEnd || (!enabled && this.fade < 0.01) || time < this.t0 - 1) {
      this.live = false;
      this.age = -1;
      f.b.x = 0;
      return;
    }
    const tr = (time - this.tFocus) / this.tau;
    const widen = Math.sqrt(1 + tr * tr);
    const sig = this.sig0 * widen;
    f.c.x = 1 / sig;
    f.b.x = (this.amp0 / Math.sqrt(widen)) * this.fade;
    f.a.z = this.s0 + this.cg * t;
    // Phase at the envelope centre: zero (highest crest centred) at focus; crests overtake the group.
    const ph = (this.k * this.cg - this.omega) * (time - this.tFocus);
    f.b.z = ph - TAU * Math.floor(ph / TAU);
  }

  stop(): void {
    this.live = false;
    this.age = -1;
    rogueField.b.x = 0;
  }
}
