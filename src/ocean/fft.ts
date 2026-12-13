/** In-place iterative radix-2 complex FFT. sign=+1 gives the inverse (unnormalised) transform. */
export function fft1d(re: Float64Array, im: Float64Array, n: number, offset: number, stride: number, sign: number): void {
  // bit reversal
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const a = offset + i * stride;
      const b = offset + j * stride;
      let t = re[a];
      re[a] = re[b];
      re[b] = t;
      t = im[a];
      im[a] = im[b];
      im[b] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (sign * 2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let j = 0; j < half; j++) {
        const a = offset + (i + j) * stride;
        const b = offset + (i + j + half) * stride;
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

/** 2D transform of an n×n row-major grid. */
export function fft2d(re: Float64Array, im: Float64Array, n: number, sign: number): void {
  for (let r = 0; r < n; r++) fft1d(re, im, n, r * n, 1, sign);
  for (let c = 0; c < n; c++) fft1d(re, im, n, c, n, sign);
}
