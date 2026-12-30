import { bearingDiff, cardinal16, formatBearing, formatDistance } from '../game/nav';
import { layoutLabels, type LabelItem } from './labelLayout';

/**
 * Bridge compass ribbon, top centre: a ±60° window of the compass card scrolling under a fixed
 * lubber line, the heading read out beneath it ('172° S'), and a band of small markers (the
 * destination, the plotted course, landmarks, radio-reported hazards).
 *
 * Cost: the DOM is built once. Each frame moves one transform on the card strip and one per
 * visible marker, and only when it moved visibly; text refreshes at 10 Hz and only when it
 * changed. The strip is rendered three turns wide (-360..720°), so the 0/360 wrap needs no jump.
 */

export type CompassMarkerKind = 'destination' | 'course' | 'landmark' | 'hazard';

export interface CompassMarker {
  /** Stable id (e.g. 'dest', 'course', a landmark id, 'rogue-3'). */
  id: string;
  /** True bearing from the boat, degrees. */
  bearing: number;
  kind: CompassMarkerKind;
  /** Landmark name, hazard note; for course overrides the 'CRS 172°' text. */
  label?: string;
  /** Metres; shown for the destination ('2.8 nm'). */
  distance?: number;
}

/** Half-width of the visible card window, degrees. */
const HALF = 60;
/** Destination/course/hazard markers beyond this clamp to the ribbon edge as an arrow. */
const EDGE = 55.5;
/** Hazard edge arrows sit a little inboard of the destination's, so the two never stack. */
const EDGE_HAZARD = 51;
/** Landmark names show only this close to the lubber line. */
const LANDMARK_LABEL_DEG = 12;
/** Label priority where labels would collide (see labelLayout.ts). */
const RANK: Record<CompassMarkerKind, number> = { landmark: 0, course: 1, destination: 2, hazard: 3 };
/** Width of one label character (px): 8.5 px monospace (0.6 em) with 0.1 em letter spacing. */
const CHAR_PX = 8.5 * 0.71;
/** Markers absent this long are removed from the pool (their fade-out is long finished). */
const FORGET_S = 4;

const SVG_NS = 'http://www.w3.org/2000/svg';

// Marker glyphs (viewBox -5 -5 10 10, centred on the bearing).
const GLYPH: Record<CompassMarkerKind, string> = {
  destination: '<path d="M0-4.2L4.2 0 0 4.2-4.2 0Z" class="cmp-f-amber"/>',
  course: '<path d="M-4.2 3.2L0-3.4 4.2 3.2" class="cmp-s-amber"/>',
  landmark: '<circle r="1.9" class="cmp-f-ink"/>',
  hazard: '<path d="M0-3.9L4.4 3.7H-4.4Z" class="cmp-f-hazard"/>',
};
const ARROW_L = '<path d="M3.2-3.8L-3.4 0 3.2 3.8Z" class="cmp-f-amber"/>';
const ARROW_R = '<path d="M-3.2-3.8L3.4 0-3.2 3.8Z" class="cmp-f-amber"/>';
const ARROW_HZ_L = '<path d="M3.2-3.8L-3.4 0 3.2 3.8Z" class="cmp-f-hazard"/>';
const ARROW_HZ_R = '<path d="M-3.2-3.8L3.4 0-3.2 3.8Z" class="cmp-f-hazard"/>';

