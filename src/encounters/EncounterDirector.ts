import * as THREE from 'three';
import { WIND_DIR } from '../config';
import type { Spray } from '../fx/Spray';
import { bearingDeg } from '../game/nav';
import type { CpuOcean } from '../ocean/CpuOcean';
import { Biolum } from './Biolum';
import { MonsterSpindrift } from './MonsterSpindrift';
import { MonsterWave } from './MonsterWave';
import { RogueWave } from './RogueWave';
import { rogueField, type WavePacket } from './rogueField';
import { Whale, type WhaleMode } from './Whale';
import { SPECS, type WhaleSpecies } from './whaleGeometry';

/** A fixed place on the sea (world metres), e.g. LANDMARKS from world/layout.ts. */
export interface EncounterPlace {
  id: string;
  kind: string;
  x: number;
  z: number;
}

export interface EncounterDeps {
  /** CPU ocean twin (heights for the whale, jellies and sparks). */
  ocean: CpuOcean;
  /** Spray system for the breach splash (optional). */
  spray?: Pick<Spray, 'emit'> | null;
  /** Boat length / beam (m) for the hull-stirred bioluminescence. */
  boatLength?: number;
  boatBeam?: number;
  /** RNG seed (timing is deterministic for a given seed and frame sequence). */
  seed?: number;
  /**
   * Fixed places (optional). Whales favour Old Mara Rock (id 'mara'): within 1.5 km of it the whale
   * clock runs 2.5x faster. "Deep water" (where a monster wave may start) is > 900 m from every place.
   */
  landmarks?: readonly EncounterPlace[];
}

/**
 * Something the game layer may want to react to (radio line, compass, passage stats).
 * warn: the telegraph (a whale's blow, a rogue group / monster forming up-sea, a bloom).
 * start: it is here (the whale surfaces, the group reaches the boat). end: passed / subsided / gone.
 */
export interface EncounterEvent {
  kind: 'whale' | 'breach' | 'rogue' | 'monster' | 'jellies';
  phase: 'warn' | 'start' | 'end';
  /** Compass bearing (deg, nav.ts bearingDeg) from the boat: for rogue / monster warn, where it comes FROM. */
  bearing?: number;
  /** Distance from the boat (m). */
  distance?: number;
  /** World point of the cue (the blow, the group's nearest stretch): for panning sound from the camera. */
  x?: number;
  z?: number;
  /** Seeded 0..1 for picking a phrasing (deterministic per storm). */
  variant?: number;
  /** Landmark id when the encounter belongs to a place (e.g. 'mara' for whales on the feeding grounds). */
  place?: string;
  /** True for the session's guaranteed first whale. */
  first?: boolean;
}

/** An approaching hazard for the compass ribbon (updated in place every frame). */
export interface EncounterHazard {
  id: string;
  kind: 'rogue' | 'monster';
  /** Compass bearing (deg) from the boat to the group's nearest stretch. */
  bearing: number;
  /** Distance (m) from the boat to that point. */
  distance: number;
}

/** Whale scheduled to surface: the warning blow first, the body a few seconds later. */
interface WhalePlan {
  active: boolean;
  species: WhaleSpecies;
  mode: WhaleMode;
  n: number;
  pos: THREE.Vector3;
  heading: number;
  blowX: number;
  blowZ: number;
  blowIn: number;
  startIn: number;
  surfIn: number;
  blown: boolean;
  started: boolean;
  surfaced: boolean;
  first: boolean;
  place: string | undefined;
}

const DEG = Math.PI / 180;
const MARA_RANGE = 1500;
const DEEP_CLEARANCE = 900;

/**
 * Rare encounters in the storm sea: rogue wave groups, the very rare monster wave (a ~55 m wall of
 * water seen building on the horizon ~1.5 km off), surfacing / breaching whales, a drifting
 * jellyfish bloom, and (always, subtly) bioluminescent sparks in the hull's churn.
 *
 * Designed, not random: every kind is telegraphed (a whale blows a few seconds before it surfaces;
 * a rogue group or a monster sends a warning as it forms, `onEvent`), the first whale is guaranteed
 * 45-75 s after the helm is taken and surfaces ahead of the bow, whales favour the Old Mara feeding
 * grounds, monsters only rise in deep water (and, on a passage, once, between 50% and 80% of the
 * way), and a rogue never follows a whale within a minute. All timing comes from the seed (the daily
 * storm), so every player of the day's storm sees the same rhythm.
 *
 * `enabled = false` stops new spawns and lets active ones fade out (the rogue packet subsides, the
 * whale sounds, the jellies dim). `hold = true` pauses the encounter clocks (e.g. before the helm is
 * taken, or on the end card). Debug triggers start one immediately (with its warning).
 */
