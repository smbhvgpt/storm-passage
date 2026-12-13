/**
 * Procedural, tileable foam detail texture (RGBA8, n x n). Every channel is histogram-equalised
 * to a uniform 0..1 distribution, so a threshold t in the shader leaves a coverage of (1 - t).
 *
 * R: multi-scale bubble-raft lacework. Three octaves of multiplicatively weighted Voronoi cells
 *    (non-harmonic densities 7 / 19 / 53 per tile) whose per-cell weights follow a power law, so
 *    holes span roughly 10:1 in size instead of one regular cell size. High = filament walls,
 *    low = hole centres: raising the threshold opens the holes from the middle outward.
 * G, B: smooth tileable fbm (two seeds) for domain warp and the large-scale marbling.
 * A: fine cellular noise (Voronoi 29 / 71 plus a little ridged noise) for eroding foam edges into ragged, dendritic boundaries.
 */
export function buildFoamData(n = 256): Uint8Array {
  let seed = 91;
  const rand = (): number => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };

  const voronoi = (cells: number, wallBias: number): Float32Array => {
    const px = new Float32Array(cells * cells);
    const pz = new Float32Array(cells * cells);
    const wt = new Float32Array(cells * cells);
    for (let i = 0; i < cells * cells; i++) {
      const ci = i % cells;
      const cj = Math.floor(i / cells);
      px[i] = (ci + 0.1 + 0.8 * rand()) / cells;
      pz[i] = (cj + 0.1 + 0.8 * rand()) / cells;
      // Power-law cell weights: most cells small, a few large (hole sizes span ~10:1 overall).
      wt[i] = Math.min(2.6, Math.pow(Math.max(rand(), 0.02), -0.55));
    }
    const out = new Float32Array(n * n);
    for (let y = 0; y < n; y++) {
      const v = (y + 0.5) / n;
      const cj = Math.floor(v * cells);
      for (let x = 0; x < n; x++) {
        const u = (x + 0.5) / n;
        const ci = Math.floor(u * cells);
        let d1 = 1e9;
        let d2 = 1e9;
        for (let dj = -2; dj <= 2; dj++) {
          const jj = (((cj + dj) % cells) + cells) % cells;
          for (let di = -2; di <= 2; di++) {
            const ii = (((ci + di) % cells) + cells) % cells;
            const k = jj * cells + ii;
            let ddx = px[k] - u;
            let ddz = pz[k] - v;
            ddx -= Math.round(ddx);
            ddz -= Math.round(ddz);
            const d = (Math.sqrt(ddx * ddx + ddz * ddz) * cells) / wt[k];
            if (d < d1) {
              d2 = d1;
              d1 = d;
            } else if (d < d2) d2 = d;
          }
        }
        // 1 on the wall between two cells, 0 at a cell's centre.
        const r = 1 - (d2 - d1) / (d2 + d1 + 1e-6);
        out[y * n + x] = Math.pow(r, wallBias);
      }
    }
    return out;
  };

  const lattice = (period: number): Float32Array => {
    const a = new Float32Array(period * period);
    for (let i = 0; i < a.length; i++) a[i] = rand();
    return a;
  };
  const periodicNoise = (period: number, ridged: boolean, octaves: number): Float32Array => {
    const out = new Float32Array(n * n);
    let amp = 1;
    let f = period;
    for (let o = 0; o < octaves; o++) {
      const lat = lattice(f);
      // Offset each octave so lattice lines of different octaves never coincide.
      const off = rand();
      for (let y = 0; y < n; y++) {
        const fy = ((y + 0.5) / n + off) * f;
        const iy = Math.floor(fy);
        const ty = fy - iy;
        const sy = ty * ty * (3 - 2 * ty);
        const y0 = ((iy % f) + f) % f;
        const y1 = (y0 + 1) % f;
        for (let x = 0; x < n; x++) {
          const fx = ((x + 0.5) / n + off * 0.37) * f;
          const ix = Math.floor(fx);
          const tx = fx - ix;
          const sx = tx * tx * (3 - 2 * tx);
          const x0 = ((ix % f) + f) % f;
          const x1 = (x0 + 1) % f;
          const a = lat[y0 * f + x0] + (lat[y0 * f + x1] - lat[y0 * f + x0]) * sx;
          const b = lat[y1 * f + x0] + (lat[y1 * f + x1] - lat[y1 * f + x0]) * sx;
          let val = a + (b - a) * sy;
          if (ridged) val = 1 - Math.abs(val * 2 - 1);
          out[y * n + x] += val * amp;
        }
      }
      amp *= 0.55;
      f *= 2;
    }
    return out;
  };

  const equalise = (src: Float32Array): Float32Array => {
    const idx = new Uint32Array(src.length);
    for (let i = 0; i < idx.length; i++) idx[i] = i;
    idx.sort((a, b) => src[a] - src[b]);
    const out = new Float32Array(src.length);
    const inv = 1 / (src.length - 1);
    for (let i = 0; i < idx.length; i++) out[idx[i]] = i * inv;
    return out;
  };

  const big = equalise(voronoi(7, 1.0));
  const mid = equalise(voronoi(19, 1.0));
  const fine = equalise(voronoi(53, 1.0));
  const lace = new Float32Array(n * n);
  for (let i = 0; i < n * n; i++) lace[i] = 0.25 * big[i] + 0.35 * mid[i] + 0.4 * fine[i] + 0.25 * Math.min(big[i], mid[i]);
  const r = equalise(lace);
  const g = equalise(periodicNoise(4, false, 5));
  const b = equalise(periodicNoise(4, false, 5));
  const v29 = voronoi(29, 1.0);
  const v71 = voronoi(71, 1.0);
  const ridge = periodicNoise(8, true, 3);
  for (let i = 0; i < n * n; i++) v29[i] = 0.45 * v29[i] + 0.35 * v71[i] + 0.2 * ridge[i] / 1.8;
  const a = equalise(v29);

  const data = new Uint8Array(n * n * 4);
  for (let i = 0; i < n * n; i++) {
    data[i * 4] = Math.round(255 * r[i]);
    data[i * 4 + 1] = Math.round(255 * g[i]);
    data[i * 4 + 2] = Math.round(255 * b[i]);
    data[i * 4 + 3] = Math.round(255 * a[i]);
  }
  return data;
}
