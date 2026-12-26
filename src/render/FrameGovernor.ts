/**
 * Decides which animation frames are drawn, how much time each one simulates, and (rarely) how
 * large the internal image is. An even 30 looks smoother than an uneven 48, so the rate only ever
 * sits on whole multiples of the screen's refresh: 60, 40 (120 Hz screens) or 30.
 *
 * Pure logic: no DOM, no three.js, no timers. Everything comes in through begin(now), gpuSample()
 * and noteReset(), so a test can drive it with a made-up device (tests/governor.test.ts).
 *
 * Units: timestamps, gaps and periods in ms; only FrameTick.dt is in seconds.
 */

export interface FrameTick {
  /** False: return from the frame loop at once, nothing to simulate or draw. */
  render: boolean;
  /** Seconds to simulate (0 when render is false). */
  dt: number;
  /** Time between drawn frames being aimed for, ms. */
  period: number;
}

export interface FrameStats {
  /** One screen refresh, ms. */
  refresh: number;
  /** Time between drawn frames being aimed for, ms. */
  period: number;
  /** Drawn frames in the last full second. */
  fps: number;
  /** Drawn frames that missed their slot, 0..100, over the last 300 frames. */
  latePct: number;
  /** Gaps between drawn frames, ms, over the last 300 frames. */
  p50: number;
  p95: number;
  worst: number;
  /** The browser itself holds the page at 30 fps (Low Power Mode, heat, battery saver). */
  capped: boolean;
  scale: number;
}

/**
 * 'load' / 'level': new conditions, so start again from the top rate. 'resize' / 'context': one-off
 * work, ignore the timing for a moment. 'visible': the tab or the loop was stopped (also after a
 * pause that stops calling begin).
 */
export type ResetReason = 'load' | 'level' | 'resize' | 'visible' | 'context';

/** 'auto' = as below, 'even30' = a steady 30, 'free' = every animation frame (the old loop). */
export type GovernorPace = 'auto' | 'even30' | 'free';

export interface GovernorLimits {
  /** Smallest scale it may go down to (the level's resFloor). */
  floor?: number;
  /** Scale to begin with, applied at once. */
  start?: number;
  /**
   * Largest scale it may go back to, once, when it gives up a rate it had made the image smaller for
   * (default 1). Otherwise the scale only ever goes down by itself.
   */
  max?: number;
  /** Highest rate to aim for (default 60; 120 is an opt-in: twice the heat). */
  maxFps?: number;
}

const MAX_DT = 1000 / 15; // longest step the sea, boat and camera are given
const BREAK_MS = 250; // a gap this long is a stop, not a slow frame, unless it has company:
const SLOW_MS = 150; // the drawn gap before it was this long,
const BREAK_AGAIN = 6000; // or the last one that long was this recent
const STOP_MS = 5000; // always a stop
const SNIFF = 6; // undrawn calls at the start: gaps with an idle GPU show the true refresh
const SETTLE_MS = 2000; // timing ignored after a reset or a scale change (targets reallocate)
const EARLY = 0.18; // a call may come this fraction of a refresh early and still own the slot
const LATE = 0.05; // share of late frames that counts as "not holding this rate"
const TARGET = 0.87; // a scale step aims for this share of the period
const FITS = 0.95; // and a rate is worth holding if the estimate is below this share
const FIXED = 0.25; // share of the frame cost that does not depend on the pixel count (estimate)
const STEP_GAP = 60000; // at least this long between steps down in scale
const TRIAL_MS = 3000;
const TRIAL_WAIT = [60000, 120000, 240000];
const CALM_WAIT = [15000, 60000, 240000]; // the same behind a menu, counted on its own
const SLOW_SCREEN = 28; // a refresh this long is a 30 fps limit
const SCREENS = [30, 48, 50, 60, 72, 75, 85, 90, 100, 120, 144, 165, 240];

/** Snaps a refresh gap to a common screen rate when it is within `tol` of one. */
function snap(gap: number, tol: number): number {
  let best = gap;
  let miss = tol;
  for (const hz of SCREENS) {
    const e = Math.abs((gap * hz) / 1000 - 1);
    if (e < miss) {
      miss = e;
      best = 1000 / hz;
    }
  }
  return best;
}

