/**
 * Passage UI: the orders strip (top left, beside the gear), the orders block for the start card,
 * a one-time low-hull note, and the end card. Self-styled to match the HUD: small monospace type,
 * muted colours on translucent dark glass, slow opacity fades only (no blinking, no movement when
 * the system asks for reduced motion). Text refreshes at 4 Hz and only when it changed.
 */
import { formatBearing, formatDistance } from '../game/nav';
import { formatClock, lightLabel, Passage, type Difficulty, type PassagePlan, type PassageResult } from '../game/Passage';

const CSS = `
.pz-strip { position: fixed; left: calc(60px + env(safe-area-inset-left)); top: calc(17px + env(safe-area-inset-top)); z-index: 5;
  pointer-events: none; color: rgba(225,230,233,0.72); text-shadow: 0 1px 2px rgba(0,0,0,0.8);
  font: 500 11px/1 ui-monospace, "SF Mono", Menlo, monospace; letter-spacing: 0.1em;
  display: grid; gap: 6px; opacity: 0; transition: opacity 0.6s ease; max-width: calc(50vw - 150px); }
body.touch .pz-strip { left: calc(68px + env(safe-area-inset-left)); top: calc(20px + env(safe-area-inset-top)); }
.pz-strip.shown { opacity: 1; }
body.nohud .pz-strip { display: none; }
.pz-strip .pz-dest { color: rgba(242,244,245,0.82); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pz-strip > div { min-width: 0; }
.pz-strip .pz-line { color: rgba(225,230,233,0.6); font-size: 10.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pz-strip .pz-warn { color: rgba(232,181,106,0.85); font-size: 10px; letter-spacing: 0.06em; line-height: 1.4; white-space: normal;
  max-width: 260px; opacity: 0; transition: opacity 1.2s ease; }
.pz-strip .pz-warn.shown { opacity: 1; }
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
  background: rgba(8,11,14,0.74); border: 1px solid rgba(225,230,233,0.1);
  backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px); transform: translateY(6px); transition: transform 0.6s ease; }
.pz-end.shown .pz-card { transform: none; }
.pz-head { display: grid; gap: 6px; }
.pz-title { font-size: 12px; letter-spacing: 0.42em; color: #f2f4f5; text-transform: uppercase; }
.pz-storm { color: rgba(225,230,233,0.45); font-size: 10px; letter-spacing: 0.2em; text-transform: uppercase; }
.pz-sub { color: #e8b56a; font-size: 11px; }
.pz-end.fail .pz-sub { color: rgba(170,196,214,0.85); }
.pz-stats { display: grid; gap: 4px; color: rgba(225,230,233,0.68); font-size: 10.5px; }
.pz-stats .pz-k { color: rgba(225,230,233,0.4); display: inline-block; min-width: 7.5em; }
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
  private readonly warnEl: HTMLDivElement;
  private acc = 1;
  private shownDest = '';
  private shownLine = '';
  private stripOn = false;
  private warnShown = false;
  private warnTimer = 0;
  private end: HTMLDivElement | null = null;
  private endKey: ((e: KeyboardEvent) => void) | null = null;
  private copyTimer = 0;

  constructor() {
    ensureStyle();
    this.strip = document.createElement('div');
    this.strip.className = 'pz-strip';
    this.strip.setAttribute('aria-live', 'off');
    this.strip.innerHTML = '<div class="pz-dest"></div><div class="pz-line"></div><div class="pz-warn" role="status"></div>';
    this.destEl = this.strip.children[0] as HTMLDivElement;
    this.lineEl = this.strip.children[1] as HTMLDivElement;
    this.warnEl = this.strip.children[2] as HTMLDivElement;
    document.body.appendChild(this.strip);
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
    const meta =
      difficulty === 'navigator'
        ? `Course ${formatBearing(plan.courseBearing)} · ${formatDistance(plan.distance)} · nightfall 18:45 · navigator`
        : `${formatDistance(plan.distance)} · nightfall 18:45 · pilot`;
    const extra: string[] = [];
    if (best) extra.push(`Your best today: ${describeResult(best)}`);
    if (streak > 1) extra.push(`Streak ${streak}`);
    el.innerHTML = `
      <div class="pz-o-num">Daily storm #${plan.storm} · ${new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'long' })}</div>
      <div class="pz-o-text">Today’s orders: make <b>${esc(plan.destName)}</b> (${esc(plan.destCharacteristic)}) before nightfall</div>
      <div class="pz-o-meta">${esc(meta)}</div>
      <div class="pz-o-hint">Find it by its light. M opens the chart.</div>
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
    }
    if (this.warnTimer > 0) {
      this.warnTimer -= dt;
      if (this.warnTimer <= 0) this.warnEl.classList.remove('shown');
    }
    if (!on || !p) return;
    this.acc += dt;
    if (this.acc < 0.25) return;
    this.acc = 0;
    const dest = `Make ${p.plan.destName}`;
    if (dest !== this.shownDest) {
      this.shownDest = dest;
      this.destEl.textContent = dest;
    }
    const tail = p.difficulty === 'navigator' ? `CRS ${formatBearing(p.plan.courseBearing)}` : formatDistance(p.distanceToDest);
    const line = `${p.clockText} · hull ${Math.round(p.hull * 100)}% · ${tail}`;
    if (line !== this.shownLine) {
      this.shownLine = line;
      this.lineEl.textContent = line;
    }
    if (!this.warnShown && p.hull < 0.3 && p.hull > 0) {
      this.warnShown = true;
      p.lowHullWarned = true;
      this.warnEl.textContent = 'Taking on water — ease the throttle into the seas.';
      this.warnEl.classList.add('shown');
      this.warnTimer = 9;
    }
  }

  /** Forget the one-time warning (call when a new passage starts). */
  resetForNewPassage(): void {
    this.warnShown = false;
    this.warnTimer = 0;
    this.warnEl.classList.remove('shown');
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
        <div class="pz-stats">${rows.map(([k, v]) => `<div><span class="pz-k">${k}</span>${v}</div>`).join('')}</div>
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
