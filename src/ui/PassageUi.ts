/**
 * Passage UI: the orders strip with the hull gauge (top left, beside the gear), the orders block for
 * the start card, the hull alert (below the compass) and the end card. Self-styled to match the HUD: small monospace type,
 * muted colours on translucent dark glass, slow opacity fades only (no blinking, no movement when
 * the system asks for reduced motion). Text refreshes at 4 Hz and only when it changed.
 */
import { formatBearing, formatDistance } from '../game/nav';
import { HullWatch, type HullAlert } from '../game/HullWatch';
import { formatClock, lightLabel, Passage, type Difficulty, type PassagePlan, type PassageResult } from '../game/Passage';
import { isTodaysStorm, stormDateFor } from '../game/seed';

const CSS = `
.pz-strip { position: fixed; left: calc(60px + env(safe-area-inset-left)); top: calc(17px + env(safe-area-inset-top)); z-index: 5;
  pointer-events: none; color: rgba(225,230,233,0.85); text-shadow: 0 1px 2px rgba(0,0,0,0.8);
  font: 500 11px/1 ui-monospace, "SF Mono", Menlo, monospace; letter-spacing: 0.1em;
  display: grid; gap: 6px; opacity: 0; transition: opacity 0.6s ease; max-width: calc(50vw - 150px); }
/* The compass ribbon's dark glass, so the text reads over bright cloud and foam. */
.pz-strip::before { content: ''; position: absolute; z-index: -1; inset: -8px -10px; border-radius: 4px;
  background: rgba(8,11,14,0.42); border: 1px solid rgba(225,230,233,0.1); }
body.touch .pz-strip { left: calc(68px + env(safe-area-inset-left)); top: calc(20px + env(safe-area-inset-top)); }
.pz-strip.shown { opacity: 1; }
body.nohud .pz-strip { display: none; }
.pz-strip .pz-dest { color: rgba(242,244,245,0.92); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pz-strip > div { min-width: 0; }
.pz-strip .pz-line { color: rgba(225,230,233,0.75); font-size: 10.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
/* Hull gauge: pale while sound, amber below 60%, red below 30%. A loss lights it once, softly. */
.pz-hull { --c: 214,222,226; display: flex; align-items: center; gap: 8px; font-size: 11px; color: rgb(var(--c)); white-space: nowrap;
  transition: color 1.2s ease; }
.pz-hull.mid { --c: 240,186,100; }
.pz-hull.low { --c: 240,112,84; }
.pz-hull .pz-h-track { width: 84px; height: 6px; border-radius: 3px; overflow: hidden; background: rgba(225,230,233,0.18); }
.pz-hull .pz-h-track i { display: block; height: 100%; border-radius: 3px; background: rgb(var(--c)); transform-origin: 0 50%;
  transition: transform 0.6s ease, background 1.2s ease; }
.pz-hull .pz-h-track { box-shadow: 0 0 0 0 rgba(var(--c),0); transition: box-shadow 1.4s ease; }
.pz-hull.hit .pz-h-track { box-shadow: 0 0 9px 3px rgba(var(--c),0.75); transition-duration: 0.12s; }

/* Hull alert: what just cost hull, how much, and what to do. */
.pz-alert { position: fixed; left: 50%; top: calc(84px + env(safe-area-inset-top)); transform: translateX(-50%); z-index: 5; pointer-events: none;
  box-sizing: border-box; width: max-content; max-width: calc(100vw - 32px); padding: 9px 14px; display: grid; gap: 6px; justify-items: center; text-align: center;
  border-radius: 5px; background: rgba(8,11,14,0.66); border: 1px solid rgba(240,186,100,0.35); color: #f2f4f5;
  font: 500 12.5px/1.25 ui-monospace, "SF Mono", Menlo, monospace; letter-spacing: 0.06em; opacity: 0; transition: opacity 0.9s ease; }
.pz-alert.shown { opacity: 1; transition-duration: 0.2s; }
.pz-alert b { font-weight: 600; color: rgb(240,186,100); margin-left: 0.7em; white-space: nowrap; }
.pz-alert.low { border-color: rgba(240,112,84,0.5); }
.pz-alert.low b { color: rgb(244,124,96); }
.pz-alert div + div { font-size: 11.5px; color: rgba(225,230,233,0.86); }
.pz-alert div:empty { display: none; }
body.nohud .pz-alert { display: none; }
@media (max-width: 760px) { .pz-strip { max-width: 44vw; } }

.pz-orders { margin-top: 16px; display: grid; gap: 5px; max-width: min(560px, 88vw); letter-spacing: 0.08em; }
.pz-orders .pz-o-num { color: rgba(225,230,233,0.55); font-size: 10.5px; letter-spacing: 0.24em; text-transform: uppercase; }
.pz-orders .pz-o-text { color: #d9dee2; font-size: 12.5px; line-height: 1.5; }
.pz-orders .pz-o-text b { font-weight: 500; color: #e8b56a; }
.pz-orders .pz-o-meta { color: rgba(225,230,233,0.55); font-size: 10.5px; }
.pz-orders .pz-o-hint { color: rgba(225,230,233,0.45); font-size: 10.5px; }

.pz-end { position: fixed; inset: 0; z-index: 9; display: flex; align-items: center; justify-content: center;
  padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
  background: rgba(0,0,0,0.32); opacity: 0; transition: opacity 0.6s ease; color: #d9dee2; cursor: default;
  font: 500 11px/1.5 ui-monospace, "SF Mono", Menlo, monospace; letter-spacing: 0.08em; touch-action: none;
  -webkit-user-select: text; user-select: text; }
.pz-end.shown { opacity: 1; }
.pz-card { box-sizing: border-box; width: min(400px, calc(100vw - 32px)); padding: 22px 22px 18px; display: grid; gap: 14px; border-radius: 8px;
  background: rgba(8,11,14,0.9); border: 1px solid rgba(225,230,233,0.1); transform: translateY(6px); transition: transform 0.6s ease; }
.pz-end.shown .pz-card { transform: none; }
.pz-head { display: grid; gap: 6px; }
.pz-title { font-size: 12px; letter-spacing: 0.42em; color: #f2f4f5; text-transform: uppercase; }
.pz-storm { color: rgba(225,230,233,0.45); font-size: 10px; letter-spacing: 0.2em; text-transform: uppercase; }
.pz-sub { color: #e8b56a; font-size: 11px; }
.pz-end.fail .pz-sub { color: rgba(170,196,214,0.85); }
.pz-stats { display: grid; gap: 4px; color: rgba(225,230,233,0.68); font-size: 10.5px; }
.pz-stats > div { display: grid; grid-template-columns: 7.5em 1fr; }
.pz-stats .pz-k { color: rgba(225,230,233,0.4); }
.pz-hullbar { display: inline-block; vertical-align: middle; width: 110px; height: 4px; margin-right: 8px; border-radius: 2px;
  background: rgba(225,230,233,0.12); overflow: hidden; }
.pz-hullbar i { display: block; height: 100%; background: rgba(232,181,106,0.7); transform-origin: 0 50%; }
.pz-btns { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 2px; }
.pz-btns button { padding: 10px 0; border-radius: 5px; cursor: pointer; outline: none;
  border: 1px solid rgba(225,230,233,0.16); background: rgba(225,230,233,0.03); color: rgba(225,230,233,0.75);
  font: 500 10.5px/1 ui-monospace, "SF Mono", Menlo, monospace; letter-spacing: 0.16em; text-transform: uppercase;
  transition: background 0.3s, color 0.3s, border-color 0.3s; }
.pz-btns button:hover, .pz-btns button:focus-visible { background: rgba(225,230,233,0.08); color: #f2f4f5; }
.pz-btns .pz-primary { border-color: rgba(232,181,106,0.6); background: rgba(232,181,106,0.12); color: #f2f4f5; }
.pz-btns .pz-primary:hover, .pz-btns .pz-primary:focus-visible { background: rgba(232,181,106,0.22); }
.pz-note { color: rgba(225,230,233,0.35); font-size: 9.5px; letter-spacing: 0.08em; text-align: center; }
body.touch .pz-note { display: none; } /* no Esc key; Free sail does the same */
body.touch .pz-btns button { padding: 13px 0; }

/* The landmark caption (world/Discovery.ts) fades out while the end card is up. */
body.pz-endcard .disc-caption { opacity: 0 !important; }

@media (prefers-reduced-motion: reduce) {
  .pz-card, .pz-end.shown .pz-card { transform: none; transition: none; }
  .pz-end, .pz-strip { transition-duration: 0.4s; }
}
`;

