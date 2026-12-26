/**
 * Graphics quality levels, device-based recommendation, the start-up picker and the
 * "running slowly" toast. The presets are plain data; main.ts applies them (all live: no reload).
 */

export type QualityLevel = 0 | 1 | 2 | 3;
export const QUALITY_NAMES = ['Low', 'Medium', 'High', 'Ultra'] as const;
export const QUALITY_HINTS = ['smoothest', 'balanced', 'sharp', 'cinematic'] as const;

export interface QualityPreset {
  name: (typeof QUALITY_NAMES)[number];
  /** Canvas pixel budget (the scene is drawn at this size, or smaller by the governor's scale). */
  pixelBudget: number;
  /** devicePixelRatio cap. */
  dprCap: number;
  /** Smallest render scale the frame governor may go down to (fraction of the canvas size). */
  resFloor: number;
  /** MSAA samples of the HDR scene target (0 = off). */
  msaa: number;
  // Post
  motionBlur: boolean;
  dof: boolean;
  /** Structured murk (rain bands / spindrift sheets in the fog); 0 skips its noise loop. */
  fogStructure: number;
  flashCurtains: boolean;
  ghosts: boolean;
  starburst: boolean;
  // Ocean
  /** GPU FFT resolution per cascade (256 or 128; 128 drops only sub-0.45 m capillary chop). */
  fftSize: 256 | 128;
  /** CDLOD patch resolution (quads per node side; even). */
  oceanPatch: number;
  /** Heightfield wave shadowing of the lamps on the sea. */
  waveShadow: boolean;
  // Particles
  /** Spray emission multiplier (CPU emitters and self-spawned spindrift). */
  spray: number;
  /** Rain drop count multiplier. */
  rain: number;
  // Lighting
  /** Sky cubemap face size and refresh interval (ms; a flash has its own, see EnvCapture). */
  envSize: number;
  envMs: number;
  /** Boat lamp shadow map size (drawn once: the lamps ride with their casters). */
  shadowSize: number;
}

/**
 * Index = QualityLevel. Comfort first on every level: no ghosts or starburst anywhere; motion blur
 * and depth of field only on Ultra (Post.ts caps them at half a frame / 0.02 screen and 4 px CoC);
 * structured murk at half strength at most. Anti-aliasing is the cheap post edge AA (Post.fxaa) on
 * all levels; MSAA (measured as very expensive here) only on Ultra. The render scale never goes
 * below 0.75 (Low 0.7), so the image never turns visibly soft.
 */
export const QUALITY: readonly QualityPreset[] = [
  {
    name: 'Low', pixelBudget: 0.5e6, dprCap: 1, resFloor: 0.7, msaa: 0,
    motionBlur: false, dof: false, fogStructure: 0, flashCurtains: false, ghosts: false, starburst: false,
    fftSize: 128, oceanPatch: 16, waveShadow: false,
    spray: 0.45, rain: 0.4,
    envSize: 64, envMs: 66, shadowSize: 512,
  },
  {
    name: 'Medium', pixelBudget: 1.1e6, dprCap: 1.5, resFloor: 0.75, msaa: 0,
    motionBlur: false, dof: false, fogStructure: 0.4, flashCurtains: true, ghosts: false, starburst: false,
    fftSize: 256, oceanPatch: 24, waveShadow: true,
    spray: 0.7, rain: 0.6,
    envSize: 128, envMs: 50, shadowSize: 512,
  },
  {
    name: 'High', pixelBudget: 2.1e6, dprCap: 2, resFloor: 0.75, msaa: 0,
    motionBlur: false, dof: false, fogStructure: 0.5, flashCurtains: true, ghosts: false, starburst: false,
    fftSize: 256, oceanPatch: 32, waveShadow: true,
    spray: 1, rain: 0.8,
    envSize: 128, envMs: 33, shadowSize: 1024,
  },
  {
    name: 'Ultra', pixelBudget: 2.1e6, dprCap: 2, resFloor: 0.75, msaa: 4,
    motionBlur: true, dof: true, fogStructure: 0.5, flashCurtains: true, ghosts: false, starburst: false,
    fftSize: 256, oceanPatch: 32, waveShadow: true,
    spray: 1, rain: 1,
    envSize: 128, envMs: 33, shadowSize: 1024,
  },
];