/** Cost of a frame at scale `s` relative to full size (estimate). */
const pixelShare = (s: number): number => FIXED + (1 - FIXED) * s * s;

/**
 * Steps of the rate ladder as whole numbers of refreshes, fastest first: 60 Hz -> 60, 30;
 * 120 Hz -> 60, 40, 30; 90 Hz -> 90, 45, 30 (60 cannot be even there).
 */
export function rateLadder(refresh: number, maxFps = 60): number[] {
  const rate = (n: number): number => 1000 / (n * refresh);
  let n = Math.max(1, Math.ceil(rate(1) / (maxFps * 1.035)));
  if (n > 1 && rate(n) < 49.5) n--;
  const out = [n];
  while (rate(n) > 34) {
    let m = n + 1;
    while (rate(m) > rate(n) * 0.81) m++;
    if (rate(m) < 23.5) break;
    out.push(m);
    n = m;
  }
  return out;
}

/**
 * Title-card calibration: the largest scale whose frame fits `period` with `headroom` to spare,
 * from the frame cost measured at two scales (cost = a + b * scale^2).
 */
export function fitScale(s0: number, ms0: number, s1: number, ms1: number, period: number, floor: number, headroom = 0.28): number {
  const b = Math.max(0, (ms0 - ms1) / (s0 * s0 - s1 * s1 || 1));
  const a = ms0 - b * s0 * s0;
  const room = period * (1 - headroom) - a;
  if (room <= 0) return floor;
  const s = b > 0 ? Math.sqrt(room / b) : 1;
  return Math.max(floor, Math.min(1, Math.floor(s * 100) / 100));
}

export class FrameGovernor {
  /** Called when the scale changes (also from setLimits): reallocate the internal targets. */
  onScale: ((scale: number) => void) | null = null;
  /** True on the title card or behind a menu: a faster rate may be tried without spoiling play. */
  calm = false;
  /** True: keep the rate and the scale as they are (pacing goes on). */
  frozen = false;

  private readonly tick: FrameTick = { render: false, dt: 0, period: 1000 / 60 };
  private readonly out: FrameStats = {
    refresh: 1000 / 60, period: 1000 / 60, fps: 0, latePct: 0, p50: 0, p95: 0, worst: 0, capped: false, scale: 1,
  };
  private pace: GovernorPace = 'auto';
  private floor = 0.75;
  private size = 1;
  private maxSize = 1;
  private maxFps = 60;

  // Screen and cadence.
  private refresh = 1000 / 60;
  private ladder = rateLadder(1000 / 60);
  private rung = 0;
  private capped = false;

  // Slot grid: drawn frames advance by whole refreshes, the grid slowly follows the timestamps.
  private lastCall = NaN;
  private lastDraw = NaN;
  private slotAt = 0;
  private slots = 0;
  /** The previous call drew nothing. */
  private idle = false;
  private carry = 0;
  private usual = 0;
  private sniff = SNIFF;
  private resync = true;
  private settleAt = 0;
  private needSettle = true;
  /** Last gap between drawn frames, and when a gap over BREAK_MS last came unannounced. */
  private lastGap = 0;
  private breakAt = -1e9;

  // Gaps between calls (refresh estimate) and between drawn frames (statistics).
  private readonly calls = new Float32Array(120);
  private callN = 0;
  private readonly sorted = new Float32Array(120);
  private support = 0;
  private readonly drawn = new Float32Array(300);
  private readonly drawnLate = new Uint8Array(300);
  private readonly drawnSort = new Float32Array(300);
  private drawnN = 0;
  private seconds = 0;
  private statsAt = -1;
  private fps = 0;

  // The current second, and the last three (frames, late, summed gaps).
  private secAt = 0;
  private secCalls = 0;
  private secFast = 0;
  private secFrames = 0;
  private secLate = 0;
  private secSum = 0;
  private readonly hist = new Float64Array(9);
  private histN = 0;

  // Telling a different screen or a browser limit from a slow GPU.
  private suspect = 0;
  private suspectGap = 0;
  private slowGap = 0;
  private probe = 0;
  private votes = 0;
  private faster = 0;
  private fasterGap = 0;
  private capRun = 0;
  private fastRun = 0;
  private caps = 0;