let styled = false;
function ensureStyle(): void {
  if (styled || typeof document === 'undefined') return;
  styled = true;
  const s = document.createElement('style');
  s.dataset.owner = 'passage-ui';
  s.textContent = CSS;
  document.head.appendChild(s);
}

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

const OUTCOME_TITLE = { arrived: 'Arrived', foundered: 'Lost at sea', nightfall: 'Nightfall' } as const;

function describeResult(r: PassageResult): string {
  const pct = Math.round(r.hull * 100);
  if (r.outcome === 'arrived') return `arrived in ${formatClock(r.time)}, hull ${pct}% (${r.difficulty})`;
  if (r.outcome === 'nightfall') return `caught by nightfall (${r.difficulty})`;
  return `lost at sea (${r.difficulty})`;
}

export interface EndOptions {
  onAgain: () => void;
  onFree: () => void;
  /** Link appended to the share text. */
  url: string;
}

export class PassageUi {
  private readonly strip: HTMLDivElement;
  private readonly destEl: HTMLDivElement;
  private readonly lineEl: HTMLDivElement;
  private readonly hullEl: HTMLDivElement;
  private readonly hullBar: HTMLElement;
  private readonly hullPct: HTMLElement;
  private readonly alertEl: HTMLDivElement;
  private acc = 1;
  private shownDest = '';
  private shownLine = '';
  private stripOn = false;
  private shownHull = -1;
  private lastHull = 0;
  private watch = new HullWatch();
  private alertT = 0;
  private hitT = 0;
  private end: HTMLDivElement | null = null;
  private endKey: ((e: KeyboardEvent) => void) | null = null;
  private copyTimer = 0;

