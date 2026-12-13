export interface HudState {
  speed: number;
  heading: number;
  throttle: number;
  rudder: number;
  wind: number;
}

/**
 * Understated instrument readout, like a camera operator's view with a small bridge repeater,
 * plus a helm repeater (throttle lever and rudder angle) that moves the instant the helm does.
 * The DOM is built once; text refreshes at 10 Hz, the gauges every frame they change.
 */
export class Hud {
  private readonly el: HTMLDivElement;
  private readonly hdg: HTMLSpanElement;
  private readonly spd: HTMLSpanElement;
  private readonly wnd: HTMLSpanElement;
  private readonly thrText: HTMLSpanElement;
  private readonly rudText: HTMLSpanElement;
  private readonly thrAhead: HTMLDivElement;
  private readonly thrAstern: HTMLDivElement;
  private readonly rudNeedle: HTMLDivElement;
  private readonly fpsEl: HTMLDivElement;
  private acc = 1;
  private shownThr = NaN;
  private shownRud = NaN;

  constructor() {
    this.el = document.createElement('div');
    this.el.className = 'hud';
    this.el.innerHTML = `
      <div class="hud-text"><span class="h-hdg"></span><span class="h-spd"></span><span class="h-wnd"></span></div>
      <div class="helm">
        <div class="helm-thr"><div class="thr-track"><div class="thr-zero"></div><div class="thr-ahead"></div><div class="thr-astern"></div></div><span class="h-thr"></span></div>
        <div class="helm-rud"><div class="rud-track"><div class="rud-mid"></div><div class="rud-needle"></div></div><span class="h-rud"></span></div>
      </div>`;
    document.body.appendChild(this.el);
    // Frame-rate readout (top right; shown with the body class 'showfps', independent of the HUD).
    this.fpsEl = document.createElement('div');
    this.fpsEl.className = 'fps-readout';
    document.body.appendChild(this.fpsEl);
    const q = <T extends HTMLElement>(s: string): T => this.el.querySelector(s) as T;
    this.hdg = q('.h-hdg');
    this.spd = q('.h-spd');
    this.wnd = q('.h-wnd');
    this.thrText = q('.h-thr');
    this.rudText = q('.h-rud');
    this.thrAhead = q('.thr-ahead');
    this.thrAstern = q('.thr-astern');
    this.rudNeedle = q('.rud-needle');
  }

  /** Frame-rate readout text: call about once a second. `detail` e.g. the quality level. */
  setFps(fps: number, detail = ''): void {
    if (!document.body.classList.contains('showfps')) return;
    this.fpsEl.textContent = `${Math.round(fps)} FPS${detail ? `  ·  ${detail}` : ''}`;
  }

  update(dt: number, s: HudState): void {
    // Gauges: only touch the DOM when the value moved visibly.
    if (!(Math.abs(s.throttle - this.shownThr) < 0.004)) {
      this.shownThr = s.throttle;
      this.thrAhead.style.transform = `scaleY(${Math.max(0, s.throttle).toFixed(3)})`;
      this.thrAstern.style.transform = `scaleY(${Math.max(0, -s.throttle).toFixed(3)})`;
      this.thrText.textContent = Math.abs(s.throttle) < 0.02 ? 'STOP' : s.throttle > 0 ? `AHEAD ${Math.round(s.throttle * 100)}%` : `ASTERN ${Math.round(-s.throttle * 100)}%`;
    }
    if (!(Math.abs(s.rudder - this.shownRud) < 0.004)) {
      this.shownRud = s.rudder;
      // +rudder = port = needle to the left.
      this.rudNeedle.style.transform = `translateX(${(-s.rudder * 50).toFixed(1)}px)`;
      this.rudText.textContent = Math.abs(s.rudder) < 0.05 ? 'MIDSHIPS' : `${Math.round(Math.abs(s.rudder) * 35)}° ${s.rudder > 0 ? 'PORT' : 'STBD'}`;
    }
    this.acc += dt;
    if (this.acc < 0.1) return;
    this.acc = 0;
    const kn = s.speed * 1.94384;
    // three.js: heading measured from +Z toward +X. Treat -Z as north, +X as west so the compass reads naturally.
    let hdg = Math.round(180 - (s.heading * 180) / Math.PI) % 360;
    if (hdg < 0) hdg += 360;
    this.hdg.textContent = `HDG ${hdg.toFixed(0).padStart(3, '0')}°`;
    this.spd.textContent = `${kn.toFixed(1)} KN`;
    this.wnd.textContent = `WIND ${(s.wind * 1.94384).toFixed(0)} KN`;
  }
}
