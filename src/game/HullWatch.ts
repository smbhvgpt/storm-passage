/**
 * Tells the player when, and why, the hull is being lost. Fed a few times a second with the running
 * passage, it returns at most one short alert at a time: a strike on the rocks and the big wave are
 * always reported, slamming only when it really costs hull (ordinary slams are free and silent).
 */
export type HullCause = 'sea' | 'rocks' | 'wave';

/** What the watch reads (Passage has it). */
export interface HullState {
  /** Hull integrity 1..0. */
  hull: number;
  /** Hull lost so far by cause, as fractions of a sound hull. */
  readonly lost: Readonly<Record<HullCause, number>>;
  /** Name of the last landmark struck. */
  struck: string;
}

export interface HullAlert {
  text: string;
  /** What to do about it ('' = nothing useful to add). */
  advice: string;
  /** Hull lost, as a fraction (0 = not about one particular loss). */
  lost: number;
}

/** A blow is reported this long after it lands, so that the whole of it is counted (s). */
const SETTLE = 0.3;
/** At least this long between two reports about the same rocks (s). */
const ROCKS_AGAIN = 4;
/** Slamming is reported when it costs this much within SEA_WINDOW seconds ... */
const SEA_LOSS = 0.025;
const SEA_WINDOW = 10;
/** ... or, once, when it has cost this much altogether. */
const SEA_FIRST = 0.05;
const SEA_AGAIN = 18;
const LOW = 0.3;
const NEARLY_GONE = 0.12;

export class HullWatch {
  private t = 0;
  private readonly seen: Record<HullCause, number> = { sea: 0, rocks: 0, wave: 0 };
  /** Rocks / wave: loss not yet reported, and when it may be. */
  private rocks = 0;
  private rocksAt = 0;
  private rocksLast = -Infinity;
  private wave = 0;
  private waveAt = 0;
  /** Recent losses to the sea: [time, amount] pairs. */
  private sea: [number, number][] = [];
  private seaLast = -Infinity;
  private seaTold = false;
  private lowTold = false;
  private goneTold = false;

  update(dt: number, s: HullState): HullAlert | null {
    this.t += dt;
    const t = this.t;
    const rocks = s.lost.rocks - this.seen.rocks;
    const wave = s.lost.wave - this.seen.wave;
    const sea = s.lost.sea - this.seen.sea;
    this.seen.rocks = s.lost.rocks;
    this.seen.wave = s.lost.wave;
    this.seen.sea = s.lost.sea;
    if (rocks > 0) {
      if (this.rocks === 0) this.rocksAt = Math.max(t + SETTLE, this.rocksLast + ROCKS_AGAIN);
      this.rocks += rocks;
    }
    if (wave > 0) {
      if (this.wave === 0) this.waveAt = t + SETTLE;
      this.wave += wave;
    }
    if (sea > 0) this.sea.push([t, sea]);
    while (this.sea.length > 0 && this.sea[0][0] < t - SEA_WINDOW) this.sea.shift();
    if (s.hull <= 0) return null; // the end card says it

    if (this.rocks > 0 && t >= this.rocksAt) {
      const again = t - this.rocksLast < ROCKS_AGAIN * 2.5;
      const on = s.struck.replace(/^Wreck/, 'the wreck');
      const a = { text: again ? `Grinding on ${on}` : `Struck ${on}`, advice: again ? 'Go astern to get clear' : '', lost: this.rocks };
      this.rocks = 0;
      this.rocksLast = t;
      return a;
    }
    if (this.wave > 0 && t >= this.waveAt) {
      const a = { text: 'The big wave broke over you', advice: '', lost: this.wave };
      this.wave = 0;
      return a;
    }
    if (!this.goneTold && s.hull < NEARLY_GONE) {
      this.goneTold = this.lowTold = true;
      return { text: 'Hull nearly gone', advice: 'Slow right down', lost: 0 };
    }
    if (!this.lowTold && s.hull < LOW) {
      this.lowTold = true;
      this.seaLast = t;
      return { text: 'Taking on water', advice: 'Ease off the throttle into the waves', lost: 0 };
    }
    let recent = 0;
    for (const e of this.sea) recent += e[1];
    if (t - this.seaLast >= SEA_AGAIN && (recent >= SEA_LOSS || (!this.seaTold && s.lost.sea >= SEA_FIRST))) {
      const first = !this.seaTold && recent < SEA_LOSS;
      this.seaTold = true;
      this.seaLast = t;
      this.sea.length = 0;
      return { text: 'Slamming into the waves', advice: 'Ease off the throttle', lost: first ? s.lost.sea : recent };
    }
    return null;
  }
}