  // Decisions.
  private stepAt = -1e9;
  private fallAt = -1e9;
  private riseAt = -1e9;
  private tryAt = 0;
  private fails = 0;
  private calmFails = 0;
  private wasCalm = false;
  /** A smaller image did not hold the faster rate: it is not made smaller for that again. */
  private shrunkInVain = false;
  private trialEnd = 0;
  private trialCalm = false;
  private trialFrames = 0;
  private trialLate = 0;
  private trialSum = 0;
  private stuck = 0;

  private readonly gpu = new Float32Array(60);
  private readonly gpuSort = new Float32Array(60);
  private gpuN = 0;
  private gpuAge = 99;

  get scale(): number {
    return this.size;
  }

  /** Seconds in a row it has been late with nothing left to lower: time to offer the next level down. */
  get stuckSeconds(): number {
    return this.stuck;
  }

  setLimits(l: GovernorLimits): void {
    if (l.floor !== undefined) this.floor = l.floor;
    if (l.max !== undefined) this.maxSize = l.max;
    if (l.maxFps !== undefined && l.maxFps !== this.maxFps) {
      this.maxFps = l.maxFps;
      this.setScreen(this.refresh, true);
    }
    this.setSize(Math.max(this.floor, l.start ?? this.size));
  }

  setPace(p: GovernorPace): void {
    if (p === this.pace) return;
    this.pace = p;
    this.endTrial();
    this.clearTiming();
  }

  noteReset(reason: ResetReason): void {
    this.endTrial();
    this.clearTiming();
    this.callN = 0;
    this.gpuN = 0;
    this.stuck = 0;
    if (reason === 'visible' || reason === 'context' || reason === 'load') this.resync = true;
    if (reason === 'level' || reason === 'load') {
      if (!this.capped) this.rung = 0;
      this.fails = this.calmFails = 0;
      this.shrunkInVain = false;
      this.tryAt = 0;
      this.stepAt = this.riseAt = -1e9;
    }
  }

  /** GPU time of one finished frame (ms). Optional: Safari has no timer. */
  gpuSample(ms: number): void {
    if (!(ms > 0)) return;
    this.gpu[this.gpuN++ % this.gpu.length] = Math.min(ms, 60);
    this.gpuAge = 0;
  }

  /** Call first on every animation frame with its timestamp. The returned object is reused. */
  begin(now: number): FrameTick {
    const t = this.tick;
    t.render = false;
    t.dt = 0;
    t.period = this.period;
    const gap = now - this.lastCall;
    this.lastCall = now;
    if (this.needSettle) {
      this.needSettle = false;
      this.settleAt = now + SETTLE_MS;
      this.secAt = now;
    }
    if (!(gap > 0)) return t; // the first call, or a repeated timestamp
    if (gap < BREAK_MS) {
      this.calls[this.callN++ % this.calls.length] = gap;
      this.secCalls++;
      if (gap < 25) this.secFast++;
    }
    if (this.sniff > 0) {
      if (--this.sniff > 0) return t;
      const g = this.estimate(SNIFF, 0.5);
      if (g > 0) this.setScreen(snap(g, 0.12), true);
      this.settleAt = now + SETTLE_MS;
      this.resync = true;
    }
    if (this.resync || (gap >= BREAK_MS && this.stopped(now, gap))) return this.restart(now, gap);

    // Which refresh is this? Calls come late far more often than early.
    const R = this.refresh;
    const k = Math.max(0, Math.floor((now - this.slotAt) / R + EARLY));
    this.slotAt += k * R;
    this.slots += k;
    // After an undrawn call nothing can have held this one up, so the grid follows it both ways.
    // After a drawn one it follows the early calls: a late one does not say where the refresh was.
    const off = now - this.slotAt;
    const shift = this.idle
      ? Math.max(-0.05 * R, Math.min(0.05 * R, 0.1 * off))
      : off < 0 ? Math.max(-0.05 * R, 0.2 * off) : Math.min(0.015 * R, 0.06 * off);
    this.idle = true;
    this.slotAt += shift;
    this.carry += shift;

    if (this.probe === 2) this.probeResult(gap);
    if (now - this.secAt >= 1000) this.second(now);

    if (this.pace !== 'free' && this.slots < this.every) return t;
    if (this.probe === 1) {
      // Leave this one out: with nothing to draw, the next gap is the screen's own.
      this.probe = 2;
      this.usual = MAX_DT; // its time still counts
      return t;
    }
    const raw = now - this.lastDraw;
    const P = this.period;
    // Whole refreshes plus the grid's small correction: motion follows the screen, not timer noise.
    let dt = this.pace === 'free' ? raw : this.slots * this.refresh + this.carry;
    // Far longer than usual is a hitch: the rest of it is dropped, not caught up with.
    dt = Math.min(dt, Math.max(2 * P, 1.6 * this.usual), MAX_DT);
    this.drew(now, raw);
    t.render = true;
    t.dt = Math.max(dt, 0) / 1000;
    t.period = P;
    return t;
  }