export class EncounterDirector {
  enabled = true;
  /** Pause the spawn clocks (active encounters carry on). The integrator holds until the helm is taken. */
  hold = false;
  readonly rogue = new RogueWave();
  readonly monster = new MonsterWave();
  readonly spindrift: MonsterSpindrift;
  readonly whale: Whale;
  readonly biolum: Biolum;
  /** Seconds until the next spawn attempt of each kind (inspect / tweak while testing). */
  readonly next = { rogue: 0, whale: 0, bloom: 0, monster: 0 };
  /** Encounter events (warn / start / end), called synchronously from update() or a trigger. */
  onEvent: ((e: EncounterEvent) => void) | null = null;
  /** Splash events from this frame (world, strength): append to the wake map's slams, audio, etc. */
  get events(): readonly { world: THREE.Vector3; strength: number }[] {
    return this.evts;
  }
  /** Approaching rogue / monster groups with their compass bearing from the boat (no per-frame allocation). */
  get hazards(): readonly EncounterHazard[] {
    return this.hazardList;
  }
  /** Seconds on the encounter clock (runs while enabled and not held). */
  get clock(): number {
    return this.clk;
  }
  /** Distance (m) from the boat to the nearest place, and whether that counts as deep water. */
  get nearestPlaceDistance(): number {
    return this.nearDist;
  }
  get inDeepWater(): boolean {
    return this.nearDist > DEEP_CLEARANCE;
  }
  /** True while the boat is on the Old Mara feeding grounds (whales come ~2.5x as often). */
  get onFeedingGrounds(): boolean {
    return this.maraDist < MARA_RANGE;
  }
  /**
   * Monster wave sound cues, updated every frame (feed StormAudio.setMonster): roar 0..1 (the
   * group's low roar, swelling from the horizon), crash 0..1 (its breaking crest close by), bearing
   * (world azimuth atan2(dx, dz) from the camera to the nearest stretch of the big crest).
   */
  readonly monsterAudio = { roar: 0, crash: 0, bearing: 0 };
  /** Strength (0 = none) of the boat slamming through the monster's breaking crest this frame. */
  monsterImpact = 0;
  /**
   * Compass bearing (deg) the monster wall comes FROM (the way its crests travel, reversed), valid
   * while a monster is out. Measure bow-on against this, not against the hazard bearing (that points
   * at the group's middle, which is down-sea of the boat once the middle has passed her).
   */
  monsterFrom = 0;

  /**
   * Three seeded streams, so frame-rate- or route-dependent draws never shift the spawn schedule:
   * rng = the schedule (next.* intervals, species / mode picks); rngGeo = geometry (where a whale
   * surfaces, packet shapes; its draw count varies with the boat's track); rngFx = phrasing variants.
   * Purely cosmetic per-frame draws (spindrift) use Math.random.
   */
  private rng = 1;
  private rngGeo = 1;
  private rngFx = 1;
  private time = 0;
  private clk = 0;
  private bloomLeft = 0;
  private bloomLevel = 0;
  private fade = 1;
  private boatPos = new THREE.Vector3();
  private boatVel = new THREE.Vector3();
  private boatHeading = NaN;
  private tmp = new THREE.Vector3();
  private pending: { kind: 'whale'; species: WhaleSpecies; mode: WhaleMode } | null = null;
  private readonly evts: { world: THREE.Vector3; strength: number }[] = [];
  private readonly monsterEvt = { world: new THREE.Vector3(), strength: 0 };
  private readonly camPos = new THREE.Vector3();
  private readonly camFwd = new THREE.Vector3();
  private readonly pd = { x: 0, y: 0, z: 0 };
  private readonly sprayPos = new THREE.Vector3();
  private readonly sprayVel = new THREE.Vector3();
  private boatPhase = NaN;

  // Design state.
  private firstWhalePending = true;
  private maraAnnounced = false;
  private lastWhaleAt = -1e9;
  private passage: number | null = null;
  private passageMonsterDone = false;
  private nearDist = Infinity;
  private maraDist = Infinity;
  private readonly plan: WhalePlan = {
    active: false, species: 'humpback', mode: 'roll', n: 3, pos: new THREE.Vector3(), heading: 0,
    blowX: 0, blowZ: 0, blowIn: 0, startIn: 0, surfIn: 0, blown: false, started: false, surfaced: false, first: false, place: undefined,
  };
  private whaleLive = false;
  private whaleKind: 'whale' | 'breach' = 'whale';
  /** 0 none, 1 approaching (warned), 2 at the boat (started), 3 passed (ended, packet still fading). */
  private rogueStage = 0;
  private monsterStage = 0;
  private readonly hazardList: EncounterHazard[] = [];
  private readonly hzRogue: EncounterHazard = { id: 'rogue', kind: 'rogue', bearing: 0, distance: 0 };
  private readonly hzMonster: EncounterHazard = { id: 'monster', kind: 'monster', bearing: 0, distance: 0 };
  private readonly near = { x: 0, z: 0, sRel: 0 };