const STYLE_ID = 'compass-style';
const CSS = `
.cmp { position: fixed; left: 50%; top: calc(10px + env(safe-area-inset-top)); z-index: 4; width: 360px;
  transform: translateX(-50%); pointer-events: none; color: rgba(225,230,233,0.72);
  font: 500 10px/1 ui-monospace, "SF Mono", Menlo, monospace; letter-spacing: 0.1em;
  text-shadow: 0 1px 2px rgba(0,0,0,0.8); transition: opacity 0.6s ease, visibility 0s linear 0s; }
.cmp.cmp-off { opacity: 0; visibility: hidden; transition: opacity 0.6s ease, visibility 0s linear 0.6s; }
.cmp-win { position: relative; height: 38px; overflow: hidden; border-radius: 4px;
  background: rgba(8,11,14,0.42); border: 1px solid rgba(225,230,233,0.1); }
.cmp-card { position: absolute; inset: 0; overflow: hidden;
  -webkit-mask-image: linear-gradient(to right, transparent 0, #000 14%, #000 86%, transparent 100%);
  mask-image: linear-gradient(to right, transparent 0, #000 14%, #000 86%, transparent 100%); }
.cmp-strip { position: absolute; left: 0; top: 0; height: 100%; width: 900%; will-change: transform; }
.cmp-t { position: absolute; top: 0; width: 1px; height: 4px; margin-left: -0.5px; background: rgba(225,230,233,0.3); }
.cmp-t.j { height: 8px; background: rgba(225,230,233,0.5); }
.cmp-l { position: absolute; top: 11px; transform: translateX(-50%); font-size: 8.5px; color: rgba(225,230,233,0.4); }
.cmp-l.c { font-size: 10px; color: rgba(225,230,233,0.82); }
.cmp-l.ic { font-size: 9px; color: rgba(225,230,233,0.55); }
.cmp-lub { position: absolute; left: 50%; top: 0; bottom: 0; width: 1px; margin-left: -0.5px; background: rgba(232,181,106,0.75); }
.cmp-lub::before { content: ''; position: absolute; left: -3.5px; top: 0; border: 3.5px solid transparent; border-top: 4px solid rgba(232,181,106,0.85); }
.cmp-mk { position: absolute; left: 0; top: 0; width: 100%; height: 100%; opacity: 0; transition: opacity 0.6s ease; }
.cmp-mk.on { opacity: 1; }
.cmp-mk.k-landmark.on { opacity: 0.8; }
.cmp-mk.k-hazard { transition: opacity 1.6s ease; }
.cmp-mk svg { position: absolute; left: 50%; bottom: 4px; width: 10px; height: 10px; margin-left: -5px; overflow: visible; }
.cmp-mk .a { display: none; }
/* Course chevron rides just under the destination diamond, so the two nest when they agree. */
.cmp-mk.k-course svg.g { bottom: 1px; }
.cmp-mk.k-destination svg.g { bottom: 7px; }
.cmp-mk.edge .g { display: none; }
.cmp-mk.edge .a { display: block; }
.cmp-mk.edge .cmp-ml { opacity: 0; }
.cmp-ml { position: absolute; bottom: 5px; left: 50%; white-space: nowrap; font-size: 8.5px; color: rgba(225,230,233,0.66);
  transform: translateX(8px); transition: opacity 0.4s ease; }
.cmp-ml.left { transform: translateX(calc(-100% - 8px)); }
.cmp-ml.off { opacity: 0; }
.k-destination .cmp-ml, .k-course .cmp-ml { color: rgba(232,181,106,0.85); }
.k-hazard .cmp-ml { color: rgba(214,140,108,0.85); }
.cmp-f-amber { fill: rgba(232,181,106,0.9); }
.cmp-s-amber { fill: none; stroke: rgba(232,181,106,0.9); stroke-width: 1.3; stroke-linejoin: round; stroke-linecap: round; }
.cmp-f-ink { fill: rgba(225,230,233,0.75); }
.cmp-f-hazard { fill: rgba(204,118,84,0.82); }
.cmp-hdg { margin-top: 5px; text-align: center; font-size: 11px; color: rgba(225,230,233,0.78); }
@media (max-width: 760px) { .cmp { width: min(70vw, 300px); } }
body.touch .cmp { width: min(70vw, 300px); }
/* On phones the HUD text line moves to the top centre: keep it clear of the ribbon. */
@media (max-width: 760px) { body.compass-on .hud-text { top: calc(74px + env(safe-area-inset-top)) !important; } }
body.touch.compass-on .hud-text { top: calc(74px + env(safe-area-inset-top)); }
@media (prefers-reduced-motion: reduce) { .cmp, .cmp-mk, .cmp-ml { transition-duration: 0.3s; } }
`;