  get stats(): FrameStats {
    const o = this.out;
    o.refresh = this.refresh;
    o.period = this.period;
    o.capped = this.capped;
    o.scale = this.size;
    if (this.statsAt === this.seconds) return o;
    this.statsAt = this.seconds;
    o.fps = this.fps;
    const n = Math.min(this.drawnN, this.drawn.length);
    if (n === 0) {
      o.latePct = o.p50 = o.p95 = o.worst = 0;
      return o;
    }
    let late = 0;
    for (let i = 0; i < n; i++) late += this.drawnLate[i];
    this.drawnSort.set(this.drawn);
    const s = this.drawnSort.subarray(0, n).sort();
    o.latePct = (100 * late) / n;
    o.p50 = s[n >> 1];
    o.p95 = s[Math.min(n - 1, Math.floor(n * 0.95))];
    o.worst = s[n - 1];
    return o;
  }

  /** Refreshes per drawn frame. */
  private get every(): number {
    if (this.pace === 'free') return 1;
    if (this.pace === 'even30') return Math.max(1, Math.round(1000 / 30 / this.refresh));
    return this.ladder[this.rung];
  }

  private get period(): number {
    return this.every * this.refresh;
  }

  /**
   * A long gap by itself is a stop (hidden tab, a dialog, another program). Several close together are
   * the device: they count as late frames, or the slowest machines would never be helped.
   */
  private stopped(now: number, gap: number): boolean {
    const alone = this.lastGap < SLOW_MS && now - gap - this.breakAt >= BREAK_AGAIN;
    this.breakAt = now;
    return alone || gap >= STOP_MS;
  }

  /** First frame, or back from a stop: one ordinary step, whatever the clock says. */
  private restart(now: number, gap: number): FrameTick {
    if (gap >= BREAK_MS) {
      if (gap < 1000 && !this.resync) this.record(gap, true);
      this.endTrial();
      this.clearTiming();
      this.needSettle = false;
      this.settleAt = now + SETTLE_MS;
    }
    this.resync = false;
    this.slotAt = this.secAt = now;
    this.lastDraw = now;
    this.usual = this.slots = this.carry = this.lastGap = 0;
    this.idle = false;
    const t = this.tick;
    t.render = true;
    t.period = this.period;
    t.dt = Math.min(t.period, MAX_DT) / 1000;
    return t;
  }

  private drew(now: number, raw: number): void {
    const P = this.period;
    this.lastDraw = now;
    this.lastGap = raw;
    this.usual += (Math.min(raw, 100) - this.usual) * 0.1;
    this.slots = 0;
    this.carry = 0;
    this.idle = false;
    const late = raw > Math.max(P + this.refresh / 2, this.capped ? 42 : 0);
    this.record(raw, late);
    this.secFrames++;
    if (late) this.secLate++;
    // Clipped, so that a single hitch does not read as a slow second.
    this.secSum += Math.min(raw, 2.2 * P);
    if (this.trialEnd > 0) {
      if (++this.trialFrames > 0) {
        this.trialSum += Math.min(raw, 2.2 * P);
        if (late) this.trialLate++;
      }
      // Give up as soon as it is clear, so a failed try costs a fraction of a second.
      const n = this.trialFrames;
      const slow = n >= 40 && this.trialSum > (1 + LATE) * P * n;
      if (slow || (this.trialLate >= 4 && this.trialLate > LATE * n)) this.trialFailed(now);
      else if (now >= this.trialEnd) {
        this.trialEnd = 0;
        this.riseAt = now;
        this.clearTiming();
        this.needSettle = false;
      }
    }
  }

