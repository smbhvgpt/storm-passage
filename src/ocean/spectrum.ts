import { CASCADES, FFT_SIZE, G, SEA, SEED, type CascadeDef, type SeaComponent } from '../config';

/** Deterministic PRNG so the GPU ocean and its CPU twin share the same waves. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function lgamma(x: number): number {
  // Lanczos approximation
  const g = 7;
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (x < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * x))) - lgamma(1 - x);
  x -= 1;
  let a = c[0];
  const t = x + g + 0.5;
  for (let i = 1; i < g + 2; i++) a += c[i] / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

/** JONSWAP frequency spectrum parameterised by Hs and Tp (Goda's normalisation). */
function jonswap(omega: number, c: SeaComponent): number {
  if (omega <= 0) return 0;
  const wp = (2 * Math.PI) / c.tp;
  const sigma = omega <= wp ? 0.07 : 0.09;
  const r = Math.exp(-((omega - wp) ** 2) / (2 * sigma * sigma * wp * wp));
  const cg = 1 - 0.287 * Math.log(c.gamma);
  return (
    (5 / 16) * c.hs * c.hs * wp ** 4 * omega ** -5 * Math.exp(-1.25 * (wp / omega) ** 4) * c.gamma ** r * cg
  );
}

/** Mitsuyasu/Hasselmann cos^2s(theta/2) spreading, normalised to integrate to 1. */
function spreading(theta: number, omega: number, c: SeaComponent): number {
  const wp = (2 * Math.PI) / c.tp;
  const ratio = omega / wp;
  let s = ratio <= 1 ? 6.97 * ratio ** 4.06 : 9.77 * ratio ** (-2.33 - 1.45 * (WIND_RATIO - 1.17));
  s = Math.max(0.6, s * c.spreadScale);
  const logQ = 2 * lgamma(s + 1) + (2 * s - 1) * Math.log(2) - Math.log(Math.PI) - lgamma(2 * s + 1);
  return Math.exp(logQ) * Math.abs(Math.cos(theta / 2)) ** (2 * s);
}
const WIND_RATIO = 1.2; // U10 / phase speed at peak; affects high-frequency spreading

function wrapAngle(a: number): number {
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a < -Math.PI) a += 2 * Math.PI;
  return a;
}

/** Directional wavenumber spectrum S(kx,kz) summed over all sea components. */
export function spectrumK(kx: number, kz: number): number {
  const k = Math.hypot(kx, kz);
  if (k < 1e-6) return 0;
  const omega = Math.sqrt(G * k);
  const dOmegaDk = G / (2 * omega);
  const theta = Math.atan2(kz, kx);
  let s = 0;
  for (const c of SEA) {
    s += jonswap(omega, c) * spreading(wrapAngle(theta - c.angle), omega, c);
  }
  // Suppress capillary-scale content that would only alias.
  const damp = Math.exp(-k * k * 0.02 * 0.02);
  return (s * dOmegaDk * damp) / k;
}

/** Signed wavenumber index for FFT ordering: 0..N/2-1, then -N/2..-1. */
export function signedIndex(i: number, n: number): number {
  return i < n / 2 ? i : i - n;
}

export interface CascadeSpectrum {
  def: CascadeDef;
  /** RGBA float32: h0(k).re, h0(k).im, conj(h0(-k)).re, conj(h0(-k)).im, FFT order. */
  data: Float32Array;
  variance: number;
}

/**
 * Builds the initial spectrum for every cascade. Gaussian draws are made in a fixed order
 * over the full grid so results are reproducible.
 */
export function buildCascades(): CascadeSpectrum[] {
  const n = FFT_SIZE;
  return CASCADES.map((def, ci) => {
    const rand = mulberry32(SEED + ci * 7919);
    const dk = (2 * Math.PI) / def.size;
    const h0 = new Float32Array(n * n * 2);
    let variance = 0;
    for (let iz = 0; iz < n; iz++) {
      for (let ix = 0; ix < n; ix++) {
        // Box–Muller
        const u1 = Math.max(rand(), 1e-12);
        const u2 = rand();
        const u3 = Math.max(rand(), 1e-12);
        const u4 = rand();
        const g1 = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
        const g2 = Math.sqrt(-2 * Math.log(u3)) * Math.cos(2 * Math.PI * u4);
        const kx = signedIndex(ix, n) * dk;
        const kz = signedIndex(iz, n) * dk;
        const k = Math.hypot(kx, kz);
        let amp = 0;
        if (k >= def.kMin && k < def.kMax && Math.abs(signedIndex(ix, n)) < n / 2 && Math.abs(signedIndex(iz, n)) < n / 2) {
          const s = spectrumK(kx, kz);
          amp = Math.sqrt((s * dk * dk) / 2) / Math.SQRT2;
          variance += s * dk * dk;
        }
        const o = (iz * n + ix) * 2;
        h0[o] = g1 * amp;
        h0[o + 1] = g2 * amp;
      }
    }
    const data = new Float32Array(n * n * 4);
    for (let iz = 0; iz < n; iz++) {
      for (let ix = 0; ix < n; ix++) {
        const mx = (n - ix) % n;
        const mz = (n - iz) % n;
        const o = (iz * n + ix) * 2;
        const om = (mz * n + mx) * 2;
        const d = (iz * n + ix) * 4;
        data[d] = h0[o];
        data[d + 1] = h0[o + 1];
        data[d + 2] = h0[om];
        data[d + 3] = -h0[om + 1];
      }
    }
    return { def, data, variance };
  });
}

/**
 * The same spectrum on a smaller FFT grid (m < n): keeps every mode with |index| < m/2 on both
 * axes, bit-for-bit (so the waves that fit are identical to the full-size cascade and to the CPU
 * twin), and drops the rest (only the finest chop of the shortest cascade). FFT ordering.
 */
export function cropSpectrum(spec: CascadeSpectrum, m: number): CascadeSpectrum {
  const n = Math.round(Math.sqrt(spec.data.length / 4));
  if (m >= n) return spec;
  const data = new Float32Array(m * m * 4);
  for (let iz = 0; iz < m; iz++) {
    const sz = signedIndex(iz, m);
    if (Math.abs(sz) >= m / 2) continue; // Nyquist row: no Hermitian partner on the small grid
    const jz = (sz + n) % n;
    for (let ix = 0; ix < m; ix++) {
      const sx = signedIndex(ix, m);
      if (Math.abs(sx) >= m / 2) continue;
      const jx = (sx + n) % n;
      const s = (jz * n + jx) * 4;
      const d = (iz * m + ix) * 4;
      data[d] = spec.data[s];
      data[d + 1] = spec.data[s + 1];
      data[d + 2] = spec.data[s + 2];
      data[d + 3] = spec.data[s + 3];
    }
  }
  // Variance kept as the full cascade's (the dropped capillary modes carry a negligible share).
  return { def: spec.def, data, variance: spec.variance };
}
