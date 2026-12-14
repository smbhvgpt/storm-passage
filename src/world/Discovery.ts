import type { LandmarkDef } from './layout';

/**
 * Charting: the first time the boat comes within `radius` of a landmark, a quiet caption fades in at
 * the bottom centre ("SKERROW LIGHT / Fl(2) W 10s · white tower / 3 of 9 charted"). Charted marks
 * persist in localStorage. Coming back to a charted mark (after leaving it well astern) shows the
 * name again, smaller, without the tally.
 */

const KEY = 'storm-passage.charted.v1';

interface Caption {
  title: string;
  sub: string;
  tally: string;
  revisit: boolean;
}

export class Discovery {
  /** Distance (m) at which a mark is charted. */
  radius = 450;
  /** Distance (m) the boat must open before a revisit caption can show again. */
  rearm = 1100;
  /** Called on first discovery (index into the landmark list). */
  onDiscover: ((index: number) => void) | null = null;
  /** Called on every approach that shows a caption: first discovery (first = true) or a revisit. */
  onApproach: ((index: number, first: boolean) => void) | null = null;
  readonly charted = new Set<string>();

  private readonly el: HTMLDivElement;
  private readonly tEl: HTMLDivElement;
  private readonly sEl: HTMLDivElement;
  private readonly cEl: HTMLDivElement;
  private readonly armed: boolean[];
  private readonly queue: Caption[] = [];
  private showing = 0; // seconds left on the current caption (incl. fade-out)

  constructor(private readonly defs: LandmarkDef[]) {
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) for (const id of JSON.parse(raw) as string[]) this.charted.add(id);
    } catch {
      /* private mode etc. */
    }
    this.armed = defs.map(() => true);
    const el = document.createElement('div');
    el.className = 'disc-caption';
    el.setAttribute('aria-live', 'polite');
    Object.assign(el.style, {
      position: 'fixed',
      left: '50%',
      bottom: 'calc(13vh + env(safe-area-inset-bottom))',
      transform: 'translateX(-50%)',
      textAlign: 'center',
      pointerEvents: 'none',
      zIndex: '4',
      opacity: '0',
      transition: 'opacity 1.8s ease',
      font: '500 13px/1.5 ui-monospace, "SF Mono", Menlo, monospace',
      color: '#d9dee2',
      textShadow: '0 1px 3px rgba(0,0,0,0.85), 0 0 18px rgba(0,0,0,0.5)',
      whiteSpace: 'nowrap',
    } satisfies Partial<CSSStyleDeclaration>);
    const line = (css: Partial<CSSStyleDeclaration>): HTMLDivElement => {
      const d = document.createElement('div');
      Object.assign(d.style, css);
      el.appendChild(d);
      return d;
    };
    this.tEl = line({ fontSize: 'clamp(15px, 2.2vw, 21px)', letterSpacing: '0.42em', color: '#f2f4f5', textTransform: 'uppercase', paddingLeft: '0.42em' });
    this.sEl = line({ marginTop: '6px', fontSize: '12px', letterSpacing: '0.16em', color: '#e8b56a' });
    this.cEl = line({ marginTop: '10px', fontSize: '10px', letterSpacing: '0.14em', color: '#8a949b', textTransform: 'uppercase' });
    document.body.appendChild(el);
    this.el = el;
  }

  get total(): number {
    return this.defs.length;
  }

  /** Per frame: dists[i] = horizontal distance from the boat to landmark i. */
  update(dt: number, dists: ArrayLike<number>): void {
    for (let i = 0; i < this.defs.length; i++) {
      const d = dists[i];
      const def = this.defs[i];
      if (d > this.rearm) this.armed[i] = true;
      if (d < this.radius && this.armed[i]) {
        this.armed[i] = false;
        const first = !this.charted.has(def.id);
        if (first) {
          this.charted.add(def.id);
          this.save();
          this.onDiscover?.(i);
        }
        this.onApproach?.(i, first);
        this.queue.push({
          title: def.name,
          sub: `${def.characteristic} · ${def.note}`,
          tally: first ? `${this.charted.size} of ${this.defs.length} charted` : '',
          revisit: !first,
        });
      }
    }
    if (this.showing > 0) {
      this.showing -= dt;
      if (this.showing <= 2.0 && this.el.style.opacity !== '0') this.el.style.opacity = '0';
    } else if (this.queue.length > 0) {
      const c = this.queue.shift()!;
      this.tEl.textContent = c.title;
      this.sEl.textContent = c.sub;
      this.cEl.textContent = c.tally;
      this.cEl.style.display = c.tally ? 'block' : 'none';
      this.tEl.style.fontSize = c.revisit ? 'clamp(13px, 1.7vw, 16px)' : 'clamp(15px, 2.2vw, 21px)';
      this.el.style.opacity = c.revisit ? '0.75' : '1';
      this.showing = c.revisit ? 6 : 9;
    }
  }

  /** Forget everything charted (debug). */
  reset(): void {
    this.charted.clear();
    this.armed.fill(true);
    this.save();
  }

  private save(): void {
    try {
      localStorage.setItem(KEY, JSON.stringify([...this.charted]));
    } catch {
      /* ignore */
    }
  }

  dispose(): void {
    this.el.remove();
  }
}
