import { QualitySlider, QUALITY_HINTS, type QualityLevel } from './Quality';

export type SettingKey = 'sound' | 'lightning' | 'encounters' | 'hud' | 'fps';
export type SettingValues = Record<SettingKey, boolean>;

export interface SettingsHooks {
  /** Sound on/off (e.g. `(on) => audio.setMuted(!on)`). */
  sound?: (on: boolean) => void;
  /** Lightning flashes on/off, for photosensitive players (e.g. `(on) => { lightning.auto = on; }`). */
  lightning?: (on: boolean) => void;
  /** Sea encounters on/off (e.g. `(on) => { encounters.enabled = on; }`). */
  encounters?: (on: boolean) => void;
  /** Extra HUD hook; the HUD itself is shown/hidden through the `nohud` body class. */
  hud?: (on: boolean) => void;
  /** Frame-rate readout on/off (the readout itself is shown through the `showfps` body class). */
  fps?: (on: boolean) => void;
  /** Graphics quality changed from the menu (not called at construction). */
  quality?: (level: QualityLevel) => void;
  /** "Run speed test" pressed (the menu closes itself). */
  speedTest?: () => void;
}

export interface SettingsOptions {
  /** Current graphics quality, shown in the menu's quality slider. */
  quality?: QualityLevel;
}

const STORE = 'storm-passage.settings.v1';
const LABELS: [SettingKey, string][] = [
  ['sound', 'Sound'],
  ['lightning', 'Lightning flashes'],
  ['encounters', 'Encounters'],
  ['hud', 'Instruments'],
  ['fps', 'Frame rate'],
];

/**
 * Small settings menu behind a gear at the top left. Every hook is called once at construction
 * with the stored value, then on each change. Values persist in localStorage.
 */
export class Settings {
  readonly values: SettingValues = { sound: true, lightning: true, encounters: true, hud: true, fps: false };
  private readonly root: HTMLDivElement;
  private readonly boxes = new Map<SettingKey, HTMLInputElement>();
  private readonly qSlider: QualitySlider;
  private readonly qHint: HTMLSpanElement;

  constructor(private readonly hooks: SettingsHooks = {}, opts: SettingsOptions = {}) {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE) ?? '{}') as Partial<SettingValues>;
      for (const [k] of LABELS) if (typeof saved[k] === 'boolean') this.values[k] = saved[k];
    } catch {
      /* private mode / bad JSON: defaults */
    }
    this.root = document.createElement('div');
    this.root.className = 'settings';
    const gear = document.createElement('button');
    gear.className = 'gear';
    gear.type = 'button';
    gear.setAttribute('aria-label', 'Settings');
    gear.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M19.4 13a7.5 7.5 0 0 0 0-2l2.1-1.6-2-3.5-2.5 1a7.6 7.6 0 0 0-1.7-1l-.4-2.7h-4l-.4 2.7a7.6 7.6 0 0 0-1.7 1l-2.5-1-2 3.5L4.6 11a7.5 7.5 0 0 0 0 2l-2.1 1.6 2 3.5 2.5-1a7.6 7.6 0 0 0 1.7 1l.4 2.7h4l.4-2.7a7.6 7.6 0 0 0 1.7-1l2.5 1 2-3.5L19.4 13zM12 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7z"/></svg>`;
    const panel = document.createElement('div');
    panel.className = 'settings-panel';
    // Graphics quality: the same four-step control as the start-up picker.
    const q = document.createElement('div');
    q.className = 'settings-quality';
    const qHead = document.createElement('div');
    qHead.className = 'settings-qhead';
    const qTitle = document.createElement('span');
    qTitle.textContent = 'GRAPHICS';
    this.qHint = document.createElement('span');
    this.qHint.className = 'settings-qhint';
    qHead.append(qTitle, this.qHint);
    const q0 = opts.quality ?? 3;
    this.qSlider = new QualitySlider(q0, (l) => {
      this.qHint.textContent = QUALITY_HINTS[l];
      this.hooks.quality?.(l);
    });
    this.qHint.textContent = QUALITY_HINTS[q0];
    q.append(qHead, this.qSlider.root);
    panel.appendChild(q);
    for (const [k, label] of LABELS) {
      const row = document.createElement('label');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = this.values[k];
      box.addEventListener('change', () => this.set(k, box.checked));
      const txt = document.createElement('span');
      txt.textContent = label;
      row.append(box, txt);
      panel.appendChild(row);
      this.boxes.set(k, box);
    }
    const test = document.createElement('button');
    test.className = 'settings-test';
    test.type = 'button';
    test.textContent = 'Run speed test';
    test.addEventListener('click', () => {
      this.root.classList.remove('open');
      this.hooks.speedTest?.();
    });
    panel.appendChild(test);
    this.root.append(gear, panel);
    gear.addEventListener('click', (e) => {
      e.stopPropagation();
      this.root.classList.toggle('open');
    });
    // Clicks and touches inside the menu must not reach the canvas (orbit drag, overlay).
    for (const ev of ['click', 'mousedown', 'touchstart', 'touchmove', 'touchend', 'pointerdown']) {
      this.root.addEventListener(ev, (e) => e.stopPropagation());
    }
    document.addEventListener('click', () => this.root.classList.remove('open'));
    document.body.appendChild(this.root);
    for (const [k] of LABELS) this.apply(k);
  }

  /** The menu is open. */
  get isOpen(): boolean {
    return this.root.classList.contains('open');
  }

  /** Current quality shown in the menu. */
  get quality(): QualityLevel {
    return this.qSlider.level;
  }

  /** Change the quality from code (toast / picker): updates the menu and calls the hook. */
  setQuality(l: QualityLevel, notify = true): void {
    const changed = l !== this.qSlider.level;
    this.qSlider.set(l);
    this.qHint.textContent = QUALITY_HINTS[l];
    if (changed && notify) this.hooks.quality?.(l);
  }

  get(k: SettingKey): boolean {
    return this.values[k];
  }

  set(k: SettingKey, on: boolean): void {
    this.values[k] = on;
    const box = this.boxes.get(k);
    if (box && box.checked !== on) box.checked = on;
    this.apply(k);
    try {
      localStorage.setItem(STORE, JSON.stringify(this.values));
    } catch {
      /* storage full / disabled */
    }
  }

  toggle(k: SettingKey): void {
    this.set(k, !this.values[k]);
  }

  private apply(k: SettingKey): void {
    const on = this.values[k];
    if (k === 'hud') document.body.classList.toggle('nohud', !on);
    if (k === 'fps') document.body.classList.toggle('showfps', on);
    this.hooks[k]?.(on);
  }
}
