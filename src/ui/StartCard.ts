/**
 * The start card's passage block: today's orders (PassageUi.showOrders), the two choices ("Start
 * today's passage" / "Free sail") and a small Pilot / Navigator toggle. It lives inside the
 * Controls start card: a click anywhere else on the card still takes the helm (today's passage),
 * and the choice buttons let their click bubble to that same handler, so sound starts inside the
 * gesture as before. Self-styled to match the HUD (muted, small type, no motion but colour fades).
 */
import { Passage, type Difficulty, type PassagePlan } from '../game/Passage';
import { isTodaysStorm } from '../game/seed';
import { PassageUi } from './PassageUi';

export type StartChoice = 'daily' | 'free';

const DIFF_KEY = 'storm-passage.difficulty';

const CSS = `
.sc { margin-top: 2px; display: grid; gap: 12px; justify-items: start; }
.sc-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 6px; }
.sc-btn { padding: 10px 16px; border-radius: 5px; cursor: pointer; outline: none;
  border: 1px solid rgba(225,230,233,0.16); background: rgba(8,11,14,0.35); color: rgba(225,230,233,0.75);
  font: 500 10.5px/1 ui-monospace, "SF Mono", Menlo, monospace; letter-spacing: 0.16em; text-transform: uppercase;
  transition: background 0.3s, color 0.3s, border-color 0.3s; }
.sc-btn:hover, .sc-btn:focus-visible { background: rgba(225,230,233,0.08); color: #f2f4f5; }
.sc-btn.sc-primary { border-color: rgba(232,181,106,0.6); background: rgba(232,181,106,0.12); color: #f2f4f5; }
.sc-btn.sc-primary:hover, .sc-btn.sc-primary:focus-visible { background: rgba(232,181,106,0.22); }
.sc-diff { display: flex; align-items: center; gap: 10px; color: rgba(225,230,233,0.45); font-size: 10px; letter-spacing: 0.1em; }
.sc-seg { display: inline-flex; padding: 2px; border-radius: 5px; border: 1px solid rgba(225,230,233,0.12); background: rgba(8,11,14,0.3); }
.sc-seg button { padding: 6px 10px; border: 0; border-radius: 3px; cursor: pointer; outline: none; background: none;
  color: rgba(225,230,233,0.5); font: 500 9.5px/1 ui-monospace, "SF Mono", Menlo, monospace; letter-spacing: 0.14em; text-transform: uppercase;
  transition: background 0.3s, color 0.3s; }
.sc-seg button:hover, .sc-seg button:focus-visible { color: rgba(242,244,245,0.85); }
.sc-seg button[aria-pressed="true"] { background: rgba(232,181,106,0.14); color: #f2f4f5; }
.sc-dhint { max-width: 34em; line-height: 1.45; }
body.touch .sc-btn { padding: 13px 16px; }
body.touch .sc-seg button { padding: 9px 12px; }
@media (max-width: 520px) { .sc-dhint { display: none; } }
`;

const HINT: Record<Difficulty, string> = {
  pilot: 'Pilot: the compass points to the light and the chart shows your position.',
  navigator: 'Navigator: course only. No position on the chart; fix yourself by the lights.',
};

export function loadDifficulty(): Difficulty {
  try {
    return localStorage.getItem(DIFF_KEY) === 'navigator' ? 'navigator' : 'pilot';
  } catch {
    return 'pilot';
  }
}

function saveDifficulty(d: Difficulty): void {
  try {
    localStorage.setItem(DIFF_KEY, d);
  } catch {
    /* private mode */
  }
}

export class StartCard {
  /** The choice the helm will be taken with (a plain click on the card = today's passage). */
  mode: StartChoice = 'daily';
  difficulty: Difficulty;
  /** Called when the toggle changes the difficulty. */
  onDifficulty: ((d: Difficulty) => void) | null = null;
  private readonly root: HTMLDivElement;
  private orders: HTMLDivElement;
  private readonly hint: HTMLSpanElement;
  private readonly seg: HTMLButtonElement[];