interface MarkerEl {
  id: string;
  kind: CompassMarkerKind;
  root: HTMLDivElement;
  label: HTMLSpanElement;
  /** Edge-arrow glyph (shown when a destination/course mark is outside the window). */
  arrow: SVGSVGElement;
  /** Frame stamp of the last update() that listed this marker. */
  seen: number;
  /** Seconds since it was last listed. */
  absent: number;
  /** Last written state, so the DOM is touched only on change. */
  x: number;
  on: boolean;
  /** -1 / +1: clamped to the left / right end of the ribbon; 0: in the window. */
  side: number;
  left: boolean;
  labelOn: boolean;
  text: string;
  /** Label text for this tick, and its place on the ribbon. */
  next: string;
  lay: LabelItem;
  // Latest data (copied; the caller's objects may be reused).
  bearing: number;
  srcLabel: string;
  distance: number;
}

export class Compass {
  /** The ribbon's root element (position it with CSS if the layout needs to). */
  readonly el: HTMLDivElement;
  private readonly strip: HTMLDivElement;
  private readonly layer: HTMLDivElement;
  private readonly hdgEl: HTMLDivElement;
  private readonly markers = new Map<string, MarkerEl>();
  private visible = true;
  /** Smoothed heading shown on the card (deg). */
  private shown = NaN;
  private shownStrip = NaN;
  private hdgText = '';
  private textAcc = 1;
  private frame = 0;
  /** Marks in the window this text tick, for the label layout (the markers' own `lay` objects). */
  private readonly inWindow: LabelItem[] = [];
  /** Ribbon width (px), refreshed when the window changes size. */
  private width = 0;
  /** Set when the ribbon is shown again so every element is rewritten once. */
  private force = true;

  constructor(parent: HTMLElement = document.body) {
    if (!document.getElementById(STYLE_ID)) {
      const style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = CSS;
      document.head.appendChild(style);
    }
    window.addEventListener('resize', this.onResize);
    this.el = document.createElement('div');
    this.el.className = 'cmp';
    this.el.setAttribute('role', 'img');
    this.el.setAttribute('aria-label', 'Compass');

    const win = document.createElement('div');
    win.className = 'cmp-win';
    const card = document.createElement('div');
    card.className = 'cmp-card';
    this.strip = document.createElement('div');
    this.strip.className = 'cmp-strip';
    this.strip.innerHTML = Compass.buildStrip();
    card.appendChild(this.strip);
    const lub = document.createElement('div');
    lub.className = 'cmp-lub';
    this.layer = document.createElement('div');
    this.layer.style.cssText = 'position:absolute;inset:0';
    win.append(card, this.layer, lub);

    this.hdgEl = document.createElement('div');
    this.hdgEl.className = 'cmp-hdg';
    this.el.append(win, this.hdgEl);
    parent.appendChild(this.el);
    document.body.classList.add('compass-on');
  }

  /** The card, three turns wide: ticks every 5° (taller every 15°), points and every 30° numbered. */
  private static buildStrip(): string {
    const NAMES: Record<number, string> = { 0: 'N', 45: 'NE', 90: 'E', 135: 'SE', 180: 'S', 225: 'SW', 270: 'W', 315: 'NW' };
    const parts: string[] = [];
    for (let d = -360; d < 720; d += 5) {
      const left = (((d + 360) / 1080) * 100).toFixed(4);
      const w = ((d % 360) + 360) % 360;
      parts.push(`<i class="cmp-t${w % 15 === 0 ? ' j' : ''}" style="left:${left}%"></i>`);
      const name = NAMES[w];
      if (name) parts.push(`<span class="cmp-l ${w % 90 === 0 ? 'c' : 'ic'}" style="left:${left}%">${name}</span>`);
      else if (w % 30 === 0) parts.push(`<span class="cmp-l" style="left:${left}%">${w}</span>`);
    }
    return parts.join('');
  }

