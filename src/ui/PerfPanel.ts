/**
 * On-device speed panel: a live readout (top right, once a second) and a test of about a minute
 * and a half that prints a short text block to copy. Loaded only on request (?perf=1 or the
 * settings button). No network calls, nothing stored: the first result is kept in memory so a
 * later run can be compared with it.
 *
 * The panel touches the game only through PerfHooks. Every hook is optional: a missing one skips
 * its part of the test and is named in the result. Whatever the test changes is queued for undo
 * first, and all of it is put back when the test ends, fails, is stopped or the panel is closed.
 * Steps that would change the picture (effects off, other scale) run behind an opaque cover.
 */

/** Effects measured one at a time. The setter gets false = off, true = as the quality level has it. */
export type PerfSwitch = 'halos' | 'beam' | 'sky' | 'sea' | 'spray' | 'post' | 'sim' | 'refresh';

/** 'auto' = the governor decides, 'even30' = a steady 30, 'free' = draw on every animation frame. */
export type PerfPace = 'auto' | 'even30' | 'free';

/** Same names as FrameGovernor.stats. Times in ms (refresh and period are gaps, not Hz). */
export interface PerfStats {
  refresh: number;
  period: number;
  fps: number;
  /** 0..100. */
  latePct: number;
  p50: number;
  p95: number;
  worst: number;
  capped: boolean;
  scale: number;
}

export interface PerfInfo {
  /** Quality level name. */
  quality: string;
  /** Internal render size in pixels, after the scale (not the canvas size). */
  width: number;
  height: number;
  /** Smoothed GPU time (ms), < 0 = no GPU timer. */
  gpuMs: number;
}

export interface PerfPose {
  /**
   * Orbit angle (rad): 0 = dead astern looking forward, PI = ahead of the bow looking back. Measure
   * it from the heading the autopilot holds, not the live one, which yaws with the waves:
   * rig.yaw = heldHeading + Math.PI + bearing.
   */
  bearing: number;
  /** Orbit elevation (rad) and range (m). */
  pitch: number;
  distance: number;
}

export interface PerfHooks {
  info?(): PerfInfo;
  /** The governor's stats getter (read once a second). */
  stats?(): PerfStats | null;
  /**
   * Called with true before anything else and false last. The place to put the boat at the start of
   * today's storm, stop the passage clock, damage, encounters and automatic lightning, and on
   * false to put all of that back as it was.
   */
  session?(on: boolean): void;
  /**
   * While true the frame loop returns at once: no simulation, no drawing. On false also reset the
   * loop's clock and the governor (noteReset), or the pause counts as one very late frame.
   */
  hold?(on: boolean): void;
  /**
   * Draws the frozen scene once: every pass of a normal frame at its normal rate, with the scene
   * clock standing still (dt 0). Only called while held, several times in one task.
   */
  renderOnce?(): void;
  /** Waits for the GPU: renderer.setRenderTarget(null), then gl.readPixels of one pixel. */
  readback?(): void;
  switches?: Partial<Record<PerfSwitch, (on: boolean) => void>>;
  /** Internal render scale, in the unit of PerfStats.scale. */
  scale?: { get(): number; set(s: number): void };
  pace?(mode: PerfPace): void;
  /** True: the boat steers a fixed heading at cruise by itself. False: the helm is the player's again. */
  autopilot?(on: boolean): void;
  /** Fixed camera path, called every animation frame (the object is reused). null = the player's view back. */
  camera?(pose: PerfPose | null): void;
  /** One lightning flash. Return false if it was not fired (the player has lightning turned off). */
  flash?(): boolean | void;
  /** The panel was closed. */
  onClose?(): void;
}

