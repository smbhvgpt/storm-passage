import * as THREE from 'three';
import { rogueField } from '../encounters/rogueField';

export interface HeightField {
  heightAt(x: number, z: number): number;
}

/**
 * Vertical field of view (degrees) by viewport aspect. Comfort: the old fixed 40 deg telephoto
 * magnified every wave-driven camera motion and felt like peering through a tube on narrow screens.
 * A game-like ~46 deg on wide screens, opening up smoothly to ~70 deg on tall (portrait) ones so
 * the horizontal view never gets narrower than on desktop.
 */
const FOV_WIDE = 46;
const FOV_TALL = 70;
function fovForAspect(aspect: number): number {
  const a = Number.isFinite(aspect) && aspect > 0 ? aspect : 1.6;
  return THREE.MathUtils.clamp(FOV_WIDE + ((1.6 - a) / 1.1) * (FOV_TALL - FOV_WIDE), FOV_WIDE, FOV_TALL);
}
/** Default (and reset) chase framing: range (m) and elevation (rad, lens ~3.5 m above the pivot). */
const DEFAULT_DISTANCE = 24;
const DEFAULT_PITCH = 0.15;
/** Rest yaw offset from dead astern (rad): behind the boat, a little to starboard. */
const REST_OFFSET = 0.3;
/** Orbit sensitivity (rad per CSS px of drag). */
const YAW_SENS = 0.0045;
const PITCH_SENS = 0.0036;
/** Easing rates (1/s, exponential, frame-rate independent) from the input goals to the camera. */
const YAW_EASE = 16;
const PITCH_EASE = 14;
const DIST_EASE = 10;
/** Slam kick: largest pitch kick (rad, ~0.2 deg) and the spring that rings it out in ~0.3 s. */
const KICK_MAX = 0.0035;
const KICK_W = 20;
const wrapAngle = (a: number): number => Math.atan2(Math.sin(a), Math.cos(a));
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
 * Chase / orbit camera around the boat. Left-button drag (mouse) or one-finger drag (Touch.ts)
 * orbits, wheel / pinch zooms; all input is written to goals that the camera eases toward. The horizon stays level (no roll) and the camera keeps at least
 * `clearance` above the local water.
 *
 * Default (game chase) motion, tuned for comfort: the aim is locked on the boat (always centred),
 * the pivot follows 60% of her heave eased slowly, the orbit turns with her heading only while the
 * helm is over (never with wave yaw), the lens is kept clear of the water and of any crest between
 * it and the boat by eased lifts, there is no roll, no constant shake and only a tiny pitch nod on
 * hard slams. The `cinematic` mode keeps the old documentary operator (nose room, framing drift).
 * `focusDistance` is the lens-to-boat range for depth of field.
 */