  constructor() {
    ensureStyle();
    this.strip = document.createElement('div');
    this.strip.className = 'pz-strip';
    this.strip.setAttribute('aria-live', 'off');
    this.strip.innerHTML = '<div class="pz-dest"></div><div class="pz-line"></div>' +
      '<div class="pz-hull"><span>hull</span><span class="pz-h-track"><i></i></span><span class="pz-h-pct"></span></div>';
    this.destEl = this.strip.children[0] as HTMLDivElement;
    this.lineEl = this.strip.children[1] as HTMLDivElement;
    this.hullEl = this.strip.children[2] as HTMLDivElement;
    this.hullBar = this.hullEl.querySelector('i') as HTMLElement;
    this.hullPct = this.hullEl.querySelector('.pz-h-pct') as HTMLElement;
    this.alertEl = document.createElement('div');
    this.alertEl.className = 'pz-alert';
    this.alertEl.setAttribute('role', 'status');
    this.alertEl.innerHTML = '<div><span></span><b></b></div><div></div>';
    document.body.append(this.strip, this.alertEl);
  }

  /** True while the end card is up (gate helm keys and camera drags on this). */
  get endOpen(): boolean {
    return this.end !== null;
  }

  /**
   * Orders block for the start card (insert after its `.sub` line). Static: callable before the
   * PassageUi exists. `best` = Passage.resultFor(storm), `streak` = Passage.streak(storm).
   */
  static showOrders(plan: PassagePlan, difficulty: Difficulty, best?: PassageResult | null, streak = 0): HTMLDivElement {
    ensureStyle();
    const el = document.createElement('div');
    el.className = 'pz-orders';
    const today = isTodaysStorm(plan.storm);
    const meta =
      difficulty === 'navigator'
        ? `Course ${formatBearing(plan.courseBearing)} · ${formatDistance(plan.distance)} · nightfall 18:45 · navigator`
        : `${formatDistance(plan.distance)} · nightfall 18:45 · pilot`;
    const extra: string[] = [];
    if (best) extra.push(`Your best${today ? ' today' : ''}: ${describeResult(best)}`);
    if (streak > 1) extra.push(`Streak ${streak}`);
    el.innerHTML = `
      <div class="pz-o-num">Daily storm #${plan.storm} · ${stormDateFor(plan.storm).toLocaleDateString(undefined, { day: 'numeric', month: 'long' })}</div>
      <div class="pz-o-text">${today ? 'Today’s orders' : 'Orders'}: make <b>${esc(plan.destName)}</b> (${esc(plan.destCharacteristic)}) before nightfall</div>
      <div class="pz-o-meta">${esc(meta)}</div>
      <div class="pz-o-hint">Find it by its light. ${document.body.classList.contains('touch') ? 'The map button opens the chart.' : 'M opens the chart.'}</div>
      ${extra.length ? `<div class="pz-o-meta">${esc(extra.join(' · '))}</div>` : ''}`;
    return el;
  }