  constructor(inner: HTMLElement, private readonly plan: PassagePlan, before: Element | null = null) {
    if (!document.getElementById('startcard-style')) {
      const s = document.createElement('style');
      s.id = 'startcard-style';
      s.textContent = CSS;
      document.head.appendChild(s);
    }
    this.difficulty = loadDifficulty();
    this.root = document.createElement('div');
    this.root.className = 'sc';
    this.orders = this.buildOrders();
    const row = document.createElement('div');
    row.className = 'sc-row';
    const start = this.button(isTodaysStorm(plan.storm) ? "Start today's passage" : 'Start this passage', 'daily', true);
    const free = this.button('Free sail', 'free', false);
    row.append(start, free);

    const diff = document.createElement('div');
    diff.className = 'sc-diff';
    const seg = document.createElement('span');
    seg.className = 'sc-seg';
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', 'Difficulty');
    this.seg = (['pilot', 'navigator'] as const).map((d) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = d;
      b.dataset.d = d;
      b.setAttribute('aria-pressed', String(d === this.difficulty));
      b.addEventListener('click', (e) => {
        e.stopPropagation(); // the toggle never takes the helm
        this.setDifficulty(d);
      });
      b.addEventListener('keydown', (e) => {
        // Enter on the toggle would also reach the card's Enter-to-start: keep it local.
        if (e.key === 'Enter') e.stopPropagation();
      });
      seg.appendChild(b);
      return b;
    });
    this.hint = document.createElement('span');
    this.hint.className = 'sc-dhint';
    this.hint.textContent = HINT[this.difficulty];
    diff.append(seg, this.hint);

    this.root.append(this.orders, row, diff);
    inner.insertBefore(this.root, before);
  }

  setDifficulty(d: Difficulty): void {
    if (d === this.difficulty) return;
    this.difficulty = d;
    saveDifficulty(d);
    for (const b of this.seg) b.setAttribute('aria-pressed', String(b.dataset.d === d));
    this.hint.textContent = HINT[d];
    const o = this.buildOrders();
    this.orders.replaceWith(o);
    this.orders = o;
    this.onDifficulty?.(d);
  }

  private buildOrders(): HTMLDivElement {
    const o = PassageUi.showOrders(this.plan, this.difficulty, Passage.resultFor(this.plan.storm), Passage.streak(this.plan.storm));
    o.style.marginTop = '14px';
    return o;
  }

  private button(text: string, mode: StartChoice, primary: boolean): HTMLButtonElement {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = primary ? 'sc-btn sc-primary' : 'sc-btn';
    b.textContent = text;
    // Set the choice before the click (or Enter) bubbles to the card's take-the-helm handler.
    b.addEventListener('click', () => (this.mode = mode));
    b.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this.mode = mode;
    });
    return b;
  }
}

/** Small chart button under the gear (mouse and touch); M toggles the chart on a keyboard. */
export class ChartButton {
  readonly el: HTMLButtonElement;
  constructor(onClick: () => void) {
    if (!document.getElementById('chartbtn-style')) {
      const s = document.createElement('style');
      s.id = 'chartbtn-style';
      s.textContent = `
.chart-btn { position: fixed; left: calc(14px + env(safe-area-inset-left)); top: calc(56px + env(safe-area-inset-top)); z-index: 6;
  width: 34px; height: 34px; display: grid; place-items: center; padding: 0; border: 0; border-radius: 17px; cursor: pointer;
  background: rgba(10,14,18,0.35); color: rgba(225,230,233,0.6); transition: color 0.2s, background 0.2s, opacity 0.6s; outline: none; }
.chart-btn:hover, .chart-btn:focus-visible, .chart-btn[aria-pressed="true"] { color: #f2f4f5; background: rgba(10,14,18,0.6); }
.chart-btn .k { position: absolute; right: -1px; bottom: -2px; font: 500 8px/1 ui-monospace, "SF Mono", Menlo, monospace;
  color: rgba(225,230,233,0.45); letter-spacing: 0; }
body.touch .chart-btn { width: 42px; height: 42px; border-radius: 21px; top: calc(64px + env(safe-area-inset-top)); }
body.touch .chart-btn .k { display: none; }
body.nohud .chart-btn, body:not(.at-helm) .chart-btn { opacity: 0; pointer-events: none; }
/* Never over the open gear menu (same corner). */
body:has(.settings.open) .chart-btn { opacity: 0; pointer-events: none; }
`;
      document.head.appendChild(s);
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chart-btn';
    b.title = 'Chart (M)';
    b.setAttribute('aria-label', 'Chart (M)');
    b.setAttribute('aria-pressed', 'false');
    b.innerHTML =
      '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" d="M3.5 6.5l5-2 7 2.5 5-2v13l-5 2-7-2.5-5 2z M8.5 4.5v13 M15.5 7v13"/></svg><span class="k">M</span>';
    // Never let the press reach the canvas (orbit drag) or the touch stick / camera handlers.
    for (const ev of ['pointerdown', 'pointerup', 'mousedown', 'touchstart', 'touchmove', 'touchend', 'dblclick']) {
      b.addEventListener(ev, (e) => e.stopPropagation());
    }
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      onClick();
    });
    document.body.appendChild(b);
    this.el = b;
  }

  setOpen(open: boolean): void {
    this.el.setAttribute('aria-pressed', String(open));
  }
}
