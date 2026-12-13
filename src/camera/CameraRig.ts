import * as THREE from 'three';
import { rogueField } from '../encounters/rogueField';

export interface HeightField {
  heightAt(x: number, z: number): number;
}

/**
 * Vertical field of view (degrees): 2*atan(10.125 / 72 mm) on a 16:9 full-frame crop, i.e. a ~75 mm
 * telephoto, the long lens heavy-weather footage is shot on (strong compression: the crests behind
 * the boat stack up instead of spreading out).
 */
const FOV = 40;
/** The shake was tuned for the original 52 degree lens; scale it so it fills the same fraction of the frame. */
const FOV_SHAKE = FOV / 52;
/** Subject distances were tuned for a 32 degree lens; scaled ~2x so the boat keeps its size in frame. */
const DIST_SCALE = 0.8;
/** Seconds of (slowly smoothed) boat travel the operator leads the frame by (nose room). */
const LEAD = 1.8;
/** Framing drift (standard deviation) as a fraction of the frame width / height. */
const DRIFT_X = 0.04;
const DRIFT_Y = 0.05;
/**
 * Camera-boat pitch -> aim: fraction of the hull's pitch that reaches the lens (the operator's
 * body and the head absorb a little), and the fraction the operator cancels, late, by tilting back.
 */
const CB_PITCH_GAIN = 0.85;
const OP_COMP = 0.8;
/** Pivot height above the boat's origin (m): the orbit aims at the wheelhouse, not the waterline. */
const PIVOT_UP = 2.2;
/**
 * Lens height (m) above the camera boat's own water at zero orbit elevation: an operator braced on
 * the aft deck (the orbit elevation, capped by lensHeight, adds the rest: ~4.5 m at most at range).
 */
const CAM_EYE = 1.2;

/**
 * Orbit camera around the boat, framed like an operator on a long lens. Mouse (pointer lock or
 * drag) orbits, wheel zooms. The horizon stays level (no roll) and the camera keeps at least
 * `clearance` above the local water.
 *
 * Motion model: the pivot follows the boat through an under-damped spring (the operator re-frames
 * late and overshoots a little), the lens rides the camera boat's own water (so from a trough the
 * next crest can rise between lens and subject and hide the hull), the camera boat pitches with the
 * sea slope along the line of sight and the operator takes most of that tilt out, late (the subject
 * rides up and down the frame instead of sitting locked at centre),
 * and the aim gets nose room ahead of the boat's travel, a noise-driven framing drift with
 * occasional quick catch-up pans that overshoot, and a wind-buffeting spring, all driven by the
 * time integrated from `update(dt)`. `focusDistance` is the lens-to-boat range for depth of field.
 */