  /** Per frame (cheap): refreshes the strip text at 4 Hz. Pass null to hide it. */
  update(dt: number, p: Passage | null): void {
    const on = !!p && p.mode === 'daily' && p.state === 'underway' && this.end === null;
    if (on !== this.stripOn) {
      this.stripOn = on;
      this.strip.classList.toggle('shown', on);
      this.acc = 1;
      if (!on) this.hideAlert();
    }
    if (this.alertT > 0 && (this.alertT -= dt) <= 0) this.hideAlert();
    if (this.hitT > 0 && (this.hitT -= dt) <= 0) this.hullEl.classList.remove('hit');
    if (!on || !p) return;
    this.acc += dt;
    if (this.acc < 0.25) return;
    const alert = this.watch.update(this.acc, p);
    this.acc = 0;
    this.showHull(p.hull);
    if (alert) this.showAlert(alert, p.hull);
    const dest = `Make ${p.plan.destName}`;
    if (dest !== this.shownDest) {
      this.shownDest = dest;
      this.destEl.textContent = dest;
    }
    const tail = p.difficulty === 'navigator' ? `CRS ${formatBearing(p.plan.courseBearing)}` : formatDistance(p.distanceToDest);
    const line = `${p.clockText} · ${tail}`;
    if (line !== this.shownLine) {
      this.shownLine = line;
      this.lineEl.textContent = line;
    }
  }

  /** The hull gauge (4 Hz, written only when the shown percentage changes). */
  private showHull(hull: number): void {
    const pct = Math.round(hull * 100);
    // A blow (not slow wear) lights the gauge.
    if (this.lastHull - hull >= 0.007) {
      this.hitT = 0.5;
      this.hullEl.classList.add('hit');
    }
    this.lastHull = hull;
    if (pct === this.shownHull) return;
    this.shownHull = pct;
    this.hullBar.style.transform = `scaleX(${(pct / 100).toFixed(2)})`;
    this.hullPct.textContent = `${pct}%`;
    this.hullEl.classList.toggle('mid', pct < 60 && pct >= 30);
    this.hullEl.classList.toggle('low', pct < 30);
  }

  private showAlert(a: HullAlert, hull: number): void {
    const [line, advice] = this.alertEl.children as unknown as [HTMLElement, HTMLElement];
    line.children[0].textContent = a.text;
    const pct = Math.round(a.lost * 100);
    line.children[1].textContent = pct >= 1 ? `hull −${pct}%` : '';
    advice.textContent = a.advice;
    this.alertEl.classList.toggle('low', hull < 0.3 || a.lost >= 0.1);
    this.alertEl.classList.add('shown');
    this.alertT = a.advice ? 5.5 : 4;
  }

  private hideAlert(): void {
    this.alertT = 0;
    this.alertEl.classList.remove('shown');
  }

  /** Forget the last run's hull and alerts (call when a new passage starts). */
  resetForNewPassage(): void {
    this.watch = new HullWatch();
    this.hideAlert();
    this.shownHull = -1;
    this.lastHull = 0;
    this.shownDest = this.shownLine = '';
    this.acc = 1;
  }