const STORE = 'storm-passage.quality.v1';

export function isQualityLevel(v: unknown): v is QualityLevel {
  return v === 0 || v === 1 || v === 2 || v === 3;
}

/** Stored choice, or null on a first visit (then the picker is shown). */
export function loadQuality(): QualityLevel | null {
  try {
    const s = localStorage.getItem(STORE);
    const v = Number(s);
    return s !== null && isQualityLevel(v) ? v : null;
  } catch {
    return null;
  }
}

export function saveQuality(l: QualityLevel): void {
  try {
    localStorage.setItem(STORE, String(l));
  } catch {
    /* private mode */
  }
}

// Render scale the governor settled on, per level and orientation, so the next visit starts there and
// the picture does not change size again a few seconds into every session. Kept for a week: the scale
// never goes up by itself, and a slow day must not leave a level softer for good.
const SCALE_STORE = 'storm-passage.scale.v1';
const SCALE_DAYS = 7;
type Scales = Record<string, { s: number; at: number }>;
const scaleKey = (l: QualityLevel, portrait: boolean): string => `${l}${portrait ? 'p' : 'l'}`;

function loadScales(): Scales {
  try {
    return (JSON.parse(localStorage.getItem(SCALE_STORE) ?? '{}') as Scales | null) ?? {};
  } catch {
    return {};
  }
}

/** Scale to start a level with (1 when nothing recent is stored). */
export function loadScale(l: QualityLevel, portrait: boolean): number {
  const e = loadScales()[scaleKey(l, portrait)];
  if (!e || !(e.s > 0 && e.s <= 1) || !(Date.now() - e.at < SCALE_DAYS * 864e5)) return 1;
  return e.s;
}

export function saveScale(l: QualityLevel, portrait: boolean, s: number): void {
  try {
    const all = loadScales();
    all[scaleKey(l, portrait)] = { s, at: Date.now() };
    localStorage.setItem(SCALE_STORE, JSON.stringify(all));
  } catch {
    /* private mode */
  }
}

/** Forgets a level's scales: picking the level by hand starts it at full size again. */
export function forgetScale(l: QualityLevel): void {
  try {
    const all = loadScales();
    delete all[scaleKey(l, false)];
    delete all[scaleKey(l, true)];
    localStorage.setItem(SCALE_STORE, JSON.stringify(all));
  } catch {
    /* private mode */
  }
}

/** What the recommendation looks at (gathered by probeDevice, or made up in tests). */
export interface DeviceInfo {
  /** Unmasked GPU renderer string ('' if unavailable). */
  gpu: string;
  userAgent: string;
  touchPoints: number;
  /** navigator.hardwareConcurrency (0 = unknown). */
  cores: number;
  /** navigator.deviceMemory in GB (0 = unknown; Chrome caps at 8). */
  memory: number;
  /** Shorter / longer screen side in CSS px. */
  screenMin: number;
  screenMax: number;
  coarsePointer: boolean;
}

export function probeDevice(gl: WebGLRenderingContext | WebGL2RenderingContext): DeviceInfo {
  let gpu = '';
  try {
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    gpu = String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? '');
  } catch {
    /* blocked */
  }
  const nav = navigator as Navigator & { deviceMemory?: number };
  const sw = window.screen?.width || window.innerWidth;
  const sh = window.screen?.height || window.innerHeight;
  return {
    gpu,
    userAgent: nav.userAgent || '',
    touchPoints: nav.maxTouchPoints || 0,
    cores: nav.hardwareConcurrency || 0,
    memory: nav.deviceMemory || 0,
    screenMin: Math.min(sw, sh),
    screenMax: Math.max(sw, sh),
    coarsePointer: !!window.matchMedia?.('(pointer: coarse)').matches,
  };
}

