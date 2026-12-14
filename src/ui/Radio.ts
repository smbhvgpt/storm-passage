import type { EncounterEvent } from '../encounters/EncounterDirector';
import { cardinalWords } from '../game/nav';

/**
 * VHF caption line: one quiet line bottom-left, above the instrument text ("VHF 16 · Coastguard:
 * Heavy sets reported from the west. Stand by."). The message types out at ~45 characters a second
 * (word by word, each word fading in; all at once under prefers-reduced-motion), holds ~6 s, then
 * fades out over 600 ms. Up to 3 lines wait in a queue (the oldest is dropped beyond that); a
 * waiting line shortens the one on screen. The DOM is touched only when a line starts or ends.
 */
const STYLE_ID = 'radio-style';
const CSS = `
.radio { position: fixed; z-index: 4; pointer-events: none;
  left: calc(22px + env(safe-area-inset-left)); bottom: calc(46px + env(safe-area-inset-bottom));
  max-width: min(520px, calc(100vw - 340px)); min-width: 200px;
  font: 500 11px/1.65 ui-monospace, "SF Mono", Menlo, monospace; letter-spacing: 0.05em;
  color: rgba(214,221,225,0.74); text-shadow: 0 1px 2px rgba(0,0,0,0.85);
  opacity: 0; transition: opacity 0.45s ease; }
.radio.on { opacity: 1; }
.radio.out { transition-duration: 0.6s; }
.radio.muted { visibility: hidden; }
.radio-from { margin-right: 0.7em; color: rgba(222,186,126,0.82); text-shadow: 0 1px 2px rgba(0,0,0,0.9), 0 0 8px rgba(0,0,0,0.55); font-variant-caps: all-small-caps; letter-spacing: 0.14em; font-size: 12px; }
.radio-msg span { opacity: 0; animation: radio-word 0.3s ease-out forwards; }
@keyframes radio-word { from { opacity: 0; } to { opacity: 1; } }
@media (prefers-reduced-motion: reduce) {
  .radio-msg span { animation: none; opacity: 1; }
}
@media (max-width: 760px) {
  .radio { left: 50%; transform: translateX(-50%); width: calc(100vw - 44px); max-width: 520px; min-width: 0;
    bottom: calc(max(176px, 22vh) + env(safe-area-inset-bottom)); text-align: center; }
}
body.touch .radio { bottom: calc(max(176px, 22vh) + env(safe-area-inset-bottom)); }
`;

const CPS = 45;
const HOLD = 6;
const HOLD_QUEUED = 2.5;
const FADE_OUT = 0.6;
const GAP = 0.35;
const MAX_QUEUE = 3;

type State = 'idle' | 'show' | 'out' | 'gap';

export interface RadioOptions {
  /** Called as each line opens (e.g. StormAudio.radioSquelch). */
  onSay?: (text: string, from: string) => void;
}

export class Radio {
  /** Called as each line opens (e.g. () => audio.radioSquelch()). */
  onSay: ((text: string, from: string) => void) | null;
  private readonly el: HTMLDivElement;
  private readonly fromEl: HTMLSpanElement;
  private readonly msgEl: HTMLSpanElement;
  private readonly queue: { text: string; from: string }[] = [];
  private state: State = 'idle';
  private t = 0;
  private typeDur = 0;
  private readonly reduced: MediaQueryList | null;

  constructor(opts: RadioOptions = {}) {
    this.onSay = opts.onSay ?? null;
    if (!document.getElementById(STYLE_ID)) {
      const st = document.createElement('style');
      st.id = STYLE_ID;
      st.textContent = CSS;
      document.head.appendChild(st);
    }
    this.el = document.createElement('div');
    this.el.className = 'radio';
    this.el.setAttribute('role', 'status');
    this.el.setAttribute('aria-live', 'polite');
    this.fromEl = document.createElement('span');
    this.fromEl.className = 'radio-from';
    this.msgEl = document.createElement('span');
    this.msgEl.className = 'radio-msg';
    this.el.append(this.fromEl, this.msgEl);
    document.body.appendChild(this.el);
    this.reduced = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  }

  /** Queue a line. `from` is the station (default 'Coastguard'). */
  say(text: string, from = 'Coastguard'): void {
    const msg = text.trim();
    if (!msg) return;
    if (this.queue.length >= MAX_QUEUE) this.queue.shift();
    this.queue.push({ text: msg, from });
    if (this.state === 'idle') this.next();
  }

  /** Show or hide the caption (lines keep their timing while hidden). */
  setVisible(on: boolean): void {
    this.el.classList.toggle('muted', !on);
  }

