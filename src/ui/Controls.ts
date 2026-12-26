import type { BoatInput } from '../boat/BoatPhysics';

interface AudioLike {
  start(): Promise<void>;
  setMuted(m: boolean): void;
}

/** What Controls needs from the settings menu (so H stays in sync with it). */
export interface SettingsLike {
  toggle(key: 'sound' | 'hud'): void;
}

/** Throttle the scene opens with: under way at half ahead. */
export const START_THROTTLE = 0.5;
/** Throttle lever speed while W/S (or the stick) is held: full range 0 -> 1 in 1 s. */
const THROTTLE_RATE = 1.0;
/** A tap moves the lever at least this much. */
const THROTTLE_NUDGE = 0.05;
/** The lever pauses this long at STOP when driven through it (no accidental full astern). */
const STOP_DETENT = 0.35;
/** Wheel speed: hard over in ~0.2 s, back amidships in ~0.25 s. */
const RUDDER_RATE = 5.0;
const RUDDER_RETURN = 4.0;

/** True on phones / tablets (iPad included: it reports a coarse primary pointer). */
export function isTouchDevice(): boolean {
  return (
    window.matchMedia?.('(pointer: coarse)').matches ||
    (navigator.maxTouchPoints > 0 && !!window.matchMedia?.('(hover: none)').matches)
  );
}

/**
 * Helm. W/S (or Up/Down) move the throttle lever smoothly while held and leave it where it is
 * when released, like an engine control; A/D (or Left/Right) put the wheel over and it springs
 * back amidships on release. X = stop. `helm` holds the rate-limited lever and wheel positions:
 * feed it to the boat directly (it already moves at realistic-but-quick rates).
 *
 * Touch (see Touch.ts) drives the same lever and wheel through `touchThrottle` (lever rate,
 * -1..1) and `touchRudder` (wheel position, -1..1, +1 = port).
 */
export class Controls {
  readonly helm: BoatInput = { throttle: START_THROTTLE, rudder: 0 };
  /** Touch stick: lever rate (-1..1, + = ahead). */
  touchThrottle = 0;
  /** Touch stick: wheel (-1..1, + = port). */
  touchRudder = 0;
  started = false;
  /**
   * Optional hook run when the player first takes the helm (e.g. the graphics picker). Return true
   * to hold the start; call `begin()` again (inside a user gesture, so sound is allowed) when ready, after clearing or satisfying the gate.
   */
  gate: (() => boolean) | null = null;
  /** Called once, when the helm is actually taken (after any gate), inside the user gesture. */
  onBegin: (() => void) | null = null;
  /** Extra key presses (lower-case names as in onPress, e.g. 'm') once the helm is taken. */
  onKey: ((k: string) => void) | null = null;
  /**
   * While true the helm ignores keys and the stick (end card up): the wheel eases amidships and
   * the lever stays where it was put.
   */
  locked = false;
  readonly isTouch: boolean;
  /** Forget held keys (call when the helm locks or unlocks, so no key-up is needed to release one). */
  clearKeys(): void {
    this.keys.clear();
    this.tapped.clear();
  }
  private keys = new Set<string>();
  /** Keys pressed since the last update(): a tap shorter than a frame still counts for one. */
  private tapped = new Set<string>();
  private detent = 0;
  private lastT = -1;
  /** The start card (fixed, full-screen). */
  readonly overlay: HTMLDivElement;
  /** The start card's content column (title, orders, choices, keys). */
  readonly startInner: HTMLDivElement;

