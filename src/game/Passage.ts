/**
 * The passage game mode: today's orders ("make <Lighthouse> before nightfall"), a game clock that
 * runs from 17:00 to nightfall, hull damage from slams, green water and rocks, the three endings, stats,
 * a Wordle-style share text, and per-storm results kept in localStorage.
 *
 * Pure logic: no three.js, no DOM (localStorage is optional), so it runs under node in the tests.
 */
import { LANDMARKS, type LandmarkDef } from '../world/layout';
import type { HullCause } from './HullWatch';
import { bearingDeg, formatDistance, NM } from './nav';
import { makeRng, stormSeed } from './seed';

export type PassageMode = 'daily' | 'free';
export type Difficulty = 'pilot' | 'navigator';
export type PassageState = 'ready' | 'underway' | 'arrived' | 'foundered' | 'nightfall';
export type Outcome = 'arrived' | 'foundered' | 'nightfall';

export interface PassagePlan {
  storm: number;
  seed: number;
  destId: string;
  destName: string;
  destCharacteristic: string;
  dest: { x: number; z: number };
  start: { x: number; z: number };
  /** Boat heading (rad, direction (sin h, cos h)) to pass to physics.reset. */
  startYaw: number;
  /** Compass bearing (deg) from the start to the destination: the plotted course. */
  courseBearing: number;
  /** Start-to-destination distance (m). */
  distance: number;
  /** Real seconds from start() until nightfall. */
  timeLimit: number;
}

export interface PassageStats {
  whales: number;
  breaches: number;
  rogues: number;
  roguesSurvived: number;
  jellies: number;
  monster: 'none' | 'seen' | 'survived';
  charted: string[];
  maxSlam: number;
  slams: number;
}

export interface PassageEvent {
  kind: 'whale' | 'breach' | 'rogue' | 'monster' | 'jellies';
  phase: 'warn' | 'start' | 'end';
}

export interface PassageResult {
  outcome: Outcome;
  /** Seconds from start to the ending. */
  time: number;
  /** Hull fraction left, 0..1. */
  hull: number;
  difficulty: Difficulty;
}

/**
 * Assumed typical cruise speed (m/s). BoatPhysics: THRUST 170 kN gives ~26 kn flat out and
 * ~18 kn at half in a flat sea; in the 6 m sea with course changes a player averages roughly
 * 9 m/s (~17.5 kn), which is also the speed main.ts gives the boat at the start.
 */
export const CRUISE_SPEED = 9;
/** Arrival radius (m) round the destination (its islet is ~20-50 m in radius). */
export const ARRIVAL_RADIUS = 260;
const MIN_LIMIT = 7 * 60;
const MAX_LIMIT = 15 * 60;
const MIN_DEST = 3300;
const MAX_DEST = 6000;
/** Game clock: 17:00 at the start, 18:45 (nightfall) at timeLimit. */
const CLOCK_START_MIN = 17 * 60;
const CLOCK_SPAN_MIN = 105;

const RESULTS_KEY = 'storm-passage.results.v1';

const clamp = (v: number, a: number, b: number): number => (v < a ? a : v > b ? b : v);
const smoothstep = (a: number, b: number, x: number): number => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

/** Lighthouses eligible as a destination (3.3-6 km from the start; Skerrow is too close). */
export function destinationCandidates(): LandmarkDef[] {
  return LANDMARKS.filter((l) => {
    const d = Math.hypot(l.x, l.z);
    return l.kind === 'lighthouse' && l.id !== 'skerrow' && d >= MIN_DEST && d <= MAX_DEST;
  });
}

/** Raw destination index for a storm (first rng draw). */
function rawPick(storm: number, n: number): number {
  return Math.min(n - 1, Math.floor(makeRng(stormSeed(storm))() * n));
}

/**
 * Destination index for a storm, never the same lighthouse two days running: walk forward from a
 * fixed point a month back (deterministic, cheap), bumping any repeat of the previous day's pick.
 */