  /** The end card. Escape = Free sail. Pointer/wheel/touch events stop here (never reach the canvas). */
  showEnd(p: Passage, opts: EndOptions): void {
    this.hideEnd(true);
    const outcome = p.state === 'arrived' || p.state === 'foundered' || p.state === 'nightfall' ? p.state : 'nightfall';
    const fail = outcome !== 'arrived';
    const s = p.stats;
    const pct = Math.round(Math.max(0, Math.min(1, p.hull)) * 100);
    const streak = p.mode === 'daily' ? Passage.streak(p.plan.storm) : 0;
    const rows: [string, string][] = [];
    rows.push(['Time', `${formatClock(p.elapsed)}  ·  ${p.clockText}`]);
    rows.push(['Hull', `<span class="pz-hullbar"><i style="transform:scaleX(${(pct / 100).toFixed(3)})"></i></span>${pct}%`]);
    rows.push(['Slams', s.slams > 0 ? `${s.slams}  ·  hardest ${s.maxSlam.toFixed(1)}` : 'none']);
    const enc = p.encounterLine(false);
    if (enc) rows.push(['At sea', esc(enc)]);
    if (s.charted.length) rows.push(['Charted', esc(s.charted.map((id) => lightLabel(id).replace(/ \(.*\)$/, '')).join(', '))]);
    if (streak > 0) rows.push(['Streak', `${streak} ${streak === 1 ? 'passage' : 'passages in a row'}`]);
    if (p.previousBest && p.previousBest.outcome === 'arrived' && outcome === 'arrived') rows.push(['Earlier', esc(describeResult(p.previousBest))]);

    const el = document.createElement('div');
    el.className = `pz-end${fail ? ' fail' : ''}`;
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-label', OUTCOME_TITLE[outcome]);
    const canShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';
    el.innerHTML = `
      <div class="pz-card">
        <div class="pz-head">
          <div class="pz-storm">${p.mode === 'daily' ? `Storm Passage #${p.plan.storm} · ${p.difficulty}` : 'Free sail'}</div>
          <div class="pz-title">${OUTCOME_TITLE[outcome]}</div>
          <div class="pz-sub">${esc(p.outcomeLine())}</div>
        </div>
        <div class="pz-stats">${rows.map(([k, v]) => `<div><span class="pz-k">${k}</span><span>${v}</span></div>`).join('')}</div>
        <div class="pz-btns">
          <button type="button" class="pz-primary" data-a="copy">Copy result</button>
          ${canShare ? '<button type="button" data-a="share">Share</button>' : ''}
          <button type="button" data-a="free">Free sail</button>
          <button type="button" data-a="again">Try again</button>
        </div>
        <div class="pz-note">Esc keeps sailing</div>
      </div>`;
    // Keep the grid tidy: without Share the four-cell grid has three buttons; let 'again' span.
    if (!canShare) (el.querySelector('[data-a="again"]') as HTMLElement).style.gridColumn = '1 / -1';

    // (keyup is let through: Controls releases held helm keys on the window's keyup.)
    const stop = (e: Event): void => e.stopPropagation();
    for (const t of ['pointerdown', 'pointerup', 'pointermove', 'mousedown', 'mouseup', 'mousemove', 'click', 'dblclick', 'wheel', 'touchstart', 'touchmove', 'touchend', 'contextmenu', 'keydown'] as const) {
      el.addEventListener(t, stop, { passive: t === 'wheel' || t.startsWith('touch') });
    }
    const text = (): string => p.shareText(opts.url);
    const copyBtn = el.querySelector('[data-a="copy"]') as HTMLButtonElement;
    el.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest('button');
      if (!b) return;
      const a = b.dataset.a;
      if (a === 'copy') {
        void copyText(text()).then((ok) => {
          copyBtn.textContent = ok ? 'Copied' : 'Copy failed';
          window.clearTimeout(this.copyTimer);
          this.copyTimer = window.setTimeout(() => (copyBtn.textContent = 'Copy result'), 1800);
        });
      } else if (a === 'share') {
        navigator.share({ text: text() }).catch(() => undefined);
      } else if (a === 'free') {
        this.hideEnd();
        opts.onFree();
      } else if (a === 'again') {
        this.hideEnd();
        opts.onAgain();
      }
    });
    this.endKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        this.hideEnd();
        opts.onFree();
      }
    };
    window.addEventListener('keydown', this.endKey, true);

    document.body.appendChild(el);
    document.body.classList.add('pz-endcard');
    this.end = el;
    this.strip.classList.remove('shown');
    this.stripOn = false;
    // Two frames so the opacity transition runs from 0.
    requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add('shown')));
    copyBtn.focus({ preventScroll: true });
  }

  /** Fade the end card out (400 ms) and remove it. */
  hideEnd(immediate = false): void {
    const el = this.end;
    if (!el) return;
    this.end = null;
    document.body.classList.remove('pz-endcard');
    if (this.endKey) window.removeEventListener('keydown', this.endKey, true);
    this.endKey = null;
    window.clearTimeout(this.copyTimer);
    if (immediate) {
      el.remove();
      return;
    }
    el.style.pointerEvents = 'none';
    el.style.transitionDuration = '0.4s';
    el.classList.remove('shown');
    window.setTimeout(() => el.remove(), 450);
  }

  dispose(): void {
    this.hideEnd(true);
    this.strip.remove();
  }
}

async function copyText(t: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(t);
      return true;
    }
  } catch {
    /* fall through to the textarea fallback */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = t;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}