  private readonly onResize = (): void => {
    this.width = 0;
  };

  setVisible(on: boolean): void {
    if (on === this.visible) return;
    this.visible = on;
    this.el.classList.toggle('cmp-off', !on);
    document.body.classList.toggle('compass-on', on);
    if (on) this.force = true;
  }

  get isVisible(): boolean {
    return this.visible;
  }

  /**
   * Call every frame. headingDeg: the boat's compass heading (headingToBearingDeg). markers: the
   * marks to show this frame (omit a marker to fade it out; hazards fade slowly).
   */
  update(dt: number, headingDeg: number, markers: readonly CompassMarker[]): void {
    this.frame++;
    // Smooth the card a little (removes wave-induced jitter without lagging the helm).
    if (!(this.shown === this.shown) || dt > 0.5) this.shown = headingDeg;
    else this.shown += bearingDiff(headingDeg, this.shown) * (1 - Math.exp(-dt * 14));
    this.shown = ((this.shown % 360) + 360) % 360;

    // Take in this frame's markers (cheap bookkeeping even while hidden, so a re-show is current).
    for (let i = 0; i < markers.length; i++) {
      const m = markers[i];
      let e = this.markers.get(m.id);
      if (!e || e.kind !== m.kind) {
        if (e) e.root.remove();
        e = this.makeMarker(m.id, m.kind);
        this.markers.set(m.id, e);
      }
      e.seen = this.frame;
      e.absent = 0;
      e.bearing = m.bearing;
      e.srcLabel = m.label ?? '';
      e.distance = m.distance ?? NaN;
    }

    this.textAcc += dt;
    const textTick = this.textAcc >= 0.1 || this.force;
    if (textTick) this.textAcc = 0;

    if (!this.visible) {
      this.forgetAbsent(dt);
      return;
    }

    // Card strip: centre the shown heading under the lubber line.
    if (this.force || !(Math.abs(this.shown - this.shownStrip) <= 0.02)) {
      this.shownStrip = this.shown;
      this.strip.style.transform = `translateX(${(-((this.shown + 360 - HALF) / 1080) * 100).toFixed(4)}%)`;
    }
    if (textTick) {
      const t = `${formatBearing(headingDeg)} ${cardinal16(headingDeg)}`;
      if (t !== this.hdgText) {
        this.hdgText = t;
        this.hdgEl.textContent = t;
      }
    }

    if (textTick) this.layoutLabels();

    for (const e of this.markers.values()) {
      const present = e.seen === this.frame;
      const diff = bearingDiff(e.bearing, this.shown);
      const ad = Math.abs(diff);
      // A rogue / monster abeam or astern is the dangerous case: it clamps to the edge too.
      const hz = e.kind === 'hazard';
      const clampable = hz || e.kind === 'destination' || e.kind === 'course';
      const edgeAt = hz ? EDGE_HAZARD : EDGE;
      const edge = clampable && ad > edgeAt;
      const side = edge ? (diff > 0 ? 1 : -1) : 0;
      const on = present && (edge || ad <= HALF);
      if (on !== e.on || this.force) {
        e.on = on;
        e.root.classList.toggle('on', on);
      }
      // An absent marker keeps tracking its last bearing while it fades out, then rests.
      if (!present && e.absent > 2) continue;
      if (side !== e.side || this.force) {
        e.side = side;
        e.root.classList.toggle('edge', edge);
        if (edge) e.arrow.innerHTML = hz ? (side > 0 ? ARROW_HZ_R : ARROW_HZ_L) : side > 0 ? ARROW_R : ARROW_L;
      }
      const x = ((edge ? side * edgeAt : diff) / (2 * HALF)) * 100;
      // (a new marker starts at x = NaN, which must count as moved)
      if (this.force || !(Math.abs(x - e.x) <= 0.01)) {
        e.x = x;
        e.root.style.transform = `translateX(${x.toFixed(3)}%)`;
      }
      if (textTick) this.updateLabel(e);
    }
    this.forgetAbsent(dt);
    this.force = false;
  }

