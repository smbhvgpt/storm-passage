/**
 * Synthesised storm soundscape (Web Audio, no assets).
 *
 * Everything is generated at start-up into a handful of looping AudioBuffers (coloured noise,
 * rain-drop beds, a diesel firing-pulse cycle, slam/hull excitations, a reverb impulse) and played
 * through a fixed node graph whose parameters `update()` steers. Only one-shot events (slams,
 * nearby wave crashes, green-water onsets, thunder) create nodes, a few per event.
 *
 * That is a few million samples of synthesis, so it runs in short slices: `prepare()` spreads it over
 * the title card, and `start()` finishes whatever is left.
 *
 * The graph can be built on any BaseAudioContext (`attachContext`), which is how the offline
 * harness (since removed) rendered and analysed it.
 *
 * Spatial convention (matches CameraRig): `cameraYaw` is CameraRig.yaw, i.e. the camera sits at
 * azimuth `yaw` from its target and looks toward azimuth `yaw + PI`. A `bearing` is the world
 * azimuth of a sound source seen from the camera/boat: `Math.atan2(dx, dz)` of (source − listener).
 */

export interface StormAudioParams {
  /** 10 m wind speed (m/s). */
  wind: number;
  /** Rain intensity 0..1 (values to ~1.5 accepted). */
  rain: number;
  /** Engine throttle −1..1 (sign ignored: astern sounds like ahead). */
  throttle: number;
  /** Boat speed through water (m/s). */
  boatSpeed: number;
  /** 0..1, how far the propeller is out of the water (stern lifted). */
  propOut: number;
  /** CameraRig.yaw (radians). */
  cameraYaw: number;
  /** Camera height above the local sea surface (m). */
  cameraHeight: number;
  /** Optional camera distance from the boat (m); attenuates boat-borne sounds. Default 20. */
  cameraDistance?: number;
}

const TAU = Math.PI * 2;
const SPEED_OF_SOUND = 343;
const PARAM_RATE = 1 / 30; // parameter automation refresh interval (s)

