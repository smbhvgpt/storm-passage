import type { Controls } from './Controls';

/** What Touch needs from the camera rig. */
export interface OrbitLike {
  /** Orbit by a drag of (dx, dy) CSS pixels; `sens` scales the mouse sensitivity. */
  orbit(dx: number, dy: number, sens?: number): void;
  /** Multiply the camera distance (pinch). */
  zoom(factor: number): void;
}

const STICK_R = 56; // px: knob travel
const DEAD_THR = 0.28; // vertical dead zone (a steering thumb drifts up and down)
const DEAD_RUD = 0.12;
/**
 * Touch orbit sensitivity relative to the mouse drag. Comfort: was 2.6 (~0.011 rad/px), so a small
 * thumb movement whipped the view round; ~1.3 matches the feel of the mouse.
 */
const ORBIT_SENS = 1.3;

/**
 * Phone / tablet controls: a virtual stick at the lower left (up/down moves the throttle lever,
 * which stays where it is left; left/right is the wheel, which springs back), one-finger drag
 * anywhere else orbits the camera, two-finger pinch zooms. The first tap takes the helm and
 * starts the sound. Only shown on touch devices (body.touch), or after the first touch.
 */
export class Touch {
  private readonly base: HTMLDivElement;
  private readonly knob: HTMLDivElement;
  private stickId = -1;
  private cx = 0;
  private cy = 0;
  // Up to two camera fingers.
  private readonly camId = [-1, -1];
  private readonly camX = [0, 0];
  private readonly camY = [0, 0];
  private pinchD = 0;

  constructor(
    private readonly controls: Controls,
    private readonly rig: OrbitLike,
    private readonly audio: { start(): Promise<void> },
  ) {
    this.base = document.createElement('div');
    this.base.className = 'stick';
    this.base.innerHTML = '<div class="stick-ring"></div><div class="stick-knob"></div><span class="stick-up">AHEAD</span><span class="stick-dn">ASTERN</span>';
    this.knob = this.base.querySelector('.stick-knob') as HTMLDivElement;
    document.body.appendChild(this.base);

    const opts: AddEventListenerOptions = { passive: false };
    document.addEventListener('touchstart', (e) => this.onStart(e), opts);
    document.addEventListener('touchmove', (e) => this.onMove(e), opts);
    document.addEventListener('touchend', (e) => this.onEnd(e), opts);
    document.addEventListener('touchcancel', (e) => this.onEnd(e), opts);
    // iOS Safari: no page pinch-zoom / double-tap zoom over the game.
    const stop = (e: Event): void => e.preventDefault();
    document.addEventListener('gesturestart', stop, opts);
    document.addEventListener('gesturechange', stop, opts);
    document.addEventListener('dblclick', stop, opts);
    const reset = (): void => this.releaseAll();
    window.addEventListener('orientationchange', reset);
    window.addEventListener('blur', reset);
    document.addEventListener('visibilitychange', reset);
  }

  private onStart(e: TouchEvent): void {
    document.body.classList.add('touch');
    // The start card handles its own tap (click), which starts the sound inside the gesture.
    if (!this.controls.started) return;
    e.preventDefault();
    const r = this.base.getBoundingClientRect();
    const bx = r.left + r.width / 2;
    const by = r.top + r.height / 2;
    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i];
      const dx = t.clientX - bx;
      const dy = t.clientY - by;
      if (this.stickId < 0 && dx * dx + dy * dy < (r.width * 0.8) ** 2) {
        this.stickId = t.identifier;
        this.cx = bx;
        this.cy = by;
        this.base.classList.add('held');
        this.moveStick(t.clientX, t.clientY);
      } else if (this.camId[0] < 0 || this.camId[1] < 0) {
        const k = this.camId[0] < 0 ? 0 : 1;
        this.camId[k] = t.identifier;
        this.camX[k] = t.clientX;
        this.camY[k] = t.clientY;
        this.pinchD = this.camDist();
      }
    }
  }

  private onMove(e: TouchEvent): void {
    if (!this.controls.started) return;
    e.preventDefault();
    let moved0x = 0;
    let moved0y = 0;
    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i];
      if (t.identifier === this.stickId) {
        this.moveStick(t.clientX, t.clientY);
        continue;
      }
      const k = t.identifier === this.camId[0] ? 0 : t.identifier === this.camId[1] ? 1 : -1;
      if (k < 0) continue;
      if (k === 0 || this.camId[0] < 0) {
        moved0x += t.clientX - this.camX[k];
        moved0y += t.clientY - this.camY[k];
      }
      this.camX[k] = t.clientX;
      this.camY[k] = t.clientY;
    }
    if (this.camId[0] >= 0 && this.camId[1] >= 0) {
      const d = this.camDist();
      if (this.pinchD > 10 && d > 10) this.rig.zoom(this.pinchD / d);
      this.pinchD = d;
    } else if (moved0x !== 0 || moved0y !== 0) {
      this.rig.orbit(moved0x, moved0y, ORBIT_SENS);
    }
  }

  private onEnd(e: TouchEvent): void {
    if (this.controls.started) {
      if (e.cancelable) e.preventDefault();
      // iOS unlocks Web Audio on touchend: (re)start it on every lift; cheap once running.
      void this.audio.start();
    }
    for (let i = 0; i < e.changedTouches.length; i++) {
      const id = e.changedTouches[i].identifier;
      if (id === this.stickId) this.releaseStick();
      if (id === this.camId[0]) this.camId[0] = -1;
      if (id === this.camId[1]) this.camId[1] = -1;
    }
    this.pinchD = this.camDist();
  }

  private camDist(): number {
    if (this.camId[0] < 0 || this.camId[1] < 0) return 0;
    return Math.hypot(this.camX[0] - this.camX[1], this.camY[0] - this.camY[1]);
  }

  private moveStick(x: number, y: number): void {
    let dx = x - this.cx;
    let dy = y - this.cy;
    const l = Math.hypot(dx, dy);
    if (l > STICK_R) {
      dx *= STICK_R / l;
      dy *= STICK_R / l;
    }
    this.knob.style.transform = `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px)`;
    const ax = dx / STICK_R;
    const ay = -dy / STICK_R;
    const dz = (v: number, d: number): number => (Math.abs(v) < d ? 0 : (v - Math.sign(v) * d) / (1 - d));
    this.controls.touchThrottle = dz(ay, DEAD_THR);
    // Stick right = turn to starboard = negative (port-positive) rudder.
    this.controls.touchRudder = -dz(ax, DEAD_RUD);
  }

  private releaseStick(): void {
    this.stickId = -1;
    this.controls.touchThrottle = 0;
    this.controls.touchRudder = 0;
    this.knob.style.transform = '';
    this.base.classList.remove('held');
  }

  private releaseAll(): void {
    this.releaseStick();
    this.camId[0] = this.camId[1] = -1;
    this.pinchD = 0;
  }
}