  /** Text, side and visibility of every label for this text tick. */
  private layoutLabels(): void {
    if (this.width === 0) this.width = this.el.clientWidth;
    const list = this.inWindow;
    list.length = 0;
    for (const e of this.markers.values()) {
      if (e.seen !== this.frame) continue;
      const diff = bearingDiff(e.bearing, this.shown);
      const edge = e.kind === 'landmark' ? HALF : e.kind === 'hazard' ? EDGE_HAZARD : EDGE;
      const l = e.lay;
      if (Math.abs(diff) > edge) {
        l.shown = false; // an arrow at the end of the ribbon has no label
        continue;
      }
      let text = e.srcLabel;
      if (e.kind === 'destination' && e.distance === e.distance) text = formatDistance(e.distance);
      else if (e.kind === 'course' && !text) text = `CRS ${formatBearing(e.bearing)}`;
      else if (e.kind === 'landmark' && Math.abs(diff) > LANDMARK_LABEL_DEG) text = '';
      if (text) e.next = text;
      l.x = (diff / (2 * HALF) + 0.5) * this.width;
      l.width = text.length * CHAR_PX;
      l.rank = RANK[e.kind];
      // Labels sit right of the mark (course: left), turned inward near the ends of the window.
      l.preferLeft = e.kind === 'course' ? diff > -25 : diff > 25;
      list.push(l);
    }
    layoutLabels(list, list.length, this.width);
  }

  private updateLabel(e: MarkerEl): void {
    if (e.next !== e.text) {
      e.text = e.next;
      e.label.textContent = e.next;
    }
    const { shown, left } = e.lay;
    // A label fading out keeps its side.
    if (shown && (left !== e.left || this.force)) {
      e.left = left;
      e.label.classList.toggle('left', left);
    }
    if (shown !== e.labelOn || this.force) {
      e.labelOn = shown;
      e.label.classList.toggle('off', !shown);
    }
  }

  /** Drop markers that have been gone for a while (keeps the pool small over long sessions). */
  private forgetAbsent(dt: number): void {
    for (const e of this.markers.values()) {
      if (e.seen === this.frame) continue;
      e.absent += dt;
      if (e.on) {
        // Fade out where it last stood (hazards slowly, see CSS).
        e.on = false;
        e.root.classList.remove('on');
      }
      if (e.absent > FORGET_S) {
        e.root.remove();
        this.markers.delete(e.id);
      }
    }
  }

  private makeMarker(id: string, kind: CompassMarkerKind): MarkerEl {
    const root = document.createElement('div');
    root.className = `cmp-mk k-${kind}`;
    const g = document.createElementNS(SVG_NS, 'svg');
    g.setAttribute('viewBox', '-5 -5 10 10');
    g.setAttribute('class', 'g');
    g.innerHTML = GLYPH[kind];
    const a = document.createElementNS(SVG_NS, 'svg');
    a.setAttribute('viewBox', '-5 -5 10 10');
    a.setAttribute('class', 'a');
    const label = document.createElement('span');
    label.className = 'cmp-ml off';
    root.append(g, a, label);
    this.layer.appendChild(root);
    return {
      id, kind, root, label, arrow: a, seen: -1, absent: 0, x: NaN, on: false, side: 0, left: false, labelOn: false, text: '',
      next: '', lay: { x: 0, width: 0, rank: 0, preferLeft: false, left: false, shown: false },
      bearing: 0, srcLabel: '', distance: NaN,
    };
  }

  dispose(): void {
    window.removeEventListener('resize', this.onResize);
    this.el.remove();
    document.body.classList.remove('compass-on');
  }
}