function clamp(x: number, a: number, b: number): number {
  return x < a ? a : x > b ? b : x;
}
function smoothstep(a: number, b: number, x: number): number {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Small fast PRNG (mulberry32) with a Box–Muller normal; allocation free. */
class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0;
  }
  next(): number {
    let t = (this.s = (this.s + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  range(a: number, b: number): number {
    return a + (b - a) * this.next();
  }
  bi(): number {
    return this.next() * 2 - 1;
  }
  normal(): number {
    let u = this.next();
    if (u < 1e-12) u = 1e-12;
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(TAU * this.next());
  }
}

/** Ornstein–Uhlenbeck random walk (exact discretisation): mean 0, stationary std `sigma`. */
class OU {
  x = 0;
  constructor(public tau: number, public sigma: number) {}
  step(dt: number, rng: Rng): number {
    if (dt <= 0) return this.x;
    const a = Math.exp(-dt / this.tau);
    this.x = this.x * a + this.sigma * Math.sqrt(1 - a * a) * rng.normal();
    return this.x;
  }
}

// ---------------------------------------------------------------------------------------------
// Buffer synthesis (runs once at start-up, in slices)
// ---------------------------------------------------------------------------------------------

/** Work that pauses every so often (`yield`) so its caller can stop at a deadline. */
type Slices<T> = Generator<void, T, void>;
/** Samples per slice: simple filters, and loops with several exp/cos per sample. */
const CHUNK = 16384;
const CHUNK_HEAVY = 4096;

type NoiseColour = 'white' | 'pink' | 'brown';

function* normaliseRms(d: Float32Array, rms: number): Slices<void> {
  const n = d.length;
  let mean = 0;
  for (let i = 0; i < n; ) {
    for (const end = Math.min(n, i + CHUNK); i < end; i++) mean += d[i];
    yield;
  }
  mean /= n;
  let e = 0;
  for (let i = 0; i < n; ) {
    for (const end = Math.min(n, i + CHUNK); i < end; i++) {
      d[i] -= mean;
      e += d[i] * d[i];
    }
    yield;
  }
  const k = rms / Math.sqrt(e / n + 1e-20);
  for (let i = 0; i < n; ) {
    for (const end = Math.min(n, i + CHUNK); i < end; i++) d[i] *= k;
    yield;
  }
}

function normalisePeak(d: Float32Array, peak: number): void {
  let m = 0;
  for (let i = 0; i < d.length; i++) m = Math.max(m, Math.abs(d[i]));
  const k = peak / (m + 1e-20);
  for (let i = 0; i < d.length; i++) d[i] *= k;
}

/** Seamlessly looping stereo noise (RMS 0.25 per channel; equal-power crossfade at the seam). */
function* makeNoise(ctx: BaseAudioContext, seconds: number, colour: NoiseColour, rng: Rng): Slices<AudioBuffer> {
  const sr = ctx.sampleRate;
  const n = Math.floor(seconds * sr);
  const fade = Math.floor(0.3 * sr);
  const buf = ctx.createBuffer(2, n, sr);
  const tmp = new Float32Array(n + fade);
  for (let ch = 0; ch < 2; ch++) {
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0, br = 0;
    for (let i = 0; i < tmp.length; ) {
      for (const end = Math.min(tmp.length, i + CHUNK); i < end; i++) {
        const w = rng.bi();
        if (colour === 'white') tmp[i] = w;
        else if (colour === 'pink') {
          // Paul Kellet's refined pink filter.
          b0 = 0.99886 * b0 + w * 0.0555179;
          b1 = 0.99332 * b1 + w * 0.0750759;
          b2 = 0.969 * b2 + w * 0.153852;
          b3 = 0.8665 * b3 + w * 0.3104856;
          b4 = 0.55 * b4 + w * 0.5329522;
          b5 = -0.7616 * b5 - w * 0.016898;
          tmp[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362;
          b6 = w * 0.115926;
        } else {
          // Leaky integrator: -6 dB/oct above ~20 Hz, flat below (no DC wander).
          br = br * 0.9973 + w * 0.05;
          tmp[i] = br;
        }
      }
      yield;
    }
    yield* normaliseRms(tmp, 0.25);
    const out = buf.getChannelData(ch);
    out.set(tmp.subarray(fade, n), fade);
    for (let i = 0; i < fade; i++) {
      const w = (i / fade) * Math.PI * 0.5;
      out[i] = tmp[i] * Math.sin(w) + tmp[n + i] * Math.cos(w);
    }
    yield;
  }
  return buf;
}

/**
 * Looping stereo bed of individual rain drops. `plink`: drops on steel (deck/wheelhouse roof,
 * ringing 1.4–4.5 kHz); otherwise short splats (noisy clicks 1.5–8 kHz). Drops wrap at the seam.
 */
function* makeDrops(ctx: BaseAudioContext, seconds: number, rate: number, plink: boolean, rng: Rng): Slices<AudioBuffer> {
  const sr = ctx.sampleRate;
  const n = Math.floor(seconds * sr);
  const buf = ctx.createBuffer(2, n, sr);
  const L = buf.getChannelData(0);
  const R = buf.getChannelData(1);
  const scratch = new Float32Array(Math.ceil(0.25 * sr));
  const count = Math.round(rate * seconds);
  for (let k = 0; k < count; k++) {
    const t0 = Math.floor(rng.next() * n);
    const u = rng.next();
    // Comfort: flat amplitude spread (no loud outlier clicks that the ear tracks as impulses).
    const amp = 0.15 + 0.35 * u * u;
    const pan = rng.bi() * 0.9;
    const gl = Math.cos((pan + 1) * Math.PI * 0.25);
    const gr = Math.sin((pan + 1) * Math.PI * 0.25);
    let f: number, tau: number, exLen: number;
    const tok = plink && rng.next() < 0.25;
    if (plink) {
      // Comfort: lower, shorter rings (dull taps on wet steel, not metallic pings).
      f = tok ? rng.range(420, 900) : rng.range(1100, 3200);
      tau = tok ? rng.range(0.003, 0.006) : rng.range(0.004, 0.012);
      exLen = Math.max(2, Math.floor(rng.range(0.0002, 0.0007) * sr));
    } else {
      f = rng.range(1000, 4500); // comfort: no 5-8 kHz clicks
      tau = rng.range(0.0005, 0.0025);
      exLen = Math.max(2, Math.floor(rng.range(0.0005, 0.003) * sr));
    }
    const len = Math.min(scratch.length, Math.ceil(tau * sr * 7) + exLen);
    const r = Math.exp(-1 / (tau * sr));
    const c = 2 * r * Math.cos((TAU * f) / sr);
    const r2 = r * r;
    let y1 = 0, y2 = 0, pk = 0;
    for (let i = 0; i < len; i++) {
      const x = i < exLen ? rng.bi() * (1 - i / exLen) : 0;
      const y = x + c * y1 - r2 * y2;
      y2 = y1;
      y1 = y;
      scratch[i] = y;
      pk = Math.max(pk, Math.abs(y));
    }
    const g = amp / (pk + 1e-9);
    for (let i = 0; i < len; i++) {
      const idx = (t0 + i) % n;
      const v = scratch[i] * g;
      L[idx] += v * gl;
      R[idx] += v * gr;
    }
    if (k % 16 === 15) yield;
  }
  // Same normalisation on both channels (keeps the stereo image).
  let m = 0;
  for (let i = 0; i < n; ) {
    for (const end = Math.min(n, i + CHUNK); i < end; i++) m = Math.max(m, Math.abs(L[i]), Math.abs(R[i]));
    yield;
  }
  const k = 0.9 / (m + 1e-9);
  for (let i = 0; i < n; ) {
    for (const end = Math.min(n, i + CHUNK); i < end; i++) {
      L[i] *= k;
      R[i] *= k;
    }
    yield;
  }
  return buf;
}

const ENGINE_REF_RPM = 1200;

/**
 * Diesel firing-pulse loop: 4-cylinder 4-stroke at ENGINE_REF_RPM (firing 40 Hz, cycle 0.1 s),
 * 40 whole cycles so the loop is seamless. Cylinder-to-cylinder imbalance gives the half-order
 * "lope"; per-firing jitter, combustion knock and mechanical noise keep it from sounding tonal.
 */
function* makeEngine(ctx: BaseAudioContext, rng: Rng): Slices<AudioBuffer> {
  const sr = ctx.sampleRate;
  const cycleLen = Math.round((sr * 120) / ENGINE_REF_RPM);
  const cycles = 40;
  const n = cycleLen * cycles;
  const buf = ctx.createBuffer(1, n, sr);
  const d = buf.getChannelData(0);
  const cylAmp = [1.0, 0.88, 1.07, 0.94];
  const cylOff = [0, 0.012, -0.008, 0.006]; // fraction of a firing interval
  const slot = cycleLen / 4;
  const pulseLen = Math.ceil(0.03 * sr);
  const t1 = 0.0016, t2 = 0.006;
  for (let c = 0; c < cycles; c++) {
    for (let k = 0; k < 4; k++) {
      const start = (c * 4 + k + 0.5 + cylOff[k]) * slot + rng.normal() * 0.00015 * sr;
      const a = cylAmp[k] * (1 + 0.07 * rng.normal());
      const knock = 0.35 * (0.6 + 0.8 * rng.next());
      const s0 = Math.floor(start);
      for (let i = 0; i < pulseLen; i++) {
        const t = (i + (s0 - start)) / sr;
        if (t < 0) continue;
        const p = (t / t1) * Math.exp(1 - t / t1) - 0.32 * (t / t2) * Math.exp(1 - t / t2);
        const v = a * (p + knock * rng.bi() * Math.exp(-t / 0.0009) + 0.12 * rng.bi() * Math.exp(-t / 0.004));
        const idx = (((s0 + i) % n) + n) % n;
        d[idx] += v;
      }
    }
    yield;
  }
  for (let i = 0; i < n; ) {
    for (const end = Math.min(n, i + CHUNK); i < end; i++) d[i] += 0.025 * rng.bi();
    yield;
  }
  yield* normaliseRms(d, 0.25);
  return buf;
}

/** Deep hull thump: noise-excited, pitch-dropping low resonances plus an impact click. Mono, peak 1. */
function* makeThump(ctx: BaseAudioContext, rng: Rng): Slices<AudioBuffer> {
  const sr = ctx.sampleRate;
  const n = Math.floor(1.2 * sr);
  const buf = ctx.createBuffer(1, n, sr);
  const d = buf.getChannelData(0);
  const a = new Float32Array(n);
  const b = new Float32Array(n);
  const f0 = rng.range(36, 50);
  const tau0 = rng.range(0.12, 0.2);
  const f1 = f0 * rng.range(2.1, 2.6);
  const tau1 = rng.range(0.05, 0.09);
  let y1 = 0, y2 = 0, z1 = 0, z2 = 0, rough = 0;
  const r0 = Math.exp(-1 / (tau0 * sr));
  const r1 = Math.exp(-1 / (tau1 * sr));
  for (let i = 0; i < n; ) {
    for (const end = Math.min(n, i + CHUNK_HEAVY); i < end; i++) {
      const t = i / sr;
      const x = rng.bi() * Math.exp(-t / 0.006);
      const fa = f0 * (1 + 0.55 * Math.exp(-t / 0.045));
      const fb = f1 * (1 + 0.3 * Math.exp(-t / 0.03));
      const y = x + 2 * r0 * Math.cos((TAU * fa) / sr) * y1 - r0 * r0 * y2;
      y2 = y1;
      y1 = y;
      const z = x + 2 * r1 * Math.cos((TAU * fb) / sr) * z1 - r1 * r1 * z2;
      z2 = z1;
      z1 = z;
      rough += (rng.bi() - rough) * 0.004;
      a[i] = y * (1 + 2.5 * rough);
      b[i] = z;
    }
    yield;
  }
  normalisePeak(a, 1);
  normalisePeak(b, 1);
  yield;
  for (let i = 0; i < n; ) {
    for (const end = Math.min(n, i + CHUNK); i < end; i++) {
      const t = i / sr;
      d[i] = a[i] + 0.45 * b[i] + 0.4 * rng.bi() * Math.exp(-t / 0.0025);
    }
    yield;
  }
  const fadeN = Math.floor(0.05 * sr);
  for (let i = 0; i < fadeN; i++) d[n - 1 - i] *= i / fadeN;
  normalisePeak(d, 1);
  return buf;
}

/** Broadband impact excitation for the hull-mode bank. Mono, peak 1. */
function makeHullExcite(ctx: BaseAudioContext, rng: Rng): AudioBuffer {
  const sr = ctx.sampleRate;
  const n = Math.floor(0.4 * sr);
  const buf = ctx.createBuffer(1, n, sr);
  const d = buf.getChannelData(0);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    d[i] = rng.bi() * (Math.exp(-t / 0.012) + 0.12 * Math.exp(-t / 0.09) * (0.5 + 0.5 * Math.sin(t * 90)));
  }
  normalisePeak(d, 1);
  return buf;
}

/**
 * Outdoor storm "space": sparse early reflections (sea surface, hull) and a diffuse tail that
 * darkens as it decays (RT60 ≈ 2 s). Stereo-decorrelated.
 */
function* makeImpulse(ctx: BaseAudioContext, rng: Rng): Slices<AudioBuffer> {
  const sr = ctx.sampleRate;
  // Comfort: RT60 ~2 s (decay 0.3 s) and a dark start (2.5 kHz) so events don't smear or hiss.
  const n = Math.floor(2.6 * sr);
  const buf = ctx.createBuffer(2, n, sr);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    let lp = 0;
    for (let i = 0; i < n; ) {
      for (const end = Math.min(n, i + CHUNK_HEAVY); i < end; i++) {
        const t = i / sr;
        const env = Math.exp(-t / 0.3) * Math.min(1, t / 0.012);
        const fc = 2500 * Math.exp(-t / 0.8) + 220;
        const k = 1 - Math.exp((-TAU * fc) / sr);
        lp += k * (rng.bi() - lp);
        d[i] = lp * env * (0.6 + 2.4 * Math.sqrt(1 / (1 + fc / 600)));
      }
      yield;
    }
    for (let e = 0; e < 9; e++) {
      const t0 = rng.range(0.008, 0.14);
      const amp = rng.range(0.05, 0.15) * (1 - t0 * 4); // soft reflections, not clicks
      const s0 = Math.floor(t0 * sr);
      for (let i = 0; i < Math.floor(0.003 * sr); i++) d[s0 + i] += amp * rng.bi() * Math.exp(-i / (0.0008 * sr));
    }
    const fadeN = Math.floor(0.2 * sr);
    for (let i = 0; i < fadeN; i++) d[n - 1 - i] *= i / fadeN;
    yield;
  }
  return buf;
}

/** Everything the graph is built from that takes real time to make. */
interface Sources {
  white: AudioBuffer;
  pink: AudioBuffer;
  brown: AudioBuffer;
  dropsFine: AudioBuffer;
  dropsPlink: AudioBuffer;
  engine: AudioBuffer;
  thumps: AudioBuffer[];
  hullExcite: AudioBuffer;
  /** Reverb with its impulse loaded (setting the buffer transforms the whole impulse at once). */
  reverb: ConvolverNode;
}

function* makeSources(ctx: BaseAudioContext, rng: Rng): Slices<Sources> {
  const white = yield* makeNoise(ctx, 7.3, 'white', rng);
  const pink = yield* makeNoise(ctx, 9.1, 'pink', rng);
  const brown = yield* makeNoise(ctx, 11.7, 'brown', rng);
  // Comfort: long, mutually prime loop lengths so no drop pattern audibly repeats.
  const dropsFine = yield* makeDrops(ctx, 17.3, 260, false, rng);
  const dropsPlink = yield* makeDrops(ctx, 19.7, 30, true, rng);
  const engine = yield* makeEngine(ctx, rng);
  const thumps = [yield* makeThump(ctx, rng), yield* makeThump(ctx, rng), yield* makeThump(ctx, rng)];
  const hullExcite = makeHullExcite(ctx, rng);
  yield;
  const impulse = yield* makeImpulse(ctx, rng);
  const reverb = ctx.createConvolver();
  reverb.normalize = true;
  reverb.buffer = impulse;
  return { white, pink, brown, dropsFine, dropsPlink, engine, thumps, hullExcite, reverb };
}

/** Close lightning: tearing leader crackle, the main crack, then sparse crackle. Mono, peak 1. */
function makeCrack(ctx: BaseAudioContext, rng: Rng, closeness: number): AudioBuffer {
  const sr = ctx.sampleRate;
  const n = Math.floor(1.6 * sr);
  const buf = ctx.createBuffer(1, n, sr);
  const d = buf.getChannelData(0);
  const tearDur = rng.range(0.06, 0.22);
  const tMain = tearDur;
  // Tearing: impulse density and amplitude rise toward the main crack.
  const tears = Math.floor(rng.range(30, 90));
  for (let k = 0; k < tears; k++) {
    const u = Math.pow(rng.next(), 0.6);
    const t0 = u * tearDur;
    const amp = (0.15 + 0.5 * u) * rng.range(0.3, 1) * (0.4 + 0.6 * closeness);
    addClick(d, sr, t0, amp, rng.range(0.0003, 0.0018), rng);
  }
  // Main crack: a few overlapping steep bursts.
  for (let k = 0; k < 4; k++) {
    const t0 = tMain + k * rng.range(0.004, 0.03);
    const amp = k === 0 ? 1 : rng.range(0.4, 0.8);
    const decay = rng.range(0.02, 0.06);
    const s0 = Math.floor(t0 * sr);
    const len = Math.min(n - s0, Math.floor(decay * 8 * sr));
    for (let i = 0; i < len; i++) d[s0 + i] += amp * rng.bi() * Math.exp(-i / (decay * sr));
  }
  // Crackle tail.
  const tail = Math.floor(rng.range(20, 50));
  for (let k = 0; k < tail; k++) {
    const t0 = tMain + 0.05 + Math.pow(rng.next(), 1.8) * 1.2;
    const amp = rng.range(0.05, 0.35) * Math.exp(-(t0 - tMain) / 0.4);
    addClick(d, sr, t0, amp, rng.range(0.0005, 0.004), rng);
  }
  const fadeN = Math.floor(0.05 * sr);
  for (let i = 0; i < fadeN; i++) d[n - 1 - i] *= i / fadeN;
  normalisePeak(d, 1);
  return buf;
}

function addClick(d: Float32Array, sr: number, t0: number, amp: number, decay: number, rng: Rng): void {
  const s0 = Math.floor(t0 * sr);
  const len = Math.min(d.length - s0, Math.floor(decay * 7 * sr));
  for (let i = 0; i < len; i++) d[s0 + i] += amp * rng.bi() * Math.exp(-i / (decay * sr));
}

/** Rumble envelope: several delayed rolling bursts with random flutter; peak 1, ends at 0. */
function makeRumbleCurve(dur: number, bursts: number, firstStrong: boolean, slow: boolean, rng: Rng): Float32Array {
  const rate = 120;
  const len = Math.max(4, Math.ceil(dur * rate));
  const c = new Float32Array(len);
  for (let k = 0; k < bursts; k++) {
    const tk = k === 0 ? 0 : Math.pow(rng.next(), 1.25) * dur * 0.72;
    let A = (0.35 + 0.65 * rng.next()) * (1 - 0.55 * (tk / dur));
    if (k === 0 && firstStrong) A = 1.25;
    const ra = slow ? rng.range(0.25, 0.7) : rng.range(0.03, 0.35);
    const rd = slow ? rng.range(0.9, 2.4) : rng.range(0.35, 1.6);
    for (let i = 0; i < len; i++) {
      const tau = i / rate - tk;
      if (tau > 0) c[i] += A * (1 - Math.exp(-tau / ra)) * Math.exp(-tau / rd);
    }
  }
  // Flutter: lowpassed random amplitude modulation, the "rolling" of thunder.
  let f = 0, f2 = 0;
  const fk = slow ? 0.05 : 0.18;
  for (let i = 0; i < len; i++) {
    f += (rng.normal() - f) * fk;
    f2 += (f - f2) * fk;
    c[i] *= clamp(1 + (slow ? 0.5 : 1.1) * f2, 0.15, 2);
  }
  let m = 0;
  for (let i = 0; i < len; i++) m = Math.max(m, c[i]);
  const tailN = Math.floor(len * 0.12);
  for (let i = 0; i < len; i++) {
    c[i] /= m + 1e-9;
    if (i > len - tailN) c[i] *= (len - i) / tailN;
  }
  c[0] = 0;
  c[len - 1] = 0;
  return c;
}

// ---------------------------------------------------------------------------------------------
// Graph
// ---------------------------------------------------------------------------------------------

/** Level calibration (linear gains, tuned with an offline OfflineAudioContext harness). */
// Comfort pass: lower master, quieter/softer transients and high-frequency layers, so the storm
// is a steady low roar with events no more than ~12-15 dB above the bed.
const K = {
  master: 0.6,
  windBody: 0.1,
  windHiss: 0.035,
  howl: [0.06, 0.04],
  buffet: 0.03,
  rainHiss: 0.06,
  drops: 0.045,
  plink: 0.018,
  roar: 0.07,
  surf: 0.03,
  hullWash: 0.035,
  fizz: 0.008,
  engine: 0.08,
  clatter: 0.008,
  engRumble: 0.02,
  churn: 0.03,
  deckWash: 0.3,
  deckFizz: 0.05,
  thump: 0.28,
  hullExcite: 0.12,
  slamWater: 0.1,
  slamSpray: 0.14,
  crash: 0.28,
  thunderRumble: 0.2,
  thunderSub: 0.2,
  thunderCrack: 0.25,
  reverbReturn: 0.3,
  monsterRoar: 0.34,
  monsterSub: 0.3,
  monsterCrash: 0.24,
  // Encounter cues (quiet: telegraphs, not events).
  whaleBlow: 0.11,
  whaleTone: 0.05,
  radioSquelch: 0.02,
  seaRumble: 0.16,
};

/** Rigging whistle bands at 24 m/s (Strouhal: f ≈ 0.2·U/d for d ≈ 5–15 mm wires; 310 Hz = deckhouse moan). */
// Comfort: only the low moan and one soft mid band; the narrow 905/1370 Hz whistles are removed.
const HOWL_F = [310, 640];
const HOWL_Q = [2.5, 5];
const HOWL_PAN = [0.0, -0.3];

/** Hull/wheelhouse plate modes (Hz) and ring time constants (s). */
// Comfort: near-unison partners (59.3, 173.6, 441 Hz) removed so modes don't beat at 1-4 Hz.
const HULL_MODES = [58, 87, 123, 171, 236, 318, 437, 590, 812, 1105, 1490];
const HULL_TAU = [0.35, 0.3, 0.32, 0.4, 0.38, 0.33, 0.3, 0.25, 0.2, 0.16, 0.12];
/** Max hull-mode Q: broad, damped thuds rather than long metallic rings. */
const HULL_Q_MAX = 28;

interface PanSlot {
  panner: StereoPannerNode | null;
  bearing: number;
  width: number;
  end: number;
}

interface Graph {
  ctx: BaseAudioContext;
  mix: GainNode;
  comp: DynamicsCompressorNode;
  limiter: DynamicsCompressorNode;
  mute: GainNode;
  revSend: GainNode;
  buses: { wind: GainNode; rain: GainNode; sea: GainNode; engine: GainNode; fx: GainNode; thunder: GainNode };
  white: AudioBuffer;
  pink: AudioBuffer;
  brown: AudioBuffer;
  dropsFine: AudioBuffer;
  dropsPlink: AudioBuffer;
  thumps: AudioBuffer[];
  hullExcite: AudioBuffer;
  // wind
  windBodyLP: BiquadFilterNode;
  windBodyGain: GainNode;
  windHissBP: BiquadFilterNode;
  windHissGain: GainNode;
  howlBP: BiquadFilterNode[];
  howlGain: GainNode[];
  buffetGain: GainNode;
  // rain
  rainHissGain: GainNode;
  dropsGain: GainNode;
  plinkGain: GainNode;
  // sea
  roarLP: BiquadFilterNode;
  roarGain: GainNode;
  surfGain: GainNode;
  hullWashGain: GainNode;
  fizzGain: GainNode;
  deckWashLP: BiquadFilterNode;
  deckWashGain: GainNode;
  deckFizzGain: GainNode;
  // engine
  engSrc: AudioBufferSourceNode;
  engLP: BiquadFilterNode;
  engGain: GainNode;
  clatterGain: GainNode;
  engRumbleGain: GainNode;
  churnGain: GainNode;
  // hull bank
  hullIn: GainNode;
  // monster wave (panned roar + breaking crash, unpanned sub rumble)
  monPan: StereoPannerNode;
  monRoarLP: BiquadFilterNode;
  monRoarGain: GainNode;
  monSubGain: GainNode;
  monCrashBP: BiquadFilterNode;
  monCrashGain: GainNode;
}

export class StormAudio {
  private ctx: AudioContext | null = null;
  private g: Graph | null = null;
  private starting: Promise<void> | null = null;
  /** Buffers for `ctx`, finished or still being made (prepare); both null once the graph has them. */
  private sources: Sources | null = null;
  private making: Slices<Sources> | null = null;
  private muted = false;
  private readonly rng = new Rng(0x5eed1234 ^ Math.floor(Math.random() * 0x7fffffff));

  // Random walks
  // Comfort: slower, smaller gusts (steady roar, ±2-3 dB on a 3-10 s timescale).
  private readonly gustFast = new OU(3, 0.1);
  private readonly gustSlow = new OU(9, 0.07);
  private readonly howlWalk = [new OU(2.2, 0.6), new OU(3.1, 0.6)];
  private readonly howlDetune = [new OU(1.5, 1), new OU(1.2, 1)];
  // Comfort: slow, shallow buffet (no 4-8 Hz sub flutter like wind on a microphone).
  private readonly buffetWalk = new OU(0.6, 0.3);
  private readonly swell = new OU(4, 0.25);
  private readonly surfWalk = new OU(1.6, 0.45);
  private readonly slosh = new OU(1.1, 0.5);
  private readonly gurgle = new OU(0.25, 0.5);
  private readonly rpmWobble = new OU(0.6, 1);
  private readonly churnWalk = new OU(0.6, 0.6); // comfort: slower churn changes

  // State
  private paramAcc = PARAM_RATE;
  private rpm = 750;
  private wash = 0;
  private lastSlamTime = -10;
  private lastSlamStrength = 0;
  private lastGreenOnset = -10;
  private nextCrash = 3;
  private lookAz = 0;
  private distAtt = 1;
  private readonly slots: PanSlot[] = [];
  private tNow = 0;
  private readonly monster = { roar: 0, crash: 0, bearing: 0 };
  private readonly monsterWalk = new OU(1.4, 0.35);
  /** Bound once (no per-frame closure): smooth a parameter toward v with time constant k. */
  private readonly setParam = (p: AudioParam, v: number, k = 0.05): void => {
    p.setTargetAtTime(v, this.tNow, k);
  };

  constructor() {
    for (let i = 0; i < 24; i++) this.slots.push({ panner: null, bearing: 0, width: 1, end: 0 });
  }

  /** The live AudioContext (null until prepare() or start(); suspended until start()). */
  get context(): AudioContext | null {
    return this.ctx;
  }

  private createContext(): AudioContext | null {
    if (!this.ctx) {
      const w = window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
      const AC = w.AudioContext ?? w.webkitAudioContext;
      if (AC) this.ctx = new AC({ latencyHint: 'interactive' });
    }
    return this.ctx;
  }

  /**
   * Optional, before start(): builds the next slice of the sound buffers, so that taking the helm does
   * not freeze while they are made. Works until `deadlineMs` (on the performance.now() clock) and
   * always does at least one small piece. Makes no sound and needs no user gesture (the context is only
   * created here, for its sample rate; start() resumes it). Returns true when there is nothing left.
   */
  prepare(deadlineMs: number): boolean {
    if (this.g || this.sources) return true;
    try {
      const ctx = this.createContext();
      if (!ctx) return true;
      // Browsers that allow autoplay start a new context by themselves: keep it asleep until start().
      if (ctx.state === 'running') void ctx.suspend();
      return this.makeUntil(ctx, deadlineMs) !== null;
    } catch {
      this.making = null;
      return true; // e.g. no audio device: leave it all to start()
    }
  }

  /** Runs the buffer synthesis until the deadline; the finished set, or null if it is not done yet. */
  private makeUntil(ctx: BaseAudioContext, deadlineMs: number): Sources | null {
    if (!this.sources) {
      this.making ??= makeSources(ctx, this.rng);
      do {
        const step = this.making.next();
        if (step.done) {
          this.sources = step.value;
          this.making = null;
          break;
        }
      } while (performance.now() < deadlineMs);
    }
    return this.sources;
  }

  /** Creates/resumes the AudioContext. Call from a user gesture; safe to call repeatedly. */
  start(): Promise<void> {
    const ctx = this.createContext();
    if (!ctx) return Promise.resolve();
    if (!this.g) {
      this.attachContext(ctx);
      // A hidden tab stops update(), which drives every decay: pause the sound with it.
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) void ctx.suspend();
        else void ctx.resume();
      });
    } else if (ctx.state === 'running') return Promise.resolve();
    if (!this.starting) {
      this.starting = ctx.resume().finally(() => {
        this.starting = null;
      });
    }
    return this.starting;
  }

  /**
   * Monster wave cues (call every frame; zeros when there is none): roar 0..1 swells as the group
   * approaches, crash 0..1 is its breaking crest close by, bearing = world azimuth atan2(dx, dz) of
   * the crest from the camera. (EncounterDirector.monsterAudio provides all three.)
   */
  setMonster(roar: number, crash: number, bearing: number): void {
    this.monster.roar = clamp(roar || 0, 0, 1.2);
    this.monster.crash = clamp(crash || 0, 0, 1.2);
    this.monster.bearing = Number.isFinite(bearing) ? bearing : 0;
  }

  setMuted(m: boolean): void {
    this.muted = m;
    const g = this.g;
    if (g) g.mute.gain.setTargetAtTime(m ? 0 : 1, g.ctx.currentTime, 0.25); // gentle unmute
  }

  /**
   * Build the whole graph on `ctx` (e.g. an OfflineAudioContext for tests) feeding `destination`.
   * start() does this automatically for a live AudioContext. Call at most once per instance.
   */
  attachContext(ctx: BaseAudioContext, destination: AudioNode = ctx.destination): void {
    if (this.g) throw new Error('StormAudio: graph already built');
    const rng = this.rng;
    const t0 = ctx.currentTime;
    const gain = (v: number, to?: AudioNode): GainNode => {
      const n = ctx.createGain();
      n.gain.value = v;
      if (to) n.connect(to);
      return n;
    };
    const biquad = (type: BiquadFilterType, f: number, q: number, to?: AudioNode, dB = 0): BiquadFilterNode => {
      const n = ctx.createBiquadFilter();
      n.type = type;
      n.frequency.value = f;
      n.Q.value = q;
      n.gain.value = dB;
      // Coefficients once per 128-frame block: a-rate filter automation is ~4x more expensive.
      n.frequency.automationRate = 'k-rate';
      n.Q.automationRate = 'k-rate';
      if (to) n.connect(to);
      return n;
    };
    const loop = (buf: AudioBuffer, to: AudioNode, rate = 1): AudioBufferSourceNode => {
      const s = ctx.createBufferSource();
      s.buffer = buf;
      s.loop = true;
      s.playbackRate.value = rate;
      s.connect(to);
      s.start(t0, rng.next() * buf.duration * 0.98);
      return s;
    };

    // --- Buffers (whatever prepare() has not made yet is made now)
    if (ctx !== this.ctx) this.sources = this.making = null; // prepared for the live context's sample rate
    const src = this.makeUntil(ctx, Infinity)!;
    this.sources = null;
    const { white, pink, brown, dropsFine, dropsPlink, thumps, hullExcite } = src;

    // --- Master: mix -> EQ (HP 30 Hz, -3.5 dB shelf at 5 kHz, LP 12 kHz) -> glue compressor ->
    // limiter -> soft clip (-1 dBFS ceiling) -> mute -> out
    // Comfort: fade the storm in over ~2-3 s instead of arriving at full level at once.
    const mute = gain(0, destination);
    if (!this.muted) mute.gain.setTargetAtTime(1, t0, 0.8);
    const clip = ctx.createWaveShaper();
    clip.curve = softClipCurve();
    clip.oversample = '4x';
    clip.connect(mute);
    const limiter = ctx.createDynamicsCompressor();
    // Comfort: gentler, earlier dynamics control so slams/thunder peaks don't jump out of the bed.
    limiter.threshold.value = -10;
    limiter.knee.value = 6;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.3;
    limiter.connect(clip);
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -20;
    comp.knee.value = 8;
    comp.ratio.value = 3;
    comp.attack.value = 0.02;
    comp.release.value = 0.5;
    comp.connect(limiter);
    // Comfort EQ: no sub pressure on headphones, tamed presence/air region.
    const masterLP = biquad('lowpass', 12000, 0.7, comp);
    const masterShelf = biquad('highshelf', 5000, 0.7, masterLP, -3.5);
    const masterHP = biquad('highpass', 30, 0.7, masterShelf);
    const mix = gain(K.master, masterHP);

    // Reverb
    const conv = src.reverb;
    const revSend = gain(1, conv);
    conv.connect(gain(K.reverbReturn, mix));
    // Pre-reverb lowpass on the send keeps the tail from hissing.
    const buses = {
      wind: gain(1, mix),
      rain: gain(1, mix),
      sea: gain(1, mix),
      engine: gain(1, mix),
      fx: gain(1, mix),
      thunder: gain(1, mix),
    };

    // --- Wind
    const windBodyGain = gain(0, buses.wind);
    const windBodyLP = biquad('lowpass', 500, 0.6, windBodyGain);
    loop(pink, windBodyLP);
    const windHissGain = gain(0, buses.wind);
    // Comfort: pink (not white) noise, centred low, so the wind is a rush rather than a hiss.
    const windHissBP = biquad('bandpass', 1100, 0.55, windHissGain);
    loop(pink, windHissBP);
    const howlBP: BiquadFilterNode[] = [];
    const howlGain: GainNode[] = [];
    const howlIn = gain(1);
    loop(pink, howlIn);
    for (let i = 0; i < HOWL_F.length; i++) {
      const pan = ctx.createStereoPanner();
      pan.pan.value = HOWL_PAN[i];
      pan.connect(buses.wind);
      const hg = gain(0, pan);
      // Comfort: one broad band-pass stage (a soft moan, not a narrow whistle).
      const bp1 = biquad('bandpass', HOWL_F[i], HOWL_Q[i], hg);
      howlIn.connect(bp1);
      howlBP.push(bp1);
      howlGain.push(hg);
    }
    const buffetGain = gain(0, buses.wind);
    loop(brown, biquad('lowpass', 140, 0.7, biquad('highpass', 35, 0.7, buffetGain))); // 35 Hz HP: no sub pumping

    // --- Rain
    const rainHissGain = gain(0, buses.rain);
    // Comfort: smooth hiss is the main rain layer; no 3.5 kHz presence peak, top end rolled off at 6 kHz.
    loop(white, biquad('highpass', 900, 0.6, biquad('lowpass', 6000, 0.5, rainHissGain)));
    const dropsGain = gain(0, buses.rain);
    loop(dropsFine, biquad('lowpass', 5000, 0.6, dropsGain), 0.985);
    const plinkGain = gain(0, buses.rain);
    loop(dropsPlink, biquad('lowpass', 4500, 0.6, plinkGain), 1.013);

    // --- Sea
    const roarGain = gain(0, buses.sea);
    const roarLP = biquad('lowpass', 450, 0.5, biquad('highpass', 22, 0.7, roarGain));
    loop(brown, roarLP);
    const surfGain = gain(0, buses.sea);
    loop(pink, biquad('bandpass', 900, 0.5, surfGain));
    const hullWashGain = gain(0, buses.sea);
    loop(pink, biquad('bandpass', 380, 0.8, hullWashGain));
    const fizzGain = gain(0, buses.sea);
    loop(white, biquad('highpass', 2500, 0.6, fizzGain));
    const deckWashGain = gain(0, buses.fx);
    const deckWashLP = biquad('lowpass', 800, 0.6, biquad('highpass', 35, 0.7, deckWashGain));
    loop(brown, deckWashLP);
    loop(pink, deckWashLP);
    const deckFizzGain = gain(0, buses.fx);
    loop(white, biquad('bandpass', 2200, 0.6, deckFizzGain));

    // --- Engine (inside the hull: muffled)
    const engGain = gain(0, buses.engine);
    const engBox = biquad('peaking', 115, 1.1, engGain, 5);
    const engLP = biquad('lowpass', 320, 0.9, engBox);
    const engHP = biquad('highpass', 20, 0.7, engLP);
    const engSrc = loop(src.engine, engHP, 750 / ENGINE_REF_RPM);
    const clatterGain = gain(0, buses.engine);
    engSrc.connect(biquad('bandpass', 1700, 1.0, clatterGain));
    const engRumbleGain = gain(0, buses.engine);
    loop(brown, biquad('lowpass', 75, 0.7, engRumbleGain));
    const churnGain = gain(0, buses.engine);
    loop(pink, biquad('bandpass', 260, 0.9, churnGain));

    // --- Hull mode bank (persistent; slams and green water excite it)
    // Comfort: hull is felt (lows) more than heard; 1.2 kHz LP removes the metallic ring.
    const hullOut = gain(1, biquad('lowpass', 1200, 0.6, buses.fx));
    hullOut.connect(gain(0.075, revSend));
    const hullIn = gain(1);
    for (let i = 0; i < HULL_MODES.length; i++) {
      const f = HULL_MODES[i];
      const q = Math.min(HULL_Q_MAX, Math.PI * f * HULL_TAU[i]);
      // Bandpass peak gain is 1, so passed energy ∝ bandwidth: compensate by sqrt(Q).
      const mg = gain(0.11 * Math.sqrt(q) * (f < 100 ? 1.3 : f > 900 ? 0.6 : 1), hullOut);
      hullIn.connect(biquad('bandpass', f, q, mg));
    }

    // --- Monster wave: a deep roar that swells as the wall comes on (panned toward it), the rush of
    // its spilling crest, and a sub-bass rumble felt more than heard.
    const monPan = ctx.createStereoPanner();
    monPan.connect(buses.sea);
    monPan.connect(gain(0.125, revSend));
    const monRoarGain = gain(0, monPan);
    const monRoarLP = biquad('lowpass', 120, 0.7, biquad('highpass', 22, 0.7, monRoarGain));
    loop(brown, monRoarLP, 0.8);
    const monCrashGain = gain(0, monPan);
    const monCrashBP = biquad('bandpass', 420, 0.55, monCrashGain);
    loop(pink, monCrashBP, 0.9);
    const monSubGain = gain(0, buses.sea);
    loop(brown, biquad('lowpass', 65, 0.8, biquad('highpass', 35, 0.7, monSubGain)), 0.6); // 35 Hz HP: no sub pumping

    this.g = {
      ctx, mix, comp, limiter, mute, revSend, buses,
      white, pink, brown, dropsFine, dropsPlink, thumps, hullExcite,
      windBodyLP, windBodyGain, windHissBP, windHissGain, howlBP, howlGain, buffetGain,
      rainHissGain, dropsGain, plinkGain,
      roarLP, roarGain, surfGain, hullWashGain, fizzGain, deckWashLP, deckWashGain, deckFizzGain,
      engSrc, engLP, engGain, clatterGain, engRumbleGain, churnGain,
      hullIn,
      monPan, monRoarLP, monRoarGain, monSubGain, monCrashBP, monCrashGain,
    };
  }

  update(dt: number, s: StormAudioParams): void {
    const g = this.g;
    if (!g) return;
    if (!(dt > 0)) dt = 0;
    dt = Math.min(dt, 0.1);
    const rng = this.rng;
    const now = g.ctx.currentTime;

    // Random walks always advance (cheap); parameters are refreshed at ~30 Hz.
    const gf = this.gustFast.step(dt, rng);
    const gs = this.gustSlow.step(dt, rng);
    for (let i = 0; i < HOWL_F.length; i++) {
      this.howlWalk[i].step(dt, rng);
      this.howlDetune[i].step(dt, rng);
    }
    this.buffetWalk.step(dt, rng);
    this.swell.step(dt, rng);
    this.surfWalk.step(dt, rng);
    this.slosh.step(dt, rng);
    this.gurgle.step(dt, rng);
    this.rpmWobble.step(dt, rng);
    this.churnWalk.step(dt, rng);
    this.monsterWalk.step(dt, rng);

    const U = Math.max(0, s.wind || 0);
    // Gusts are mildly skewed (rises a little sharper than lulls). Comfort: narrow range, small skew.
    const gust = clamp(1 + gf + gs + 0.3 * Math.max(0, gf) * Math.max(0, gf), 0.85, 1.2);
    const Ueff = U * gust;
    const u = Ueff / 24;

    // Engine governor
    const thr = clamp(Math.abs(s.throttle || 0), 0, 1);
    const po = clamp(s.propOut || 0, 0, 1);
    // Comfort: small, slow rev rise when the prop lifts (no racing engine on every crest).
    const rpmT = 750 + 1050 * thr + po * (100 + 200 * thr);
    const tauR = rpmT > this.rpm ? (po > 0.2 ? 0.5 : 0.4) : 0.75;
    this.rpm += (rpmT - this.rpm) * (1 - Math.exp(-dt / tauR));

    // Green water decays
    this.wash *= Math.exp(-dt / 1.6);

    // Ambient nearby wave crashes (Poisson)
    this.nextCrash -= dt;
    if (this.nextCrash <= 0) {
      if (U > 8) this.spawnCrash(U);
      const mean = 5.5 * Math.pow(24 / Math.max(U, 6), 1.5);
      this.nextCrash = clamp(-Math.log(1 - rng.next() * 0.999) * mean, 0.8, 40);
    }

    // Listener orientation and moving panners
    this.lookAz = (s.cameraYaw || 0) + Math.PI;
    for (let i = 0; i < this.slots.length; i++) {
      const sl = this.slots[i];
      if (!sl.panner) continue;
      if (now > sl.end) {
        sl.panner = null;
        continue;
      }
      sl.panner.pan.setTargetAtTime(this.panFor(sl.bearing) * sl.width, now, 0.25); // comfort: slow re-pan
    }

    this.paramAcc += dt;
    if (this.paramAcc < PARAM_RATE) return;
    this.paramAcc = 0;
    this.tNow = now;
    const set = this.setParam;

    const h = Math.max(0, s.cameraHeight || 0);
    const hk = smoothstep(2, 30, h);
    const heightWind = 0.9 + 0.3 * hk;
    const heightSea = 1.25 - 0.45 * hk;
    const dist = s.cameraDistance ?? 20;
    this.distAtt = Math.pow(clamp(16 / Math.max(dist, 4), 0.12, 1.6), 0.9);
    // High-frequency boat-borne layers never get louder than nominal when zoomed in.
    const distHF = Math.min(1, this.distAtt);

    // --- Wind
    // Comfort: the camera-facing ('into the wind') filter/gain sweep was removed, so moving the
    // camera never changes the wind's tone; exponents lowered so gusts swell gently.
    const wA = Math.min(4, u);
    set(g.windBodyGain.gain, K.windBody * wA * heightWind, 0.3);
    set(g.windBodyLP.frequency, 250 + 250 * Math.min(u, 1.4), 0.5);
    set(g.windHissGain.gain, K.windHiss * Math.min(3, Math.pow(u, 1.1)) * heightWind, 0.3);
    set(g.windHissBP.frequency, Math.min(1400, 600 + 500 * u), 0.8);
    const uMean = U / 24;
    for (let i = 0; i < HOWL_F.length; i++) {
      // Comfort: narrow pitch range and slow glide (no audible whistle sweeps).
      const f = HOWL_F[i] * clamp(u, 0.85, 1.15) * (1 + 0.006 * this.howlDetune[i].x);
      set(g.howlBP[i].frequency, f, 0.6);
      const open = smoothstep(-0.3, 1.0, this.howlWalk[i].x + 2.5 * (gust - 1));
      set(g.howlGain[i].gain, K.howl[i] * open * Math.min(3, uMean * uMean) * heightWind, 0.8);
    }
    const bf = Math.max(0, 0.4 + this.buffetWalk.x);
    set(g.buffetGain.gain, K.buffet * Math.min(4, Math.pow(u, 1.5)) * bf, 0.25);

    // --- Rain (wind-driven: sweeps with the gusts)
    const r = clamp(s.rain || 0, 0, 1.5);
    const rainGust = 0.7 + 0.3 * gust;
    set(g.rainHissGain.gain, K.rainHiss * Math.pow(r, 0.9) * rainGust);
    set(g.dropsGain.gain, K.drops * Math.pow(r, 0.7) * rainGust);
    set(g.plinkGain.gain, K.plink * smoothstep(0.05, 1, r) * rainGust * distHF);

    // --- Sea
    const seaA = Math.pow(clamp(U / 24, 0, 1.6), 1.5);
    const sw = this.swell.x;
    set(g.roarGain.gain, K.roar * seaA * Math.max(0.3, 1 + sw) * heightSea, 0.3);
    set(g.roarLP.frequency, 380 + 200 * clamp(1 + sw, 0.3, 2), 0.3);
    set(g.surfGain.gain, K.surf * seaA * Math.max(0.15, 1 + this.surfWalk.x) * heightSea, 0.2);
    const spd = Math.max(0, s.boatSpeed || 0);
    const sl = Math.max(0.1, 1 + this.slosh.x);
    set(g.hullWashGain.gain, K.hullWash * (0.35 * seaA + Math.pow(spd / 4, 1.3)) * sl * heightSea * Math.min(1.4, this.distAtt), 0.15);
    set(g.fizzGain.gain, K.fizz * Math.pow(spd / 5, 1.5) * sl * distHF, 0.15);

    // --- Green water across the deck
    const wv = Math.pow(this.wash, 0.8) * Math.max(0.2, 1 + 0.6 * this.gurgle.x);
    set(g.deckWashGain.gain, K.deckWash * wv * Math.min(1.4, this.distAtt), 0.06);
    set(g.deckFizzGain.gain, K.deckFizz * wv * distHF, 0.06);
    set(g.deckWashLP.frequency, 450 + 700 * clamp(this.wash, 0, 1.2), 0.1);

    // --- Engine
    const rpm = this.rpm * (1 + 0.006 * this.rpmWobble.x);
    set(g.engSrc.playbackRate, rpm / ENGINE_REF_RPM, 0.05);
    const load = 0.45 + 0.55 * thr - 0.3 * po * thr;
    set(g.engGain.gain, K.engine * load * this.distAtt, 0.08);
    set(g.engLP.frequency, 240 + 260 * thr + 160 * po, 0.1);
    set(g.clatterGain.gain, K.clatter * (0.4 + 0.6 * thr) * distHF, 0.1);
    set(g.engRumbleGain.gain, K.engRumble * load * (rpm / ENGINE_REF_RPM) * this.distAtt, 0.1);
    const churn = (0.12 * thr + po * (0.3 + 0.7 * thr)) * Math.max(0.1, 1 + this.churnWalk.x);
    set(g.churnGain.gain, K.churn * churn * this.distAtt, 0.15);

    // --- Monster wave
    const mo = this.monster;
    const mw = Math.max(0.4, 1 + this.monsterWalk.x);
    set(g.monRoarGain.gain, K.monsterRoar * Math.pow(mo.roar, 1.4) * mw, 0.4);
    set(g.monRoarLP.frequency, 70 + 230 * mo.roar + 300 * mo.crash, 0.4);
    set(g.monSubGain.gain, K.monsterSub * Math.pow(mo.roar, 2) * mw, 0.6);
    set(g.monCrashGain.gain, K.monsterCrash * Math.pow(mo.crash, 1.2) * (0.7 + 0.3 * mw), 0.15);
    set(g.monCrashBP.frequency, 300 + 500 * mo.crash, 0.2);
    set(g.monPan.pan, this.panFor(mo.bearing) * 0.6, 0.4); // comfort: narrower, slower pan
  }

  /** Hull slam: deep thump + hull ring + water crash, scaled by strength (0..1, up to ~1.5). */
  slam(strength: number, bearing?: number): void {
    const g = this.g;
    if (!g) return;
    const ctx = g.ctx;
    const rng = this.rng;
    const now = ctx.currentTime;
    const st = clamp(strength || 0, 0, 1.5);
    // Comfort: weak slaps are left to the bed; at most one slam per 0.5 s, and repeats of a
    // similar strength (e.g. scraping a landmark every frame) at most once per 1.2 s.
    if (st < 0.35) return;
    const since = now - this.lastSlamTime;
    if (since < 0.5) return;
    if (since < 1.2 && st < this.lastSlamStrength * 1.25) return;
    this.lastSlamTime = now;
    this.lastSlamStrength = st;
    const t = now + 0.005;
    const amp = Math.pow(st, 0.9);

    // Thump (centre: it's the boat we stand on)
    const th = ctx.createBufferSource();
    th.buffer = g.thumps[Math.floor(rng.next() * g.thumps.length)];
    th.playbackRate.value = rng.range(0.92, 1.08) * (1.05 - 0.12 * Math.min(st, 1));
    const thg = ctx.createGain();
    // Comfort: 20 ms attack ramp rounds off the impact click.
    thg.gain.setValueAtTime(0, t);
    thg.gain.linearRampToValueAtTime(K.thump * amp, t + 0.02);
    th.connect(thg).connect(g.buses.fx);
    th.start(t);
    this.autoDisconnect(th, thg);

    // Hull ring: only for strong slams (ordinary ones are just the thump and water).
    if (st > 0.7) this.exciteHull(t, K.hullExcite * amp * smoothstep(0.7, 1.1, st), rng.range(0.8, 1.25));

    // Water crash at the bow / impact side
    const b = bearing ?? this.lookAz + Math.PI + rng.range(-0.6, 0.6);
    const pan = this.makePanner(b, 0.6, t + 3);
    const src = ctx.createBufferSource();
    src.buffer = rng.next() < 0.5 ? g.white : g.pink;
    src.loop = true; // random start offset: loop so the envelope, not the buffer, ends it
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 0.6;
    // Comfort: water body in the 0.7-1.2 kHz region (not 2-4 kHz) with a 50 ms swell-in.
    bp.frequency.setValueAtTime(700 + 500 * Math.min(st, 1), t);
    bp.frequency.setTargetAtTime(500, t + 0.06, 0.25);
    const eg = ctx.createGain();
    const wAmp = K.slamWater * amp;
    eg.gain.setValueAtTime(0, t);
    eg.gain.linearRampToValueAtTime(wAmp, t + 0.05);
    eg.gain.setTargetAtTime(0, t + 0.08, 0.15 + 0.3 * st);
    src.connect(bp).connect(eg).connect(pan);
    const ws = this.sendGain(0.15);
    eg.connect(ws);
    const dur = 0.5 + 2.5 * st;
    src.start(t, rng.next() * 5);
    src.stop(t + dur);
    this.autoDisconnect(src, bp, eg, ws);

    // Spray falling back on the deck and wheelhouse
    const sp = ctx.createBufferSource();
    sp.buffer = g.dropsFine;
    sp.loop = true; // random start offset: loop so the envelope, not the buffer, ends it
    const sg = ctx.createGain();
    sg.gain.setValueAtTime(0, t);
    sg.gain.setTargetAtTime(K.slamSpray * amp, t + 0.25, 0.15);
    sg.gain.setTargetAtTime(0, t + 0.6, 0.5);
    sp.connect(sg).connect(pan);
    sp.start(t, rng.next() * 4);
    sp.stop(t + 3);
    pan.connect(g.buses.fx);
    this.autoDisconnect(sp, sg, pan);
  }

  /**
   * Green water across the deck, amount 0..1 (to ~1.5). Works either as a one-shot per event or
   * called every frame with the current amount (the level holds at the max and decays ~1.6 s).
   */
  greenWater(amount: number): void {
    const g = this.g;
    if (!g) return;
    const a = clamp(amount || 0, 0, 1.5);
    const prev = this.wash;
    this.wash = Math.max(this.wash, a);
    const now = g.ctx.currentTime;
    if (a > 0.15 && a > prev + 0.1 && now - this.lastGreenOnset > 1.0) {
      this.lastGreenOnset = now;
      const ctx = g.ctx;
      const rng = this.rng;
      // Onset: water landing on the deck — a heavy low slap through the hull, then a crash.
      const th = ctx.createBufferSource();
      th.buffer = g.thumps[Math.floor(rng.next() * g.thumps.length)];
      th.playbackRate.value = rng.range(0.6, 0.75);
      const thg = ctx.createGain();
      // Comfort: softer, rounded onset thump (0.25x, 20 ms attack).
      thg.gain.setValueAtTime(0, now);
      thg.gain.linearRampToValueAtTime(K.thump * 0.25 * a, now + 0.02);
      th.connect(thg).connect(g.buses.fx);
      th.start(now);
      this.autoDisconnect(th, thg);
      if (a > 0.6) this.exciteHull(now, K.hullExcite * 0.25 * a, 0.55);
      const src = ctx.createBufferSource();
      src.buffer = g.pink;
      src.loop = true; // random start offset: loop so the envelope, not the buffer, ends it
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(2500, now);
      lp.frequency.setTargetAtTime(700, now + 0.05, 0.4);
      const eg = ctx.createGain();
      eg.gain.setValueAtTime(0, now);
      eg.gain.linearRampToValueAtTime(K.crash * 0.6 * a, now + 0.06);
      eg.gain.setTargetAtTime(0, now + 0.15, 0.6);
      src.connect(lp).connect(eg).connect(g.buses.fx);
      const ws = this.sendGain(0.1);
      eg.connect(ws);
      src.start(now, rng.next() * 6);
      src.stop(now + 4);
      this.autoDisconnect(src, lp, eg, ws);
    }
  }

  /**
   * A whale's blow: a breathy filtered-noise exhale (~1.5 s) with a low tonal hint, quiet, panned to
   * `bearing` (world azimuth atan2(dx, dz) from the camera, like slam()/thunder()) and softened and
   * darkened with distance. Arrives after distance / 343 s.
   */
  whaleBlow(bearing: number, distanceM: number): void {
    const g = this.g;
    if (!g) return;
    const ctx = g.ctx;
    const rng = this.rng;
    const d = Math.max(20, Number.isFinite(distanceM) ? distanceM : 200);
    const t = ctx.currentTime + 0.01 + Math.min(1.2, d / SPEED_OF_SOUND);
    const near = clamp(60 / d, 0, 1);
    const amp = Math.pow(clamp(50 / d, 0.1, 1.2), 0.8);
    const end = t + 2.6;
    const pan = this.makePanner(Number.isFinite(bearing) ? bearing : this.lookAz, 0.7, end);
    pan.connect(g.buses.fx);
    const send = this.sendGain(0.12 + 0.25 * (1 - near));
    pan.connect(send);

    // Exhale: noise through a soft band that slides down as the breath empties.
    const src = ctx.createBufferSource();
    src.buffer = g.pink;
    src.loop = true; // random start offset: loop so the envelope, not the buffer, ends it
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 0.7;
    bp.frequency.setValueAtTime(850, t);
    bp.frequency.setTargetAtTime(420, t + 0.15, 0.5);
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = 0.5;
    lp.frequency.value = 700 + 1500 * near; // air and spray take the top off a distant blow
    const eg = ctx.createGain();
    const a = K.whaleBlow * amp * rng.range(0.85, 1.05);
    eg.gain.setValueAtTime(0, t);
    eg.gain.linearRampToValueAtTime(a, t + 0.12); // comfort: no click, a whoosh
    eg.gain.setTargetAtTime(a * 0.55, t + 0.15, 0.25);
    eg.gain.setTargetAtTime(0, t + 0.6, 0.35);
    src.connect(bp).connect(lp).connect(eg).connect(pan);
    src.start(t, rng.next() * 6);
    src.stop(end);
    this.autoDisconnect(src, bp, lp, eg);

    // Low tonal hint: a soft hollow tone under the breath, sagging in pitch.
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    const f0 = rng.range(88, 104);
    osc.frequency.setValueAtTime(f0, t);
    osc.frequency.setTargetAtTime(f0 * 0.78, t + 0.1, 0.5);
    const og = ctx.createGain();
    const ta = K.whaleTone * amp;
    og.gain.setValueAtTime(0, t);
    og.gain.linearRampToValueAtTime(ta, t + 0.2);
    og.gain.setTargetAtTime(0, t + 0.45, 0.3);
    osc.connect(og).connect(pan);
    osc.start(t);
    osc.stop(end);
    this.autoDisconnect(osc, og);
    // Free the panner/send once both have ended.
    const keeper = ctx.createConstantSource();
    keeper.offset.value = 0;
    keeper.connect(pan);
    keeper.start(t);
    keeper.stop(end + 0.5);
    keeper.onended = () => {
      keeper.disconnect();
      pan.disconnect();
      send.disconnect();
    };
  }

  /**
   * VHF squelch: a very short, quiet band-passed noise click (~90 ms, mid band only, rounded edges)
   * as a radio line opens. Centre (it's the wheelhouse set).
   */
  radioSquelch(): void {
    const g = this.g;
    if (!g) return;
    const ctx = g.ctx;
    const rng = this.rng;
    const t = ctx.currentTime + 0.01;
    const src = ctx.createBufferSource();
    src.buffer = g.white;
    src.loop = true; // random start offset: loop so the envelope, not the buffer, ends it
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 1.1;
    bp.frequency.value = rng.range(1150, 1350);
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = 0.5;
    lp.frequency.value = 2400; // no harsh highs
    const eg = ctx.createGain();
    eg.gain.setValueAtTime(0, t);
    eg.gain.linearRampToValueAtTime(K.radioSquelch, t + 0.008);
    eg.gain.setValueAtTime(K.radioSquelch, t + 0.05);
    eg.gain.setTargetAtTime(0, t + 0.05, 0.018);
    src.connect(bp).connect(lp).connect(eg).connect(g.buses.fx);
    src.start(t, rng.next() * 6);
    src.stop(t + 0.2);
    this.autoDisconnect(src, bp, lp, eg);
  }

  /**
   * Distant low rumble of heavy seas from `bearing` (world azimuth atan2(dx, dz) from the camera):
   * a slow ~7 s swell of low noise, strength 0..1. For a rogue group forming up-sea.
   */
  seaRumble(bearing: number, strength = 1): void {
    const g = this.g;
    if (!g) return;
    const ctx = g.ctx;
    const rng = this.rng;
    const st = clamp(strength || 0, 0, 1.2);
    if (st <= 0) return;
    const t = ctx.currentTime + 0.02;
    const end = t + 9;
    const pan = this.makePanner(Number.isFinite(bearing) ? bearing : this.lookAz, 0.5, end);
    pan.connect(g.buses.sea);
    const src = ctx.createBufferSource();
    src.buffer = g.brown;
    src.loop = true; // random start offset: loop so the envelope, not the buffer, ends it
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = 0.6;
    lp.frequency.setValueAtTime(110, t);
    lp.frequency.linearRampToValueAtTime(190, t + 3);
    lp.frequency.setTargetAtTime(100, t + 3.5, 1.5);
    const eg = ctx.createGain();
    eg.gain.setValueAtTime(0, t);
    eg.gain.linearRampToValueAtTime(K.seaRumble * st, t + 2.8);
    eg.gain.setTargetAtTime(0, t + 3.2, 1.4);
    src.connect(lp).connect(eg).connect(pan);
    src.start(t, rng.next() * 10);
    src.stop(end);
    this.autoDisconnect(src, lp, eg, pan);
  }

  /**
   * Thunder from a strike `distanceMeters` away; arrives after distance/343 s.
   * Close (< 1.5 km): tearing crack then long rumble. Distant: low rolling rumble only.
   */
  thunder(distanceMeters: number, intensity: number, bearing?: number): void {
    const g = this.g;
    if (!g) return;
    const ctx = g.ctx;
    const rng = this.rng;
    const d = Math.max(50, distanceMeters || 0);
    const I = clamp(intensity || 0, 0, 2);
    if (I <= 0) return;
    const now = ctx.currentTime;
    const t0 = now + d / SPEED_OF_SOUND;
    const close = d < 1500;
    const closeness = 1 - smoothstep(150, 1500, d);
    const level = I * Math.min(1.2, Math.pow(600 / Math.max(d, 150), 0.7)); // comfort: rumble cap 1.2
    const dur = clamp(4.5 + d / 1400 + rng.range(0, 4) - 0.5 * closeness, 3, 12);
    const b = bearing ?? rng.range(0, TAU);
    const width = 0.9 - 0.35 * smoothstep(1000, 8000, d); // distant thunder is diffuse
    // Thunder keeps its bearing from onset: panned once, not re-panned with the camera.
    const pan = this.makePanner(b, width, t0 + dur + 0.5, false);
    pan.connect(g.buses.thunder);
    const send = this.sendGain(close ? 0.3 : 0.5);
    pan.connect(send);

    // Rumble: air absorption lowpasses with distance (2 cascaded lowpasses).
    const fc = clamp(2600 * Math.pow(500 / d, 0.75), 90, 2400);
    const rs = ctx.createBufferSource();
    rs.buffer = rng.next() < 0.5 ? g.brown : g.pink;
    rs.loop = true; // random start offset: loop so the envelope, not the buffer, ends it
    rs.playbackRate.value = rng.range(0.85, 1.0);
    const lp1 = ctx.createBiquadFilter();
    lp1.type = 'lowpass';
    lp1.frequency.value = fc;
    lp1.Q.value = 0.5;
    const lp2 = ctx.createBiquadFilter();
    lp2.type = 'lowpass';
    lp2.frequency.value = fc * 1.5;
    lp2.Q.value = 0.6;
    const rg = ctx.createGain();
    rg.gain.value = 0;
    const bursts = Math.floor(rng.range(5, 14));
    const curve = makeRumbleCurve(dur, bursts, close, false, rng);
    const rAmp = K.thunderRumble * level * (close ? 0.8 : 1);
    for (let i = 0; i < curve.length; i++) curve[i] *= rAmp;
    const rStart = t0 + (close ? 0.06 : 0);
    rg.gain.setValueCurveAtTime(curve, rStart, dur);
    rs.connect(lp1).connect(lp2).connect(rg).connect(pan);
    rs.start(rStart, rng.next() * 8);
    rs.stop(rStart + dur + 0.1);

    // Sub layer: chest-felt low roll, slower envelope.
    const ss = ctx.createBufferSource();
    ss.buffer = g.brown;
    ss.loop = true; // random start offset: loop so the envelope, not the buffer, ends it
    const slp = ctx.createBiquadFilter();
    slp.type = 'lowpass';
    slp.frequency.value = Math.min(70, fc);
    slp.Q.value = 0.7;
    const sg = ctx.createGain();
    sg.gain.value = 0;
    const subDur = dur * 0.9;
    const sc = makeRumbleCurve(subDur, Math.max(3, bursts >> 1), close, true, rng);
    const sAmp = K.thunderSub * level;
    for (let i = 0; i < sc.length; i++) sc[i] *= sAmp;
    sg.gain.setValueCurveAtTime(sc, rStart, subDur);
    ss.connect(slp).connect(sg).connect(pan);
    ss.start(rStart, rng.next() * 8);
    ss.stop(rStart + subDur + 0.1);
    this.autoDisconnect(rs, lp1, lp2, rg);
    this.autoDisconnect(ss, slp, sg);

    if (close) {
      const cs = ctx.createBufferSource();
      cs.buffer = makeCrack(ctx, rng, closeness);
      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 90;
      hp.Q.value = 0.6;
      const clp = ctx.createBiquadFilter();
      clp.type = 'lowpass';
      // Comfort: crack top end capped at 4.5 kHz and faded in over 20 ms (no instant snap).
      clp.frequency.value = clamp(13000 * Math.pow(250 / d, 0.6), 2500, 4500);
      clp.Q.value = 0.5;
      const cg = ctx.createGain();
      cg.gain.setValueAtTime(0, t0);
      cg.gain.linearRampToValueAtTime(K.thunderCrack * Math.min(1.5, I) * Math.min(2.5, Math.pow(400 / Math.max(d, 100), 0.9)), t0 + 0.02);
      cs.connect(hp).connect(clp).connect(cg).connect(pan);
      cs.start(t0);
      this.autoDisconnect(cs, hp, clp, cg);
    }
    // Free the panner and send once everything has played.
    const tailEnd = t0 + dur + 4.5;
    const keeper = ctx.createConstantSource();
    keeper.offset.value = 0;
    keeper.connect(pan);
    keeper.start(now);
    keeper.stop(tailEnd);
    keeper.onended = () => {
      pan.disconnect();
      send.disconnect();
    };
  }

  // -------------------------------------------------------------------------------------------

  /** Equal-power pan value for a world bearing relative to the current camera look direction. */
  private panFor(bearing: number): number {
    // Look dir (sin a, cos a); right vector (−cos a, sin a) ⇒ pan = sin(a − b). (+X is left at a=0.)
    return Math.sin(this.lookAz - bearing);
  }

  private makePanner(bearing: number, width: number, end: number, track = true): StereoPannerNode {
    const g = this.g!;
    const p = g.ctx.createStereoPanner();
    p.pan.value = this.panFor(bearing) * width;
    if (!track) return p;
    let slot: PanSlot | null = null;
    for (let i = 0; i < this.slots.length; i++) {
      if (!this.slots[i].panner || g.ctx.currentTime > this.slots[i].end) {
        slot = this.slots[i];
        break;
      }
    }
    if (slot) {
      slot.panner = p;
      slot.bearing = bearing;
      slot.width = width;
      slot.end = end;
    }
    return p;
  }

  private sendGain(v: number): GainNode {
    const g = this.g!;
    const s = g.ctx.createGain();
    s.gain.value = v;
    s.connect(g.revSend);
    return s;
  }

  private exciteHull(t: number, amp: number, rate: number): void {
    const g = this.g!;
    const src = g.ctx.createBufferSource();
    src.buffer = g.hullExcite;
    src.loop = true; // random start offset: loop so the envelope, not the buffer, ends it
    src.playbackRate.value = rate;
    const eg = g.ctx.createGain();
    eg.gain.value = amp;
    src.connect(eg).connect(g.hullIn);
    src.start(t);
    this.autoDisconnect(src, eg);
  }

  private autoDisconnect(src: AudioScheduledSourceNode, ...nodes: AudioNode[]): void {
    src.onended = () => {
      src.disconnect();
      for (const n of nodes) n.disconnect();
    };
  }

  private spawnCrash(U: number): void {
    const g = this.g!;
    const ctx = g.ctx;
    const rng = this.rng;
    const now = ctx.currentTime;
    const dist = rng.range(8, 70);
    const amp = K.crash * Math.pow(clamp(U / 24, 0, 1.6), 1.5) * Math.pow(12 / dist, 0.8) * rng.range(0.5, 1);
    const atk = rng.range(0.2, 0.7);
    const dec = rng.range(0.6, 1.4);
    const end = now + atk + dec * 5;
    const bearing = rng.range(0, TAU);
    const pan = this.makePanner(bearing, 0.6, end); // comfort: narrower ambient image
    pan.connect(g.buses.sea);
    const send = this.sendGain(0.125);
    pan.connect(send);
    const bright = Math.pow(12 / dist, 0.5);

    const src = ctx.createBufferSource();
    src.buffer = g.brown;
    src.loop = true; // random start offset: loop so the envelope, not the buffer, ends it
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = 0.5;
    lp.frequency.setValueAtTime(300, now);
    lp.frequency.linearRampToValueAtTime(600 + 1800 * bright, now + atk);
    lp.frequency.setTargetAtTime(350, now + atk, dec);
    const eg = ctx.createGain();
    eg.gain.setValueAtTime(0, now);
    eg.gain.linearRampToValueAtTime(amp, now + atk);
    eg.gain.setTargetAtTime(0, now + atk, dec);
    src.connect(lp).connect(eg).connect(pan);
    src.start(now, rng.next() * 10);
    src.stop(end);

    const fz = ctx.createBufferSource();
    fz.buffer = g.white;
    fz.loop = true; // random start offset: loop so the envelope, not the buffer, ends it
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 0.5;
    bp.frequency.value = 900 + 1000 * Math.min(bright, 1.2); // comfort: softer rush
    const fg = ctx.createGain();
    fg.gain.setValueAtTime(0, now);
    fg.gain.linearRampToValueAtTime(amp * 0.25 * bright, now + atk * 0.8);
    fg.gain.setTargetAtTime(0, now + atk, dec * 0.6);
    fz.connect(bp).connect(fg).connect(pan);
    fz.start(now, rng.next() * 6);
    fz.stop(end);
    this.autoDisconnect(src, lp, eg);
    this.autoDisconnect(fz, bp, fg);
    // Free the shared panner/send after the longer of the two.
    const keeper = ctx.createConstantSource();
    keeper.offset.value = 0;
    keeper.connect(pan);
    keeper.start(now);
    keeper.stop(end + 3);
    keeper.onended = () => {
      pan.disconnect();
      send.disconnect();
    };
  }
}

/** Unity below 0.6, smooth tanh knee to a −1 dBFS ceiling. */
function softClipCurve(): Float32Array {
  const N = 4097;
  const c = new Float32Array(N);
  const k = 0.6;
  const ceil = 0.891;
  for (let i = 0; i < N; i++) {
    const x = (i / (N - 1)) * 2 - 1;
    const a = Math.abs(x);
    const y = a < k ? a : k + (ceil - k) * Math.tanh((a - k) / (ceil - k));
    c[i] = Math.sign(x) * y;
  }
  return c;
}
