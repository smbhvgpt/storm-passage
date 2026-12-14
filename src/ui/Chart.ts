import { NM, formatBearing, formatDistance } from '../game/nav';
import { makeRng } from '../game/seed';
import { LANDMARKS, type LandmarkDef } from '../world/layout';

/**
 * The paper sea chart: a dusk-lit Admiralty-style sheet of the approaches, drawn with Canvas 2D.
 * Overlay toggled with open()/close()/toggle(); the game keeps running behind it.
 *
 * Content: every landmark (symbol by kind, name, light characteristic, a tick once charted), a
 * graticule of fictional latitude/longitude minutes, a true compass rose, a scale in nautical
 * miles, the title cartouche, the pencilled passage plan, and (pilot difficulty only) the boat
 * and its recent track.
 *
 * Cost: everything that does not move is drawn into an offscreen layer, rebuilt only when the size,
 * plan, title or charted set changes. While open, the visible canvas is recomposed at most 4 times
 * a second (and only in pilot mode, where the boat moves). While closed, update() only samples the
 * track every 3 s into a fixed ring buffer.
 */

export interface ChartPlan {
  start: { x: number; z: number };
  dest: { x: number; z: number };
  destName: string;
  /** True course from start to destination, degrees. */
  courseBearing: number;
  /** Metres. */
  distance: number;
}

// --- palette: dusk-lit parchment, never bright ---
const PAPER = '#988f77';
const PAPER_HALO = 'rgba(152,143,119,0.85)';
const INK = '#2b2a26';
const INK_SOFT = 'rgba(43,42,38,0.72)';
const GRID = 'rgba(43,42,38,0.11)';
const ROSE = 'rgba(88,64,80,0.62)';
const SHALLOW = 'rgba(86,104,106,0.16)';
const LAND = 'rgba(112,94,62,0.9)';
const PENCIL = 'rgba(50,48,44,0.82)';
const BOAT = '#6b2f22';
const TRACK = 'rgba(107,47,34,0.45)';
const TICK = '#2f4c36';
const SERIF = 'Georgia, "Iowan Old Style", "Times New Roman", serif';

/** Light flare colours, toned down for paper (white lights shown in the chart's lamp-yellow). */
const FLARE_W = 'rgba(178,132,58,0.85)';
const FLARE_R = 'rgba(150,70,52,0.85)';
const FLARE_G = 'rgba(70,112,78,0.85)';

// --- fictional graticule: the start (world origin) sits at 57°10.0'N 6°30.0'W ---
const LAT0 = 57 + 10 / 60;
const LON0 = -(6 + 30 / 60);
const M_PER_MIN_LAT = NM;
const M_PER_MIN_LON = NM * Math.cos((LAT0 * Math.PI) / 180);

/** Label placement around a symbol: right (default), left, below. Chosen by eye for this layout. */
const LABEL_SIDE: Record<string, 'r' | 'l' | 'b'> = { hesper: 'b', varra: 'l', corran: 'l' };

/** Track: one point every 3 s, the last 200 (10 minutes). */
const TRACK_N = 200;
const TRACK_DT = 3000;
/** Track points further apart than this (m) are a jump (reset), not a passage. */
const TRACK_GAP = 600;
/** Recompose at most this often while open (ms). */
const REDRAW_MS = 250;

const STYLE_ID = 'chart-style';
const CSS = `
.chart-ov { position: fixed; inset: 0; z-index: 7; display: flex; align-items: center; justify-content: center;
  background: rgba(4,6,8,0.3); opacity: 0; visibility: hidden; pointer-events: none; outline: none;
  transition: opacity 0.4s ease, visibility 0s linear 0.4s; }
.chart-ov.open { opacity: 1; visibility: visible; pointer-events: auto; transition: opacity 0.4s ease, visibility 0s linear 0s; }
.chart-panel { position: relative; width: min(92vw, 92vh, 720px); height: min(92vw, 92vh, 720px); border-radius: 3px;
  background: ${PAPER}; box-shadow: 0 14px 44px rgba(0,0,0,0.5), 0 2px 8px rgba(0,0,0,0.3);
  transform: scale(0.985); transition: transform 0.4s ease; }
.chart-ov.open .chart-panel { transform: none; }
.chart-panel canvas { display: block; width: 100%; height: 100%; border-radius: 3px; }
.chart-x { position: absolute; top: 4px; right: 4px; width: 26px; height: 26px; padding: 0; border-radius: 50%; cursor: pointer;
  border: 1px solid rgba(43,42,38,0.3); background: rgba(163,154,128,0.55); color: rgba(43,42,38,0.78);
  font: 400 16px/1 ${SERIF}; transition: background 0.3s; }
.chart-x::before { content: ''; position: absolute; inset: -9px; }
.chart-x:hover { background: rgba(163,154,128,0.85); }
.chart-x:focus { outline: none; }
.chart-x:focus-visible { box-shadow: 0 0 0 2px rgba(43,42,38,0.45); }
@media (prefers-reduced-motion: reduce) {
  .chart-panel, .chart-ov.open .chart-panel { transform: none; transition: none; }
}
`;