/** Best-guess level for a device. Pure (unit-testable). */
export function recommendQuality(d: DeviceInfo): QualityLevel {
  const ua = d.userAgent;
  const g = d.gpu;
  // Software rasterisers: anything above Low is a slideshow.
  if (/swiftshader|llvmpipe|softpipe|basic render|microsoft basic/i.test(g)) return 0;
  const iPadOS = /Macintosh/.test(ua) && d.touchPoints > 1; // iPadOS reports a desktop Mac UA
  const mobileUA = /iPhone|iPod|Android|Mobile|Silk|Kindle/i.test(ua);
  const tabletUA = /iPad|Tablet/i.test(ua) || iPadOS || (/Android/i.test(ua) && !/Mobile/i.test(ua));
  const handheld = mobileUA || tabletUA || (d.coarsePointer && d.touchPoints > 0);
  if (handheld) {
    // Phones and small screens: Low. Tablets: Medium when they look recent, else Low.
    if (d.screenMin < 600 && !tabletUA) return 0;
    if (/Mali-[GT]?[0-7]\d\b|Adreno \(TM\) [3-5]\d\d|PowerVR/i.test(g)) return 0;
    // (iPads report few cores whatever their GPU: the rule is for other tablets.)
    const iPad = iPadOS || /iPad/i.test(ua);
    if ((!iPad && d.cores > 0 && d.cores <= 4) || (d.memory > 0 && d.memory <= 3)) return 0;
    return 1;
  }
  // Desktop / laptop by GPU family.
  // Apple silicon Macs. Safari masks every one of them as 'Apple GPU', so go by the slowest: an M1 or
  // M2 holds an even 60 at Medium rather than at High.
  if (/Apple M\d|Apple GPU/i.test(g)) return 1;
  if (/NVIDIA|GeForce|Quadro|RTX|GTX/i.test(g)) {
    if (/\bMX\s?\d|GT \d{3}\b|GTX (6|7|9)\d0\b|NVS|Quadro (K|P)\d{3}\b/i.test(g)) return 1;
    if (/GTX 10[56]0|GTX 16[56]0\b(?! Ti)/i.test(g)) return 2;
    return 3;
  }
  if (/Radeon|AMD|ATI/i.test(g)) {
    // Integrated Radeon (Vega / 'Radeon(TM) Graphics' / 610M-780M) vs discrete RX / Pro.
    if (/Radeon\s*(\(TM\)\s*)?(R\d|Vega|Graphics)|\b(6[0-9]0|7[0-8]0)M\b/i.test(g) && !/RX|Pro/i.test(g)) return 1;
    if (/RX\s?(4[0-9]0|5[0-5]0)\b/i.test(g)) return 2;
    return 3;
  }
  if (/Intel/i.test(g)) {
    if (/Arc/i.test(g)) return 2;
    if (/Iris/i.test(g)) return 1;
    return 0; // HD / UHD Graphics
  }
  if (/Mali|Adreno|PowerVR/i.test(g)) return 0;
  // Unknown (masked) GPU: go by the CPU as a proxy for the machine class.
  if (d.cores >= 8 && (d.memory === 0 || d.memory >= 8)) return 2;
  if (d.cores > 0 && d.cores <= 2) return 0;
  return 1;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** Elements that must not pass pointer/touch input to the canvas or the start card. */
function swallowInput(root: HTMLElement): void {
  for (const ev of ['click', 'mousedown', 'pointerdown', 'touchstart', 'touchmove', 'touchend', 'wheel']) {
    root.addEventListener(ev, (e) => e.stopPropagation());
  }
}

/**
 * Four-step segmented slider (Low · Medium · High · Ultra) with a sliding thumb. Click / tap a
 * step, drag along it, or use the arrow keys while it has focus.
 */
export class QualitySlider {
  readonly root: HTMLDivElement;
  private readonly thumb: HTMLDivElement;
  private readonly steps: HTMLButtonElement[] = [];
  private value: QualityLevel;
  private dragging = false;

  constructor(initial: QualityLevel, private readonly onChange: (l: QualityLevel) => void, recommended: QualityLevel | null = null) {
    this.value = initial;
    this.root = el('div', 'qslider');
    this.root.setAttribute('role', 'radiogroup');
    this.root.setAttribute('aria-label', 'Graphics quality');
    this.thumb = el('div', 'qslider-thumb');
    this.root.appendChild(this.thumb);
    for (let i = 0; i < 4; i++) {
      const b = el('button', 'qslider-step');
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.textContent = QUALITY_NAMES[i];
      if (recommended === i) {
        b.classList.add('rec');
        b.title = 'Recommended for this device';
      }
      b.addEventListener('click', () => this.set(i as QualityLevel, true));
      this.steps.push(b);
      this.root.appendChild(b);
    }
    this.root.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') this.set(Math.max(0, this.value - 1) as QualityLevel, true);
      else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') this.set(Math.min(3, this.value + 1) as QualityLevel, true);
      else return;
      e.preventDefault();
      e.stopPropagation();
    });
    // Drag / swipe along the track.
    const pick = (x: number): void => {
      const r = this.root.getBoundingClientRect();
      const i = Math.max(0, Math.min(3, Math.floor(((x - r.left) / Math.max(r.width, 1)) * 4)));
      this.set(i as QualityLevel, true);
    };
    this.root.addEventListener('pointerdown', (e) => {
      // Select on press (with pointer capture the click may be retargeted to the track).
      if (e.button !== 0) return;
      this.dragging = true;
      this.root.setPointerCapture?.(e.pointerId);
      pick(e.clientX);
    });
    this.root.addEventListener('pointermove', (e) => {
      if (this.dragging) pick(e.clientX);
    });
    const end = (): void => {
      this.dragging = false;
    };
    this.root.addEventListener('pointerup', end);
    this.root.addEventListener('pointercancel', end);
    this.render();
  }

  get level(): QualityLevel {
    return this.value;
  }

  set(l: QualityLevel, user = false): void {
    if (l === this.value) return;
    this.value = l;
    this.render();
    if (user) this.onChange(l);
  }

  focus(): void {
    this.steps[this.value].focus({ preventScroll: true });
  }

  private render(): void {
    this.thumb.style.transform = `translateX(${this.value * 100}%)`;
    this.steps.forEach((b, i) => {
      const on = i === this.value;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
    });
    if (this.root.contains(document.activeElement)) this.steps[this.value].focus({ preventScroll: true });
  }
}