function pickDest(storm: number, n: number): number {
  if (n < 2) return 0;
  let prev = -1;
  let pick = 0;
  for (let s = Math.max(1, storm - 30); s <= storm; s++) {
    pick = rawPick(s, n);
    if (pick === prev) {
      const r = makeRng(stormSeed(s) ^ 0x5bd1e995);
      pick = (pick + 1 + Math.floor(r() * (n - 1))) % n;
    }
    prev = pick;
  }
  return pick;
}

/** Real seconds until nightfall for a passage of `distance` metres. */
export function timeLimitFor(distance: number): number {
  return clamp(distance / (0.7 * CRUISE_SPEED) + 90, MIN_LIMIT, MAX_LIMIT);
}

/** Today's orders, deterministic from the storm number. */
export function planPassage(storm: number): PassagePlan {
  const seed = stormSeed(storm);
  const cands = destinationCandidates();
  const d = cands[pickDest(storm, cands.length)];
  const rng = makeRng(seed ^ 0x27d4eb2f);
  rng();
  const start = { x: 0, z: 0 };
  const dx = d.x - start.x;
  const dz = d.z - start.z;
  const distance = Math.hypot(dx, dz);
  // Start pointing 60-150 deg off the course, either side: the player has to find it.
  const offset = ((60 + 90 * rng()) * Math.PI) / 180;
  const side = rng() < 0.5 ? -1 : 1;
  const hDest = Math.atan2(dx, dz);
  let startYaw = hDest + side * offset;
  startYaw = Math.atan2(Math.sin(startYaw), Math.cos(startYaw));
  return {
    storm,
    seed,
    destId: d.id,
    destName: d.name,
    destCharacteristic: d.characteristic,
    dest: { x: d.x, z: d.z },
    start,
    startYaw,
    courseBearing: bearingDeg(dx, dz),
    distance,
    timeLimit: timeLimitFor(distance),
  };
}

/** Nearest landmark to a world position, with its distance (m). */
export function nearestLandmark(x: number, z: number): { mark: LandmarkDef; dist: number } {
  let best = LANDMARKS[0];
  let bd = Infinity;
  for (const l of LANDMARKS) {
    const d = Math.hypot(l.x - x, l.z - z);
    if (d < bd) {
      bd = d;
      best = l;
    }
  }
  return { mark: best, dist: bd };
}

/** 'Corran Spit Light (Fl(3) W 15s)'. */
export function lightLabel(id: string): string {
  const l = LANDMARKS.find((m) => m.id === id);
  if (!l) return id;
  return l.characteristic && l.characteristic !== 'unlit' ? `${l.name} (${l.characteristic})` : l.name;
}

/** m:ss for a duration in seconds. */
export function formatClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// ---- damage model ----
// BoatPhysics slam strength = 0.25 + (impact - 4.2 m/s) / 2.5, capped at 1.5. Measured headless
// (BoatPhysics + CpuOcean, 5 min per case) the hull slams 20-50 times a minute in this sea at any
// heading; what changes with throttle is how hard: mean/p90 strength 0.59/0.92 at 0.3 throttle head
// to sea, 0.69/1.13 at 0.6 quartering in, 0.98/1.5 (pinned at the cap) at full throttle head to sea.
// So damage is strongly convex: ordinary slams (< 0.7) are free, the hard ones count.
// Per 10 min: 0.3 throttle head-on ~9%, 0.6 quartering ~21%, full quartering ~65%, full head-on ~86%.
// The monster crest (EncounterDirector.monsterImpact, 0.8-2.0) adds 8-32% (see monsterDamage), once per
// wall: a wall throws 2-3 breaking crests over the boat, and only the hardest of them is charged.
/** Hull fraction lost per slam of strength s. 0.7 -> 0, 1.0 -> 0.1%, 1.2 -> 0.35%, 1.5 -> 1.15%. */
export function slamDamage(s: number): number {
  const x = Math.max(0, s - 0.7);
  return 0.02 * x * x * Math.sqrt(x);
}
/** Slams within this window count once (the hardest of them). */
const SLAM_GRACE = 1.0;
/** Green water: one sample per window, so a deck awash costs at most ~0.5%/s. */
const GREEN_WINDOW = 0.5;
const GREEN_DAMAGE = 0.0025;