const STYLE_ID = 'perf-style';
const CSS = `
.pp { position: fixed; inset: 0; z-index: 10; pointer-events: none; color: rgba(225,230,233,0.78);
  font: 500 10.5px/1.6 ui-monospace, "SF Mono", Menlo, monospace; letter-spacing: 0.05em; }
.pp.run { pointer-events: auto; }
.pp-live { position: absolute; right: calc(14px + env(safe-area-inset-right)); top: calc(36px + env(safe-area-inset-top));
  display: grid; gap: 8px; min-width: 210px; padding: 10px 12px; pointer-events: auto; border-radius: 6px;
  background: rgba(8,11,14,0.86); border: 1px solid rgba(225,230,233,0.1); }
.pp-lines { white-space: pre; }
.pp-status { color: #e8b56a; }
.pp-row { display: flex; flex-wrap: wrap; gap: 8px; }
.pp:not(.run) .pp-busy, .pp.run .pp-idle, .pp.blind .pp-lines { display: none; }
.pp button { padding: 8px 12px; border-radius: 4px; cursor: pointer; outline: none; background: none;
  border: 1px solid rgba(225,230,233,0.18); color: rgba(225,230,233,0.75); font: inherit; line-height: 1;
  letter-spacing: 0.12em; text-transform: uppercase; }
.pp button:hover, .pp button:focus-visible { background: rgba(225,230,233,0.08); color: #f2f4f5; }
.pp button.pp-main { border-color: rgba(232,181,106,0.7); background: rgba(232,181,106,0.14); color: #f2f4f5; }
.pp button.pp-main:hover, .pp button.pp-main:focus-visible { background: rgba(232,181,106,0.24); }
body.touch .pp button { padding: 13px 14px; }
.pp-cover { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
  padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
  background: rgba(18,23,27,0.4); opacity: 0; visibility: hidden;
  transition: opacity 0.6s ease, background 0.6s ease, visibility 0s linear 0.6s; }
.pp-cover.on { opacity: 1; visibility: visible; pointer-events: auto;
  transition: opacity 0.6s ease, background 0.6s ease, visibility 0s linear 0s; }
.pp-cover.solid { background: rgb(18,23,27); }
.pp-card { display: grid; gap: 14px; width: min(560px, 88vw); max-height: 86vh; padding: 20px; box-sizing: border-box;
  border-radius: 8px; background: rgba(8,11,14,0.92); border: 1px solid rgba(225,230,233,0.1); }
.pp-title { font-size: 12px; letter-spacing: 0.3em; color: #f2f4f5; }
.pp-text { white-space: pre-line; font-size: 11.5px; }
.pp-out { width: 100%; height: min(380px, 52vh); padding: 10px; box-sizing: border-box; resize: none; outline: none;
  border-radius: 4px; border: 1px solid rgba(225,230,233,0.12); background: rgba(225,230,233,0.04); color: rgba(225,230,233,0.9);
  font: 500 11px/1.6 ui-monospace, "SF Mono", Menlo, monospace; white-space: pre-wrap;
  -webkit-user-select: text; user-select: text; -webkit-touch-callout: default; touch-action: pan-y; }
/* Below the compass and the orders strip on phones and narrow windows. */
@media (max-width: 760px) { .pp-live { top: calc(136px + env(safe-area-inset-top)); } }
/* Title card, offers and the plain frame-rate line would change or bias what is measured. */
body.pp-run .start, body.pp-run .qpick, body.pp-run .qtoast, body.pp-run .fps-readout { display: none; }
`;

const VERSION = 1;
const SWITCHES: readonly [PerfSwitch, string][] = [
  ['halos', 'lamp halos'],
  ['beam', 'searchlight beam'],
  ['sky', 'sky'],
  ['sea', 'sea surface'],
  ['spray', 'spray and rain'],
  ['post', 'post extras'],
  ['sim', 'sea simulation'],
  ['refresh', 'reflections, shadows'],
];

// Test timing (seconds).
const COVER_S = 0.7; // the cover's fade, with a little to spare
const SETTLE_S = 2.5; // the governor ignores the first 2 s after a reset
const CAP_S = 3;
const SMOOTH_S = 40;
const FLASH_AT = 32; // while looking at the bow: the dearest view and the dearest moment
const AB_S = 9; // measured, after AB_SETTLE_S in the same pace
const AB_SETTLE_S = 1;
// Cost step: frames per reading (fewer if one reading would block the page for longer than
// BATCH_MS) and readings per step, of which the median counts.
const BATCH = 8;
const BATCH_MS = 600;
const READINGS = 3;

// Camera path: chase view, one slow swing round to the bow (about 9 deg/s), then hold there.
const CHASE = 0.3;
const BOW = 2.9;
const SWING_AT = 10;
const SWING_S = 16;

/** Display refresh gaps (ms) an estimate may snap to. */
const REFRESH = [6.944, 8.333, 10, 11.111, 13.333, 16.667, 20, 33.333];

interface GapSummary {
  fps: number;
  latePct: number;
  p50: number;
  p95: number;
  worst: number;
  /** Gaps over 50 ms after the first 5 s. */
  long: number;
}

/** Gaps between drawn frames, recorded without allocating. */
class GapLog {
  private readonly gaps = new Float32Array(16384);
  private n = 0;
  private late = 0;
  private long = 0;
  private total = 0;
  private last = NaN;

  /** `limit`: a gap above it (ms) counts as late. */
  add(now: number, limit: number): void {
    const g = now - this.last;
    this.last = now;
    if (!(g > 0) || this.n >= this.gaps.length) return;
    this.gaps[this.n++] = g;
    this.total += g;
    if (g > limit) this.late++;
    if (g > 50 && this.total > 5000) this.long++;
  }

  /** Forgets the gaps; `cut` also forgets the last frame, so a pause is not counted as a gap. */
  clear(cut: boolean): void {
    this.n = this.late = this.long = this.total = 0;
    if (cut) this.last = NaN;
  }

  summary(): GapSummary {
    const n = this.n;
    const s = this.gaps.slice(0, n).sort();
    const at = (q: number): number => (n > 0 ? s[Math.min(n - 1, Math.floor(q * n))] : NaN);
    return {
      fps: n > 0 ? (1000 * n) / this.total : NaN,
      latePct: n > 0 ? (100 * this.late) / n : NaN,
      p50: at(0.5),
      p95: at(0.95),
      worst: at(1),
      long: this.long,
    };
  }
}

