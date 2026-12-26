import { CPU_FFT_SIZE } from '../config';
import { OceanFieldSolver, makeSolverInit, type SolverInit } from './cpuOceanCore';
import type { CascadeSpectrum } from './spectrum';
import { rogueField } from '../encounters/rogueField';

interface Fields {
  dx: Float32Array;
  dz: Float32Array;
  dy: Float32Array;
  vy: Float32Array;
}

function makeFields(nn: number): Fields {
  return { dx: new Float32Array(nn), dz: new Float32Array(nn), dy: new Float32Array(nn), vy: new Float32Array(nn) };
}

/**
 * CPU twin of the GPU's largest cascade. All of that cascade's energy lies inside the
 * low-frequency band copied here, so heights match what the GPU draws (minus the small
 * cascades, which a 15 m hull averages out anyway).
 *
 * With `async`, the transform runs in a Web Worker one frame ahead (double-buffered,
 * transferable arrays). Heights are extrapolated from the field's time to the current
 * time with the vertical water velocity, so callers see no lag.
 */
export class CpuOcean {
  readonly n = CPU_FFT_SIZE;
  readonly size: number;
  readonly choppy: number;
  private solver: OceanFieldSolver;
  private cur: Fields;
  private spare: Fields | null;
  private worker: Worker | null = null;
  private busy = false;
  private lastDt = 1 / 60;
  /** Time the current fields were computed for. */
  fieldTime = 0;
  /** Time the caller asked for (heights are extrapolated to it). */
  time = 0;
  /**
   * true: every update() solves here, at exactly the time asked for, and the worker rests. Slower, but
   * the same steps give the same sea on every run (fixed-step image tests).
   */
  sync = false;
  /** The result the worker still owes belongs to another time or mode: take its arrays, not its data. */
  private skip = false;

  constructor(cascade: CascadeSpectrum, opts: { async?: boolean } = {}) {
    this.size = cascade.def.size;
    this.choppy = cascade.def.choppy;
    const init: SolverInit = makeSolverInit(cascade.data, this.size, this.choppy);
    this.solver = new OceanFieldSolver(init);
    const nn = this.n * this.n;
    this.cur = makeFields(nn);
    this.spare = makeFields(nn);
    if (opts.async && typeof Worker !== 'undefined') {
      try {
        this.worker = new Worker(new URL('./cpuOceanWorker.ts', import.meta.url), { type: 'module' });
        this.worker.postMessage({ type: 'init', init });
        this.worker.onmessage = (e: MessageEvent<{ time: number } & Fields>) => {
          const m = e.data;
          if (this.skip) {
            this.skip = false;
            this.spare = { dx: m.dx, dz: m.dz, dy: m.dy, vy: m.vy };
            this.busy = false;
            return;
          }
          this.spare = this.cur;
          this.cur = { dx: m.dx, dz: m.dz, dy: m.dy, vy: m.vy };
          this.fieldTime = m.time;
          this.busy = false;
        };
        this.worker.onerror = () => {
          this.worker = null;
          this.busy = false;
        };
      } catch {
        this.worker = null;
      }
    }
  }

  get dx(): Float32Array {
    return this.cur.dx;
  }
  get dz(): Float32Array {
    return this.cur.dz;
  }
  get dy(): Float32Array {
    return this.cur.dy;
  }
  get vy(): Float32Array {
    return this.cur.vy;
  }

  /** The clock was set (not run) to `time`: solve the field for it now, whatever the worker is doing. */
  jump(time: number): void {
    this.time = time;
    this.solver.solve(time, this.cur.dx, this.cur.dz, this.cur.dy, this.cur.vy);
    this.fieldTime = time;
    this.skip = this.busy;
  }

  update(time: number): void {
    if (this.sync) {
      this.jump(time);
      return;
    }
    const dt = time - this.time;
    if (dt > 0 && dt < 0.2) this.lastDt = this.lastDt * 0.8 + dt * 0.2;
    this.time = time;
    // Fall back to solving here if there's no worker, or the worker's field is too stale
    // (first frames, time jumps, a stalled worker).
    const stale = Math.abs(time - this.fieldTime) > 0.25;
    if (!this.worker || stale) {
      if (!this.busy || !this.worker) {
        this.solver.solve(time, this.cur.dx, this.cur.dz, this.cur.dy, this.cur.vy);
        this.fieldTime = time;
      }
    }
    if (this.worker && !this.busy && this.spare) {
      const f = this.spare;
      this.spare = null;
      this.busy = true;
      // Ask for the next frame's time so the result lands roughly on time.
      this.worker.postMessage({ type: 'step', time: time + this.lastDt, ...f }, [f.dx.buffer, f.dz.buffer, f.dy.buffer, f.vy.buffer]);
    }
  }

