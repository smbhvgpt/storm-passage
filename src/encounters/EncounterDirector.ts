import * as THREE from 'three';
import { WIND_DIR } from '../config';
import type { Spray } from '../fx/Spray';
import type { CpuOcean } from '../ocean/CpuOcean';
import { Biolum } from './Biolum';
import { MonsterSpindrift } from './MonsterSpindrift';
import { MonsterWave } from './MonsterWave';
import { RogueWave } from './RogueWave';
import { rogueField } from './rogueField';
import { Whale, type WhaleMode } from './Whale';
import type { WhaleSpecies } from './whaleGeometry';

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
}

/**
 * Rare encounters in the storm sea: rogue wave groups, the very rare monster wave (a ~55 m wall of
 * water seen building on the horizon ~1.5 km off), surfacing / breaching whales, a drifting
 * jellyfish bloom, and (always, subtly) bioluminescent sparks in the hull's churn.
 *
 * Timing is deterministic-ish: each kind has its own clock with a random interval drawn from a
 * seeded generator. `enabled = false` stops new spawns and lets active ones fade out (the rogue
 * packet subsides, the whale sounds, the jellies dim). Debug triggers start one immediately.
 */
export class EncounterDirector {
  enabled = true;
  readonly rogue = new RogueWave();
  readonly monster = new MonsterWave();
  readonly spindrift: MonsterSpindrift;
  readonly whale: Whale;
  readonly biolum: Biolum;
  /** Seconds until the next spawn attempt of each kind (inspect / tweak while testing). */
  readonly next = { rogue: 0, whale: 0, bloom: 0, monster: 0 };
  /** Splash events from this frame (world, strength): append to the wake map's slams, audio, etc. */
  get events(): readonly { world: THREE.Vector3; strength: number }[] {
    return this.evts;
  }
  /**
   * Monster wave sound cues, updated every frame (feed StormAudio.setMonster): roar 0..1 (the
   * group's low roar, swelling from the horizon), crash 0..1 (its breaking crest close by), bearing
   * (world azimuth atan2(dx, dz) from the camera to the nearest stretch of the big crest).
   */
  readonly monsterAudio = { roar: 0, crash: 0, bearing: 0 };
  /** Strength (0 = none) of the boat slamming through the monster's breaking crest this frame. */
  monsterImpact = 0;

  private rng: number;
  private time = 0;
  private bloomLeft = 0;
  private bloomLevel = 0;
  private fade = 1;
  private boatPos = new THREE.Vector3();
  private boatVel = new THREE.Vector3();
  private tmp = new THREE.Vector3();
  private pending: { kind: 'whale'; species: WhaleSpecies; mode: WhaleMode } | null = null;
  private readonly evts: { world: THREE.Vector3; strength: number }[] = [];
  private readonly monsterEvt = { world: new THREE.Vector3(), strength: 0 };
  private readonly camPos = new THREE.Vector3();
  private readonly pd = { x: 0, y: 0, z: 0 };
  private readonly sprayPos = new THREE.Vector3();
  private readonly sprayVel = new THREE.Vector3();
  private boatPhase = NaN;

  constructor(scene: THREE.Scene, private deps: EncounterDeps) {
    this.rng = (deps.seed ?? 0x51f15e) >>> 0 || 1;
    this.whale = new Whale(scene, deps.ocean, deps.spray ?? null);
    this.biolum = new Biolum(scene, deps.ocean);
    this.spindrift = new MonsterSpindrift(scene, deps.ocean, this.monster);
    // First occurrences: a whale after ~1.5-3 min, a rogue after ~3-5 min, a bloom after ~1-2 min.
    this.next.whale = 90 + this.random() * 90;
    this.next.rogue = 180 + this.random() * 120;
    this.next.bloom = 60 + this.random() * 60;
    // The monster: first ~4-6 min into the session, then every ~8-12 min.
    this.next.monster = 240 + this.random() * 120;
  }

  random(): number {
    let x = this.rng;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rng = x >>> 0;
    return this.rng / 4294967296;
  }

  /** Per frame, after cpu.update(t) and before the boat physics step (so it feels the rogue). */
  update(dt: number, time: number, camera: THREE.Camera, boatPos: THREE.Vector3, boatVel: THREE.Vector3): void {
    this.camPos.setFromMatrixPosition(camera.matrixWorld);
    this.time = time;
    this.boatPos.copy(boatPos);
    this.boatVel.copy(boatVel);
    const on = this.enabled;
    this.fade += ((on ? 1 : 0) - this.fade) * Math.min(1, dt / 2.5);

    if (on && dt > 0) {
      this.next.rogue -= dt;
      this.next.whale -= dt;
      this.next.bloom -= dt;
      this.next.monster -= dt;
      if (this.next.monster <= 0) {
        if (this.rogue.active) {
          // Let the rogue group pass first.
          this.next.monster = 40;
        } else {
          this.next.monster = 480 + this.random() * 240;
          if (!this.monster.active) this.triggerMonster();
        }
      }
      if (this.next.rogue <= 0) {
        this.next.rogue = 200 + this.random() * 220;
        if (!this.rogue.active && !this.monster.active) this.triggerRogue();
      }
      if (this.next.whale <= 0) {
        this.next.whale = 150 + this.random() * 210;
        if (!this.whale.active) this.triggerWhale(undefined, this.random() < 0.22 ? 'breach' : 'roll');
      }
      if (this.next.bloom <= 0) {
        this.next.bloom = 240 + this.random() * 240;
        this.triggerJellies(90 + this.random() * 90);
      }
    }
    if (this.pending && !this.whale.active) {
      const p = this.pending;
      this.pending = null;
      this.spawnWhale(p.species, p.mode);
    }

    this.rogue.update(dt, time, on);
    this.monster.update(dt, time, on);
    this.spindrift.update();
    this.whale.update(dt, on);
    this.updateMonsterFx(dt);
    this.evts.length = 0;
    for (const e of this.whale.events) this.evts.push(e);
    if (this.monsterImpact > 0) this.evts.push(this.monsterEvt);

    // Jellies: a sparse background, thick during a bloom.
    if (this.bloomLeft > 0) this.bloomLeft -= dt;
    const target = this.bloomLeft > 0 ? 1 : 0.12;
    this.bloomLevel += (target - this.bloomLevel) * Math.min(1, dt / 8);
    const bl = this.biolum;
    bl.jellyDensity = this.bloomLevel;
    bl.fade = this.fade;
    bl.update(dt, time, boatPos, boatVel, this.deps.boatLength ?? 14, this.deps.boatBeam ?? 4.6);
  }