/** What one test run found; parts that did not run stay undefined. */
interface Result {
  at: Date;
  info?: PerfInfo;
  scale?: number;
  /** Refresh gap (ms) of the idle page, and whether it was a steady 30. */
  refresh?: number;
  capped?: boolean;
  cost?: number;
  /** Cost at the end of the step over cost at its start (heat). */
  drift?: number;
  steps: [string, number][];
  scaled?: { scale: number; ms: number; mpFull: number; mpScaled: number };
  smooth?: GapSummary;
  scaleChanges: number;
  scaleMin: number;
  period?: number;
  flash: boolean;
  pace: Partial<Record<PerfPace, GapSummary>>;
  felt?: string;
  notes: string[];
}

/** Thrown out of the running test when it is stopped or the panel closes. */
class Stopped extends Error {}

/** The first complete run since the page loaded: later runs print the difference (heat). */
let firstRun: { at: number; quality: string; cost: number; late: number } | null = null;

const f1 = (v: number | undefined): string => (v !== undefined && Number.isFinite(v) ? v.toFixed(1) : '-');
const f0 = (v: number | undefined): string => (v !== undefined && Number.isFinite(v) ? v.toFixed(0) : '-');
const hz = (gap: number | undefined): string => (gap !== undefined && gap > 0 ? f0(1000 / gap) : '-');

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  e.textContent = text;
  return e;
}