  private wx = [0, 0, 0, 0];
  private wz = [0, 0, 0, 0];

  /** Catmull–Rom sample of one field at undisplaced world position (x, z) (tests; the game uses sample2). */
  sample(field: Float32Array, x: number, z: number): number {
    const n = this.n;
    const fx = (x / this.size) * n;
    const fz = (z / this.size) * n;
    const ix = Math.floor(fx);
    const iz = Math.floor(fz);
    const tx = fx - ix;
    const tz = fz - iz;
    const wx = cr(tx, this.wx);
    const wz = cr(tz, this.wz);
    let sum = 0;
    for (let j = 0; j < 4; j++) {
      const row = (((iz - 1 + j) % n) + n) % n;
      let rs = 0;
      for (let i = 0; i < 4; i++) {
        const col = (((ix - 1 + i) % n) + n) % n;
        rs += field[row * n + col] * wx[i];
      }
      sum += rs * wz[j];
    }
    return sum;
  }

  /** Results of the last sample2(). */
  private sa = 0;
  private sb = 0;

  /**
   * Catmull-Rom sample of two fields at the same undisplaced world position (x, z): the cell and the
   * weights are worked out once. Results in this.sa / this.sb.
   */
  private sample2(a: Float32Array, b: Float32Array, x: number, z: number): void {
    const n = this.n;
    const fx = (x / this.size) * n;
    const fz = (z / this.size) * n;
    const ix = Math.floor(fx);
    const iz = Math.floor(fz);
    const t = fx - ix;
    const t2 = t * t;
    const t3 = t2 * t;
    const u0 = -0.5 * t3 + t2 - 0.5 * t;
    const u1 = 1.5 * t3 - 2.5 * t2 + 1;
    const u2 = -1.5 * t3 + 2 * t2 + 0.5 * t;
    const u3 = 0.5 * t3 - 0.5 * t2;
    const s = fz - iz;
    const s2 = s * s;
    const s3 = s2 * s;
    // n is a power of two: masking wraps negative indices too.
    const m = n - 1;
    const c0 = (ix - 1) & m;
    const c1 = ix & m;
    const c2 = (ix + 1) & m;
    const c3 = (ix + 2) & m;
    let sa = 0;
    let sb = 0;
    for (let j = 0; j < 4; j++) {
      const v = j === 0 ? -0.5 * s3 + s2 - 0.5 * s : j === 1 ? 1.5 * s3 - 2.5 * s2 + 1 : j === 2 ? -1.5 * s3 + 2 * s2 + 0.5 * s : 0.5 * s3 - 0.5 * s2;
      const row = ((iz - 1 + j) & m) * n;
      sa += (a[row + c0] * u0 + a[row + c1] * u1 + a[row + c2] * u2 + a[row + c3] * u3) * v;
      sb += (b[row + c0] * u0 + b[row + c1] * u1 + b[row + c2] * u2 + b[row + c3] * u3) * v;
    }
    this.sa = sa;
    this.sb = sb;
  }

  /** Displacement (dx, dy, dz) of the surface point whose rest position is (x, z). */
  displacementAt(x: number, z: number, out: { x: number; y: number; z: number }): void {
    // (The wind sea is flattened under the monster wave: rogueField.seaScale, also on the GPU.)
    const k = rogueField.seaScale(x, z);
    this.sample2(this.dx, this.dz, x, z);
    out.x = this.sa * k;
    out.z = this.sb * k;
    this.sample2(this.dy, this.vy, x, z);
    out.y = (this.sa + this.sb * this.lag()) * k;
    // Rare analytic rogue-wave packet (also added by the GPU water vertex shader).
    rogueField.addDisplacement(x, z, out);
  }

  private tmp = { x: 0, y: 0, z: 0 };

  /** Height of the displaced surface directly above world (x, z), inverting horizontal motion. */
  heightAt(x: number, z: number): number {
    this.invert(x, z);
    const px = this.rx;
    const pz = this.rz;
    const k = rogueField.seaScale(px, pz);
    this.sample2(this.dy, this.vy, px, pz);
    return (this.sa + this.sb * this.lag()) * k + this.rogueY(px, pz);
  }