  constructor(scene: THREE.Scene, private deps: EncounterDeps) {
    this.whale = new Whale(scene, deps.ocean, deps.spray ?? null);
    this.biolum = new Biolum(scene, deps.ocean);
    this.spindrift = new MonsterSpindrift(scene, deps.ocean, this.monster);
    this.restart(deps.seed);
  }

  /**
   * Restart the encounter rhythm (new passage / new storm / free sail): reseeds (when given), resets
   * the clocks, re-arms the guaranteed first whale and the passage monster. Active encounters carry on,
   * unless `hard` (a fresh daily passage): then rogue / monster packets stop at once, the whale
   * sounds and any planned whale or bloom is dropped, so the retry's rhythm matches a fresh start.
   */
  restart(seed?: number, hard = false): void {
    if (seed !== undefined) this.deps.seed = seed;
    const s0 = (this.deps.seed ?? 0x51f15e) >>> 0;
    this.rng = s0 || 1;
    this.rngGeo = mix32(s0 ^ 0x68e31da4) || 1;
    this.rngFx = mix32(s0 ^ 0xb5297a4d) || 1;
    if (hard) {
      this.rogue.stop();
      this.monster.stop();
      this.rogueStage = 0;
      this.monsterStage = 0;
      this.hazardList.length = 0;
      this.monsterImpact = 0;
      this.monsterAudio.roar = 0;
      this.monsterAudio.crash = 0;
      this.boatPhase = NaN;
      this.pending = null;
      this.plan.active = false;
      if (this.whale.active) this.whale.dismiss();
      this.bloomLeft = 0;
    }
    this.clk = 0;
    this.firstWhalePending = true;
    this.maraAnnounced = false;
    this.lastWhaleAt = -1e9;
    this.passageMonsterDone = false;
    if (this.plan.active && !this.plan.started) this.plan.active = false;
    // The guaranteed first whale 45-75 s after the helm is taken; then every 2.5-5 min.
    this.next.whale = 45 + this.random() * 30;
    // First rogue group at 3-4.5 min, then every 3.5-7 min.
    this.next.rogue = 180 + this.random() * 90;
    // A bloom after ~1-2 min.
    this.next.bloom = 60 + this.random() * 60;
    // Free sail: the monster first at 5-7 min, then every 10-14 min (a passage uses its progress instead).
    this.next.monster = 300 + this.random() * 120;
  }

  /**
   * Passage pacing: progress 0..1 along today's route, or null for free sail (timers). On a passage
   * the monster rises at most once, when progress is between 0.5 and 0.8 and the boat is in deep
   * water; if that stretch is sailed in shallow water, it does not happen. Going from null to a
   * number (a new passage) re-arms it.
   */
  setPassageProgress(p: number | null): void {
    if (p !== null && !Number.isFinite(p)) return;
    if (p !== null && this.passage === null) this.passageMonsterDone = false;
    this.passage = p;
  }

  /** The schedule stream (spawn intervals, species / mode). */
  random(): number {
    this.rng = xorshift(this.rng);
    return this.rng / 4294967296;
  }

  /** Geometry stream (whale placement, packet shapes). */
  private geo(): number {
    this.rngGeo = xorshift(this.rngGeo);
    return this.rngGeo / 4294967296;
  }

  /** Phrasing-variant stream. */
  private fx(): number {
    this.rngFx = xorshift(this.rngFx);
    return this.rngFx / 4294967296;
  }