export class CameraRig {
  // Yaw around +Y (0 looks along +Z). Setting `yaw` from outside (start, teleport) also sets the
  // goal, so it is a cut, not an eased swing.
  private yawCur = Math.PI * 0.82;
  private yawGoal = Math.PI * 0.82;
  get yaw(): number {
    return this.yawCur;
  }
  set yaw(v: number) {
    this.yawCur = v;
    this.yawGoal = v;
  }
  // Comfort: raised from 0.06 so the lens sits ~3.5 m above the pivot, over most crests.
  pitch = DEFAULT_PITCH; // positive looks down onto the boat
  private pitchGoal = DEFAULT_PITCH;
  // Comfort/readability: closer than the old 30 m so the boat is large in frame like a game chase cam.
  distance = DEFAULT_DISTANCE;
  private distanceGoal = DEFAULT_DISTANCE;
  minDistance = 9;
  maxDistance = 80;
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
   * subject (0 = a crane locked to the subject's heave, 1 = a camera boat riding its own sea).
   * Comfort: 0 (was 0.25). The own-water bob moved the horizon every wave and let crests hide the hull.
   */
  heave = 0;
  /** Fraction of the boat's heave (about its slow mean height) the pivot follows. */
  pivotHeave = 0.6;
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
  // Slam kick: pitch only (rad) and its rate. No constant wind buffet (comfort).
  private kick = 0;
  private kickVel = 0;
  private meanY = NaN;
  private readonly offset = new THREE.Vector3();
  private readonly pos = new THREE.Vector3();
  private readonly look = new THREE.Vector3();
  private readonly right = new THREE.Vector3();
  private seaLift = 0;
  private swell = 0;
  private time = 0;
  private initialised = false;
  private impulses = 0;
  // Pointer drag (mouse / pen; touch is Touch.ts): active pointer id, last position.
  private dragId = -1;
  private dragX = 0;
  private dragY = 0;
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
  // Helm feedback: the boat's smoothed heading (twist about world Y), its smoothed yaw rate (rad/s),
  // a slowly released "helm is turning" level, and the operator's pan into the turn (cinematic).
  private lastHeading = NaN;
  private headingS = NaN;
  private helmHold = 0;
  private recentring = false;
  /** Current speed of the re-centring swing (rad/s). */
  private recentreRate = 0;
  private turnRate = 0;
  private turnPan = 0;
  private turnPanVel = 0;
  /**
   * Fraction of the boat's heading change the orbit follows while the helm is over. Comfort: the
   * old 1.0 followed every wave-driven yaw too, swinging the whole world sideways at the wave
   * period (~0.1 Hz, the band most linked to motion sickness). With the wheel amidships only
   * `turnFollowIdle` is followed, plus a slow re-centre (see update).
   */
  turnFollow = 1.0;
  turnFollowIdle = 0.15;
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
  private monsterFov = 0;
  private lastOrbit = -1e9;
  /**
   * Speed test and image comparisons: while set, the orbit is held at this pose (yaw in the world,
   * rad) and input, turn follow and monster framing have no say. The lens still keeps clear of the sea.
   */
  held: { yaw: number; pitch: number; distance: number } | null = null;

  constructor(readonly camera: THREE.PerspectiveCamera, dom: HTMLElement) {
    camera.fov = fovForAspect(camera.aspect);
    camera.updateProjectionMatrix();
    dom.addEventListener('wheel', (e) => {
      e.preventDefault();
      // Normalise line / page wheel modes to pixels and clamp each event so a fast wheel or a
      // trackpad fling cannot jump the zoom (the distance is eased toward the goal anyway).
      const px = e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 800 : 1);
      this.zoom(Math.exp(THREE.MathUtils.clamp(px * 0.0012, -0.25, 0.25)));
    }, { passive: false });
    window.addEventListener('keydown', (e) => {
      if (e.code === 'KeyR' && !e.repeat && !(e.target instanceof HTMLInputElement)) this.resetView();
    });
    // Mouse look: orbit only while the left button is held and dragged (comfort: no always-on
    // mouse look / pointer lock that swings the view whenever the hand moves). Pointer capture
    // keeps the drag when the cursor leaves the canvas. Touch is owned by Touch.ts.
    const release = (): void => {
      if (this.dragId >= 0) {
        try {
          if (dom.hasPointerCapture(this.dragId)) dom.releasePointerCapture(this.dragId);
        } catch {
          /* already released */
        }
      }
      this.dragId = -1;
      dom.classList.remove('dragging');
    };
    dom.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch' || e.button !== 0) return;
      this.dragId = e.pointerId;
      this.dragX = e.clientX;
      this.dragY = e.clientY;
      try {
        dom.setPointerCapture(e.pointerId);
      } catch {
        /* capture unsupported: window blur / pointerup still end the drag */
      }
      dom.classList.add('dragging');
    });
    dom.addEventListener('pointermove', (e) => {
      if (e.pointerId !== this.dragId) return;
      if ((e.buttons & 1) === 0) {
        release();
        return;
      }
      const dx = e.clientX - this.dragX;
      const dy = e.clientY - this.dragY;
      this.dragX = e.clientX;
      this.dragY = e.clientY;
      this.orbit(dx, dy);
    });
    const end = (e: PointerEvent): void => {
      if (e.pointerId === this.dragId) release();
    };
    dom.addEventListener('pointerup', end);
    dom.addEventListener('pointercancel', end);
    dom.addEventListener('lostpointercapture', end);
    window.addEventListener('blur', release);
    document.addEventListener('visibilitychange', release);
  }

  /** True while a mouse drag is orbiting the camera. */
  get dragging(): boolean {
    return this.dragId >= 0;
  }

  /** Orbit by a pointer movement of (dx, dy) CSS pixels (mouse, or a touch drag with its own `sens`). */
  orbit(dx: number, dy: number, sens = 1): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    // Written to goals; update() eases the camera there (no frame-to-frame jitter from the mouse).
    this.yawGoal -= dx * YAW_SENS * sens;
    this.pitchGoal = THREE.MathUtils.clamp(this.pitchGoal + dy * PITCH_SENS * sens, this.minPitch, this.maxPitch);
    if (dx !== 0 || dy !== 0) this.lastOrbit = this.time;
  }

  /** Multiply the subject distance (wheel / pinch), within [minDistance, maxDistance]; eased (log scale). */
  zoom(factor: number): void {
    if (!(factor > 0) || !Number.isFinite(factor)) return;
    this.distanceGoal = THREE.MathUtils.clamp(this.distanceGoal * factor, this.minDistance, this.maxDistance);
  }

  /** Back to the default view: behind the boat (offset a little to starboard), slightly above. Glides there. */
  resetView(): void {
    if (Number.isFinite(this.headingS)) this.yawGoal = this.yawCur + wrapAngle(this.headingS + Math.PI + REST_OFFSET - this.yawCur);
    this.pitchGoal = DEFAULT_PITCH;
    this.distanceGoal = DEFAULT_DISTANCE;
  }

  /** Orbit pose set at once, goals included (a cut). */
  setView(v: { yaw: number; pitch: number; distance: number }): void {
    this.yaw = v.yaw;
    this.pitch = this.pitchGoal = v.pitch;
    this.distance = this.distanceGoal = v.distance;
  }

  /** Re-centre on the boat at the next update (after a teleport): no spring travel, no lead. */
  snap(): void {
    this.initialised = false;
    this.headingS = NaN;
    this.lastHeading = NaN;
    this.meanY = NaN;
    this.recentring = false;
    this.recentreRate = 0;
    this.boatVel.set(0, 0, 0);
    this.leadVel.set(0, 0, 0);
  }

  /**
   * Kick the camera (hull slams, green water). Comfort: only real blows (strength > 0.6) register,
   * as a small pitch-only nod (<= ~0.2 deg) that dies out in ~0.3 s; several in one frame do not add up.
   */
  impulse(strength: number): void {
    if (strength > this.impulses) this.impulses = strength;
  }

  /**
   * @param fwd optional unit forward (bow) vector of the boat (nose room in the cinematic mode).
   * @param quat optional boat orientation: the follow heading is its twist about world Y, which,
   *   unlike the bow vector, does not swing when the boat pitches while rolled.
   * @param helm wheel position (-1..1): the orbit follows the boat's heading strongly only while
   *   the helm is over (steering), not the wave-driven yaw with the wheel amidships.
   */
  update(dt: number, boatPos: THREE.Vector3, sea: HeightField, _wind: number, fwd?: THREE.Vector3, quat?: THREE.Quaternion, helm = 0): void {
    dt = Math.min(Math.max(dt, 0), 0.1);
    if (!this.initialised) {
      this.smoothTarget.set(boatPos.x, boatPos.y + PIVOT_UP, boatPos.z);
      this.swell = sea.heightAt(boatPos.x, boatPos.z);
      this.lastBoat.copy(boatPos);
      this.targetVel.set(0, 0, 0);
      this.meanY = boatPos.y;
      this.focusDistance = this.distance;
      this.initialised = true;
    }
    this.time += dt;
    const dragging = this.dragId >= 0;
    if (dragging) this.lastOrbit = this.time;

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
      // Game chase: locked on the boat horizontally (always centred). Vertically, comfort: the pivot
      // follows only `pivotHeave` (60%) of the boat's heave about its slow mean height, eased at 3/s,
      // so the horizon does not ride every swell up and down by the full wave height.
      this.smoothTarget.x = boatPos.x;
      this.smoothTarget.z = boatPos.z;
      if (!Number.isFinite(this.meanY)) this.meanY = boatPos.y;
      this.meanY += (boatPos.y - this.meanY) * (1 - Math.exp(-dt * 0.25));
      const goalY = this.meanY + this.pivotHeave * (boatPos.y - this.meanY) + PIVOT_UP;
      this.smoothTarget.y += (goalY - this.smoothTarget.y) * (1 - Math.exp(-dt * 3));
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

    // Turns: follow the steering, not the waves. Heading = yaw of the boat's twist about world Y
    // (immune to pitch x roll coupling), low-passed; its change is followed fully while the helm is
    // over (held a little after the wheel comes back so the tail of the turn is caught) and only
    // weakly with the wheel amidships.
    if (dt > 1e-4) {
      let hd = NaN;
      if (quat) {
        const tw = Math.hypot(quat.y, quat.w);
        if (tw > 1e-4) hd = 2 * Math.atan2(quat.y, quat.w);
      } else if (fwd) {
        hd = Math.atan2(fwd.x, fwd.z);
      }
      if (Number.isFinite(hd)) {
        if (!Number.isFinite(this.headingS)) this.headingS = hd;
        this.headingS = wrapAngle(this.headingS + wrapAngle(hd - this.headingS) * (1 - Math.exp(-dt * 4)));
        if (Number.isFinite(this.lastHeading)) {
          const d = wrapAngle(this.headingS - this.lastHeading);
          this.turnRate += (d / dt - this.turnRate) * (1 - Math.exp(-dt * 4));
          const h = Math.min(1, Math.abs(helm) * 3);
          this.helmHold = Math.max(h, this.helmHold * Math.exp(-dt * 1.2));
          const g = this.turnFollowIdle + (this.turnFollow - this.turnFollowIdle) * this.helmHold;
          this.yawCur += d * g;
          this.yawGoal += d * g;
        }
        this.lastHeading = this.headingS;

        // Gentle re-centre: when the view has drifted > 20 deg from behind the boat and the user
        // has not orbited for 3 s, swing back slowly (rate 0.3/s, <= ~14 deg/s) until nearly astern.
        const rel = wrapAngle(this.yawGoal - (this.headingS + Math.PI + REST_OFFSET));
        const idle = !dragging && this.time - this.lastOrbit > 3 && this.monster < 0.03;
        if (!idle) this.recentring = false;
        else if (Math.abs(rel) > THREE.MathUtils.degToRad(20)) this.recentring = true;
        else if (Math.abs(rel) < THREE.MathUtils.degToRad(3)) this.recentring = false;
        // The swing eases in and out (~0.7 s; ~0.15 s when the user takes over): switching it on at
        // full rate was a visible jerk 3 s after every drag.
        const want = this.recentring ? THREE.MathUtils.clamp(-rel * 0.3, -0.25, 0.25) : 0;
        this.recentreRate += (want - this.recentreRate) * (1 - Math.exp(-dt * (idle ? 1.5 : 6)));
        if (want === 0 && Math.abs(this.recentreRate) < 1e-4) this.recentreRate = 0;
        const step = this.recentreRate * dt;
        this.yawCur += step;
        this.yawGoal += step;
      }
    }

    // Monster wave: how much it dominates the sea around the boat (0..1), followed over ~1 s.
    {
      const mg = this.monsterFraming > 0 ? rogueField.monsterNear(boatPos.x, boatPos.z) * this.monsterFraming : 0;
      this.monster += (mg - this.monster) * (1 - Math.exp(-dt * 1.0));
      if (this.monster < 1e-3 && mg === 0) this.monster = 0;
    }
    const mA = this.monster;
    // Lens: aspect-adaptive base FOV, and on the monster a modest, slow widening (<= +10 deg at
    // 0.5/s; it was +22 deg within ~1 s, a strong vection cue) so the crest and sky fit in frame.
    {
      this.monsterFov += (10 * Math.min(1, mA * 1.5) - this.monsterFov) * (1 - Math.exp(-dt * 0.5));
      const fov = fovForAspect(this.camera.aspect) + this.monsterFov;
      if (Math.abs(fov - this.camera.fov) > 0.01) {
        this.camera.fov = fov;
        this.camera.updateProjectionMatrix();
      }
    }
    // ...the operator swings round down-sea of the boat (looking up-sea, past her, at the wall),
    // slowly (half the old rate), never during a drag and never against the user's own orbiting.
    if (mA > 0.03 && !dragging && this.time - this.lastOrbit > 4) {
      const f = rogueField.monster;
      const dyaw = wrapAngle(Math.atan2(f.a.x, f.a.y) - this.yawGoal);
      const step = THREE.MathUtils.clamp(dyaw, -1, 1) * (1 - Math.exp(-dt * 0.15 * Math.min(1, mA * 2)));
      this.yawCur += step;
      this.yawGoal += step;
    }

    // Ease the camera toward the input goals (exponential, frame-rate independent). Distance is
    // eased in log space so zooming feels even at every range.
    this.yawCur += (this.yawGoal - this.yawCur) * (1 - Math.exp(-dt * YAW_EASE));
    this.pitchGoal = THREE.MathUtils.clamp(this.pitchGoal, this.minPitch, this.maxPitch);
    this.distanceGoal = THREE.MathUtils.clamp(this.distanceGoal, this.minDistance, this.maxDistance);
    this.pitch += (this.pitchGoal - this.pitch) * (1 - Math.exp(-dt * PITCH_EASE));
    if (this.distance > 0) {
      this.distance = Math.exp(Math.log(this.distance) + (Math.log(this.distanceGoal) - Math.log(this.distance)) * (1 - Math.exp(-dt * DIST_EASE)));
    } else {
      this.distance = this.distanceGoal;
    }
    // Keep yaw bounded (goal and current shifted together, so no visible change).
    if (Math.abs(this.yawCur) > 1000) {
      const k = Math.round(this.yawCur / (2 * Math.PI)) * 2 * Math.PI;
      this.yawCur -= k;
      this.yawGoal -= k;
    }

    if (this.held) this.setView(this.held);

    // Camera-boat height: cap the orbit elevation by range (the goal too, so the mouse does not
    // wind up past the cap and then lag when moved back). Riding the monster's face the camera
    // boat is up there too: more height allowed.
    const lensH = this.lensHeight + 9 * mA;
    const pMax = Math.min(this.maxPitch, Math.max(0.025, Math.asin(Math.min(1, lensH / Math.max(this.distance, 1)))));
    if (this.pitch > pMax) this.pitch = pMax;
    if (this.pitchGoal > pMax) this.pitchGoal = pMax;
    const pitch = this.pitch;
    const cp = Math.cos(pitch);
    const offset = this.offset.set(Math.sin(this.yawCur) * cp, Math.sin(pitch), Math.cos(this.yawCur) * cp).multiplyScalar(this.distance);
    const pos = this.pos.copy(this.target).add(offset);

    // Camera-boat heave (off by default, see `heave`): the lens rides its own low-passed water.
    const hBase = sea.heightAt(pos.x, pos.z);
    this.swell += (hBase - this.swell) * (1 - Math.exp(-dt * 1.2));
    if (this.heave > 0) pos.y += (this.swell + CAM_EYE - this.target.y) * this.heave * (1 - 0.75 * mA);

    // Keep the lens clear of the water around it: the highest of three samples (at the lens, 4 m
    // toward the boat, 4 m away). Comfort: eased up at 6/s and down at 1.2/s (was 14 / 1.6, a jolt
    // every crest).
    const h = hBase;
    const ox = offset.x / Math.max(this.distance, 1e-3);
    const oz = offset.z / Math.max(this.distance, 1e-3);
    const hNear = Math.max(
      h,
      sea.heightAt(pos.x - ox * 4, pos.z - oz * 4),
      sea.heightAt(pos.x + ox * 4, pos.z + oz * 4),
    );
    const target = Math.max(0, hNear + this.clearance - pos.y);
    this.seaLift += (target - this.seaLift) * (1 - Math.exp(-dt * (target > this.seaLift ? 6 : 1.2)));
    pos.y += this.seaLift;
    // Line of sight, always on: lift the lens (eased) so no crest between it and the boat hides
    // her. Lifting the lens by L raises the sight line at fraction fr of the way by L * (1 - fr).
    {
      let goal = 0;
      const tx = boatPos.x;
      const ty = boatPos.y + 1.5;
      const tz = boatPos.z;
      for (let i = 1; i <= 6; i++) {
        const fr = i / 8;
        const sx = pos.x + (tx - pos.x) * fr;
        const sz = pos.z + (tz - pos.z) * fr;
        const rayY = pos.y + (ty - pos.y) * fr;
        const over = sea.heightAt(sx, sz) + 1.0 - rayY;
        if (over > 0) goal = Math.max(goal, over / (1 - fr));
      }
      goal = Math.min(goal, 15 + 30 * mA);
      this.losLift += (goal - this.losLift) * (1 - Math.exp(-dt * (goal > this.losLift ? 6 : 1.5)));
      pos.y += this.losLift;
    }
    // Hard clamp only as a safety floor (everything else is eased).
    if (pos.y < h + 0.3) pos.y = h + 0.3;

    // Camera-boat pitch (cinematic only): the hull pitches with the sea slope along the line of
    // sight, low-passed by its own inertia; the operator takes most of it out again, late.
    if (this.cinematic) {
      const hl = Math.max(Math.hypot(ox, oz), 1e-3);
      const sx = ox / hl;
      const sz = oz / hl;
      const slope = (sea.heightAt(pos.x - sx * 4, pos.z - sz * 4) - sea.heightAt(pos.x + sx * 4, pos.z + sz * 4)) / 8;
      this.cbPitch += (Math.atan(slope) - this.cbPitch) * (1 - Math.exp(-dt * 1.5));
      this.opComp += (this.cbPitch - this.opComp) * (1 - Math.exp(-dt * 3.0));
    }

    // Slam kick (comfort): no constant wind buffet any more. A blow above strength 0.6 gives a
    // pitch-only nod, critically damped (omega 20/s: peak at ~50 ms, gone in ~0.3 s), <= KICK_MAX.
    if (this.impulses > 0.6 && dt > 0) {
      const amp = KICK_MAX * Math.min(1, (this.impulses - 0.6) / 0.9);
      this.kickVel += amp * KICK_W * Math.E;
    }
    this.impulses = 0;
    if (dt > 0) {
      const sub = Math.max(1, Math.ceil(dt / 0.008));
      const hs = dt / sub;
      for (let i = 0; i < sub; i++) {
        this.kickVel += (-KICK_W * KICK_W * this.kick - 2 * KICK_W * this.kickVel) * hs;
        this.kick += this.kickVel * hs;
      }
      this.kick = THREE.MathUtils.clamp(this.kick, -KICK_MAX, KICK_MAX);
    }

    this.camera.position.copy(pos);
    this.camera.up.set(0, 1, 0);
    const range = this.distance;
    // Frame size at the subject's range (m): vertical and horizontal.
    const frameH = 2 * range * Math.tan(THREE.MathUtils.degToRad(this.camera.fov) * 0.5);
    const frameW = frameH * this.camera.aspect;
    this.right.set(Math.cos(this.yawCur), 0, -Math.sin(this.yawCur));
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

    // Slam kick: a small vertical nod of the aim (angle -> offset at the subject's range).
    if (this.kick !== 0) look.y += Math.tan(this.kick) * Math.hypot(look.x - pos.x, look.z - pos.z);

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