/**
 * First-run graphics card: shown when the player first takes the helm (no stored choice).
 * Arrows change the level, Enter / Play starts. The scene keeps rendering behind it, so
 * `onPreview` lets the caller apply each level live.
 */
export class QualityPicker {
  private root: HTMLDivElement | null = null;
  private keyHandler: ((e: KeyboardEvent) => void) | null = null;

  get open(): boolean {
    return this.root !== null;
  }

  show(initial: QualityLevel, recommended: QualityLevel, onPreview: (l: QualityLevel) => void, onPlay: (l: QualityLevel) => void): void {
    if (this.root) return;
    const root = el('div', 'qpick');
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', 'Graphics quality');
    const card = el('div', 'qpick-card');
    const title = el('div', 'qpick-title', 'GRAPHICS');
    const hint = el('div', 'qpick-hint');
    const setHint = (l: QualityLevel): void => {
      hint.textContent = `${QUALITY_HINTS[l]}${l === recommended ? '  ·  recommended for this device' : ''}`;
    };
    const slider = new QualitySlider(initial, (l) => {
      setHint(l);
      onPreview(l);
    }, recommended);
    const ends = el('div', 'qpick-ends');
    ends.append(el('span', '', '◂ smoother'), el('span', '', 'richer ▸'));
    const play = el('button', 'qpick-play', 'Play');
    play.type = 'button';
    const note = el('div', 'qpick-note', 'Change it any time from the gear menu.');
    card.append(title, slider.root, ends, hint, play, note);
    root.appendChild(card);
    swallowInput(root);
    setHint(initial);
    const go = (): void => {
      const l = slider.level;
      this.close();
      onPlay(l);
    };
    play.addEventListener('click', go);
    // Keys work anywhere while the card is up, and never reach the helm.
    this.keyHandler = (e: KeyboardEvent): void => {
      if (e.repeat && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      if (e.key === 'Enter' || e.key === ' ') {
        if (document.activeElement && root.contains(document.activeElement) && document.activeElement !== play && e.key === ' ') return;
        e.preventDefault();
        go();
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown' || e.key === 'a') {
        slider.set(Math.max(0, slider.level - 1) as QualityLevel, true);
      } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'd') {
        slider.set(Math.min(3, slider.level + 1) as QualityLevel, true);
      } else if (e.key >= '1' && e.key <= '4') {
        slider.set((Number(e.key) - 1) as QualityLevel, true);
      } else {
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener('keydown', this.keyHandler, true);
    document.body.appendChild(root);
    this.root = root;
    requestAnimationFrame(() => {
      root.classList.add('shown');
      play.focus({ preventScroll: true });
    });
  }

  close(): void {
    if (!this.root) return;
    if (this.keyHandler) window.removeEventListener('keydown', this.keyHandler, true);
    this.keyHandler = null;
    const r = this.root;
    this.root = null;
    r.classList.remove('shown');
    setTimeout(() => r.remove(), 400);
  }
}

/**
 * Small unobtrusive toast at the top centre with one action. Auto-dismisses after `ttl` seconds.
 * Only one at a time.
 */
let toastEl: HTMLDivElement | null = null;
let toastTimer = 0;
export function showToast(text: string, action: string, onAction: () => void, ttl = 14): void {
  const yes = el('button', 'qtoast-yes', action);
  yes.type = 'button';
  yes.addEventListener('click', () => {
    dismissToast();
    onAction();
  });
  toast(text, 'Keep', yes, ttl);
}

/** The same toast with nothing to decide. */
export function showNote(text: string, ttl = 14): void {
  toast(text, 'OK', null, ttl);
}

function toast(text: string, close: string, yes: HTMLButtonElement | null, ttl: number): void {
  dismissToast();
  const t = el('div', 'qtoast');
  t.setAttribute('role', 'status');
  const msg = el('span', 'qtoast-msg', text);
  const no = el('button', 'qtoast-no', close);
  no.type = 'button';
  no.addEventListener('click', () => dismissToast());
  t.append(msg, ...(yes ? [yes] : []), no);
  swallowInput(t);
  document.body.appendChild(t);
  toastEl = t;
  requestAnimationFrame(() => t.classList.add('shown'));
  toastTimer = window.setTimeout(dismissToast, ttl * 1000);
}

export function dismissToast(): void {
  clearTimeout(toastTimer);
  const t = toastEl;
  toastEl = null;
  if (!t) return;
  t.classList.remove('shown');
  setTimeout(() => t.remove(), 400);
}

/**
 * Offers one level down when the frame governor has been late for `seconds` with its rate and scale
 * already at their lowest. Never changes anything by itself; offers each level at most once per
 * session. Call `sample` once per second.
 */
export class PerfWatch {
  seconds = 10;
  private readonly offered = new Set<number>();

  /**
   * @param stuck FrameGovernor.stuckSeconds (0 while the device itself limits the page).
   * Returns true when the toast should be offered now (and records the offer).
   */
  sample(stuck: number, level: QualityLevel, active: boolean): boolean {
    if (!active || level === 0 || stuck < this.seconds || this.offered.has(level)) return false;
    this.offered.add(level);
    return true;
  }
}