  /**
   * Per frame, after cpu.update(t) and before the boat physics step (so it feels the rogue).
   * `boatHeading` (optional, radians, direction (sin h, cos h)) aims the first whale when the boat is
   * barely moving; otherwise the velocity (or the camera's view) is used.
   */
  update(dt: number, time: number, camera: THREE.Camera, boatPos: THREE.Vector3, boatVel: THREE.Vector3, boatHeading?: number): void {
    this.camPos.setFromMatrixPosition(camera.matrixWorld);
    this.camFwd.set(-camera.matrixWorld.elements[8], 0, -camera.matrixWorld.elements[10]);
    this.time = time;
    this.boatPos.copy(boatPos);
    this.boatVel.copy(boatVel);
    this.boatHeading = boatHeading ?? NaN;
    const on = this.enabled;
    this.fade += ((on ? 1 : 0) - this.fade) * Math.min(1, dt / 2.5);
    this.measurePlaces();

    if (on && dt > 0 && !this.hold) {
      this.clk += dt;
      this.next.rogue -= dt;
      this.next.whale -= dt * (this.maraDist < MARA_RANGE ? 2.5 : 1);
      this.next.bloom -= dt;
      this.next.monster -= dt;
      this.pace();
    }
    if (!on && this.plan.active && !this.plan.started) this.plan.active = false;
    if (this.pending && !this.whale.active && !this.plan.active) {
      const p = this.pending;
      this.pending = null;
      this.planWhale(p.species, p.mode, false);
    }
    this.updatePlan(dt);

    this.rogue.update(dt, time, on);
    this.monster.update(dt, time, on);
    this.spindrift.update();
    this.whale.update(dt, on);
    if (this.whaleLive && !this.whale.active) {
      this.whaleLive = false;
      this.emit(this.whaleKind, 'end');
    }
    this.updateMonsterFx(dt);
    this.updateHazards();
    this.evts.length = 0;
    for (const e of this.whale.events) this.evts.push(e);
    if (this.monsterImpact > 0) this.evts.push(this.monsterEvt);

    // Jellies: a sparse background, thick during a bloom.
    if (this.bloomLeft > 0) {
      this.bloomLeft -= dt;
      if (this.bloomLeft <= 0) this.emit('jellies', 'end');
    }
    const target = this.bloomLeft > 0 ? 1 : 0.12;
    this.bloomLevel += (target - this.bloomLevel) * Math.min(1, dt / 8);
    const bl = this.biolum;
    bl.jellyDensity = this.bloomLevel;
    bl.fade = this.fade;
    bl.update(dt, time, boatPos, boatVel, this.deps.boatLength ?? 14, this.deps.boatBeam ?? 4.6);
  }

  /** The spawn rules (clocks already advanced). */
  private pace(): void {
    const n = this.next;
    const deep = this.nearDist > DEEP_CLEARANCE;
    const p = this.passage;

    // Monster. Free sail: timers (deep water only, re-checking every ~20 s). Passage: once, 50-80%.
    if (p === null) {
      if (n.monster <= 0) {
        if (this.rogue.active || this.monster.active) n.monster = 40;
        else if (!deep) n.monster = 20;
        else {
          n.monster = 600 + this.random() * 240;
          this.triggerMonster();
        }
      }
    } else if (!this.passageMonsterDone && p >= 0.5 && p <= 0.8 && deep && !this.monster.active && !this.rogue.active) {
      this.passageMonsterDone = true;
      this.triggerMonster();
    }

    // Rogue groups: never within 60 s of a whale surfacing, nor with the monster about (or due).
    if (n.rogue <= 0) {
      const whaleNear = this.plan.active || this.clk - this.lastWhaleAt < 60;
      const monsterDue = p !== null && !this.passageMonsterDone && p >= 0.45 && p <= 0.8 && deep;
      if (this.rogue.active || this.monster.active || whaleNear || monsterDue) n.rogue = 12 + this.random() * 10;
      else {
        n.rogue = 210 + this.random() * 210;
        this.triggerRogue();
      }
    }

    // Whales: the first one guaranteed (ahead of the bow), then every 2.5-5 min (faster near Mara).
    if (n.whale <= 0) {
      if (this.whale.active || this.plan.active || this.pending || this.monster.active) n.whale = 20 + this.random() * 15;
      else {
        n.whale = 150 + this.random() * 150;
        if (this.firstWhalePending) {
          this.firstWhalePending = false;
          this.planWhale('humpback', 'roll', true);
        } else {
          const sp: WhaleSpecies = this.random() < 0.6 ? 'humpback' : 'fin';
          this.planWhale(sp, this.random() < 0.22 ? 'breach' : 'roll', false);
        }
      }
    }

    if (n.bloom <= 0) {
      n.bloom = 240 + this.random() * 240;
      this.triggerJellies(90 + this.random() * 90);
    }
  }

  /** Start a rogue wave group now (it reaches the boat in ~75 s). Emits a 'warn' with where it comes from. */
  triggerRogue(distance = 650): void {
    this.rogue.start(this.time, this.boatPos, () => this.geo(), distance);
    this.rogueStage = 1;
    this.nearestPoint(rogueField.rogue);
    const nr = this.near;
    this.emit('rogue', 'warn', nr.x, nr.z);
  }