  constructor(
    private canvas: HTMLCanvasElement,
    private audio: AudioLike,
    private settings: SettingsLike | null = null,
  ) {
    this.isTouch = isTouchDevice();
    if (this.isTouch) document.body.classList.add('touch');
    this.overlay = document.createElement('div');
    this.overlay.className = 'start';
    this.overlay.innerHTML = `
      <div class="start-inner">
        <div class="title">STORM PASSAGE</div>
        <div class="keys keys-desk">W / S&nbsp; throttle &nbsp;·&nbsp; A / D&nbsp; wheel &nbsp;·&nbsp; X&nbsp; stop &nbsp;·&nbsp; left-drag&nbsp; orbit &nbsp;·&nbsp; wheel&nbsp; zoom &nbsp;·&nbsp; R&nbsp; reset view &nbsp;·&nbsp; M&nbsp; chart &nbsp;·&nbsp; H&nbsp; hud</div>
        <div class="keys keys-touch">left stick&nbsp; throttle &amp; wheel &nbsp;·&nbsp; drag&nbsp; look &nbsp;·&nbsp; pinch&nbsp; zoom</div>
      </div>`;
    this.startInner = this.overlay.querySelector('.start-inner') as HTMLDivElement;
    document.body.appendChild(this.overlay);
    this.overlay.addEventListener('click', () => this.begin());
    // A press that travelled more than 4 px is an orbit drag, not a click.
    let downX = 0;
    let downY = 0;
    let dragged = false;
    canvas.addEventListener('pointerdown', (e) => {
      downX = e.clientX;
      downY = e.clientY;
      dragged = false;
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!dragged && (e.buttons & 1) !== 0 && Math.hypot(e.clientX - downX, e.clientY - downY) > 4) dragged = true;
    });
    canvas.addEventListener('click', () => {
      if (dragged) return;
      if (!this.isTouch && !this.started) this.begin();
    });
    // Mouse look is drag-to-orbit only (left button held; see CameraRig). Comfort: no pointer-lock
    // free look, which turned every hand movement into a camera swing.
    // Physical key positions (e.code), so WASD works on any layout and a modifier pressed
    // mid-hold can't change the key-up value and leave a key stuck.
    const name = (e: KeyboardEvent): string => {
      if (e.code.startsWith('Key')) return e.code.slice(3).toLowerCase();
      return e.code.toLowerCase(); // ArrowUp -> 'arrowup' etc.
    };
    window.addEventListener('keydown', (e) => {
      if (e.metaKey || e.ctrlKey) {
        // macOS swallows key-ups while Cmd is held: drop held keys rather than stick.
        this.keys.clear();
        return;
      }
      const k = name(e);
      if (k.startsWith('arrow') || k === 'space') e.preventDefault();
      if (!this.keys.has(k)) this.onPress(k);
      this.keys.add(k);
      this.tapped.add(k);
    });
    window.addEventListener('keyup', (e) => this.keys.delete(name(e)));
    window.addEventListener('blur', () => this.keys.clear());
    document.addEventListener('visibilitychange', () => this.keys.clear());
    const tick = (t: number): void => {
      requestAnimationFrame(tick);
      const dt = this.lastT < 0 ? 0 : Math.min(0.1, (t - this.lastT) / 1000);
      this.lastT = t;
      this.update(dt);
    };
    requestAnimationFrame(tick);
  }

  /** Hide the start card and take the helm (also called by Touch on the first tap). */
  begin(): void {
    if (this.started) {
      void this.audio.start();
      return;
    }
    if (this.gate?.()) return;
    this.started = true;
    this.overlay.classList.add('hidden');
    setTimeout(() => this.overlay.classList.add('gone'), 1000); // after its fade (index.html .start)
    document.body.classList.add('at-helm');
    void this.audio.start();
    this.onBegin?.();
  }

  private onPress(k: string): void {
    // Enter on the title card takes the helm too (keyboard-only start).
    if (!this.started && (k === 'enter' || k === 'numpadenter')) this.begin();
    if (this.started && this.onKey) this.onKey(k);
    if (k === 'h') {
      if (this.settings) this.settings.toggle('hud');
      else document.body.classList.toggle('nohud');
    }
    if (this.locked) return;
    if (k === 'w' || k === 'arrowup') this.nudge(THROTTLE_NUDGE);
    if (k === 's' || k === 'arrowdown') this.nudge(-THROTTLE_NUDGE);
    if (k === 'x') {
      this.helm.throttle = 0;
      this.detent = 0;
    }
  }

  private nudge(d: number): void {
    const a = this.helm.throttle;
    let b = Math.max(-1, Math.min(1, a + d));
    // Crossing STOP: stop there first.
    if ((a > 0 && b < 0) || (a < 0 && b > 0)) {
      b = 0;
      this.detent = STOP_DETENT;
    }
    this.helm.throttle = b;
  }

  /** Per-frame lever / wheel motion (runs on its own animation frame; real time). */
  private update(dt: number): void {
    if (dt <= 0) return;
    const w = this.keys.has('w') || this.keys.has('arrowup');
    const s = this.keys.has('s') || this.keys.has('arrowdown');
    let rate = (w ? 1 : 0) - (s ? 1 : 0);
    if (rate === 0) rate = this.touchThrottle;
    if (this.locked) rate = 0;
    if (this.detent > 0) {
      this.detent -= dt;
      if (Math.abs(this.helm.throttle) < 1e-6) rate = 0;
    } else if (rate !== 0) {
      this.nudge(rate * THROTTLE_RATE * dt);
    }

    const a = this.down('a') || this.down('arrowleft');
    const d = this.down('d') || this.down('arrowright');
    this.tapped.clear();
    let want = (a ? 1 : 0) - (d ? 1 : 0);
    if (want === 0) want = this.touchRudder;
    if (this.locked) want = 0;
    const r = this.helm.rudder;
    const maxStep = (Math.abs(want) < Math.abs(r) || want * r < 0 ? RUDDER_RETURN : RUDDER_RATE) * dt;
    this.helm.rudder = r + Math.max(-maxStep, Math.min(maxStep, want - r));
  }

  private down(k: string): boolean {
    return this.keys.has(k) || this.tapped.has(k);
  }

  /** Lever position as the old telegraph steps (-2..4), for compatibility. */
  get telegraphStep(): number {
    const t = this.helm.throttle;
    return Math.round(t >= 0 ? t * 4 : t * 2);
  }

  get canvasEl(): HTMLCanvasElement {
    return this.canvas;
  }
}