function button(text: string, onClick: () => void, main = false): HTMLButtonElement {
  const b = el('button', main ? 'pp-main' : '', text);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

/** Device and browser in a few words, so blocks pasted from several devices can be told apart. */
function deviceName(): string {
  const ua = navigator.userAgent;
  const mac = /Macintosh/.test(ua);
  const ipad = /iPad/.test(ua) || (mac && navigator.maxTouchPoints > 1); // iPadOS reports a Mac
  const dev = /iPhone/.test(ua) ? 'iPhone' : ipad ? 'iPad' : mac ? 'Mac' : /Android/.test(ua) ? 'Android' : 'Computer';
  const names: [string, RegExp][] = [
    ['Edge', /Edg(?:iOS|A)?\/(\d+)/],
    ['Chrome', /(?:Chrome|CriOS)\/(\d+)/],
    ['Firefox', /(?:Firefox|FxiOS)\/(\d+)/],
    ['Safari', /Version\/(\d+(?:\.\d+)?)/],
  ];
  for (const [name, re] of names) {
    const m = re.exec(ua);
    if (m) return `${dev}, ${name} ${m[1]}`;
  }
  return dev;
}

/** Refresh gap (ms) from raw animation-frame gaps: the lower-quartile cluster, snapped to a known rate. */
function estimateRefresh(gaps: readonly number[]): number {
  if (gaps.length < 10) return NaN;
  const s = [...gaps].sort((a, b) => a - b);
  const q = s[Math.floor(s.length / 4)];
  // Averaged over the cluster: Safari's clock has 1 ms steps, so 60 Hz arrives as 16 and 17.
  let sum = 0;
  let n = 0;
  for (const g of s) {
    if (g < q * 0.75 || g > q * 1.25) continue;
    sum += g;
    n++;
  }
  const mean = sum / n;
  const best = REFRESH.reduce((a, b) => (Math.abs(b - mean) < Math.abs(a - mean) ? b : a));
  return Math.abs(best - mean) < best * 0.08 ? best : mean;
}

function report(r: Result): string {
  const out: string[] = [`STORM PASSAGE SPEED TEST  v${VERSION}`];
  const when = r.at.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  out.push(`${deviceName()} | ${when}`);
  const cap = r.capped === undefined ? 'cap not checked' : r.capped ? 'CAPPED AT 30' : 'not capped';
  const size = r.info ? `${r.info.quality} | ${r.info.width}x${r.info.height}` : 'level and size unknown';
  out.push(`Screen ${hz(r.refresh)} Hz | ${cap} | ${size}${r.scale !== undefined ? ` scale ${r.scale.toFixed(2)}` : ''}`);
  if (r.capped) out.push('Device is capped at 30: turn off Low Power Mode, let it cool, and retry');

  const cost = r.cost;
  if (cost !== undefined) {
    out.push(`Cost per frame  ${f1(cost)} ms`);
    const line = (name: string, ms: number): string => ` ${name.padEnd(29)}${f1(ms).padStart(5)}  (saves ${f1(cost - ms)})`;
    for (const [name, ms] of r.steps) out.push(line(`without ${name}`, ms));
    const s = r.scaled;
    if (s) {
      out.push(line(`at scale ${s.scale.toFixed(2)}`, s.ms));
      if (s.mpFull - s.mpScaled > 0.02) {
        const perMp = (cost - s.ms) / (s.mpFull - s.mpScaled);
        out.push(` about ${f1(cost - perMp * s.mpFull)} ms fixed + ${f1(perMp)} ms per megapixel`);
      }
    }
    if (r.drift !== undefined && Math.abs(r.drift - 1) > 0.1) {
      out.push(` cost moved ${r.drift > 1 ? 'up' : 'down'} ${f0(Math.abs(r.drift - 1) * 100)}% during this step`);
    }
  } else out.push('Cost per frame  not measured');

  const m = r.smooth;
  if (m) {
    out.push(`Smoothness ${SMOOTH_S} s: ${f0(m.fps)} fps | late ${f1(m.latePct)}% | p50 ${f1(m.p50)} p95 ${f1(m.p95)} worst ${f0(m.worst)} ms`);
    out.push(` gaps over 50 ms after 5 s: ${m.long} | drawing at ${hz(r.period)} Hz${r.flash ? '' : ' | no flash'}`);
    if (Number.isFinite(r.scaleMin)) out.push(` scale changes: ${r.scaleChanges} | lowest ${r.scaleMin.toFixed(2)}`);
  } else out.push(`Smoothness ${SMOOTH_S} s: not measured`);

  const a = r.pace.even30;
  const b = r.pace.free;
  if (a && b) out.push(`Even 30: ${f0(a.fps)} fps, late ${f1(a.latePct)}% | free: ${f0(b.fps)} fps, late ${f1(b.latePct)}%`);
  out.push(`Felt smoother: ${r.felt ?? 'not asked'}`);
  if (r.info) out.push(r.info.gpuMs >= 0 ? `GPU timer ${f1(r.info.gpuMs)} ms` : 'No GPU timer');

  if (cost !== undefined && m) {
    const quality = r.info?.quality ?? '';
    if (!firstRun) firstRun = { at: r.at.getTime(), quality, cost, late: m.latePct };
    else if (firstRun.quality === quality) {
      const pct = (cost / firstRun.cost - 1) * 100;
      const min = f0((r.at.getTime() - firstRun.at) / 60000);
      out.push(`Against the first run ${min} min ago: cost ${pct < 0 ? '' : '+'}${f0(pct)}%, late ${f1(firstRun.late)}% then`);
    }
  }
  for (const n of r.notes) out.push(`Note: ${n}`);
  return out.join('\n');
}

export class PerfPanel {
  private root: HTMLDivElement | null = null;
  private lines!: HTMLDivElement;
  private status!: HTMLDivElement;
  private cover!: HTMLDivElement;
  private card!: HTMLDivElement;
  private cardText: HTMLDivElement | null = null;

  private raf = 0;
  private liveAt = 0;
  /** True once the game reports its drawn frames; until then every animation frame counts as one. */
  private fed = false;
  private readonly live = new GapLog();
  private readonly log = new GapLog();
  private logging = false;
  // Refresh gap and cadence (ms) that "late" is judged by; `forced` = set by the A/B step.
  private refresh = 16.667;
  private period = 16.667;
  private forced = false;
  private scaleSeen = NaN;

  // The running test: its result, the undo stack and the wait it is suspended in.
  private result: Result | null = null;
  private readonly undo: (() => void)[] = [];
  private halted: Stopped | null = null;
  private each: ((now: number) => void) | null = null;
  private fail: ((e: Stopped) => void) | null = null;
  private perBatch = BATCH;
  private clearTimer = 0;
  private shownText = '';
  private readonly pose: PerfPose = { bearing: CHASE, pitch: 0.15, distance: 24 };

  constructor(private readonly hooks: PerfHooks = {}) {}

  get isOpen(): boolean {
    return this.root !== null;
  }

  /** A test is running: the game should offer nothing and change no setting by itself. */
  get running(): boolean {
    return this.result !== null;
  }

  /** Shows the live readout; with `test` also the card that starts the speed test. */
  open(test = false): void {
    if (!this.root) {
      this.build();
      this.live.clear(true);
      this.liveAt = 0;
      this.raf = requestAnimationFrame(this.tick);
    }
    if (test && !this.running) this.intro();
  }

  /** Stops a running test, puts everything back and removes the panel. */
  close(): void {
    const root = this.root;
    if (!root) return;
    this.root = null;
    this.stop('the panel was closed');
    cancelAnimationFrame(this.raf);
    root.remove();
    this.hooks.onClose?.();
  }

  /** Call on each frame the game actually draws, with the animation-frame timestamp (ms). */
  frame(now: number): void {
    if (!this.root) return;
    if (!this.fed) {
      this.fed = true;
      this.live.clear(true);
      this.log.clear(true);
    }
    this.note(now);
  }

  private note(now: number): void {
    const limit = this.period + this.refresh / 2;
    this.live.add(now, limit);
    if (this.logging) this.log.add(now, limit);
  }

  private readonly tick = (now: number): void => {
    this.raf = requestAnimationFrame(this.tick);
    if (!this.fed) this.note(now);
    this.each?.(now);
    if (now - this.liveAt >= 1000) {
      this.liveAt = now;
      this.readout();
    }
  };

  /** Once a second: follow the governor's cadence and scale, refresh the readout. */
  private readout(): void {
    const g = this.hooks.stats?.() ?? null;
    if (g) {
      // The idle check knows the screen best; without one, believe the governor.
      if (this.result?.refresh === undefined && g.refresh > 0) this.refresh = g.refresh;
      if (!this.forced && g.period > 0) this.period = g.period;
      const r = this.result;
      if (r && this.logging && !this.forced) {
        if (Math.abs(g.scale - this.scaleSeen) > 0.005) r.scaleChanges++;
        r.scaleMin = Math.min(r.scaleMin, g.scale);
        r.period = this.period;
      }
      this.scaleSeen = g.scale;
    }
    const s = g ?? this.live.summary();
    this.live.clear(false);
    const info = this.hooks.info?.();
    this.lines.textContent = [
      `${f0(s.fps)} fps   late ${f1(s.latePct)}%`,
      `gap ${f1(s.p50)} / ${f1(s.p95)} / ${f0(s.worst)} ms`,
      `screen ${hz(this.refresh)} Hz   drawing ${hz(this.period)}${g?.capped ? '   capped' : ''}`,
      info ? `${info.quality}   ${info.width}x${info.height}${g ? `   ${f0(g.scale * 100)}%` : ''}` : 'level and size unknown',
      info && info.gpuMs >= 0 ? `GPU ${f1(info.gpuMs)} ms` : 'no GPU timer',
    ].join('\n');
  }

  // --- DOM ---

  private build(): void {
    if (!document.getElementById(STYLE_ID)) {
      const s = document.createElement('style');
      s.id = STYLE_ID;
      s.textContent = CSS;
      document.head.appendChild(s);
    }
    const root = el('div', 'pp');
    const live = el('div', 'pp-live');
    live.setAttribute('role', 'region');
    live.setAttribute('aria-label', 'Speed readout');
    this.lines = el('div', 'pp-lines', 'measuring');
    this.status = el('div', 'pp-status pp-busy');
    const idle = el('div', 'pp-row pp-idle');
    idle.append(button('Speed test', () => this.intro(), true), button('Close', () => this.close()));
    const busy = el('div', 'pp-row pp-busy');
    busy.append(button('Stop', () => this.stop('stopped by hand')));
    live.append(this.lines, this.status, idle, busy);
    this.cover = el('div', 'pp-cover');
    this.card = el('div', 'pp-card');
    this.card.setAttribute('role', 'dialog');
    this.card.setAttribute('aria-label', 'Speed test');
    this.cover.appendChild(this.card);
    root.append(live, this.cover);
    // Input on the panel must not reach the helm, the camera or the start card.
    for (const ev of ['click', 'mousedown', 'pointerdown', 'touchstart', 'touchmove', 'touchend', 'wheel', 'keydown']) {
      root.addEventListener(ev, (e) => e.stopPropagation(), { passive: true });
    }
    document.body.appendChild(root);
    this.root = root;
  }

  /** Fills and shows the card. Focus moves to a button only by hand: a held Enter must not press Stop. */
  private show(title: string, text: string, buttons: HTMLButtonElement[], extra: HTMLElement | null = null): void {
    this.cardText = el('div', 'pp-text', text);
    const row = el('div', 'pp-row');
    row.append(...buttons);
    this.card.replaceChildren(el('div', 'pp-title', title), this.cardText, ...(extra ? [extra] : []), row);
    this.cover.classList.add('on');
  }

  private hideCard(): void {
    this.cover.classList.remove('on');
    if (this.cover.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
  }

  private intro(): void {
    // Without a wake lock (old iOS, or a plain http address) the screen may lock during the test.
    const sleepy = !navigator.wakeLock && document.body.classList.contains('touch');
    this.cover.classList.remove('solid');
    const start = button('Start', () => void this.run(), true);
    this.show(
      'SPEED TEST',
      'Takes about a minute and a half. The game steers itself; the view is covered for part of it.\n' +
        '\nFirst: Low Power Mode off, normal brightness, other tabs closed.' +
        (sleepy ? ' Set Auto-Lock to 2 minutes or more.' : '') +
        '\nThere is one lightning flash. To leave it out, turn off Lightning flashes in the settings.\n' +
        '\nRun it once with the device cool, play for 10 minutes, then run it again.',
      [start, button('Not now', () => this.hideCard())],
    );
    start.focus({ preventScroll: true });
  }

  /** Status line of the running test, on the cover and in the readout. */
  private say(text: string): void {
    if (text === this.shownText) return;
    this.shownText = text;
    this.status.textContent = text;
    if (this.cardText && this.cover.classList.contains('on')) this.cardText.textContent = text;
  }

  /** Fades to the opaque cover and waits until nothing behind it can be seen. */
  private async hide(text: string, sec = COVER_S): Promise<void> {
    clearTimeout(this.clearTimer);
    this.cover.classList.add('solid');
    this.show('SPEED TEST', text, [button('Stop', () => this.stop('stopped by hand'))]);
    this.say(text);
    await this.during(sec);
  }

  private async copy(box: HTMLTextAreaElement, b: HTMLButtonElement): Promise<void> {
    let ok = false;
    try {
      await navigator.clipboard.writeText(box.value);
      ok = true;
    } catch {
      // No clipboard API on plain http addresses: select the text and use the old command.
      box.focus({ preventScroll: true });
      box.setSelectionRange(0, box.value.length);
      try {
        ok = document.execCommand('copy');
      } catch {
        /* the text stays selected */
      }
    }
    b.textContent = ok ? 'Copied' : 'Selected: copy it';
  }

  // --- Test plumbing ---

  /** Queues the way back first, then makes the change, so a hook that throws half-way is undone too. */
  private change(apply: () => void, revert: () => void): void {
    if (this.halted) throw this.halted;
    this.undo.push(revert);
    apply();
  }

  /** Takes changes back, newest first, down to `mark`. One failing hook does not keep the others. */
  private restore(mark: number): void {
    while (this.undo.length > mark) {
      const f = this.undo.pop()!;
      try {
        f();
      } catch (e) {
        console.warn('speed test: a setting could not be put back', e);
        this.result?.notes.push('a setting could not be put back; reload the page');
      }
    }
  }

  /** Ends the running test. Everything is restored before this returns. */
  private stop(why: string): void {
    if (!this.running || this.halted) return;
    this.halted = new Stopped(why);
    this.each = null;
    this.restore(0);
    const f = this.fail;
    this.fail = null;
    f?.(this.halted);
  }

  /** Waits `sec` seconds of animation frames; `each` gets the seconds so far and the timestamp. */
  private during(sec: number, each?: (t: number, now: number) => void): Promise<void> {
    return new Promise((ok, fail) => {
      if (this.halted) {
        fail(this.halted);
        return;
      }
      let t0 = NaN;
      this.fail = fail;
      this.each = (now) => {
        if (Number.isNaN(t0)) t0 = now;
        const t = (now - t0) / 1000;
        try {
          each?.(t, now);
        } catch (e) {
          this.each = null;
          fail(e);
          return;
        }
        if (t < sec || this.halted) return;
        this.each = null;
        ok();
      };
    });
  }

  private ask(title: string, text: string, choices: string[]): Promise<number> {
    return new Promise((ok, fail) => {
      if (this.halted) {
        fail(this.halted);
        return;
      }
      this.fail = fail;
      this.show(title, text, choices.map((c, i) => button(c, () => ok(i))));
    });
  }

  /** One part of the test: its changes are undone at the end, and a failure does not end the rest. */
  private async stage(name: string, f: () => Promise<void>): Promise<void> {
    const mark = this.undo.length;
    try {
      await f();
    } catch (e) {
      if (e instanceof Stopped) throw e;
      this.result?.notes.push(`${name} failed (${e instanceof Error ? e.message : String(e)})`);
    } finally {
      this.restore(mark);
    }
  }

  /** Keeps the screen on for the test: phones lock after 30 s without a touch. */
  private keepAwake(): void {
    let lock: WakeLockSentinel | null = null;
    let over = false;
    const drop = (l: WakeLockSentinel | null): void => void l?.release().catch(() => {});
    this.undo.push(() => {
      over = true;
      drop(lock);
    });
    navigator.wakeLock?.request('screen').then((l) => {
      if (over) drop(l);
      else lock = l;
    }, () => {});
  }

  private readonly onKey = (e: KeyboardEvent): void => {
    if (e.metaKey || e.ctrlKey) return;
    // The helm, chart and view keys rest during the test; buttons keep their own Enter / Space.
    e.stopImmediatePropagation();
    if (e.key === 'Escape') this.stop('stopped by hand');
  };

  private readonly onHide = (): void => {
    if (document.visibilityState !== 'visible') this.stop('the page was hidden');
  };

  // --- The test ---

  private async run(): Promise<void> {
    if (this.running || !this.root) return;
    const root = this.root;
    const r: Result = { at: new Date(), steps: [], scaleChanges: 0, scaleMin: Infinity, flash: false, pace: {}, notes: [] };
    this.result = r;
    this.halted = null;
    this.shownText = '';
    const w = window.innerWidth;
    const h = window.innerHeight;
    try {
      await this.test(r);
    } catch (e) {
      r.notes.push(e instanceof Stopped ? `stopped early: ${e.message}` : `failed (${e instanceof Error ? e.message : String(e)})`);
    } finally {
      this.restore(0);
      this.result = null;
      this.each = null;
      this.fail = null;
    }
    if (this.root !== root) return; // closed
    if (window.innerWidth !== w || window.innerHeight !== h) r.notes.push('the window changed size during the test');
    this.finish(r);
  }

  private finish(r: Result): void {
    // Stopped with the game in view: no dark cover to clear afterwards.
    if (!this.cover.classList.contains('on')) this.cover.classList.remove('solid');
    const again = button('Run again', () => this.intro());
    const done = button('Done', () => this.hideCard());
    if (r.cost === undefined && !r.smooth) {
      this.show('SPEED TEST', `No result: ${r.notes.join('; ') || 'nothing could be measured'}.\nEverything is back as it was.`, [done, again]);
    } else {
      const box = el('textarea', 'pp-out');
      box.readOnly = true;
      box.value = report(r);
      box.setAttribute('aria-label', 'Speed test result');
      const copy = button('Copy', () => void this.copy(box, copy), true);
      this.show('SPEED TEST', 'Copy this text and paste it back.', [copy, again, done], box);
      copy.focus({ preventScroll: true });
    }
    // The boat and camera jump back behind the cover, which then clears.
    this.clearTimer = window.setTimeout(() => this.cover.classList.remove('solid'), 500);
  }

  private async test(r: Result): Promise<void> {
    const h = this.hooks;
    const root = this.root!;
    const missing = (['info', 'stats', 'session', 'hold', 'renderOnce', 'readback', 'switches', 'scale', 'pace', 'autopilot', 'camera', 'flash'] as const)
      .filter((k) => !h[k]);
    if (missing.length > 0) r.notes.push(`not connected: ${missing.join(', ')}`);

    this.change(() => {
      root.classList.add('run');
      window.addEventListener('keydown', this.onKey, true);
      document.addEventListener('visibilitychange', this.onHide);
      document.querySelector('.settings.open')?.classList.remove('open');
    }, () => {
      root.classList.remove('run');
      window.removeEventListener('keydown', this.onKey, true);
      document.removeEventListener('visibilitychange', this.onHide);
    });
    this.keepAwake();
    await this.hide('Getting ready');
    // Behind the cover from here: the title card and offers go, the boat moves to the storm's start.
    this.change(() => document.body.classList.add('pp-run'), () => document.body.classList.remove('pp-run'));
    this.change(() => h.session?.(true), () => h.session?.(false));
    this.change(() => h.autopilot?.(true), () => h.autopilot?.(false));
    this.change(() => this.aim(0), () => h.camera?.(null));
    await this.during(SETTLE_S);
    if (h.info) r.info = { ...h.info() };
    r.scale = h.stats?.()?.scale ?? h.scale?.get();

    await this.stage('Cost step', async () => {
      this.change(() => h.hold?.(true), () => h.hold?.(false));
      if (h.hold) await this.capCheck(r);
      else r.capped = h.stats?.()?.capped;
      if (h.renderOnce && h.readback) await this.costs(r);
    });
    await this.stage('Smoothness', () => this.smoothness(r));
    r.refresh ??= this.refresh;
    // At a hard 30 both sides would look the same.
    if (h.pace && !r.capped) await this.stage('Comparison', () => this.compare(r));
    await this.hide('Putting everything back');
  }

  /** Camera pose `t` seconds into the smoothness run. */
  private aim(t: number): void {
    const k = Math.min(1, Math.max(0, (t - SWING_AT) / SWING_S));
    this.pose.bearing = CHASE + (BOW - CHASE) * k * k * (3 - 2 * k);
    this.hooks.camera?.(this.pose);
  }

  /** An idle page: a steady 33 ms here is the device's own limit, whatever the game draws. */
  private async capCheck(r: Result): Promise<void> {
    for (;;) {
      this.say('Checking the screen');
      const gaps: number[] = [];
      let prev = NaN;
      await this.during(CAP_S, (t, now) => {
        if (t > 0.3 && now > prev) gaps.push(now - prev);
        prev = now;
      });
      const refresh = estimateRefresh(gaps);
      if (!Number.isFinite(refresh)) return;
      r.refresh = this.refresh = refresh;
      if (!this.hooks.stats) this.period = refresh;
      r.capped = refresh > 30 && refresh < 37 && gaps.filter((g) => g > 30 && g < 37).length >= gaps.length * 0.9;
      if (!r.capped) return;
      const text = 'This device is capped at 30 frames a second. Turn off Low Power Mode, let it cool, and check again.';
      const again = (await this.ask('CAPPED AT 30', text, ['Check again', 'Continue anyway'])) === 0;
      await this.hide('Checking the screen', 0);
      if (!again) return;
    }
  }

  /** Cost of the frozen frame (ms), complete and with one thing off at a time. */
  private async costs(r: Result): Promise<void> {
    const h = this.hooks;
    const sw = h.switches ?? {};
    const parts = SWITCHES.filter(([id]) => sw[id]);
    const total = parts.length + 2 + (h.scale ? 1 : 0);
    let step = 0;
    const next = (): void => this.say(`Measuring the cost of a frame: ${++step} of ${total}`);

    next();
    this.batch(BATCH / 2); // wakes the GPU's clock and settles shaders; not counted
    await this.during(0);
    this.perBatch = Math.max(2, Math.min(BATCH, Math.round(BATCH_MS / this.batch(2))));
    const before = await this.cost();
    r.cost = before;
    for (const [id, name] of parts) {
      next();
      await this.stage(`Without ${name}`, async () => {
        this.change(() => sw[id]?.(false), () => sw[id]?.(true));
        r.steps.push([name, await this.cost()]);
      });
    }
    const sc = h.scale;
    if (sc) {
      next();
      await this.stage('Lower scale', async () => {
        const was = sc.get();
        const scale = was > 0.75 ? 0.7 : was * 0.8;
        const mp = (): number => {
          const i = h.info?.();
          return i ? (i.width * i.height) / 1e6 : 0;
        };
        const mpFull = mp();
        this.change(() => sc.set(scale), () => sc.set(was));
        const ms = await this.cost();
        r.scaled = { scale, ms, mpFull, mpScaled: mp() };
      });
    }
    // The complete frame again: the mean of both evens out warming up, the ratio shows it.
    next();
    const after = await this.cost();
    r.cost = (before + after) / 2;
    r.drift = after / before;
  }

  /** Median of a few readings. The page gets one animation frame between them (Stop stays usable). */
  private async cost(): Promise<number> {
    this.batch(2); // targets and shaders settle after a switch; not counted
    const ms: number[] = [];
    for (let i = 0; i < READINGS; i++) {
      await this.during(0);
      ms.push(this.batch(this.perBatch));
    }
    return ms.sort((a, b) => a - b)[READINGS >> 1];
  }

  /** Draws the frozen frame `n` times, waits for the GPU, returns ms per frame. */
  private batch(n: number): number {
    const h = this.hooks;
    // One untimed frame first, so that work still queued is finished when the clock starts.
    h.renderOnce!();
    h.readback!();
    const t0 = performance.now();
    for (let i = 0; i < n; i++) h.renderOnce!();
    h.readback!();
    return Math.max(performance.now() - t0, 0.1) / n;
  }

  /** The real game on a fixed path: chase view, a slow swing to the bow, one flash there. */
  private async smoothness(r: Result): Promise<void> {
    const h = this.hooks;
    this.say('Next: the game runs by itself for 40 seconds');
    await this.during(SETTLE_S);
    this.hideCard();
    await this.during(COVER_S);
    this.record();
    let flashed = false;
    await this.during(SMOOTH_S, (t) => {
      this.aim(t);
      if (!flashed && t >= FLASH_AT) {
        flashed = true;
        r.flash = h.flash !== undefined && h.flash() !== false;
      }
      this.say(`Smoothness: ${Math.ceil(SMOOTH_S - t)} s left`);
    });
    r.smooth = this.log.summary();
    r.period ??= this.period;
    if (r.info && h.info) r.info.gpuMs = h.info().gpuMs;
  }

  /** Starts a fresh recording; it ends with the stage. */
  private record(): void {
    this.log.clear(true);
    this.change(() => {
      this.logging = true;
    }, () => {
      this.logging = false;
    });
  }

  /** Even 30 against free-running, unnamed and in random order, then the question. */
  private async compare(r: Result): Promise<void> {
    const h = this.hooks;
    const root = this.root!;
    const order: PerfPace[] = Math.random() < 0.5 ? ['even30', 'free'] : ['free', 'even30'];
    // The camera cuts back to the chase view behind the cover. No numbers while judging by eye.
    await this.hide('Next: two short runs, A and B. Watch which one feels smoother.');
    this.aim(0);
    this.change(() => root.classList.add('blind'), () => root.classList.remove('blind'));
    for (;;) {
      await this.during(SETTLE_S);
      this.hideCard();
      await this.during(COVER_S);
      for (let i = 0; i < 2; i++) {
        const mode = order[i];
        const was = this.period;
        await this.stage(`Run ${'AB'[i]}`, async () => {
          this.change(() => {
            this.forced = true;
            this.period = mode === 'free' ? this.refresh : Math.max(1, Math.round(33.333 / this.refresh)) * this.refresh;
            h.pace?.(mode);
          }, () => {
            this.forced = false;
            this.period = was;
            h.pace?.('auto');
          });
          this.say(`Now showing ${'AB'[i]}`);
          await this.during(AB_SETTLE_S);
          this.record();
          await this.during(AB_S);
          r.pace[mode] = this.log.summary();
        });
      }
      this.cover.classList.remove('solid');
      const pick = await this.ask('A OR B', 'Which felt smoother?', ['A', 'B', 'No difference', 'Show both again']);
      if (pick < 2) r.felt = `${'AB'[pick]} (${order[pick] === 'free' ? 'free-running' : 'even 30'})`;
      else if (pick === 2) r.felt = 'no difference';
      if (pick < 3) return;
      await this.hide('Once more: A, then B');
    }
  }
}