  /**
   * Start a monster wave now, its group centred `distance` m up-sea of the boat (default 1500 m:
   * arrives in ~90-100 s at group speed; it first shows as rising ridges ~1.2-2 km off).
   * Respects the 'encounters' setting (does nothing while encounters are off). Emits a 'warn'.
   */
  triggerMonster(distance = 1500): void {
    if (!this.enabled) return;
    if (this.rogue.active) this.rogue.stop();
    this.boatPhase = NaN;
    this.monster.start(this.time, this.boatPos, () => this.geo(), distance);
    this.monsterStage = 1;
    this.nearestPoint(rogueField.monster);
    const nr = this.near;
    this.emit('monster', 'warn', nr.x, nr.z);
  }

  /** A whale surfaces nearby (roll = breathing sequence, breach = leaps clear), after its warning blow. */
  triggerWhale(species?: WhaleSpecies, mode: WhaleMode = 'roll'): void {
    const sp: WhaleSpecies = species ?? (this.geo() < 0.6 ? 'humpback' : 'fin');
    if (this.whale.active || this.plan.active) {
      // Let the current one sound first, then spawn.
      this.whale.dismiss();
      if (this.plan.active && !this.plan.started) this.plan.active = false;
      this.pending = { kind: 'whale', species: sp, mode };
      return;
    }
    this.planWhale(sp, mode, false);
  }

  triggerBreach(species: WhaleSpecies = 'humpback'): void {
    this.triggerWhale(species, 'breach');
  }

  /** Jellyfish bloom for `seconds`. */
  triggerJellies(seconds = 120): void {
    const was = this.bloomLeft > 0;
    this.bloomLeft = seconds;
    if (!was) this.emit('jellies', 'start');
  }

  // --- Design helpers --------------------------------------------------------------------------

  private emit(kind: EncounterEvent['kind'], phase: EncounterEvent['phase'], x?: number, z?: number, extra?: Partial<EncounterEvent>): void {
    const variant = this.fx();
    const cb = this.onEvent;
    if (!cb) return;
    const e: EncounterEvent = { kind, phase, variant };
    if (x !== undefined && z !== undefined) {
      const dx = x - this.boatPos.x;
      const dz = z - this.boatPos.z;
      e.x = x;
      e.z = z;
      e.bearing = bearingDeg(dx, dz);
      e.distance = Math.hypot(dx, dz);
    }
    if (extra) Object.assign(e, extra);
    cb(e);
  }

  /** Distance to the nearest place and to Old Mara Rock (9 marks: a cheap loop, no allocation). */
  private measurePlaces(): void {
    const lm = this.deps.landmarks;
    let nd = Infinity;
    let md = Infinity;
    if (lm) {
      const bx = this.boatPos.x;
      const bz = this.boatPos.z;
      for (let i = 0; i < lm.length; i++) {
        const l = lm[i];
        const d = Math.hypot(l.x - bx, l.z - bz);
        if (d < nd) nd = d;
        if (l.id === 'mara') md = d;
      }
    }
    this.nearDist = nd;
    this.maraDist = md;
  }

  /** Boat course (radians, atan2(x, z)): the bow when known, else the track, else the camera's view. */
  private course(): number {
    if (Number.isFinite(this.boatHeading)) return this.boatHeading;
    const v = this.boatVel;
    if (Math.hypot(v.x, v.z) > 0.8) return Math.atan2(v.x, v.z);
    const f = this.camFwd;
    if (f.x * f.x + f.z * f.z > 1e-4) return Math.atan2(f.x, f.z);
    return this.geo() * Math.PI * 2;
  }