  private record(raw: number, late: boolean): void {
    const i = this.drawnN++ % this.drawn.length;
    this.drawn[i] = raw;
    this.drawnLate[i] = late ? 1 : 0;
  }

  /** Once a second: check the screen, then the timing. At most one change comes out of it. */
  private second(now: number): void {
    this.seconds++;
    this.fps = (this.secFrames * 1000) / (now - this.secAt);
    const fast = this.secFast > 0 && this.secFast >= 0.1 * this.secCalls;
    const calls = this.secCalls;
    const settled = this.secAt >= this.settleAt;
    // (Under five frames only if every one was late: then it is that slow, not a second cut short.)
    if (settled && (this.secFrames >= 5 || (this.secFrames > 0 && this.secLate === this.secFrames))) {
      const i = (this.histN++ % 3) * 3;
      this.hist[i] = this.secFrames;
      this.hist[i + 1] = this.secLate;
      this.hist[i + 2] = this.secSum;
    }
    this.secAt = now;
    this.secCalls = this.secFast = this.secFrames = this.secLate = this.secSum = 0;
    this.gpuAge++;
    // A menu opened anew: worth one more try behind it, however many failed behind the last one.
    if (this.calm && !this.wasCalm) this.calmFails = Math.min(this.calmFails, CALM_WAIT.length - 1);
    this.wasCalm = this.calm;

    if (this.screenChanged(now, Math.max(24, calls), fast, settled)) return;
    if (this.pace !== 'auto' || this.frozen || this.trialEnd > 0 || !settled) return;
    if (this.suspect > 0 || this.probe > 0 || this.votes > 0) return; // cause not known yet

    if (this.histN < 3) return;
    const P = this.period;
    const h = this.hist;
    const frames = h[0] + h[3] + h[6];
    const late = (h[1] + h[4] + h[7]) / frames;
    const mean = (h[2] + h[5] + h[8]) / frames;
    let lateSecs = 0;
    let longSecs = 0;
    for (let i = 0; i < 9; i += 3) {
      if (h[i + 1] > 0) lateSecs++;
      if (h[i + 2] > 1.02 * P * h[i]) longSecs++;
    }
    const gpu = this.gpuP90();
    // A busy GPU alone is no reason to act: only frames that really miss their slot are.
    const over = (late > LATE && lateSecs === 3)
      || (mean > (1 + LATE) * P && longSecs === 3 && !this.capped)
      || (late > 0.015 && lateSecs >= 2 && gpu > 0.9 * P);
    if (over) this.lower(now, mean, gpu);
    else {
      this.stuck = 0;
      this.maybeRaise(now, gpu);
    }
  }

  /** One step down: a smaller scale if that holds this rate, else the next even rate, as sharp as it allows. */
  private lower(now: number, mean: number, gpu: number): void {
    const P = this.period;
    const last = this.rung === this.ladder.length - 1;
    // With a GPU timer showing a light load the CPU or the browser is late: pixels won't help.
    const pixels = gpu < 0 || gpu > 0.7 * P;
    const cost = gpu > 0 && pixels ? gpu : mean;
    if (pixels && P >= 12 && (last || !this.shrunkInVain) && this.size > this.floor + 0.005 && now - this.stepAt >= STEP_GAP) {
      const least = (cost * pixelShare(this.floor)) / pixelShare(this.size);
      if (last || least <= FITS * P) {
        this.stepAt = now;
        this.stuck = 0;
        this.clearTiming();
        this.setSize(Math.max(this.floor, Math.min(this.sizeFor(cost, P), Math.floor((this.size - 0.05) * 100) / 100)));
        return;
      }
    }
    if (!last) {
      let r = this.rung + 1;
      while (r < this.ladder.length - 1 && cost > FITS * this.ladder[r] * this.refresh) r++;
      // Straight back after a rise, or far too slow for it: wait longer before trying again.
      if (now - this.riseAt < TRIAL_WAIT[0]) {
        if (this.calm) this.calmFails++;
        else this.fails++;
      }
      if (cost > 1.35 * P) this.fails = Math.max(this.fails, 2);
      this.fell(now);
      this.rung = r;
      // The pixels given up for the faster rate come back with the longer frame, in the same change.
      const max = this.maxSize;
      let s = this.sizeFor(gpu > 0 ? gpu : mean, this.period);
      if (s > 0.95 * max) s = max; // so little less would only cost sharpness
      if (this.size < max - 0.005) this.shrunkInVain = true;
      if (s >= this.size + 0.05) {
        this.stepAt = now;
        this.setSize(s);
      }
      return;
    }
    if (!pixels || this.size <= this.floor + 0.005) this.stuck++;
  }