  private rx = 0;
  private rz = 0;

  /**
   * Rest position (this.rx, this.rz) of the surface point now above world (x, z): fixed-point
   * inversion of the horizontal displacement (four passes for the sea alone). The monster wave
   * shifts water by up to ~40 m with a Jacobian of ~0.5-1.5, where plain fixed-point passes can
   * oscillate: while it runs each pass is a Newton step on its displacement along its direction of
   * travel (the background's share converges as before), repeated until it has converged to a few
   * millimetres (at most 10 passes).
   */
  private invert(x: number, z: number): void {
    let px = x;
    let pz = z;
    const d = this.tmp;
    const m = rogueField.monster;
    if (!m.live) {
      // (Horizontal shift only; without the monster seaScale is 1. The packet adds its own.)
      for (let it = 0; it < 4; it++) {
        this.sample2(this.dx, this.dz, px, pz);
        d.x = this.sa;
        d.z = this.sb;
        rogueField.addDisplacement(px, pz, d);
        px = x - d.x;
        pz = z - d.z;
      }
    } else {
      const mx = m.a.x;
      const mz = m.a.y;
      for (let it = 0; it < 10; it++) {
        this.displacementAt(px, pz, d);
        // Residual (world) of the current guess, split along / across the monster's direction.
        const rx = x - (px + d.x);
        const rz = z - (pz + d.z);
        const ra = rx * mx + rz * mz;
        const rp = -rx * mz + rz * mx;
        const ja = Math.max(0.3, m.jacobianAt(px, pz));
        const sa = ra / ja;
        px += sa * mx - rp * mz;
        pz += sa * mz + rp * mx;
        if (Math.abs(ra) + Math.abs(rp) < 0.003) break;
      }
    }
    this.rx = px;
    this.rz = pz;
  }

  private rtmp = { x: 0, y: 0, z: 0 };

  /** Height of the rogue-wave packet (0 when none) at rest position (x, z). */
  private rogueY(x: number, z: number): number {
    if (!rogueField.live) return 0;
    const r = this.rtmp;
    r.x = r.y = r.z = 0;
    rogueField.addDisplacement(x, z, r);
    return r.y;
  }

  /** Seconds from the field's time to the requested time (clamped). */
  private lag(): number {
    return Math.max(-0.1, Math.min(0.1, this.time - this.fieldTime));
  }

  /** Height and vertical water velocity above (x, z). */
  heightVelAt(x: number, z: number, out: { h: number; v: number }): void {
    this.invert(x, z);
    const px = this.rx;
    const pz = this.rz;
    const k = rogueField.seaScale(px, pz);
    this.sample2(this.dy, this.vy, px, pz);
    const v = this.sb * k;
    out.h = this.sa * k + v * this.lag() + this.rogueY(px, pz);
    out.v = v + rogueField.verticalVelocity(px, pz);
  }

  private ptmp = { x: 0, y: 0, z: 0 };

  /**
   * The analytic packets (rogue / monster wave) at world (x, z): their elevation out.h and the
   * horizontal orbital velocity of their water (out.u, out.w: world x / z, m/s). All zero when no
   * packet runs. Physics uses it to give the packets their own (slow) orbital motion.
   */
  packetFlowAt(x: number, z: number, out: { h: number; u: number; w: number }): void {
    if (!rogueField.live) {
      out.h = out.u = out.w = 0;
      return;
    }
    // Invert the packets' own horizontal shift (the background's is a metre or two: negligible
    // over a 600 m wave).
    let px = x;
    let pz = z;
    const d = this.ptmp;
    for (let it = 0; it < 6; it++) {
      d.x = d.y = d.z = 0;
      rogueField.addDisplacement(px, pz, d);
      px = x - d.x;
      pz = z - d.z;
    }
    rogueField.flowAt(px, pz, out);
  }
}

function cr(t: number, out: number[]): number[] {
  const t2 = t * t;
  const t3 = t2 * t;
  out[0] = -0.5 * t3 + t2 - 0.5 * t;
  out[1] = 1.5 * t3 - 2.5 * t2 + 1;
  out[2] = -1.5 * t3 + 2 * t2 + 0.5 * t;
  out[3] = 0.5 * t3 - 0.5 * t2;
  return out;
}