  /**
   * Choose where and how a whale surfaces and schedule its warning blow 3-5 s before the body breaks
   * the surface. The first whale: a slow humpback roll 160-300 m ahead, within 35 deg of the bow
   * (where the chase camera looks), with a denser blow so it reads at that range.
   */
  private planWhale(species: WhaleSpecies, mode: WhaleMode, first: boolean): void {
    const bp = this.boatPos;
    const bv = this.boatVel;
    const headB = this.course();
    const spd = Math.hypot(bv.x, bv.z);
    const swim = SPECS[species].swimSpeed;
    // Seconds from Whale.start() until the body first breaks the surface (roll: the head starts
    // 22 m short of the first peak and breaks the surface ~9 m before it; breach: ~1.6 s ascent).
    const tSurf = mode === 'roll' ? 13 / swim : 1.6;
    const lead = 3 + this.geo() * 2;
    const startIn = Math.max(0, lead - tSurf);
    const blowIn = Math.max(0, tSurf - lead);
    const tS = startIn + tSurf;
    const n = first ? 3 : 2 + Math.floor(this.geo() * 3);
    const span = mode === 'roll' ? Whale.rollSpan(species, n) : 30;
    const dur = mode === 'roll' ? span / swim : 12;
    const pl = this.plan;
    let px = 0;
    let pz = 0;
    let heading = 0;
    for (let attempt = 0; attempt < 20; attempt++) {
      let bearing: number;
      if (first) {
        // Ahead of where the boat will be when it surfaces.
        const d = 160 + this.geo() * 140;
        bearing = headB + (this.geo() - 0.5) * 2 * 35 * DEG;
        px = bp.x + bv.x * tS + Math.sin(bearing) * d;
        pz = bp.z + bv.z * tS + Math.cos(bearing) * d;
      } else {
        // Somewhere ahead / abeam of the boat's track (where it will be seen), 30-120 m off.
        const d = mode === 'breach' ? 45 + this.geo() * 60 : 30 + this.geo() * 80;
        bearing = headB + (this.geo() - 0.5) * 2.4;
        const lead2 = Math.min(spd, 6) * (mode === 'breach' ? 4 : 10);
        px = bp.x + Math.sin(headB) * lead2 + Math.sin(bearing) * d;
        pz = bp.z + Math.cos(headB) * lead2 + Math.cos(bearing) * d;
      }
      // Swim roughly across the line of sight, either way.
      heading = bearing + (this.geo() < 0.5 ? 1 : -1) * (Math.PI / 2 + (this.geo() - 0.5) * 0.9);
      // Never through the boat: sample the whale's track against the boat's predicted track.
      const fx = Math.sin(heading);
      const fz = Math.cos(heading);
      let ok = true;
      for (let t = 0; t <= dur && ok; t += 1.5) {
        const s = mode === 'roll' ? -22 + swim * t : 0;
        const wx = px + fx * s;
        const wz = pz + fz * s;
        const tb = Math.min(t + startIn, 40);
        const bx = bp.x + bv.x * tb;
        const bz = bp.z + bv.z * tb;
        if (Math.hypot(wx - bx, wz - bz) < 28) ok = false;
      }
      if (ok) break;
      // Out of tries: the guaranteed whale still comes (last candidate); others skip this time.
      if (attempt === 19 && !first) return;
    }
    pl.active = true;
    pl.species = species;
    pl.mode = mode;
    pl.n = n;
    pl.pos.set(px, 0, pz);
    pl.heading = heading;
    // The blow where the head will break the surface (roll: a few metres short of the first peak).
    const back = mode === 'roll' ? 7 : 0;
    pl.blowX = px - Math.sin(heading) * back;
    pl.blowZ = pz - Math.cos(heading) * back;
    pl.blowIn = blowIn;
    pl.startIn = startIn;
    pl.surfIn = tS;
    pl.blown = false;
    pl.started = false;
    pl.surfaced = false;
    pl.first = first;
    let place: string | undefined;
    if (!this.maraAnnounced && this.maraDist < MARA_RANGE) {
      this.maraAnnounced = true;
      place = 'mara';
    }
    pl.place = place;
  }

  private updatePlan(dt: number): void {
    const pl = this.plan;
    if (!pl.active) return;
    pl.blowIn -= dt;
    pl.startIn -= dt;
    pl.surfIn -= dt;
    if (!pl.blown && pl.blowIn <= 0) {
      pl.blown = true;
      this.tmp.set(pl.blowX, this.deps.ocean.heightAt(pl.blowX, pl.blowZ) + 0.4, pl.blowZ);
      this.whale.spout(this.tmp, pl.species === 'fin', pl.first ? 1.7 : 1.2);
      this.lastWhaleAt = this.clk;
      this.emit(pl.mode === 'breach' ? 'breach' : 'whale', 'warn', pl.blowX, pl.blowZ, pl.first || pl.place ? { first: pl.first, place: pl.place } : undefined);
    }
    if (!pl.started && pl.startIn <= 0 && !this.whale.active) {
      pl.started = true;
      this.whale.start(pl.species, pl.mode, pl.pos, pl.heading, pl.n);
      this.whaleLive = true;
      this.whaleKind = pl.mode === 'breach' ? 'breach' : 'whale';
    }
    if (pl.started && !pl.surfaced && pl.surfIn <= 0) {
      // 'start' = the body breaks the surface (after the warning blow).
      pl.surfaced = true;
      this.lastWhaleAt = this.clk;
      if (this.whale.active) this.emit(this.whaleKind, 'start', pl.blowX, pl.blowZ, pl.first ? { first: true } : undefined);
    }
    if (pl.blown && pl.surfaced) pl.active = false;
  }

