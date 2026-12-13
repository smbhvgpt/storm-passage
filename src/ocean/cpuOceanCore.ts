import { CPU_FFT_SIZE, FFT_SIZE, G } from '../config';
import { fft2d } from './fft';
import { signedIndex } from './spectrum';

/** Plain data needed to rebuild the solver (sent to the worker). */
export interface SolverInit {
  n: number;
  size: number;
  choppy: number;
  h0: Float64Array; // per texel: h0.re, h0.im, h0m.re, h0m.im (CPU grid, FFT order)
}

/** Extracts the low-frequency band of a GPU cascade spectrum onto the CPU grid. */
export function makeSolverInit(data: Float32Array, size: number, choppy: number): SolverInit {
  const n = CPU_FFT_SIZE;
  const N = FFT_SIZE;
  const h0 = new Float64Array(n * n * 4);
  for (let iz = 0; iz < n; iz++) {
    for (let ix = 0; ix < n; ix++) {
      const sx = signedIndex(ix, n);
      const sz = signedIndex(iz, n);
      if (Math.abs(sx) >= n / 2 || Math.abs(sz) >= n / 2) continue;
      const g = (((sz + N) % N) * N + ((sx + N) % N)) * 4;
      const i = iz * n + ix;
      for (let c = 0; c < 4; c++) h0[i * 4 + c] = data[g + c];
    }
  }
  return { n, size, choppy, h0 };
}

/** Evolves the spectrum to a time and transforms it into displacement and velocity fields. */
export class OceanFieldSolver {
  private kx: Float64Array;
  private kz: Float64Array;
  private omega: Float64Array;
  private aRe: Float64Array;
  private aIm: Float64Array;
  private bRe: Float64Array;
  private bIm: Float64Array;

  constructor(private init: SolverInit) {
    const n = init.n;
    const nn = n * n;
    this.kx = new Float64Array(nn);
    this.kz = new Float64Array(nn);
    this.omega = new Float64Array(nn);
    const dk = (2 * Math.PI) / init.size;
    for (let iz = 0; iz < n; iz++) {
      for (let ix = 0; ix < n; ix++) {
        const i = iz * n + ix;
        this.kx[i] = signedIndex(ix, n) * dk;
        this.kz[i] = signedIndex(iz, n) * dk;
        this.omega[i] = Math.sqrt(G * Math.hypot(this.kx[i], this.kz[i]));
      }
    }
    this.aRe = new Float64Array(nn);
    this.aIm = new Float64Array(nn);
    this.bRe = new Float64Array(nn);
    this.bIm = new Float64Array(nn);
  }

  solve(time: number, dx: Float32Array, dz: Float32Array, dy: Float32Array, vy: Float32Array): void {
    const n = this.init.n;
    const nn = n * n;
    const h0 = this.init.h0;
    const { kx, kz, omega, aRe, aIm, bRe, bIm } = this;
    for (let i = 0; i < nn; i++) {
      const w = omega[i];
      // e^{-iwt} so waves travel along +k (matches the GPU).
      const c = Math.cos(w * time);
      const s = -Math.sin(w * time);
      const r0 = h0[i * 4];
      const i0 = h0[i * 4 + 1];
      const r1 = h0[i * 4 + 2];
      const i1 = h0[i * 4 + 3];
      const pr = r0 * c - i0 * s;
      const pi = r0 * s + i0 * c;
      const mr = r1 * c + i1 * s;
      const mi = -r1 * s + i1 * c;
      const hr = pr + mr;
      const hi = pi + mi;
      // dh/dt = -i w (p - m)
      const vr = w * (pi - mi);
      const vi = -w * (pr - mr);
      const k = Math.hypot(kx[i], kz[i]);
      const inv = k > 0 ? 1 / k : 0;
      // D = i k^ h (crest-sharpening sign)
      const dxr = -hi * kx[i] * inv;
      const dxi = hr * kx[i] * inv;
      const dzr = -hi * kz[i] * inv;
      const dzi = hr * kz[i] * inv;
      aRe[i] = dxr - dzi; // A = Dx + i Dz
      aIm[i] = dxi + dzr;
      bRe[i] = hr - vi; // B = h + i v
      bIm[i] = hi + vr;
    }
    fft2d(aRe, aIm, n, 1);
    fft2d(bRe, bIm, n, 1);
    const ch = this.init.choppy;
    for (let i = 0; i < nn; i++) {
      dx[i] = aRe[i] * ch;
      dz[i] = aIm[i] * ch;
      dy[i] = bRe[i];
      vy[i] = bIm[i];
    }
  }
}