  /** The scale at which a frame that costs `cost` ms now should take TARGET of `period`. */
  private sizeFor(cost: number, period: number): number {
    const share = (TARGET * period * pixelShare(this.size)) / cost;
    return Math.floor(Math.sqrt(Math.max(0, (share - FIXED) / (1 - FIXED))) * 100) / 100;
  }

  /** The rate goes back up only by trying it, seldom, and a limited number of times. */
  private maybeRaise(now: number, gpu: number): void {
    if (this.rung === 0 || this.capped) return;
    const up = this.ladder[this.rung - 1] * this.refresh;
    // GPUs slow their clock under a light load, so a moderate reading does not rule it out.
    if (gpu > 1.25 * up) return;
    // Behind a menu the tries are sooner, and leave those for play alone.
    if (this.calm) {
      if (this.calmFails >= CALM_WAIT.length || now - this.fallAt < CALM_WAIT[this.calmFails]) return;
    } else if (this.fails >= TRIAL_WAIT.length || now < this.tryAt) return;
    this.rung--;
    this.trialEnd = now + TRIAL_MS;
    this.trialCalm = this.calm;
    this.trialFrames = -1; // the first gap still belongs to the old rate
    this.trialLate = this.trialSum = 0;
    this.histN = 0;
  }

  private trialFailed(now: number): void {
    this.endTrial();
    if (this.trialCalm) this.calmFails++;
    else this.fails++;
    this.fell(now);
  }

  private endTrial(): void {
    if (this.trialEnd > 0) this.rung = Math.min(this.rung + 1, this.ladder.length - 1);
    this.trialEnd = 0;
  }

  private fell(now: number): void {
    this.fallAt = now;
    this.tryAt = now + TRIAL_WAIT[Math.min(this.fails, TRIAL_WAIT.length - 1)];
    this.stuck = 0;
    this.clearTiming();
  }

  /**
   * Follows the screen's refresh. Faster than believed: simply adopt it once it has lasted. Slower:
   * either another screen, a browser limit, or a GPU that takes just as long every time, and only a
   * left-out frame can tell. Returns true if the cadence changed.
   */
  private screenChanged(now: number, n: number, fast: boolean, settled: boolean): boolean {
    const R = this.refresh;
    if (this.capped && R < SLOW_SCREEN) {
      this.fastRun = fast ? this.fastRun + 1 : 0;
      if (this.fastRun >= 2) {
        this.capped = false;
        this.fastRun = 0;
        this.tryAt = now + Math.min(10000 * 3 ** (this.caps - 1), TRIAL_WAIT[2]);
        this.clearTiming();
        return true;
      }
    }
    const g = this.estimate(n, 0.1);
    if (g <= 0) return false;

    // A lifted limit shows even behind a slow GPU; otherwise only a clear and lasting change counts.
    const limited = R >= SLOW_SCREEN;
    if (g < 0.985 * R && g > 4 && this.support >= (limited ? 0.25 : 0.8)) {
      this.faster = Math.abs(g / this.fasterGap - 1) < 0.02 ? this.faster + 1 : 1;
      this.fasterGap = g;
      if (this.faster >= (limited ? 2 : 3)) {
        this.setScreen(snap(g, 0.012));
        if (limited) {
          this.capped = false;
          this.rung = this.rungFor(36);
          this.tryAt = now + TRIAL_MS;
        }
        return true;
      }
      return false;
    }
    this.faster = 0;

    if (limited) {
      this.capRun = g < 1.015 * R ? this.capRun + 1 : 0;
      if (this.capRun >= 3) this.capped = true;
      return false;
    }
    if (this.pace !== 'auto' || this.frozen || this.trialEnd > 0 || !settled) return false;
    // Nothing to find out if the current cadence is even on the slower screen as well.
    const P = this.period;
    const even = g >= SLOW_SCREEN ? P >= SLOW_SCREEN : Math.abs(P / g - Math.round(P / g)) < 0.05 && P > 0.95 * g;
    const known = this.slowGap > 0 && Math.abs(g / this.slowGap - 1) < 0.15;
    if (g < 1.015 * R || this.support < 0.9 || even || known) {
      this.suspect = this.votes = 0;
      return false;
    }
    this.suspectGap = g;
    if (++this.suspect < 2) return false;
    if (this.votes < 2) {
      this.probe = 1;
      return false;
    }
    this.suspect = this.votes = 0;
    if (g < SLOW_SCREEN) {
      this.setScreen(snap(g, 0.012));
      return true;
    }
    this.capped = true;
    this.caps++;
    this.rung = this.rungFor(36);
    this.fallAt = now;
    this.stuck = 0;
    this.clearTiming();
    return true;
  }