  /**
   * Nearest stretch of a packet's crest line (its envelope centre, bent like the crests, clamped to
   * the group's lateral extent) to the boat: world point + how far (m) that centre is past the boat
   * (negative while it approaches).
   */
  private nearestPoint(f: WavePacket): void {
    const bp = this.boatPos;
    const dx = f.a.x;
    const dz = f.a.y;
    const sBoat = bp.x * dx + bp.z * dz;
    const lRel0 = -bp.x * dz + bp.z * dx - f.a.w;
    const ext = f.c.y > 0 ? 1.2 / f.c.y : 400;
    const lRel = Math.max(-ext, Math.min(ext, lRel0));
    const s = f.a.z - f.d.y * lRel * lRel;
    const l = f.a.w + lRel;
    const nr = this.near;
    nr.x = dx * s - dz * l;
    nr.z = dz * s + dx * l;
    nr.sRel = s - sBoat; // > 0 once the group's centre is past the boat
  }

  /**
   * Track the rogue / monster groups for the compass and the passage: 'start' when the group is on
   * the boat, 'end' once it has passed her (or subsided).
   */
  private updateHazards(): void {
    const list = this.hazardList;
    list.length = 0;
    // Rogue.
    if (this.rogueStage > 0) {
      if (!this.rogue.active) {
        if (this.rogueStage < 3) this.emit('rogue', 'end');
        this.rogueStage = 0;
      } else if (this.rogueStage < 3) {
        this.nearestPoint(rogueField.rogue);
        const nr = this.near;
        if (this.rogueStage === 1 && nr.sRel > -120) {
          this.rogueStage = 2;
          this.emit('rogue', 'start', nr.x, nr.z);
        }
        if (nr.sRel > 260) {
          this.rogueStage = 3;
          this.emit('rogue', 'end', nr.x, nr.z);
        } else {
          this.fillHazard(this.hzRogue);
          list.push(this.hzRogue);
        }
      }
    }
    // Monster.
    if (this.monsterStage > 0) {
      if (!this.monster.active) {
        if (this.monsterStage < 3) this.emit('monster', 'end');
        this.monsterStage = 0;
      } else if (this.monsterStage < 3) {
        this.nearestPoint(rogueField.monster);
        const nr = this.near;
        if (this.monsterStage === 1 && nr.sRel > -450) {
          this.monsterStage = 2;
          this.emit('monster', 'start', nr.x, nr.z);
        }
        if (nr.sRel > 700) {
          this.monsterStage = 3;
          this.emit('monster', 'end', nr.x, nr.z);
        } else {
          this.fillHazard(this.hzMonster);
          list.push(this.hzMonster);
        }
      }
    }
  }

  private fillHazard(h: EncounterHazard): void {
    const nr = this.near;
    const dx = nr.x - this.boatPos.x;
    const dz = nr.z - this.boatPos.z;
    h.bearing = bearingDeg(dx, dz);
    h.distance = Math.hypot(dx, dz);
  }