/**
 * Hull fraction lost to the monster crest. strength 0.8-2.0 -> 20-34% taken badly; taken bow-on
 * (bowOn = cos of the angle between the bow and the way to the oncoming wave, 1 = head-on) at low
 * speed it drops to ~40% of that. Without bowOn/speed it simply scales with strength.
 */
export function monsterDamage(strength: number, speed?: number, bowOn?: number): number {
  const base = 0.2 + 0.12 * clamp((strength - 0.8) / 1.2, 0, 1);
  if (speed === undefined || bowOn === undefined) return base;
  const head = smoothstep(0.5, 0.92, bowOn);
  const slow = 1 - smoothstep(4, 9, speed);
  return base * (1 - 0.6 * head * slow);
}

/**
 * Hull fraction lost striking rocks, a wreck or a platform leg at `v` m/s (the speed into it, so a
 * glancing blow is cheap). A nudge is free; 3 m/s (6 kn) -> 4%, 5 m/s -> 12%, 20 kn -> 44%, capped at 60%.
 */
export function rockDamage(v: number): number {
  return Math.min(0.6, 0.014 * Math.pow(Math.max(0, v - 1), 1.55));
}
/** Contacts within this window count once (the hardest of them). */
const ROCK_GRACE = 1.5;
/** Grinding along the rocks costs at least this much per window (~0.5%/s). */
const ROCK_SCRAPE = 0.0075;
/** Contact softer than this (m/s) does nothing. */
const ROCK_TOUCH = 0.3;

// ---- storage ----
type ResultsMap = Record<string, PassageResult>;

function storage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

const RANK: Record<Outcome, number> = { arrived: 2, nightfall: 1, foundered: 0 };
/** True if result a is better than b (arrived > nightfall > foundered; then faster, then more hull). */
function better(a: PassageResult, b: PassageResult): boolean {
  if (RANK[a.outcome] !== RANK[b.outcome]) return RANK[a.outcome] > RANK[b.outcome];
  if (a.outcome === 'arrived' && Math.abs(a.time - b.time) > 0.5) return a.time < b.time;
  return a.hull > b.hull;
}

export class Passage {
  readonly plan: PassagePlan;
  readonly mode: PassageMode;
  difficulty: Difficulty;
  state: PassageState = 'ready';
  /** Seconds underway. */
  elapsed = 0;
  /** Hull integrity, 1 (sound) -> 0 (foundered). */
  hull = 1;
  readonly stats: PassageStats = {
    whales: 0, breaches: 0, rogues: 0, roguesSurvived: 0, jellies: 0, monster: 'none', charted: [], maxSlam: 0, slams: 0,
  };
  onEnd: ((p: Passage) => void) | null = null;
  /** The best stored result for this storm before this run ended (daily mode), for the end card. */
  previousBest: PassageResult | null = null;
  /** Hull lost so far, by cause (HullWatch turns it into the warnings on screen). */
  readonly lost: Record<HullCause, number> = { sea: 0, rocks: 0, wave: 0 };
  /** The last landmark struck. */
  struck = '';

  private dist: number;
  private maxProgress = 0;
  private boatX = 0;
  private boatZ = 0;
  private graceT = 0;
  private graceDmg = 0;
  private greenT = 0;
  private rockT = 0;
  private rockDmg = 0;
  private rogueActive = false;
  private monsterActive = false;
  /** Damage already charged for the current monster wall (only its hardest crest counts). */
  private monsterDmg = 0;

  constructor(plan: PassagePlan, mode: PassageMode, difficulty: Difficulty = 'pilot') {
    this.plan = plan;
    this.mode = mode;
    this.difficulty = difficulty;
    this.boatX = plan.start.x;
    this.boatZ = plan.start.z;
    this.dist = plan.distance;
  }