  /** Start a rogue wave group now (it reaches the boat in ~75 s). */
  triggerRogue(distance = 650): void {
    this.rogue.start(this.time, this.boatPos, () => this.random(), distance);
  }

  /**
   * Start a monster wave now, its group centred `distance` m up-sea of the boat (default 1500 m:
   * arrives in ~90-100 s at group speed; it first shows as rising ridges ~1.2-2 km off).
   * Respects the 'encounters' setting (does nothing while encounters are off).
   */
  triggerMonster(distance = 1500): void {
    if (!this.enabled) return;
    if (this.rogue.active) this.rogue.stop();
    this.boatPhase = NaN;
    this.monster.start(this.time, this.boatPos, () => this.random(), distance);
  }

  /** A whale surfaces nearby (roll = breathing sequence, breach = leaps clear). */
  triggerWhale(species?: WhaleSpecies, mode: WhaleMode = 'roll'): void {
    const sp: WhaleSpecies = species ?? (this.random() < 0.6 ? 'humpback' : 'fin');
    if (this.whale.active) {
      // Let the current one sound first, then spawn.
      this.whale.dismiss();
      this.pending = { kind: 'whale', species: sp, mode };
      return;
    }
    this.spawnWhale(sp, mode);
  }

  triggerBreach(species: WhaleSpecies = 'humpback'): void {
    this.triggerWhale(species, 'breach');
  }

  /** Jellyfish bloom for `seconds`. */
  triggerJellies(seconds = 120): void {
    this.bloomLeft = seconds;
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
        const l = lBoat + (this.random() - 0.5) * 220;
        const s = this.monster.crestS(mb, l) + (this.random() - 0.3) * 10;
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
        this.sprayVel.set(dx * cp + WIND_X * 6, 3 + 3 * this.random(), dz * cp + WIND_Z * 6);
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

  private spawnWhale(species: WhaleSpecies, mode: WhaleMode): void {
    const bp = this.boatPos;
    const bv = this.boatVel;
    const sp = Math.hypot(bv.x, bv.z);
    const headB = sp > 0.5 ? Math.atan2(bv.x, bv.z) : this.random() * Math.PI * 2;
    const n = 2 + Math.floor(this.random() * 3);
    const swim = species === 'humpback' ? 2.3 : 3.6;
    const span = mode === 'roll' ? Whale.rollSpan(species, n) : 30;
    const dur = mode === 'roll' ? span / swim : 12;
    for (let attempt = 0; attempt < 16; attempt++) {
      // Somewhere ahead / abeam of the boat's track (where it will be seen), 30-120 m off.
      const d = mode === 'breach' ? 45 + this.random() * 60 : 30 + this.random() * 80;
      const bearing = headB + (this.random() - 0.5) * 2.4;
      const lead = Math.min(sp, 6) * (mode === 'breach' ? 4 : 10);
      const px = bp.x + Math.sin(headB) * lead + Math.sin(bearing) * d;
      const pz = bp.z + Math.cos(headB) * lead + Math.cos(bearing) * d;
      // Swim roughly across the line of sight, either way.
      const heading = bearing + (this.random() < 0.5 ? 1 : -1) * (Math.PI / 2 + (this.random() - 0.5) * 0.9);
      // Never through the boat: sample the whale's track against the boat's predicted track.
      const fx = Math.sin(heading);
      const fz = Math.cos(heading);
      let ok = true;
      for (let t = 0; t <= dur && ok; t += 1.5) {
        const s = mode === 'roll' ? -22 + swim * t : 0;
        const wx = px + fx * s;
        const wz = pz + fz * s;
        const bx = bp.x + bv.x * Math.min(t, 40);
        const bz = bp.z + bv.z * Math.min(t, 40);
        if (Math.hypot(wx - bx, wz - bz) < 28) ok = false;
      }
      if (!ok) continue;
      this.tmp.set(px, 0, pz);
      this.whale.start(species, mode, this.tmp, heading, n);
      return;
    }
  }
}

const WIND_X = WIND_DIR.x;
const WIND_Z = WIND_DIR.z;

function smooth(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}