/** Square world window that fits every landmark and the start, with a margin. */
function chartExtent(): { cx: number; cz: number; half: number } {
  let x0 = 0, x1 = 0, z0 = 0, z1 = 0; // include the start (origin)
  for (const l of LANDMARKS) {
    x0 = Math.min(x0, l.x);
    x1 = Math.max(x1, l.x);
    z0 = Math.min(z0, l.z);
    z1 = Math.max(z1, l.z);
  }
  return { cx: (x0 + x1) / 2, cz: (z0 + z1) / 2, half: Math.max(x1 - x0, z1 - z0) / 2 + 1200 };
}

function flareColour(l: LandmarkDef): string | null {
  const c = l.lights[0]?.color;
  if (!c) return null;
  if (c[1] > c[0] * 1.5) return FLARE_G;
  if (c[0] > c[1] * 3) return FLARE_R;
  return FLARE_W;
}

/** 'deg°min′' for a fictional latitude/longitude in decimal degrees. */
function dm(v: number, pos: string, neg: string): string {
  const a = Math.abs(v);
  let d = Math.floor(a);
  let m = Math.round((a - d) * 60);
  if (m === 60) {
    d += 1;
    m = 0;
  }
  return `${d}°${String(m).padStart(2, '0')}′${v >= 0 ? pos : neg}`;
}

export class Chart {
  /** Called when the chart opens or closes (e.g. to update a touch button). */
  onToggle: ((open: boolean) => void) | null = null;

  private readonly root: HTMLDivElement;
  private readonly panel: HTMLDivElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  /** Offscreen layer with everything that does not move. */
  private readonly layer: HTMLCanvasElement;
  private readonly lctx: CanvasRenderingContext2D;
  private grain: HTMLCanvasElement | null = null;
  private readonly ext = chartExtent();

  private opened = false;
  private returnFocus: Element | null = null;

  // Layout (css px) and resolution.
  private size = 0;
  private dpr = 1;
  private staticDirty = true;
  private lastDraw = -Infinity;

  // State drawn on the chart.
  private plan: ChartPlan | null = null;
  private title = '';
  private chartedIds: ReadonlySet<string> = new Set();
  private chartedCount = -1;
  private boatX = 0;
  private boatZ = 0;
  private heading = 0;
  private showPosition = true;

  // Track ring buffer (x, z pairs).
  private readonly track = new Float32Array(TRACK_N * 2);
  private trackHead = 0;
  private trackCount = 0;
  private lastSample = -Infinity;