  get ended(): boolean {
    return this.state === 'arrived' || this.state === 'foundered' || this.state === 'nightfall';
  }
  /** 0..1 of the time to nightfall used. */
  get timeFraction(): number {
    return clamp(this.elapsed / this.plan.timeLimit, 0, 1);
  }
  /** Game clock 'HH:MM': 17:00 at the start, 18:45 at nightfall. */
  get clockText(): string {
    const m = Math.floor(CLOCK_START_MIN + (CLOCK_SPAN_MIN * this.elapsed) / this.plan.timeLimit);
    return `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  }
  /** 1 by day, easing to 0 at nightfall (flat for the first 40%). Always 1 in free sail. */
  get daylight(): number {
    if (this.mode === 'free') return 1;
    return 1 - smoothstep(0.4, 1, this.timeFraction);
  }
  /** 0..1 along the course (1 - remaining / initial distance), never decreasing. */
  get progress(): number {
    return this.maxProgress;
  }
  /** Metres from the boat to the destination. */
  get distanceToDest(): number {
    return this.dist;
  }
  /** Compass bearing (deg) from the boat to the destination. */
  get bearingToDest(): number {
    return bearingDeg(this.plan.dest.x - this.boatX, this.plan.dest.z - this.boatZ);
  }
  /** Seconds left before nightfall. */
  get timeLeft(): number {
    return Math.max(0, this.plan.timeLimit - this.elapsed);
  }

  start(): void {
    if (this.state === 'ready') this.state = 'underway';
  }

  update(dt: number, boatX: number, boatZ: number, _boatSpeed = 0): void {
    // Once ended, position and distance freeze with the end card (the share text must match it).
    if (this.ended) return;
    this.boatX = boatX;
    this.boatZ = boatZ;
    this.dist = Math.hypot(this.plan.dest.x - boatX, this.plan.dest.z - boatZ);
    if (this.state !== 'underway') return;
    const step = Number.isFinite(dt) ? clamp(dt, 0, 0.25) : 0;
    this.elapsed += step;
    this.graceT -= step;
    this.greenT -= step;
    this.rockT -= step;
    const p = clamp(1 - this.dist / Math.max(1, this.plan.distance), 0, 1);
    if (p > this.maxProgress) this.maxProgress = p;
    if (this.mode === 'free') return;
    if (this.hull <= 0) this.finish('foundered');
    else if (this.dist <= ARRIVAL_RADIUS) {
      this.maxProgress = 1;
      this.finish('arrived');
    } else if (this.elapsed >= this.plan.timeLimit) this.finish('nightfall');
  }

  /** A bow slam (BoatPhysics SlamEvent.strength). Slams within 1 s count once, at the hardest. */
  addSlam(strength: number): void {
    if (this.state !== 'underway' || !(strength > 0)) return;
    this.stats.slams++;
    if (strength > this.stats.maxSlam) this.stats.maxSlam = strength;
    const d = slamDamage(strength);
    if (this.graceT > 0) {
      if (d > this.graceDmg) {
        this.damage(d - this.graceDmg, 'sea');
        this.graceDmg = d;
      }
      return;
    }
    this.graceT = SLAM_GRACE;
    this.graceDmg = d;
    this.damage(d, 'sea');
  }

  /** Green water on deck (summed GreenWaterEvent.amount, metres over the deck edge). */
  addGreenWater(amount: number): void {
    if (this.state !== 'underway' || !(amount > 0) || this.greenT > 0) return;
    this.greenT = GREEN_WINDOW;
    this.damage(GREEN_DAMAGE * Math.min(1, amount), 'sea');
  }

  /** Contact with a landmark: `speed` into it (m/s, Landmarks.repel), called on every frame of contact. */
  addRock(speed: number, name: string): void {
    if (this.state !== 'underway' || !(speed > ROCK_TOUCH)) return;
    const d = Math.max(ROCK_SCRAPE, rockDamage(speed));
    if (this.rockT <= 0) {
      this.rockT = ROCK_GRACE;
      this.rockDmg = 0;
    }
    if (d <= this.rockDmg) return;
    this.struck = name;
    this.damage(d - this.rockDmg, 'rocks');
    this.rockDmg = d;
  }

  /**
   * A monster crest landing on the boat (EncounterDirector.monsterImpact). See monsterDamage. One wall
   * is charged once, at its hardest crest: later crests of the same wall add only the excess.
   * The allowance resets when the next monster is announced (note({kind:'monster', phase:'warn'})).
   */
  addMonsterImpact(strength: number, boatSpeed?: number, bowOn?: number): void {
    if (this.state !== 'underway' || !(strength > 0)) return;
    if (this.stats.monster === 'none') this.stats.monster = 'seen';
    if (strength > this.stats.maxSlam) this.stats.maxSlam = strength;
    const d = monsterDamage(strength, boatSpeed, bowOn);
    if (d > this.monsterDmg) {
      this.damage(d - this.monsterDmg, 'wave');
      this.monsterDmg = d;
    }
  }

  /** Encounter notifications (from the encounter director / radio). */
  note(e: PassageEvent): void {
    // A new wall: its hardest crest will be charged afresh (also after the passage has ended).
    if (e.kind === 'monster' && e.phase === 'warn') this.monsterDmg = 0;
    // The end card and share text show the stats as they stood at the ending.
    if (this.state !== 'underway') return;
    const s = this.stats;
    switch (e.kind) {
      case 'whale':
        if (e.phase === 'start') s.whales++;
        break;
      case 'breach':
        if (e.phase === 'start') s.breaches++;
        break;
      case 'jellies':
        if (e.phase === 'start') s.jellies++;
        break;
      case 'rogue':
        if (e.phase === 'start') {
          s.rogues++;
          this.rogueActive = true;
        } else if (e.phase === 'end' && this.rogueActive) {
          this.rogueActive = false;
          if (this.hull > 0) s.roguesSurvived++;
        }
        break;
      case 'monster':
        if (e.phase === 'warn' || e.phase === 'start') {
          if (s.monster === 'none') s.monster = 'seen';
          if (e.phase === 'start') this.monsterActive = true;
        } else if (e.phase === 'end' && (this.monsterActive || s.monster === 'seen') && this.hull > 0) {
          this.monsterActive = false;
          s.monster = 'survived';
        }
        break;
    }
  }

  /** A landmark charted during this passage. */
  charted(id: string): void {
    if (this.state !== 'underway') return;
    if (!this.stats.charted.includes(id)) this.stats.charted.push(id);
  }

  /** The one-line outcome: 'Made Corran Spit Light', 'Nightfall, 0.8 nm short of …', … */
  outcomeLine(): string {
    const name = this.plan.destName;
    if (this.state === 'arrived') return `Made ${name}`;
    if (this.state === 'nightfall') return `Nightfall, ${formatDistance(Math.max(0, this.dist - ARRIVAL_RADIUS))} short of ${name}`;
    if (this.state === 'foundered') {
      const n = nearestLandmark(this.boatX, this.boatZ);
      if (n.dist < 1200) return `Lost at sea off ${n.mark.name}`;
      return `Lost at sea, ${formatDistance(Math.max(0, this.dist - ARRIVAL_RADIUS))} short of ${name}`;
    }
    return `Bound for ${name}`;
  }

  /** Encounter tally for the share text / end card, e.g. '🐋×2  🌊 rogue survived  🌊🌊 the wall'. */
  encounterLine(emoji = true): string {
    const s = this.stats;
    const parts: string[] = [];
    const whales = s.whales + s.breaches;
    if (whales > 0) parts.push(emoji ? `🐋×${whales}` : `${whales} whale${whales > 1 ? 's' : ''}`);
    if (s.rogues > 0) {
      const sv = s.roguesSurvived > 0 ? 'survived' : this.hull > 0 ? 'met' : 'lost';
      const r = s.rogues > 1 ? `${s.rogues} rogues` : 'rogue';
      parts.push(emoji ? `🌊 ${r} ${sv}` : `${r} ${sv}`);
    }
    if (s.monster !== 'none') {
      const w = s.monster === 'survived' ? 'the wall' : this.hull > 0 ? 'saw the wall' : 'the wall';
      parts.push(emoji ? `🌊🌊 ${w}` : w);
    }
    if (s.jellies > 0 && emoji) parts.push('✨');
    return parts.join(emoji ? '  ' : ' · ');
  }

  /** Wordle-style result to copy or share. */
  shareText(url: string): string {
    const lines: string[] = [];
    lines.push(this.mode === 'free' ? 'Storm Passage ⛈ free sail' : `Storm Passage #${this.plan.storm} ⛈`);
    lines.push(`${this.outcomeLine()} · ${formatClock(this.elapsed)} · ${this.difficulty}`);
    const pct = Math.round(clamp(this.hull, 0, 1) * 100);
    const filled = Math.round(pct / 10);
    lines.push(`Hull ${'▰'.repeat(filled)}${'▱'.repeat(10 - filled)} ${pct}%`);
    const enc = this.encounterLine(true);
    if (enc) lines.push(enc);
    if (url) lines.push(url);
    return lines.join('\n');
  }

