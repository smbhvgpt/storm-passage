import { fft1d } from '../src/ocean/fft';
import { buildCascades } from '../src/ocean/spectrum';
import { CpuOcean } from '../src/ocean/CpuOcean';
import { CASCADES, WIND_DIR } from '../src/config';

let fails = 0;
const check = (name: string, ok: boolean, info = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${info}`); if (!ok) fails++; };

// 1. Stockham formulation used by the GPU shader equals the reference inverse DFT.
{
  const N = 16;
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let i = 0; i < N; i++) { re[i] = Math.sin(i * 1.3) + i * 0.1; im[i] = Math.cos(i * 0.7); }
  let cr = Array.from(re), ci = Array.from(im);
  for (let sub = 2; sub <= N; sub *= 2) {
    const nr = new Array(N), ni = new Array(N);
    for (let i = 0; i < N; i++) {
      const even = Math.floor(i / sub) * (sub / 2) + (i % (sub / 2));
      const odd = even + N / 2;
      const a = (2 * Math.PI * i) / sub;
      const tr = Math.cos(a), ti = Math.sin(a);
      nr[i] = cr[even] + tr * cr[odd] - ti * ci[odd];
      ni[i] = ci[even] + tr * ci[odd] + ti * cr[odd];
    }
    cr = nr; ci = ni;
  }
  // naive inverse DFT
  let err = 0;
  for (let n = 0; n < N; n++) {
    let sr = 0, si = 0;
    for (let k = 0; k < N; k++) { const a = (2 * Math.PI * k * n) / N; sr += re[k] * Math.cos(a) - im[k] * Math.sin(a); si += re[k] * Math.sin(a) + im[k] * Math.cos(a); }
    err = Math.max(err, Math.abs(sr - cr[n]), Math.abs(si - ci[n]));
  }
  check('stockham == inverse DFT', err < 1e-9, `err=${err}`);
  const r2 = Float64Array.from(re), i2 = Float64Array.from(im);
  fft1d(r2, i2, N, 0, 1, 1);
  let e2 = 0; for (let n = 0; n < N; n++) e2 = Math.max(e2, Math.abs(r2[n] - cr[n]), Math.abs(i2[n] - ci[n]));
  check('cpu fft1d == stockham', e2 < 1e-9, `err=${e2}`);
}

// 2. Spectrum statistics.
const cascades = buildCascades();
let total = 0;
cascades.forEach((c, i) => { total += c.variance; console.log(`cascade ${i} L=${CASCADES[i].size} var=${c.variance.toFixed(3)} Hs=${(4 * Math.sqrt(c.variance)).toFixed(2)}`); });
console.log(`total Hs=${(4 * Math.sqrt(total)).toFixed(2)}`);
check('total Hs in storm range', 4 * Math.sqrt(total) > 5 && 4 * Math.sqrt(total) < 9);

// 3. CPU ocean: realised height variance matches spectrum; crests are sharper than troughs.
{
  const o = new CpuOcean(cascades[0]);
  const t0 = performance.now();
  for (let i = 0; i < 20; i++) o.update(10 + i * 0.016);
  const ms = (performance.now() - t0) / 20;
  check('cpu update < 6ms', ms < 6, `${ms.toFixed(2)} ms`);
  let s = 0, s2 = 0, mx = -1e9, mn = 1e9;
  for (const v of o.dy) { s += v; s2 += v * v; mx = Math.max(mx, v); mn = Math.min(mn, v); }
  const varr = s2 / o.dy.length - (s / o.dy.length) ** 2;
  console.log(`cpu c0 realised Hs=${(4 * Math.sqrt(varr)).toFixed(2)} expected=${(4 * Math.sqrt(cascades[0].variance)).toFixed(2)} max=${mx.toFixed(2)} min=${mn.toFixed(2)}`);
  check('realised variance within 35%', Math.abs(varr / cascades[0].variance - 1) < 0.35);
  // Crest sharpening: sample displaced surface along a line; crest curvature magnitude > trough curvature.
  let crestSharp = 0, troughSharp = 0;
  const L = o.size, step = 0.5;
  const hs: number[] = [];
  for (let x = 0; x < L; x += step) hs.push(o.heightAt(x, 37));
  for (let i = 1; i < hs.length - 1; i++) {
    const c = (hs[i - 1] - 2 * hs[i] + hs[i + 1]) / (step * step);
    if (hs[i] > hs[i - 1] && hs[i] > hs[i + 1]) crestSharp += Math.abs(c);
    if (hs[i] < hs[i - 1] && hs[i] < hs[i + 1]) troughSharp += Math.abs(c);
  }
  check('crests sharper than troughs (choppy sign)', crestSharp > troughSharp, `crest=${crestSharp.toFixed(3)} trough=${troughSharp.toFixed(3)}`);
  // velocity sanity: finite difference of height at fixed rest point
  const d = { x: 0, y: 0, z: 0 }; let ve = 0, vm = 0;
  for (let i = 0; i < 50; i++) {
    const x = i * 7.3, z = i * 3.1;
    o.update(20); o.displacementAt(x, z, d); const h1 = d.y;
    o.update(20.001); o.displacementAt(x, z, d); const h2 = d.y;
    const fd = (h2 - h1) / 0.001;
    o.update(20.0005); const vs = (o as any).sample(o.vy, x, z);
    ve = Math.max(ve, Math.abs(fd - vs)); vm = Math.max(vm, Math.abs(fd));
  }
  check('vertical velocity matches finite difference', ve < 0.02 * Math.max(1, vm), `err=${ve.toFixed(4)} max=${vm.toFixed(2)}`);
}
// 4. Waves travel with the wind: the height profile along the wind shifts downwind over time.
{
  const o = new CpuOcean(cascades[0]);
  const prof = (t: number) => { o.update(t); const a: number[] = []; for (let i = 0; i < 600; i++) a.push(o.heightAt(WIND_DIR.x * i, WIND_DIR.z * i + 11)); return a; };
  const a = prof(50), b = prof(51);
  let best = 0, bestShift = 0;
  for (let sh = -30; sh <= 30; sh++) { let c = 0; for (let i = 40; i < 560; i++) c += a[i] * b[i + sh]; if (c > best) { best = c; bestShift = sh; } }
  check('waves travel downwind', bestShift > 3, `shift=${bestShift} m/s`);
}
if (fails) { console.log(`${fails} failed`); process.exit(1); }