  /** Drop the queue and fade the current line out. */
  clear(): void {
    this.queue.length = 0;
    if (this.state === 'show') this.beginOut();
  }

  update(dt: number): void {
    if (this.state === 'idle' || !(dt > 0)) return;
    this.t += Math.min(dt, 0.25);
    if (this.state === 'show') {
      const hold = this.queue.length > 0 ? HOLD_QUEUED : HOLD;
      if (this.t >= this.typeDur + hold) this.beginOut();
    } else if (this.state === 'out') {
      if (this.t >= FADE_OUT) {
        this.state = 'gap';
        this.t = 0;
      }
    } else if (this.state === 'gap') {
      if (this.t >= GAP) {
        if (this.queue.length > 0) this.next();
        else this.state = 'idle';
      }
    }
  }

  dispose(): void {
    this.el.remove();
    this.queue.length = 0;
    this.state = 'idle';
  }

  private next(): void {
    const m = this.queue.shift();
    if (!m) {
      this.state = 'idle';
      return;
    }
    const instant = !!this.reduced?.matches;
    this.fromEl.textContent = `VHF 16 · ${m.from}:`;
    // One span per word, each fading in when the typing reaches it (CSS-timed, no per-frame DOM work).
    const frag = document.createDocumentFragment();
    const words = m.text.split(/\s+/);
    let chars = 0;
    for (let i = 0; i < words.length; i++) {
      const sp = document.createElement('span');
      sp.textContent = i < words.length - 1 ? `${words[i]} ` : words[i];
      if (!instant) sp.style.animationDelay = `${(chars / CPS).toFixed(2)}s`;
      chars += words[i].length + 1;
      frag.appendChild(sp);
    }
    this.msgEl.replaceChildren(frag);
    this.typeDur = instant ? 0 : chars / CPS;
    this.el.classList.remove('out');
    this.el.classList.add('on');
    this.state = 'show';
    this.t = 0;
    this.onSay?.(m.text, m.from);
  }

  private beginOut(): void {
    this.el.classList.add('out');
    this.el.classList.remove('on');
    this.state = 'out';
    this.t = 0;
  }
}

/** A radio line for an encounter event, or null when it should pass silently. */
export interface RadioLine {
  text: string;
  from: string;
}

function pick<T>(list: readonly T[], v: number): T {
  return list[Math.min(list.length - 1, Math.floor(Math.max(0, v) * list.length))];
}

/**
 * Turn an encounter event into a short radio line (seeded phrasing via e.variant, else `rng`).
 * Speaks on: rogue warn, monster warn, the first whale on the Mara feeding grounds, and rarely a
 * bloom. Everything else returns null (the blow, the swell and the sound are the cue).
 */
export function radioPhrase(e: EncounterEvent, rng: () => number = Math.random): RadioLine | null {
  const v = e.variant ?? rng();
  const w = e.bearing !== undefined ? cardinalWords(e.bearing) : '';
  if (e.kind === 'rogue' && e.phase === 'warn') {
    const from = w || 'weather side';
    const text = pick(
      [
        `Heavy sets reported from the ${from}. Stand by.`,
        `Large seas running in from the ${from}. Keep her head to it.`,
        `Group of big seas approaching from the ${from}. Stand by.`,
      ],
      v,
    );
    return { text, from: 'Coastguard' };
  }
  if (e.kind === 'monster' && e.phase === 'warn') {
    const to = w ? `to the ${w}` : 'up-sea';
    const text = pick(
      [
        `Sécurité, sécurité. A very large sea is building ${to}. All vessels take care.`,
        `Sécurité, sécurité. Exceptional wave reported ${to}. Meet it bow-on.`,
        `Sécurité, sécurité. Abnormal sea forming ${to}. All vessels stand by.`,
      ],
      v,
    );
    return { text, from: 'Coastguard' };
  }
  if ((e.kind === 'whale' || e.kind === 'breach') && e.phase === 'warn' && e.place === 'mara') {
    const text = pick(['Whales feeding off Old Mara Rock tonight. Ease your speed.', 'Humpbacks working the Mara banks. Keep a lookout.'], v);
    return { text, from: 'Fishery patrol' };
  }
  if (e.kind === 'jellies' && e.phase === 'start' && v < 0.35) {
    const text = pick(['Plenty of glow in the water out here.', 'Glow in the water off the bow tonight.'], v / 0.35);
    return { text, from: 'Corran Lass' };
  }
  return null;
}