  /** The stored result of this run (once ended), or null. */
  result(): PassageResult | null {
    if (!this.ended) return null;
    return { outcome: this.state as Outcome, time: Math.round(this.elapsed * 10) / 10, hull: Math.round(this.hull * 1000) / 1000, difficulty: this.difficulty };
  }

  private damage(d: number, cause: HullCause): void {
    if (!(d > 0)) return;
    this.lost[cause] += Math.min(d, this.hull);
    this.hull = Math.max(0, this.hull - d);
    if (this.mode === 'daily' && this.hull <= 0 && this.state === 'underway') this.finish('foundered');
  }

  private finish(o: Outcome): void {
    if (this.state !== 'underway') return;
    this.state = o;
    if (this.mode === 'daily') {
      const all = Passage.loadResults();
      this.previousBest = all[String(this.plan.storm)] ?? null;
      const r = this.result();
      if (r && (!this.previousBest || better(r, this.previousBest))) {
        all[String(this.plan.storm)] = r;
        Passage.saveResults(all);
      }
    }
    const cb = this.onEnd;
    if (cb) cb(this);
  }

  // ---- persisted results ----
  /** storm number (as string) -> best result for that storm. */
  static loadResults(): ResultsMap {
    const s = storage();
    if (!s) return {};
    try {
      const v = JSON.parse(s.getItem(RESULTS_KEY) ?? '{}') as unknown;
      return v && typeof v === 'object' ? (v as ResultsMap) : {};
    } catch {
      return {};
    }
  }

  static saveResults(r: ResultsMap): void {
    const s = storage();
    if (!s) return;
    try {
      s.setItem(RESULTS_KEY, JSON.stringify(r));
    } catch {
      /* private mode / quota: results just aren't kept */
    }
  }

  /** Best stored result for a storm, or null. */
  static resultFor(storm: number): PassageResult | null {
    return Passage.loadResults()[String(storm)] ?? null;
  }

  /**
   * Consecutive storms arrived, counting back from `current` (or from the day before, if
   * `current` has no arrival yet, so an unplayed today doesn't break the streak).
   */
  static streak(current?: number): number {
    const r = Passage.loadResults();
    const keys = Object.keys(r).map(Number).filter((n) => Number.isFinite(n));
    if (keys.length === 0) return 0;
    let n = current ?? Math.max(...keys);
    if (r[String(n)]?.outcome !== 'arrived') n--;
    let count = 0;
    while (n >= 1 && r[String(n)]?.outcome === 'arrived') {
      count++;
      n--;
    }
    return count;
  }
}

/** Distance in whole metres for very short ranges, nm otherwise (end card detail). */
export function formatRange(m: number): string {
  return m < 0.25 * NM ? `${Math.round(m / 10) * 10} m` : formatDistance(m);
}