  private probeResult(gap: number): void {
    this.probe = 0;
    if (gap < 0.85 * this.suspectGap) {
      this.slowGap = this.suspectGap;
      this.suspect = this.votes = 0;
    } else this.votes++;
  }

  /** Centre of the fastest group holding at least `min` of the last n gaps between calls (0 = none). */
  private estimate(n: number, min: number): number {
    const c = this.calls;
    n = Math.min(n, this.callN, c.length);
    if (n < 4) return 0;
    for (let i = 0; i < n; i++) this.sorted[i] = c[(this.callN - 1 - i) % c.length];
    const s = this.sorted.subarray(0, n).sort();
    for (let q = min; q < 0.55; q += 0.2) {
      let m = s[Math.floor(q * n)];
      let hits = 0;
      for (let it = 0; it < 8; it++) {
        let sum = 0;
        hits = 0;
        for (let i = 0; i < n; i++) {
          if (Math.abs(s[i] - m) > 0.22 * m) continue;
          sum += s[i];
          hits++;
        }
        if (hits === 0) break;
        m = sum / hits;
      }
      this.support = hits / n;
      if (this.support < min) continue;
      if (m >= SLOW_SCREEN) {
        // Gaps of one and a half give away a screen twice as fast behind a slow GPU.
        let half = 0;
        for (let i = 0; i < n; i++) if (Math.abs(s[i] / m - 1.5) < 0.12) half++;
        if (half >= 0.1 * n) return m / 2;
      }
      return m;
    }
    return 0;
  }

  /** New refresh. Starts at the top rate, or (`top` false) at the nearest one not faster than now. */
  private setScreen(gap: number, top = false): void {
    const was = this.period;
    this.endTrial();
    this.refresh = gap;
    this.ladder = rateLadder(gap, this.maxFps);
    this.rung = this.capped ? this.rungFor(36) : 0;
    if (!top) while (this.rung < this.ladder.length - 1 && this.period < 0.9 * was) this.rung++;
    this.slotAt = this.lastCall;
    this.faster = this.capRun = 0;
    this.clearTiming();
  }

  /** Slowest rung whose period is at most `ms`. */
  private rungFor(ms: number): number {
    let r = 0;
    while (r < this.ladder.length - 1 && this.ladder[r + 1] * this.refresh <= ms) r++;
    return r;
  }

  private gpuP90(): number {
    const n = Math.min(this.gpuN, this.gpu.length);
    if (n < 20 || this.gpuAge > 3) return -1;
    this.gpuSort.set(this.gpu);
    return this.gpuSort.subarray(0, n).sort()[Math.floor(n * 0.9)];
  }

  private setSize(s: number): void {
    if (Math.abs(s - this.size) < 1e-6) return;
    this.size = s;
    this.gpuN = 0;
    this.onScale?.(s);
  }

  /** Forget the running late counts; the next SETTLE_MS do not count. */
  private clearTiming(): void {
    this.needSettle = true;
    this.histN = 0;
    this.suspect = this.votes = this.probe = this.slowGap = 0;
    this.secCalls = this.secFast = this.secFrames = this.secLate = this.secSum = 0;
  }
}