  /**
   * Monster wave side effects: spindrift torn off the crest near the boat (spray particles; the far
   * crest is the MonsterSpindrift veil), the slam when the boat goes through the breaking lip, and
   * the sound cues.
   */
  private updateMonsterFx(dt: number): void {
    const a = this.monsterAudio;
    this.monsterImpact = 0;
    const f = rogueField.monster;
    if (!this.monster.active || !(f.b.x > 0.5)) {
      a.roar = 0;
      a.crash = 0;
      this.boatPhase = NaN;
      return;
    }
    const dx = f.a.x;
    const dz = f.a.y;
    const k = f.b.y;
    const white = f.d.z;
    const ampF = Math.min(1, f.b.x / 24);
    const cam = this.camPos;
    // Sound: the roar follows the group (its centre and lateral extent), the crash the nearest crest.
    const sCam = cam.x * dx + cam.z * dz;
    const lCam = -cam.x * dz + cam.z * dx - f.a.w;
    const sigL = 1 / f.c.y;
    const across = Math.exp(-0.25 * (lCam / sigL) * (lCam / sigL));
    const dc = Math.abs(sCam - f.a.z);
    const near = 1 - smooth(200, 2400, dc);
    a.roar = ampF * across * near * Math.sqrt(near);
    // Nearest crest to the camera (along its across line).
    const sRel = sCam - f.a.z + f.d.y * lCam * lCam;
    const m = Math.round((k * sRel + f.b.z) / (Math.PI * 2));
    const sCrest = this.monster.crestS(m, lCam);
    const dCrest = Math.abs(sRel - f.d.y * lCam * lCam - sCrest);
    const crx = dx * (f.a.z + sCrest) - dz * (f.a.w + lCam);
    const crz = dz * (f.a.z + sCrest) + dx * (f.a.w + lCam);
    const ka = k * f.envelopeAt(crx, crz);
    const brk = white * smooth(0.17, 0.26, ka);
    a.crash = brk * (1 - smooth(30, 450, dCrest));
    a.bearing = Math.atan2(crx - cam.x, crz - cam.z);

    // Spindrift near the boat: a few emitters per frame at random points along the nearest crest.
    const sp = this.deps.spray;
    const bp = this.boatPos;
    const sBoat = bp.x * dx + bp.z * dz;
    const lBoat = -bp.x * dz + bp.z * dx - f.a.w;
    if (sp && dt > 0 && white > 0.05) {
      const sRelB = sBoat - f.a.z + f.d.y * lBoat * lBoat;
      const mb = Math.round((k * sRelB + f.b.z) / (Math.PI * 2));
      const d = this.pd;
      for (let i = 0; i < 4; i++) {
        const l = lBoat + (Math.random() - 0.5) * 220;
        const s = this.monster.crestS(mb, l) + (Math.random() - 0.3) * 10;
        const rx = dx * (f.a.z + s) - dz * (f.a.w + l);
        const rz = dz * (f.a.z + s) + dx * (f.a.w + l);
        const kaL = k * f.envelopeAt(rx, rz);
        const str = white * smooth(0.18, 0.27, kaL);
        if (str < 0.05) continue;
        this.deps.ocean.displacementAt(rx, rz, d);
        this.sprayPos.set(rx + d.x, d.y + 0.3, rz + d.z);
        if (this.sprayPos.distanceToSquared(cam) > 260 * 260) continue;
        // Torn off at near the crest's own speed and flung up; the gale (Spray's wind) takes it on.
        const cp = this.monster.crestSpeed * 0.35;
        this.sprayVel.set(dx * cp + WIND_X * 6, 3 + 3 * Math.random(), dz * cp + WIND_Z * 6);
        sp.emit('wake', this.sprayPos, this.sprayVel, Math.min(3, 2.6 * str));
      }
    }

    // The boat through the lip: the carrier phase at the boat (packet-only inversion of its
    // horizontal shift) falls through the whitewater band as the crest overruns her.
    {
      let px = bp.x;
      let pz = bp.z;
      const d = this.pd;
      for (let it = 0; it < 4; it++) {
        d.x = d.y = d.z = 0;
        f.addDisplacement(px, pz, d);
        px = bp.x - d.x;
        pz = bp.z - d.z;
      }
      const ph = f.phaseAt(px, pz);
      const prev = this.boatPhase;
      this.boatPhase = ph;
      const kaB = k * f.envelopeAt(px, pz);
      const brkB = white * smooth(0.17, 0.26, kaB);
      if (Number.isFinite(prev) && prev > 0.3 && ph <= 0.3 && ph > -1 && prev < 1.5 && brkB > 0.25) {
        const str = 0.8 + 1.2 * brkB;
        this.monsterImpact = str;
        this.monsterFrom = bearingDeg(-dx, -dz);
        const v = this.boatVel;
        const hs = Math.hypot(v.x, v.z);
        // Ahead of the boat's travel (~the bow), and the solid lip landing on her deck.
        const fx = hs > 0.5 ? v.x / hs : -dx;
        const fz = hs > 0.5 ? v.z / hs : -dz;
        this.monsterEvt.world.set(bp.x + fx * 5, bp.y + 1.5, bp.z + fz * 5);
        this.monsterEvt.strength = str;
        if (sp) {
          sp.emit('slam', this.monsterEvt.world, v, Math.min(3, 1.6 * str));
          this.sprayPos.set(bp.x, bp.y + 2.5, bp.z);
          sp.emit('green', this.sprayPos, v, Math.min(2, 1.1 * str));
        }
      }
    }
  }
}

const WIND_X = WIND_DIR.x;
const WIND_Z = WIND_DIR.z;

function xorshift(x: number): number {
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  return x >>> 0;
}

/** 32-bit integer hash (splits one seed into independent streams). */
function mix32(x: number): number {
  x = Math.imul(x ^ (x >>> 16), 0x7feb352d);
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b);
  return (x ^ (x >>> 16)) >>> 0;
}

function smooth(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}