export class CameraRig {
  yaw = Math.PI * 0.82; // around +Y; 0 looks along +Z
  pitch = 0.06; // positive looks down onto the boat
  distance = 30;
  minDistance = 9;
  maxDistance = 130;
  /**
   * false (default): a game chase camera. It aims exactly at the boat (always centred, whatever the
   * zoom or orbit), turns with her heading, and has no operator lag, nose room or framing drift.
   * true: the documentary long-lens operator (lead, drift, late re-framing).
   */
  cinematic = false;
  minPitch = -0.3;
  maxPitch = 0.9;
  clearance = 0.85;
  /**
   * Highest the orbit elevation lifts the lens (m) at long range: the camera is on a boat, not a
   * helicopter (eye height CAM_EYE + lensHeight ~ 4.6 m above its own water at most). Close in, the
   * full pitch range stays available; further out, the elevation is capped to asin(lensHeight/distance).
   */
  lensHeight = 26;
  /**
   * How much of the lens height is referenced to the camera boat's own water rather than to the
   * subject (0 = a crane locked to the subject's heave, 1 = a camera boat riding its own sea). With
   * the camera low in a trough the next crest rises between lens and subject and hides the hull.
   */
  heave = 0.25;
  /**
   * Focus distance (m) for depth of field and rain defocus: the lens-to-boat range, pulled by the
   * focus puller with a short lag.
   */
  focusDistance = 30;
  readonly target = new THREE.Vector3();
  private readonly smoothTarget = new THREE.Vector3();
  private readonly targetVel = new THREE.Vector3();
  private readonly lastBoat = new THREE.Vector3();
  private readonly boatVel = new THREE.Vector3();
  private readonly shake = new THREE.Vector3();
  private readonly shakeVel = new THREE.Vector3();
  private readonly force = new THREE.Vector3();
  private readonly offset = new THREE.Vector3();
  private readonly pos = new THREE.Vector3();
  private readonly look = new THREE.Vector3();
  private readonly right = new THREE.Vector3();
  private seaLift = 0;
  private swell = 0;
  private time = 0;
  private initialised = false;
  private impulses = 0;
  // Operator framing: slow travel estimate for the nose room, its current screen lead (m at range),
  // and an Ornstein-Uhlenbeck-like (2nd order, noise driven) framing drift per axis (unitless).
  private readonly leadVel = new THREE.Vector3();
  private lead = 0;
  private leadVelS = 0;
  private driftX = 0;
  private driftVX = 0;
  private driftY = 0;
  private driftVY = 0;
  private catchCool = 0;
  private catchT = 0;
  private catchY = false;
  // Camera-boat pitch (rad, low-passed sea slope along the line of sight) and the operator's lagged
  // counter-tilt.
  private cbPitch = 0;
  private opComp = 0;
  private rng = 0x2545f491;
  // Helm feedback: the boat's smoothed yaw rate (rad/s) and the operator's pan into the turn.
  private lastHeading = NaN;
  private turnRate = 0;
  private turnPan = 0;
  private turnPanVel = 0;
  /** Fraction of the boat's yaw rate the orbit follows (the operator swings round with a turn). */
  turnFollow = 1.0;
  /** Pan ahead into a turn, as a fraction of the frame width at full rate (~18 deg/s). */
  turnPanGain = 0.07;
  /**
   * Monster wave framing (0 = off): while the wall dominates the sea around the boat the operator
   * swings round down-sea of her to watch it come over the bow (unless the user is orbiting), rides
   * higher, keeps the line of sight to the boat clear of the intervening crest and tilts up to keep
   * the crest in frame.
   */
  monsterFraming = 1;
  // Monster wave: smoothed dominance (0..1), line-of-sight lift (m), tilt (rad), last user orbit.
  private monster = 0;
  private losLift = 0;
  private monsterTilt = 0;
  private lastOrbit = -1e9;