  constructor(parent: HTMLElement = document.body) {
    if (!document.getElementById(STYLE_ID)) {
      const style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = CSS;
      document.head.appendChild(style);
    }
    this.root = document.createElement('div');
    this.root.className = 'chart-ov';
    this.root.tabIndex = -1;
    this.root.setAttribute('role', 'dialog');
    this.root.setAttribute('aria-modal', 'false');
    this.root.setAttribute('aria-label', 'Sea chart of the approaches');
    this.root.setAttribute('aria-hidden', 'true');

    this.panel = document.createElement('div');
    this.panel.className = 'chart-panel';
    this.canvas = document.createElement('canvas');
    this.canvas.setAttribute('role', 'img');
    this.ctx = this.canvas.getContext('2d')!;
    this.layer = document.createElement('canvas');
    this.lctx = this.layer.getContext('2d')!;

    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'chart-x';
    x.setAttribute('aria-label', 'Close chart');
    x.textContent = '×';
    x.addEventListener('click', () => this.close());

    this.panel.append(this.canvas, x);
    this.root.appendChild(this.panel);
    parent.appendChild(this.root);

    // Nothing on the overlay may reach the game canvas (orbit drag, zoom) or the touch stick.
    for (const ev of ['pointerdown', 'pointermove', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu', 'wheel', 'touchstart', 'touchmove', 'touchend']) {
      this.root.addEventListener(ev, (e) => e.stopPropagation());
    }
    // A click on the dimmed backdrop (outside the sheet) closes the chart.
    this.root.addEventListener('click', (e) => {
      if (e.target === this.root) this.close();
    });
    window.addEventListener('keydown', (e) => {
      if (this.opened && e.key === 'Escape') {
        e.preventDefault();
        this.close();
      }
    });
    new ResizeObserver((entries) => {
      const w = Math.round(entries[0].contentRect.width);
      if (w !== this.size) {
        this.size = w;
        this.staticDirty = true;
        if (this.opened) this.draw(performance.now());
      }
    }).observe(this.panel);
  }

  get isOpen(): boolean {
    return this.opened;
  }

  open(): void {
    if (this.opened) return;
    this.opened = true;
    this.returnFocus = document.activeElement;
    this.root.classList.add('open');
    this.root.setAttribute('aria-hidden', 'false');
    // Focus the dialog itself, not the close button: Space is a game key and would press it.
    this.root.focus({ preventScroll: true });
    if (!this.size) this.size = Math.round(this.panel.clientWidth);
    this.draw(performance.now());
    this.onToggle?.(true);
  }

  close(): void {
    if (!this.opened) return;
    this.opened = false;
    this.root.classList.remove('open');
    this.root.setAttribute('aria-hidden', 'true');
    const f = this.returnFocus;
    this.returnFocus = null;
    if (f instanceof HTMLElement && f !== document.body) f.focus({ preventScroll: true });
    else this.root.blur();
    this.onToggle?.(false);
  }

  toggle(): void {
    if (this.opened) this.close();
    else this.open();
  }

  /** The pencilled passage plan (null: none, e.g. free sail). */
  setPlan(plan: ChartPlan | null): void {
    this.plan = plan ? { start: { ...plan.start }, dest: { ...plan.dest }, destName: plan.destName, courseBearing: plan.courseBearing, distance: plan.distance } : null;
    this.invalidate();
  }

  /** Second cartouche line, e.g. 'Storm Passage #12 · 25 December 2026'. */
  setTitle(text: string): void {
    if (text === this.title) return;
    this.title = text;
    this.invalidate();
  }

  /** Forget the recorded track (e.g. a new passage from the start). */
  clearTrack(): void {
    this.trackHead = 0;
    this.trackCount = 0;
    this.lastSample = -Infinity;
    this.invalidate();
  }

  /**
   * Call every frame (open or not): samples the track every 3 s and, while open, redraws at
   * <= 4 Hz. showPosition: pilot difficulty (boat and track drawn); false for navigator.
   */
  update(boatX: number, boatZ: number, headingDeg: number, charted: ReadonlySet<string>, showPosition: boolean): void {
    const now = performance.now();
    this.boatX = boatX;
    this.boatZ = boatZ;
    this.heading = headingDeg;
    if (now - this.lastSample >= TRACK_DT) {
      this.lastSample = now;
      this.track[this.trackHead * 2] = boatX;
      this.track[this.trackHead * 2 + 1] = boatZ;
      this.trackHead = (this.trackHead + 1) % TRACK_N;
      if (this.trackCount < TRACK_N) this.trackCount++;
    }
    // The charted set only grows (Discovery mutates one Set), so its size says when to redraw ticks.
    if (charted !== this.chartedIds || charted.size !== this.chartedCount) {
      this.chartedIds = charted;
      this.chartedCount = charted.size;
      this.staticDirty = true;
    }
    const modeChanged = showPosition !== this.showPosition;
    this.showPosition = showPosition;
    if (!this.opened) return;
    if (this.staticDirty || modeChanged || (showPosition && now - this.lastDraw >= REDRAW_MS)) this.draw(now);
  }

  dispose(): void {
    this.close();
    this.root.remove();
  }

  // ---------------------------------------------------------------------------------------------

  private invalidate(): void {
    this.staticDirty = true;
    if (this.opened) this.draw(performance.now());
  }

  /** Map frame (css px): margin, scale (px per metre), world -> chart. */
  private get margin(): number {
    return Math.round(Math.max(18, this.size * 0.044));
  }
  private get scale(): number {
    return (this.size - 2 * this.margin) / (2 * this.ext.half);
  }
  private px(x: number): number {
    return this.margin + (x - (this.ext.cx - this.ext.half)) * this.scale;
  }
  private py(z: number): number {
    return this.margin + (z - (this.ext.cz - this.ext.half)) * this.scale;
  }
  /** Type/symbol scale: 1 at 720 px, a little smaller on phones (never below 0.8). */
  private get k(): number {
    return Math.min(1.1, Math.max(0.8, this.size / 720));
  }

  private draw(now: number): void {
    if (this.size < 40) return;
    this.lastDraw = now;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = Math.round(this.size * dpr);
    if (dpr !== this.dpr || this.canvas.width !== W) {
      this.dpr = dpr;
      this.canvas.width = this.canvas.height = W;
      this.layer.width = this.layer.height = W;
      this.staticDirty = true;
    }
    if (this.staticDirty) {
      this.staticDirty = false;
      this.drawStatic();
    }
    const c = this.ctx;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.drawImage(this.layer, 0, 0);
    if (!this.showPosition) return;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.save();
    const m = this.margin;
    c.beginPath();
    c.rect(m, m, this.size - 2 * m, this.size - 2 * m);
    c.clip();
    this.drawTrack(c);
    this.drawBoat(c);
    c.restore();
  }

  // --- the sheet --------------------------------------------------------------------------------

  private drawStatic(): void {
    const c = this.lctx;
    const S = this.size;
    const dpr = this.dpr;
    const m = this.margin;

    // Paper: base tone, grain at device resolution, soft stains, darker edges.
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.fillStyle = PAPER;
    c.fillRect(0, 0, this.layer.width, this.layer.height);
    const pat = c.createPattern(this.grainTile(), 'repeat');
    if (pat) {
      c.fillStyle = pat;
      c.fillRect(0, 0, this.layer.width, this.layer.height);
    }
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    const rng = makeRng(0x5ea_c4a7);
    for (let i = 0; i < 16; i++) {
      const x = rng() * S, y = rng() * S, r = S * (0.05 + rng() * 0.14);
      const g = c.createRadialGradient(x, y, 0, x, y, r);
      g.addColorStop(0, rng() < 0.6 ? 'rgba(84,72,50,0.045)' : 'rgba(176,166,136,0.05)');
      g.addColorStop(1, 'rgba(84,72,50,0)');
      c.fillStyle = g;
      c.fillRect(x - r, y - r, 2 * r, 2 * r);
    }
    c.strokeStyle = 'rgba(60,52,38,0.06)';
    c.lineWidth = 0.6;
    for (let i = 0; i < 70; i++) {
      const x = rng() * S, y = rng() * S, a = rng() * Math.PI, l = 4 + rng() * 10;
      c.beginPath();
      c.moveTo(x, y);
      c.quadraticCurveTo(x + Math.cos(a) * l * 0.5 + rng() * 2, y + Math.sin(a) * l * 0.5 + rng() * 2, x + Math.cos(a) * l, y + Math.sin(a) * l);
      c.stroke();
    }
    const vg = c.createRadialGradient(S / 2, S / 2, S * 0.25, S / 2, S / 2, S * 0.75);
    vg.addColorStop(0, 'rgba(70,62,44,0)');
    vg.addColorStop(1, 'rgba(70,62,44,0.22)');
    c.fillStyle = vg;
    c.fillRect(0, 0, S, S);

    this.drawBorder(c);

    // Everything on the sheet proper is clipped to the neat line.
    c.save();
    c.beginPath();
    c.rect(m, m, S - 2 * m, S - 2 * m);
    c.clip();
    this.drawGrid(c);
    for (const l of LANDMARKS) this.drawGround(c, l);
    this.drawRose(c);
    if (this.plan) this.drawPlan(c, this.plan);
    for (const l of LANDMARKS) this.drawLandmark(c, l);
    this.drawScale(c);
    this.drawCartouche(c);
    c.restore();

    // Plain-text equivalent for screen readers.
    const marks = LANDMARKS.map((l) => `${l.name}${l.lights.length ? ` (${l.characteristic})` : ''}${this.chartedIds.has(l.id) ? ', charted' : ''}`).join('; ');
    const plan = this.plan ? ` Course ${formatBearing(this.plan.courseBearing)} true, ${formatDistance(this.plan.distance)} to ${this.plan.destName}.` : '';
    this.canvas.setAttribute('aria-label', `Chart, north up. ${marks}.${plan}`);
  }

  /** A 256² tile of paper grain (dark flecks and pale fibres), made once. */
  private grainTile(): HTMLCanvasElement {
    if (this.grain) return this.grain;
    const N = 256;
    const g = document.createElement('canvas');
    g.width = g.height = N;
    const gc = g.getContext('2d')!;
    const img = gc.createImageData(N, N);
    const rng = makeRng(0x9a7e);
    for (let i = 0; i < N * N; i++) {
      const n = rng() - 0.5;
      const o = i * 4;
      if (n < 0) {
        img.data[o] = 46;
        img.data[o + 1] = 40;
        img.data[o + 2] = 28;
        img.data[o + 3] = Math.round(-n * 2 * 20);
      } else {
        img.data[o] = 196;
        img.data[o + 1] = 186;
        img.data[o + 2] = 156;
        img.data[o + 3] = Math.round(n * 2 * 12);
      }
    }
    gc.putImageData(img, 0, 0);
    this.grain = g;
    return g;
  }

  /** Outer rule, neat line, graduated minute bars and the latitude/longitude figures. */
  private drawBorder(c: CanvasRenderingContext2D): void {
    const S = this.size;
    const m = this.margin;
    const k = this.k;
    const o = Math.max(5, S * 0.012);
    c.strokeStyle = INK_SOFT;
    c.lineWidth = 1.2;
    c.strokeRect(o, o, S - 2 * o, S - 2 * o);
    c.lineWidth = 0.9;
    c.strokeRect(m, m, S - 2 * m, S - 2 * m);
    const band = 3.5 * k;
    c.lineWidth = 0.6;
    c.strokeRect(m - band, m - band, S - 2 * m + 2 * band, S - 2 * m + 2 * band);

    const { cx, cz, half } = this.ext;
    const lat = (z: number): number => LAT0 - z / M_PER_MIN_LAT / 60;
    const lon = (x: number): number => LON0 + x / M_PER_MIN_LON / 60;
    const zOfLat = (v: number): number => (LAT0 - v) * 60 * M_PER_MIN_LAT;
    const xOfLon = (v: number): number => (v - LON0) * 60 * M_PER_MIN_LON;

    c.fillStyle = INK_SOFT;
    c.font = `${(8 * k).toFixed(1)}px ${SERIF}`;
    c.textBaseline = 'middle';
    // Latitude minutes: alternate filled bars down both sides; figures every minute in the margin.
    const latTop = Math.ceil(lat(cz - half) * 60) / 60, latBot = lat(cz + half);
    for (let mins = Math.floor(latBot * 60); mins <= Math.ceil(latTop * 60); mins++) {
      const y0 = this.py(zOfLat((mins + 1) / 60)), y1 = this.py(zOfLat(mins / 60));
      const a = Math.max(m, y0), b = Math.min(S - m, y1);
      if (b > a && mins % 2 === 0) {
        c.fillRect(m - band, a, band, b - a);
        c.fillRect(S - m, a, band, b - a);
      }
      if (y1 > m + 4 && y1 < S - m - 4) {
        const t = dm(mins / 60, 'N', 'S');
        c.save();
        c.translate((m - band) / 2 + o / 2, y1);
        c.rotate(-Math.PI / 2);
        c.textAlign = 'center';
        c.fillText(t, 0, 0);
        c.restore();
      }
    }
    // Longitude minutes along top and bottom; figures every second minute.
    const lonL = lon(cx - half), lonR = lon(cx + half);
    for (let mins = Math.floor(lonL * 60); mins <= Math.ceil(lonR * 60); mins++) {
      const x0 = this.px(xOfLon(mins / 60)), x1 = this.px(xOfLon((mins + 1) / 60));
      const a = Math.max(m, x0), b = Math.min(S - m, x1);
      if (b > a && mins % 2 === 0) {
        c.fillRect(a, m - band, b - a, band);
        c.fillRect(a, S - m, b - a, band);
      }
      if (mins % 2 === 0 && x0 > m + 20 && x0 < S - m - 20) {
        c.textAlign = 'center';
        c.fillText(dm(mins / 60, 'E', 'W'), x0, (m - band) / 2 + o / 2);
        c.fillText(dm(mins / 60, 'E', 'W'), x0, S - ((m - band) / 2 + o / 2));
      }
    }
  }

  /** Faint graticule: every minute of latitude, every second minute of longitude. */
  private drawGrid(c: CanvasRenderingContext2D): void {
    const S = this.size;
    const { cx, cz, half } = this.ext;
    c.strokeStyle = GRID;
    c.lineWidth = 0.8;
    c.beginPath();
    const latTop = LAT0 - (cz - half) / M_PER_MIN_LAT / 60, latBot = LAT0 - (cz + half) / M_PER_MIN_LAT / 60;
    for (let mins = Math.ceil(latBot * 60); mins <= Math.floor(latTop * 60); mins++) {
      const y = Math.round(this.py((LAT0 - mins / 60) * 60 * M_PER_MIN_LAT)) + 0.5;
      c.moveTo(0, y);
      c.lineTo(S, y);
    }
    const lonL = LON0 + (cx - half) / M_PER_MIN_LON / 60, lonR = LON0 + (cx + half) / M_PER_MIN_LON / 60;
    for (let mins = Math.ceil(lonL * 60); mins <= Math.floor(lonR * 60); mins++) {
      if (mins % 2 !== 0) continue;
      const x = Math.round(this.px((mins / 60 - LON0) * 60 * M_PER_MIN_LON)) + 0.5;
      c.moveTo(x, 0);
      c.lineTo(x, S);
    }
    c.stroke();
  }

  /** Shoal tint, danger line and the rock itself under a mark. */
  private drawGround(c: CanvasRenderingContext2D, l: LandmarkDef): void {
    if (!l.islet) return;
    const k = this.k;
    const x = this.px(l.x), y = this.py(l.z);
    const s = this.scale;
    const rs = Math.max(l.islet.radius * 4 * s, 8 * k);
    c.fillStyle = SHALLOW;
    c.beginPath();
    c.arc(x, y, rs, 0, Math.PI * 2);
    c.fill();
    c.strokeStyle = 'rgba(43,42,38,0.32)';
    c.lineWidth = 0.7;
    c.setLineDash([1.2, 2.2]);
    c.stroke();
    c.setLineDash([]);
    if (l.kind === 'wreck') return; // the reef is awash: tint and danger line only
    // Land: an irregular blob (seeded per mark, so it never changes).
    const r = Math.max(l.islet.radius * 1.6 * s, (l.kind === 'stack' ? 2.2 : 2.8) * k);
    const rng = makeRng(l.seed * 7919 + 1);
    c.beginPath();
    const n = 9;
    for (let i = 0; i <= n; i++) {
      const a = (i / n) * Math.PI * 2;
      const rr = r * (i === n ? 1 : 0.78 + rng() * 0.4);
      const px = x + Math.cos(a) * rr, py = y + Math.sin(a) * rr;
      if (i === 0) c.moveTo(px, py);
      else c.lineTo(px, py);
    }
    c.closePath();
    c.fillStyle = LAND;
    c.fill();
    c.strokeStyle = INK_SOFT;
    c.lineWidth = 0.7;
    c.stroke();
  }

  /** True compass rose, lower right: degree ring, 30° figures, an engraved star. */
  private drawRose(c: CanvasRenderingContext2D): void {
    const m = this.margin;
    const inner = this.size - 2 * m;
    const k = this.k;
    const cx = m + inner * 0.835, cy = m + inner * 0.8, R = inner * 0.105;
    c.save();
    c.translate(cx, cy);
    c.strokeStyle = ROSE;
    c.fillStyle = ROSE;
    c.lineWidth = 0.9;
    c.beginPath();
    c.arc(0, 0, R, 0, Math.PI * 2);
    c.stroke();
    c.lineWidth = 0.6;
    c.beginPath();
    c.arc(0, 0, R * 0.86, 0, Math.PI * 2);
    c.stroke();
    c.beginPath();
    for (let d = 0; d < 360; d += 5) {
      const a = (d * Math.PI) / 180;
      const l = d % 30 === 0 ? 0.14 : d % 10 === 0 ? 0.09 : 0.05;
      const sx = Math.sin(a), sy = -Math.cos(a);
      c.moveTo(sx * R, sy * R);
      c.lineTo(sx * R * (1 - l), sy * R * (1 - l));
    }
    c.stroke();
    c.font = `${(7.5 * k).toFixed(1)}px ${SERIF}`;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    for (let d = 30; d < 360; d += 30) {
      const a = (d * Math.PI) / 180;
      c.fillText(String(d), Math.sin(a) * R * 0.71, -Math.cos(a) * R * 0.71);
    }
    // Star: four long points (N, E, S, W), half shaded like an engraved rose.
    const r1 = R * 0.6, r2 = R * 0.1;
    for (let q = 0; q < 4; q++) {
      const a = (q * Math.PI) / 2;
      const tip = { x: Math.sin(a) * r1, y: -Math.cos(a) * r1 };
      const l = { x: Math.sin(a - Math.PI / 4) * r2, y: -Math.cos(a - Math.PI / 4) * r2 };
      const r = { x: Math.sin(a + Math.PI / 4) * r2, y: -Math.cos(a + Math.PI / 4) * r2 };
      c.beginPath();
      c.moveTo(0, 0);
      c.lineTo(l.x, l.y);
      c.lineTo(tip.x, tip.y);
      c.closePath();
      c.fill();
      c.beginPath();
      c.moveTo(0, 0);
      c.lineTo(tip.x, tip.y);
      c.lineTo(r.x, r.y);
      c.closePath();
      c.stroke();
    }
    // North: an italic N just outside the ring.
    c.font = `italic ${(10 * k).toFixed(1)}px ${SERIF}`;
    c.fillText('N', 0, -R - 8 * k);
    c.restore();
  }

  /** Pencilled passage: departure circle-cross, dashed course line with its legend, destination ring. */
  private drawPlan(c: CanvasRenderingContext2D, p: ChartPlan): void {
    const k = this.k;
    const x0 = this.px(p.start.x), y0 = this.py(p.start.z);
    const x1 = this.px(p.dest.x), y1 = this.py(p.dest.z);
    const dx = x1 - x0, dy = y1 - y0;
    const len = Math.hypot(dx, dy);
    c.strokeStyle = PENCIL;
    c.fillStyle = PENCIL;
    c.lineCap = 'round';
    // Departure.
    const rs = 4.5 * k;
    c.lineWidth = 1;
    c.beginPath();
    c.arc(x0, y0, rs, 0, Math.PI * 2);
    c.moveTo(x0 - rs * 1.7, y0);
    c.lineTo(x0 + rs * 1.7, y0);
    c.moveTo(x0, y0 - rs * 1.7);
    c.lineTo(x0, y0 + rs * 1.7);
    c.stroke();
    // Destination ring.
    const rd = 10 * k;
    c.lineWidth = 1.1;
    c.beginPath();
    c.arc(x1, y1, rd, 0, Math.PI * 2);
    c.stroke();
    if (len < rs + rd + 4) return;
    const ux = dx / len, uy = dy / len;
    // Course line, stopping short of both circles.
    c.lineWidth = 1.1 * k;
    c.setLineDash([6 * k, 4 * k]);
    c.beginPath();
    c.moveTo(x0 + ux * (rs + 3), y0 + uy * (rs + 3));
    c.lineTo(x1 - ux * (rd + 3), y1 - uy * (rd + 3));
    c.stroke();
    c.setLineDash([]);
    // Direction chevron at 70 % of the way.
    const ax = x0 + dx * 0.7, ay = y0 + dy * 0.7, h = 4.5 * k;
    c.beginPath();
    c.moveTo(ax - ux * h - uy * h * 0.75, ay - uy * h + ux * h * 0.75);
    c.lineTo(ax, ay);
    c.lineTo(ax - ux * h + uy * h * 0.75, ay - uy * h - ux * h * 0.75);
    c.stroke();
    // Legend along the line, kept upright, written on the upper/left side.
    let ang = Math.atan2(dy, dx);
    if (ang > Math.PI / 2) ang -= Math.PI;
    else if (ang < -Math.PI / 2) ang += Math.PI;
    c.save();
    c.translate(x0 + dx * 0.42, y0 + dy * 0.42);
    c.rotate(ang);
    c.font = `italic ${(10 * k).toFixed(1)}px ${SERIF}`;
    c.textAlign = 'center';
    c.textBaseline = 'alphabetic';
    const t = `CRS ${formatBearing(p.courseBearing)} · ${formatDistance(p.distance)}`;
    c.lineJoin = 'round';
    c.lineWidth = 3;
    c.strokeStyle = PAPER_HALO;
    c.strokeText(t, 0, -5 * k);
    c.fillText(t, 0, -5 * k);
    c.restore();
  }

  /** Mark symbol, name, characteristic and the charted tick. */
  private drawLandmark(c: CanvasRenderingContext2D, l: LandmarkDef): void {
    const k = this.k;
    const x = this.px(l.x), y = this.py(l.z);
    c.lineCap = 'round';
    c.lineJoin = 'round';
    // Light flare (teardrop) off to the south-east, as on a real chart.
    const flare = flareColour(l);
    if (flare) {
      const L = 13 * k, w = 3.4 * k;
      c.save();
      c.translate(x, y);
      c.rotate(-Math.PI / 4); // +y rotated to point south-east
      c.beginPath();
      c.moveTo(0, 0);
      c.bezierCurveTo(w * 0.9, L * 0.45, w, L, 0, L);
      c.bezierCurveTo(-w, L, -w * 0.9, L * 0.45, 0, 0);
      c.fillStyle = flare;
      c.fill();
      c.strokeStyle = 'rgba(43,42,38,0.4)';
      c.lineWidth = 0.6;
      c.stroke();
      c.restore();
    }
    c.strokeStyle = INK;
    c.fillStyle = INK;
    switch (l.kind) {
      case 'lighthouse': {
        // Five-point star.
        const R = 3.6 * k, r = 1.5 * k;
        c.beginPath();
        for (let i = 0; i < 10; i++) {
          const a = (i * Math.PI) / 5;
          const rr = i % 2 ? r : R;
          const px = x + Math.sin(a) * rr, py = y - Math.cos(a) * rr;
          if (i === 0) c.moveTo(px, py);
          else c.lineTo(px, py);
        }
        c.closePath();
        c.fill();
        break;
      }
      case 'wreck': {
        // Dangerous wreck: hull line with three masts inside a dotted danger line.
        const w = 6 * k;
        c.lineWidth = 1.1;
        c.beginPath();
        c.moveTo(x - w, y);
        c.lineTo(x + w, y);
        c.moveTo(x - w * 0.5, y - 2.6 * k);
        c.lineTo(x - w * 0.5, y + 2.6 * k);
        c.moveTo(x, y - 3.6 * k);
        c.lineTo(x, y + 3.6 * k);
        c.moveTo(x + w * 0.5, y - 2.6 * k);
        c.lineTo(x + w * 0.5, y + 2.6 * k);
        c.stroke();
        c.lineWidth = 0.8;
        c.setLineDash([1, 2]);
        c.beginPath();
        c.ellipse(x, y, w + 3.5 * k, 6.5 * k, 0, 0, Math.PI * 2);
        c.stroke();
        c.setLineDash([]);
        break;
      }
      case 'stack': {
        // Rock awash: a cross with a dot in each quarter.
        const a = 4 * k, d = 2.1 * k;
        c.lineWidth = 1.1;
        c.beginPath();
        c.moveTo(x - a, y);
        c.lineTo(x + a, y);
        c.moveTo(x, y - a);
        c.lineTo(x, y + a);
        c.stroke();
        for (const [sx, sy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
          c.beginPath();
          c.arc(x + sx * d, y + sy * d, 0.75 * k, 0, Math.PI * 2);
          c.fill();
        }
        break;
      }
      case 'platform': {
        const h = 3.4 * k;
        c.lineWidth = 1.1;
        c.strokeRect(x - h, y - h, 2 * h, 2 * h);
        c.beginPath();
        c.arc(x, y, 1.1 * k, 0, Math.PI * 2);
        c.fill();
        break;
      }
    }

    // Labels: name, then the light characteristic in italic (lit marks only).
    const side = this.labelSide(l);
    const off = 9 * k;
    const nameFont = `${(10.5 * k).toFixed(1)}px ${SERIF}`;
    const charFont = `italic ${(9.5 * k).toFixed(1)}px ${SERIF}`;
    const lineH = 11 * k;
    let tx = x, ty = y;
    c.textAlign = side === 'r' ? 'left' : side === 'l' ? 'right' : 'center';
    c.textBaseline = 'middle';
    if (side === 'r') tx = x + off;
    else if (side === 'l') tx = x - off;
    else ty = y + off + 8 * k;
    const lit = l.lights.length > 0;
    const nameY = side === 'b' ? ty : lit ? ty - lineH * 0.45 : ty;
    c.lineJoin = 'round';
    c.lineWidth = 3;
    c.strokeStyle = PAPER_HALO;
    c.font = nameFont;
    c.strokeText(l.name, tx, nameY);
    c.fillStyle = INK;
    c.fillText(l.name, tx, nameY);
    const nameW = c.measureText(l.name).width;
    if (lit) {
      c.font = charFont;
      c.strokeText(l.characteristic, tx, nameY + lineH);
      c.fillStyle = INK_SOFT;
      c.fillText(l.characteristic, tx, nameY + lineH);
    }
    if (this.chartedIds.has(l.id)) {
      // Tick after the name (before it when the label hangs left of the mark).
      const right = side === 'r' ? tx + nameW : side === 'l' ? tx : tx + nameW / 2;
      const left = side === 'r' ? tx : side === 'l' ? tx - nameW : tx - nameW / 2;
      const s = k;
      const bx = side === 'l' ? left - 9 * s : right + 3.5 * s;
      const by = nameY + 1.5 * s;
      c.strokeStyle = TICK;
      c.lineWidth = 1.4;
      c.beginPath();
      c.moveTo(bx, by - 1.5 * s);
      c.lineTo(bx + 2 * s, by + 1 * s);
      c.lineTo(bx + 6 * s, by - 4.5 * s);
      c.stroke();
    }
  }

  /** Where a mark's label hangs; the destination's label keeps clear of the incoming course line. */
  private labelSide(l: LandmarkDef): 'r' | 'l' | 'b' {
    const p = this.plan;
    const base = LABEL_SIDE[l.id] ?? 'r';
    if (!p || Math.hypot(p.dest.x - l.x, p.dest.z - l.z) > 1) return base;
    const dx = p.dest.x - p.start.x, dz = p.dest.z - p.start.z;
    const u = (this.px(l.x) - this.margin) / (this.size - 2 * this.margin);
    // Course arrives mostly across the sheet: hang the label below; mostly up/down it: beside.
    if (Math.abs(dz) < Math.abs(dx)) return 'b';
    return u > 0.62 ? 'l' : 'r';
  }

  /** Two nautical miles, the first subdivided in fifths. */
  private drawScale(c: CanvasRenderingContext2D): void {
    const m = this.margin;
    const inner = this.size - 2 * m;
    const k = this.k;
    const nm = NM * this.scale;
    const x0 = m + inner * 0.44, y = m + inner * 0.958, h = 3 * k;
    c.strokeStyle = INK_SOFT;
    c.fillStyle = INK_SOFT;
    c.lineWidth = 0.8;
    c.strokeRect(x0, y, nm * 2, h);
    for (let i = 0; i < 5; i += 2) c.fillRect(x0 + (i * nm) / 5, y, nm / 5, h);
    c.fillRect(x0 + nm, y, nm, h);
    c.font = `${(8.5 * k).toFixed(1)}px ${SERIF}`;
    c.textAlign = 'center';
    c.textBaseline = 'bottom';
    for (let i = 0; i <= 2; i++) c.fillText(String(i), x0 + i * nm, y - 2);
    c.font = `italic ${(8.5 * k).toFixed(1)}px ${SERIF}`;
    c.textBaseline = 'top';
    c.fillText('Nautical Miles', x0 + nm, y + h + 2.5 * k);
  }

  /** Title block, top right: name of the sheet, the passage line, notes. */
  private drawCartouche(c: CanvasRenderingContext2D): void {
    const m = this.margin;
    const inner = this.size - 2 * m;
    const k = this.k;
    const x = m + inner * 0.585, y = m + inner * 0.025, w = inner * 0.39, h = inner * 0.125;
    c.fillStyle = 'rgba(166,156,128,0.55)';
    c.fillRect(x, y, w, h);
    c.strokeStyle = INK_SOFT;
    c.lineWidth = 1;
    c.strokeRect(x, y, w, h);
    c.lineWidth = 0.5;
    c.strokeRect(x + 2.5 * k, y + 2.5 * k, w - 5 * k, h - 5 * k);
    const cx = x + w / 2;
    const maxW = w - 14 * k;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillStyle = INK;
    this.fitText(c, 'Approaches — Storm Passage', cx, y + h * 0.3, maxW, 13.5 * k, '');
    c.fillStyle = INK_SOFT;
    if (this.title) this.fitText(c, this.title, cx, y + h * 0.56, maxW, 10 * k, 'italic ');
    this.fitText(c, 'Bearings true · distances in nautical miles', cx, y + h * 0.8, maxW, 7.5 * k, '');
  }

  /** fillText at `size` px, shrunk to fit `maxW`. */
  private fitText(c: CanvasRenderingContext2D, t: string, x: number, y: number, maxW: number, size: number, style: string): void {
    c.font = `${style}${size.toFixed(1)}px ${SERIF}`;
    const w = c.measureText(t).width;
    if (w > maxW) c.font = `${style}${Math.max(6, (size * maxW) / w).toFixed(1)}px ${SERIF}`;
    c.fillText(t, x, y);
  }

  // --- the moving parts (pilot only) -----------------------------------------------------------

  private drawTrack(c: CanvasRenderingContext2D): void {
    if (this.trackCount < 1) return;
    c.strokeStyle = TRACK;
    c.lineWidth = 1.2;
    c.lineCap = 'round';
    c.setLineDash([1.5, 3]);
    c.beginPath();
    const start = (this.trackHead - this.trackCount + TRACK_N) % TRACK_N;
    let px = NaN, pz = NaN;
    for (let i = 0; i <= this.trackCount; i++) {
      // Oldest -> newest, then the live position.
      let x: number, z: number;
      if (i < this.trackCount) {
        const j = ((start + i) % TRACK_N) * 2;
        x = this.track[j];
        z = this.track[j + 1];
      } else {
        x = this.boatX;
        z = this.boatZ;
      }
      const jump = !(Math.abs(x - px) < TRACK_GAP && Math.abs(z - pz) < TRACK_GAP);
      if (jump) c.moveTo(this.px(x), this.py(z));
      else c.lineTo(this.px(x), this.py(z));
      px = x;
      pz = z;
    }
    c.stroke();
    c.setLineDash([]);
  }

  private drawBoat(c: CanvasRenderingContext2D): void {
    const k = this.k;
    const m = this.margin;
    const S = this.size;
    let x = this.px(this.boatX), y = this.py(this.boatZ);
    // Off the sheet: hold it at the neat line, fainter, still pointing along the heading.
    const lo = m + 7, hi = S - m - 7;
    const off = x < lo || x > hi || y < lo || y > hi;
    if (off) {
      x = Math.min(hi, Math.max(lo, x));
      y = Math.min(hi, Math.max(lo, y));
    }
    const a = (this.heading * Math.PI) / 180;
    const fx = Math.sin(a), fy = -Math.cos(a); // screen: north up, y down
    const L = 7.5 * k, B = 4.5 * k, W = 4 * k;
    c.globalAlpha = off ? 0.55 : 1;
    c.beginPath();
    c.moveTo(x + fx * L, y + fy * L);
    c.lineTo(x - fx * B - fy * W, y - fy * B + fx * W);
    c.lineTo(x - fx * B * 0.55, y - fy * B * 0.55);
    c.lineTo(x - fx * B + fy * W, y - fy * B - fx * W);
    c.closePath();
    c.fillStyle = BOAT;
    c.fill();
    c.strokeStyle = PAPER_HALO;
    c.lineWidth = 1;
    c.stroke();
    c.globalAlpha = 1;
  }
}