  constructor(readonly camera: THREE.PerspectiveCamera, dom: HTMLElement) {
    camera.fov = FOV;
    camera.updateProjectionMatrix();
    dom.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.zoom(Math.exp(e.deltaY * 0.0012));
    }, { passive: false });
    window.addEventListener('keydown', (e) => {
      if (e.code === 'KeyR' && !e.repeat && !(e.target instanceof HTMLInputElement)) this.resetView();
    });
    let dragging = false;
    dom.addEventListener('mousedown', () => { dragging = true; });
    window.addEventListener('mouseup', () => { dragging = false; });
    window.addEventListener('blur', () => { dragging = false; });
    window.addEventListener('mousemove', (e) => {
      if (document.pointerLockElement === dom || (dragging && (e.buttons & 1) !== 0)) this.orbit(e.movementX, e.movementY);
    });
  }

  /** Orbit by a pointer movement of (dx, dy) pixels (mouse, or a touch drag with a higher `sens`). */
  orbit(dx: number, dy: number, sens = 1): void {
    // Long lens: slower orbit so the same hand movement moves the frame by a similar amount.
    this.yaw -= dx * 0.0042 * sens;
    this.pitch = THREE.MathUtils.clamp(this.pitch + dy * 0.0034 * sens, this.minPitch, this.maxPitch);
    if (dx !== 0 || dy !== 0) this.lastOrbit = this.time;
  }

  /** Multiply the subject distance (wheel / pinch), within [minDistance, maxDistance]. */
  zoom(factor: number): void {
    if (!(factor > 0)) return;
    this.distance = THREE.MathUtils.clamp(this.distance * factor, this.minDistance, this.maxDistance);
  }

  /** Back to the default view: behind the boat (offset a little to starboard), slightly above. */
  resetView(): void {
    if (Number.isFinite(this.lastHeading)) this.yaw = this.lastHeading + Math.PI + 0.45;
    this.pitch = 0.12;
    this.distance = 30;
  }

  /** Re-centre on the boat at the next update (after a teleport): no spring travel, no lead. */
  snap(): void {
    this.initialised = false;
    this.boatVel.set(0, 0, 0);
    this.leadVel.set(0, 0, 0);
  }

  /** Kick the camera (hull slams, green water). */
  impulse(strength: number): void {
    this.impulses += strength;
  }

  /**
   * @param fwd optional unit forward (bow) vector of the boat: the operator leaves nose room ahead of
   *   the bow as well as ahead of the travel.
   */
  update(dt: number, boatPos: THREE.Vector3, sea: HeightField, wind: number, fwd?: THREE.Vector3): void {
    dt = Math.min(Math.max(dt, 0), 0.1);
    if (!this.initialised) {
      this.smoothTarget.set(boatPos.x, boatPos.y + PIVOT_UP, boatPos.z);
      this.swell = sea.heightAt(boatPos.x, boatPos.z);
      this.lastBoat.copy(boatPos);
      this.targetVel.set(0, 0, 0);
      this.focusDistance = this.distance;
      this.initialised = true;
    }
    this.time += dt;
    const t = this.time;

    // Boat velocity (finite difference, lightly smoothed) for the operator's anticipation.
    if (dt > 1e-4) {
      const kv = 1 - Math.exp(-dt * 3);
      this.boatVel.x += ((boatPos.x - this.lastBoat.x) / dt - this.boatVel.x) * kv;
      this.boatVel.y += ((boatPos.y - this.lastBoat.y) / dt - this.boatVel.y) * kv;
      this.boatVel.z += ((boatPos.z - this.lastBoat.z) / dt - this.boatVel.z) * kv;
    }
    this.lastBoat.copy(boatPos);
    // Travel for the nose room, smoothed over ~2.5 s so the wave orbital surge (+-2 m/s at the
    // swell period) does not swing the framing back and forth.
    const kl = 1 - Math.exp(-dt * 0.4);
    this.leadVel.x += (this.boatVel.x - this.leadVel.x) * kl;
    this.leadVel.z += (this.boatVel.z - this.leadVel.z) * kl;

    // Pivot: spring toward the boat. Horizontal: omega 1.8 rad/s, zeta 0.65 (re-frames late with a
    // little overshoot), full velocity feed-forward so a steadily running boat is not dragged off
    // its framing (the nose room is added to the aim below). Vertical: softer, so heave reads.
    if (!this.cinematic) {
      // Game chase: locked on the boat horizontally; height eased a little so the heave reads
      // without jerking the frame.
      this.smoothTarget.x = boatPos.x;
      this.smoothTarget.z = boatPos.z;
      this.smoothTarget.y += (boatPos.y + PIVOT_UP - this.smoothTarget.y) * (1 - Math.exp(-dt * 6));
      this.targetVel.set(0, 0, 0);
    } else if (dt > 0) {
      const sub = Math.max(1, Math.ceil(dt / 0.02));
      const h = dt / sub;
      for (let i = 0; i < sub; i++) {
        this.springAxis(0, boatPos.x, this.boatVel.x, 1.8, 0.65, 1.0, h);
        this.springAxis(2, boatPos.z, this.boatVel.z, 1.8, 0.65, 1.0, h);
        this.springAxis(1, boatPos.y + PIVOT_UP, this.boatVel.y, 1.3, 0.8, 0.3, h);
      }
    }
    this.target.copy(this.smoothTarget);

    // Turns: estimate the yaw rate from the bow vector, swing the orbit a little with it.
    if (fwd && dt > 1e-4) {
      const hd = Math.atan2(fwd.x, fwd.z);
      if (Number.isFinite(this.lastHeading)) {
        let d = hd - this.lastHeading;
        if (d > Math.PI) d -= 2 * Math.PI;
        else if (d < -Math.PI) d += 2 * Math.PI;
        this.turnRate += (d / dt - this.turnRate) * (1 - Math.exp(-dt * 4));
      }
      this.lastHeading = hd;
      this.yaw += this.turnRate * this.turnFollow * dt;
    }

    // Monster wave: how much it dominates the sea around the boat (0..1), followed over ~1 s.
    {
      const mg = this.monsterFraming > 0 ? rogueField.monsterNear(boatPos.x, boatPos.z) * this.monsterFraming : 0;
      this.monster += (mg - this.monster) * (1 - Math.exp(-dt * 1.0));
      if (this.monster < 1e-3 && mg === 0) this.monster = 0;
    }
    const mA = this.monster;
    // ...and the lens zooms out (40 -> ~62 deg) so the crest line and the sky above it are in frame
    // with the boat: the scale of the wall reads only against the sky.
    {
      const fov = FOV + 22 * Math.min(1, mA * 1.5);
      if (Math.abs(fov - this.camera.fov) > 0.01) {
        this.camera.fov = fov;
        this.camera.updateProjectionMatrix();
      }
    }
    // ...the operator swings round down-sea of the boat (looking up-sea, past her, at the wall),
    // slowly, and never against the user's own orbiting.
    if (mA > 0.03 && this.time - this.lastOrbit > 4) {
      const f = rogueField.monster;
      let dyaw = Math.atan2(f.a.x, f.a.y) - this.yaw;
      dyaw = Math.atan2(Math.sin(dyaw), Math.cos(dyaw));
      this.yaw += THREE.MathUtils.clamp(dyaw, -1, 1) * (1 - Math.exp(-dt * 0.35 * Math.min(1, mA * 2)));
    }

    // Camera-boat height: cap the orbit elevation by range (the stored pitch too, so the mouse does
    // not wind up past the cap and then lag when moved back). Riding the monster's face the camera
    // boat is up there too: more height allowed.
    const lensH = this.lensHeight + 9 * mA;
    const pMax = Math.min(this.maxPitch, Math.max(0.025, Math.asin(Math.min(1, lensH / Math.max(this.distance, 1)))));
    if (this.pitch > pMax) this.pitch = pMax;
    const pitch = this.pitch;
    const cp = Math.cos(pitch);
    const offset = this.offset.set(Math.sin(this.yaw) * cp, Math.sin(pitch), Math.cos(this.yaw) * cp).multiplyScalar(this.distance);
    const pos = this.pos.copy(this.target).add(offset);

    // Camera-boat heave: the lens rides the camera boat's own (low-passed: a hull integrates it)
    // water instead of the subject's, so a trough under the camera puts the next crest in the lower
    // frame, between lens and hull.
    const hBase = sea.heightAt(pos.x, pos.z);
    this.swell += (hBase - this.swell) * (1 - Math.exp(-dt * 1.2));
    // (Less so on the monster: a lens in its trough would only see a wall of water.)
    pos.y += (this.swell + CAM_EYE - this.target.y) * this.heave * (1 - 0.75 * mA);

    // Keep the lens clear of the local water under it (cascade-0 surface; the chop adds +-0.5 m).
    // A crest further toward the subject is allowed to rise above the lens and fill the lower frame;
    // only the water right in front of the lens (1.5 m toward the subject) must stay below it.
    const h = sea.heightAt(pos.x, pos.z);
    const ox = offset.x / Math.max(this.distance, 1e-3);
    const oz = offset.z / Math.max(this.distance, 1e-3);
    const hFront = sea.heightAt(pos.x - ox * 1.5, pos.z - oz * 1.5);
    const need = Math.max(h + this.clearance, hFront + 0.35) - pos.y;
    const target = Math.max(0, need);
    // Lift quickly, drop slowly, like an operator riding a swell.
    this.seaLift += (target - this.seaLift) * (target > this.seaLift ? 1 - Math.exp(-dt * 14) : 1 - Math.exp(-dt * 1.6));
    pos.y += this.seaLift;
    // Monster wave: keep the line of sight to the boat over the crest between them (the lens rises
    // like an operator climbing to see over it); quick up, slow down.
    {
      let goal = 0;
      if (mA > 0.02) {
        const tg = this.target;
        for (let i = 1; i <= 6; i++) {
          const fr = i / 8;
          const sx = pos.x + (tg.x - pos.x) * fr;
          const sz = pos.z + (tg.z - pos.z) * fr;
          const rayY = pos.y + (tg.y - pos.y) * fr;
          const over = sea.heightAt(sx, sz) + 2 - rayY;
          if (over > 0) goal = Math.max(goal, over / (1 - fr));
        }
        goal = Math.min(goal, 45) * Math.min(1, mA * 3);
      }
      this.losLift += (goal - this.losLift) * (1 - Math.exp(-dt * (goal > this.losLift ? 3 : 0.7)));
      pos.y += this.losLift;
    }
    if (pos.y < h + this.clearance) pos.y = h + this.clearance;
    if (pos.y < hFront + 0.35) pos.y = hFront + 0.35;

    // Camera-boat pitch: the hull pitches with the sea slope along the line of sight (bow up on the
    // face of an oncoming crest), low-passed by its own inertia; it tilts the lens, and the operator
    // takes most of it out again, late, through his own (slower) response. The residual moves the
    // subject up and down the frame with the swell instead of keeping it locked at centre. Pure tilt:
    // the horizon stays level.
    {
      const hl = Math.max(Math.hypot(ox, oz), 1e-3);
      const sx = ox / hl;
      const sz = oz / hl;
      const slope = (sea.heightAt(pos.x - sx * 4, pos.z - sz * 4) - sea.heightAt(pos.x + sx * 4, pos.z + sz * 4)) / 8;
      this.cbPitch += (Math.atan(slope) - this.cbPitch) * (1 - Math.exp(-dt * 1.5));
      this.opComp += (this.cbPitch - this.opComp) * (1 - Math.exp(-dt * 3.0));
    }

    // Wind buffeting: a stiff spring driven by gusty noise and hull-slam impulses.
    const gust = (wind / 24) * (0.75 + 0.25 * Math.sin(t * 0.37) * Math.sin(t * 0.23 + 1.1));
    const force = this.force.set(
      Math.sin(t * 7.3) * 0.6 + Math.sin(t * 13.1 + 1.3) * 0.4,
      Math.sin(t * 6.1 + 2.1) * 0.5 + Math.sin(t * 11.7) * 0.5,
      Math.sin(t * 5.3 + 0.4),
    ).multiplyScalar(0.9 * gust);
    // Slams are a velocity kick (same size at any frame rate; the old force*dt matched 60 Hz).
    if (this.impulses > 0 && dt > 0) {
      const k = this.impulses;
      this.shakeVel.x += (Math.random() - 0.5) * 2 * k;
      this.shakeVel.y += (Math.random() - 0.5) * 2 * k;
      this.shakeVel.z += (Math.random() - 0.5) * 2 * k;
      this.impulses = 0;
    }
    this.shakeVel.addScaledVector(force, dt);
    this.shakeVel.addScaledVector(this.shake, -dt * 90);
    this.shakeVel.multiplyScalar(Math.exp(-dt * 9));
    this.shake.addScaledVector(this.shakeVel, dt);

    this.camera.position.copy(pos);
    this.camera.up.set(0, 1, 0);
    const range = this.distance;
    // Frame size at the subject's range (m): vertical and horizontal.
    const frameH = 2 * range * Math.tan(THREE.MathUtils.degToRad(this.camera.fov) * 0.5);
    const frameW = frameH * this.camera.aspect;
    this.right.set(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
    const look = this.look.copy(this.target);

    // Nose room: the operator pans ahead of the travel (and of the bow) so the boat sits about a
    // sixth of the frame behind centre, re-framed slowly through a critically damped spring.
    if (this.cinematic) {
    let leadGoal = (this.leadVel.x * this.right.x + this.leadVel.z * this.right.z) * LEAD;
    if (fwd) {
      const fr = fwd.x * this.right.x + fwd.z * this.right.z;
      leadGoal += fr * 0.07 * frameW;
    }
    const leadMax = 0.17 * frameW;
    leadGoal = THREE.MathUtils.clamp(leadGoal, -leadMax, leadMax);
    {
      const w = 0.9;
      this.leadVelS += (w * w * (leadGoal - this.lead) - 2 * w * this.leadVelS) * dt;
      this.lead += this.leadVelS * dt;
    }
    look.addScaledVector(this.right, this.lead);

    // Pan into a turn: lead the frame toward where the bow is swinging (critically damped, ~0.5 s).
    if (fwd) {
      // Bow swing direction = up x fwd = (fwd.z, 0, -fwd.x); its screen-right component:
      const swing = fwd.z * this.right.x - fwd.x * this.right.z;
      const goal = THREE.MathUtils.clamp((swing * this.turnRate) / 0.31, -1, 1) * this.turnPanGain * frameW;
      const w = 2.2;
      this.turnPanVel += (w * w * (goal - this.turnPan) - 2 * w * this.turnPanVel) * dt;
      this.turnPan += this.turnPanVel * dt;
      look.addScaledVector(this.right, this.turnPan);
    }

    // Hand-held-on-a-fluid-head framing drift: per axis a noise-driven damped oscillator (an
    // Ornstein-Uhlenbeck walk in velocity), unit variance, a ~10-14 s wander that never repeats.
    if (dt > 0) {
      const sq = Math.sqrt(dt);
      // Catch-up: when the framing has wandered well off (~7% of the frame width from where the
      // operator wants it), a quick corrective pan (stiffer, less damped: ~30% overshoot) for
      // about 1.5 s, then back to the slow wander.
      this.catchCool -= dt;
      this.catchT -= dt;
      // The same on the tilt axis (8% of the frame height): the operator notices the boat sliding
      // toward the top or bottom edge and tilts it back.
      if (this.catchCool <= 0) {
        const offX = Math.abs(this.driftX * DRIFT_X) > 0.07;
        const offY = Math.abs(this.driftY * DRIFT_Y) > 0.08;
        if (offX || offY) {
          this.catchT = 1.6;
          this.catchCool = 6;
          this.catchY = offY;
        }
      }
      const catching = this.catchT > 0;
      const catchingY = catching && this.catchY;
      // x'' = -w^2 x - 2 z w x' + s*noise; stationary var(x) = s^2 / (4 z w^3) = 1.
      const wx = catching ? 1.7 : 0.5;
      const zx = catching ? 0.35 : 0.45;
      const nx = catching ? 0 : Math.sqrt(4 * zx * wx * wx * wx);
      const wy = catchingY ? 1.7 : 0.6;
      const zy = catchingY ? 0.35 : 0.5;
      const ny = catchingY ? 0 : Math.sqrt(4 * zy * wy * wy * wy);
      this.driftVX += (-wx * wx * this.driftX - 2 * zx * wx * this.driftVX) * dt + nx * this.gauss() * sq;
      this.driftVY += (-wy * wy * this.driftY - 2 * zy * wy * this.driftVY) * dt + ny * this.gauss() * sq;
      this.driftX += this.driftVX * dt;
      this.driftY += this.driftVY * dt;
    }
    look.addScaledVector(this.right, this.driftX * DRIFT_X * frameW);
    // Tilt framing error: the drift plus the residual camera-boat tilt the operator has not (yet)
    // taken out, as a fraction of the frame height. He fights harder the nearer the subject gets to
    // the top or bottom edge, so the error saturates softly at ~20% of the frame height.
    {
      const errY = this.driftY * DRIFT_Y + Math.tan(CB_PITCH_GAIN * this.cbPitch - OP_COMP * this.opComp) * range / frameH;
      look.y += 0.2 * Math.tanh(errY / 0.2) * frameH;
    }
    } // cinematic

    // Monster wave: tilt up so the crest towering beyond the boat stays in frame (the boat may sink
    // to ~15% above the bottom edge).
    {
      let want = 0;
      if (mA > 0.02) {
        const hx = look.x - pos.x;
        const hz = look.z - pos.z;
        const hr = Math.max(Math.hypot(hx, hz), 1);
        const ux = hx / hr;
        const uz = hz / hr;
        const lookEl = Math.atan2(look.y - pos.y, hr);
        const half = THREE.MathUtils.degToRad(this.camera.fov) * 0.5;
        let crestEl = -1;
        for (let i = 0; i < 4; i++) {
          const d = hr + 50 + i * i * 45;
          const hgt = sea.heightAt(pos.x + ux * d, pos.z + uz * d) + 6;
          crestEl = Math.max(crestEl, Math.atan2(hgt - pos.y, d));
        }
        want = THREE.MathUtils.clamp(crestEl - (lookEl + 0.75 * half), 0, 0.7 * half) * Math.min(1, mA * 2);
      }
      this.monsterTilt += (want - this.monsterTilt) * (1 - Math.exp(-dt * 1.2));
      if (this.monsterTilt > 1e-4) {
        const hr = Math.max(Math.hypot(look.x - pos.x, look.z - pos.z), 1);
        const el = Math.atan2(look.y - pos.y, hr);
        look.y = pos.y + Math.tan(Math.min(el + this.monsterTilt, 1.2)) * hr;
      }
    }

    // Shake as angles (radians) turned into an aim offset at the target's range, scaled for the
    // long lens so it covers the same fraction of the frame as on the old lens.
    const ang = 0.06 * Math.min(this.distance, 30 * DIST_SCALE) / Math.max(this.distance, 1) * FOV_SHAKE;
    look.addScaledVector(this.shake, ang * range);

    // Focus pull: the lens-to-boat range, followed with a short lag.
    const dx = boatPos.x - pos.x;
    const dy = boatPos.y + 1.5 - pos.y;
    const dz = boatPos.z - pos.z;
    const fd = Math.sqrt(dx * dx + dy * dy + dz * dz);
    this.focusDistance += (fd - this.focusDistance) * (1 - Math.exp(-dt * 4));
    this.camera.lookAt(look);
  }

  /** Approximately standard-normal noise (sum of 4 uniforms), allocation free. */
  private gauss(): number {
    let a = 0;
    for (let i = 0; i < 4; i++) {
      let x = this.rng;
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      this.rng = x >>> 0;
      a += this.rng / 4294967296;
    }
    return (a - 2) * 1.7320508;
  }

  private springAxis(axis: 0 | 1 | 2, goal: number, goalVel: number, omega: number, zeta: number, feed: number, h: number): void {
    const x = this.smoothTarget.getComponent(axis);
    const v = this.targetVel.getComponent(axis);
    const acc = omega * omega * (goal - x) + 2 * zeta * omega * (goalVel * feed - v);
    const nv = v + acc * h;
    this.targetVel.setComponent(axis, nv);
    this.smoothTarget.setComponent(axis, x + nv * h);
  }
}
