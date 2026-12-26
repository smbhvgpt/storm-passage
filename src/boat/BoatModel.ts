import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import {
  hullU,
  hullV,
  makeDeckTextures,
  makeGlassRainTextures,
  makeHullTextures,
  makeTransomTextures,
  makeNetTexture,
  makePaintTextures,
  makeWindowGlowTexture,
  type MaterialMaps,
} from './hullTextures';
import { lighting } from '../render/lighting';

/**
 * Procedural ~14.4 m steel crabber. Local frame (ARCHITECTURE.md): +Z bow, +Y up, +X port,
 * origin on the centreline at the design waterline, midships.
 *
 * The hull is lofted from cross-sections (keel profile, sheer, half-breadth and section-shape
 * curves, each a monotone cubic through hand-placed offsets), the classic lines-plan approach.
 */

// ---------------------------------------------------------------------------------------
// Lines plan

class Pchip {
  private xs: number[];
  private ys: number[];
  private ms: number[];
  constructor(pts: [number, number][]) {
    this.xs = pts.map((p) => p[0]);
    this.ys = pts.map((p) => p[1]);
    const n = pts.length;
    const d: number[] = [];
    const h: number[] = [];
    for (let i = 0; i < n - 1; i++) {
      h.push(this.xs[i + 1] - this.xs[i]);
      d.push((this.ys[i + 1] - this.ys[i]) / h[i]);
    }
    const m = new Array<number>(n).fill(0);
    m[0] = d[0];
    m[n - 1] = d[n - 2];
    for (let i = 1; i < n - 1; i++) {
      if (d[i - 1] * d[i] <= 0) m[i] = 0;
      else {
        const w1 = 2 * h[i] + h[i - 1];
        const w2 = h[i] + 2 * h[i - 1];
        m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]);
      }
    }
    this.ms = m;
  }
  at(x: number): number {
    const xs = this.xs;
    const n = xs.length;
    if (x <= xs[0]) return this.ys[0];
    if (x >= xs[n - 1]) return this.ys[n - 1];
    let i = 0;
    while (x > xs[i + 1]) i++;
    const hh = xs[i + 1] - xs[i];
    const t = (x - xs[i]) / hh;
    const t2 = t * t;
    const t3 = t2 * t;
    return (
      (2 * t3 - 3 * t2 + 1) * this.ys[i] +
      (t3 - 2 * t2 + t) * hh * this.ms[i] +
      (-2 * t3 + 3 * t2) * this.ys[i + 1] +
      (t3 - t2) * hh * this.ms[i + 1]
    );
  }
}

const Z_TR = -7.0; // transom
const Z_STEM = 7.4; // top of stem
const Z_STEP = -0.7; // break of the fo'c'sle deck
const DECK_AFT = 0.95; // working deck at side
const T_BUL = 0.12; // bulwark thickness (plate + stanchions + cap rail width)

const keelY = new Pchip([
  [-7.0, -0.38], [-6.0, -0.72], [-4.5, -1.04], [-2.5, -1.16], [0, -1.17], [2.5, -1.1], [4.0, -0.93],
  [5.1, -0.6], [5.9, -0.18], [6.5, 0.4], [6.95, 1.35], [7.2, 2.25], [7.4, 3.2],
]);
const sheerY = new Pchip([
  [-7.0, 1.95], [-3.0, 1.96], [-1.6, 2.04], [-0.6, 2.36], [1.5, 2.58], [4.0, 2.82], [6.0, 3.04], [7.4, 3.2],
]);
const beamS = new Pchip([
  [-7.0, 2.14], [-5.0, 2.33], [-2.5, 2.4], [0.5, 2.4], [2.5, 2.3], [4.3, 1.98], [5.6, 1.52], [6.5, 1.0],
  [7.0, 0.56], [7.4, 0.05],
]);
// Section shape: bilge position as fractions of half-breadth / section height, topside control point.
const bilgeW = new Pchip([[-7, 0.93], [-4, 0.95], [0, 0.95], [2.5, 0.9], [4.5, 0.58], [6, 0.4], [7.4, 0.35]]);
const bilgeH = new Pchip([[-7, 0.06], [-4, 0.1], [0, 0.11], [2.5, 0.14], [4.5, 0.24], [6, 0.33], [7.4, 0.4]]);
const flareX = new Pchip([[-7, 0.9], [0, 0.96], [3, 0.8], [4.5, 0.38], [6, 0.25], [7.4, 0.25]]);
const flareY = new Pchip([[-7, 0.5], [0, 0.5], [4.5, 0.55], [7.4, 0.55]]);

function smooth01(x: number): number {
  const t = Math.min(1, Math.max(0, x));
  return t * t * (3 - 2 * t);
}

function deckFwd(z: number): number {
  return 1.72 + 0.5 * Math.pow(smooth01((z - Z_STEP) / (Z_STEM - Z_STEP)), 1.3);
}
function deckAt(z: number): number {
  return z < Z_STEP ? DECK_AFT : deckFwd(z);
}
const CAMBER_AFT = 0.06;
const CAMBER_FWD = 0.08;

const SEC_DENSE = 120;

/** Dense half-section polyline (x >= 0) from keel to sheer: [x0,y0,x1,y1,...]. */
function section(z: number): Float64Array {
  const yk = keelY.at(z);
  const S = sheerY.at(z);
  const Bs = beamS.at(z);
  const span = S - yk;
  const xb = Bs * bilgeW.at(z);
  const yb = yk + bilgeH.at(z) * span;
  const c = [
    0, yk,
    xb * 0.5, yk + (yb - yk) * 0.22,
    xb, yb,
    xb + (Bs - xb) * flareX.at(z), yb + (S - yb) * flareY.at(z),
    Bs, S,
  ];
  const out = new Float64Array(SEC_DENSE * 2 + 2);
  const per = SEC_DENSE / 3;
  for (let k = 0; k <= SEC_DENSE; k++) {
    const seg = Math.min(2, Math.floor(k / per));
    const t = k / per - seg;
    // control triples for clamped quadratic B-spline (3 segments)
    let ax: number, ay: number, bx: number, by: number, cx: number, cy: number;
    if (seg === 0) {
      ax = c[0]; ay = c[1]; bx = c[2]; by = c[3];
      cx = (c[2] + c[4]) / 2; cy = (c[3] + c[5]) / 2;
    } else if (seg === 1) {
      ax = (c[2] + c[4]) / 2; ay = (c[3] + c[5]) / 2; bx = c[4]; by = c[5];
      cx = (c[4] + c[6]) / 2; cy = (c[5] + c[7]) / 2;
    } else {
      ax = (c[4] + c[6]) / 2; ay = (c[5] + c[7]) / 2; bx = c[6]; by = c[7];
      cx = c[8]; cy = c[9];
    }
    const u = 1 - t;
    out[k * 2] = u * u * ax + 2 * u * t * bx + t * t * cx;
    out[k * 2 + 1] = u * u * ay + 2 * u * t * by + t * t * cy;
  }
  return out;
}

/** Half-breadth of a section at height y (upper branch, searched from the sheer down). */
function hbAt(sec: Float64Array, y: number): number {
  const n = sec.length / 2;
  if (y >= sec[(n - 1) * 2 + 1]) return sec[(n - 1) * 2];
  for (let k = n - 1; k > 0; k--) {
    const y0 = sec[(k - 1) * 2 + 1];
    const y1 = sec[k * 2 + 1];
    if (y >= Math.min(y0, y1) && y <= Math.max(y0, y1)) {
      const t = y1 === y0 ? 0 : (y - y0) / (y1 - y0);
      return sec[(k - 1) * 2] + (sec[k * 2] - sec[(k - 1) * 2]) * t;
    }
  }
  return 0;
}

/** Hull bottom height at half-breadth x (lower branch, searched from the keel out). */
function bottomAt(sec: Float64Array, x: number): number {
  const n = sec.length / 2;
  for (let k = 1; k < n; k++) {
    const x0 = sec[(k - 1) * 2];
    const x1 = sec[k * 2];
    if (x >= x0 && x <= x1) {
      const t = x1 === x0 ? 0 : (x - x0) / (x1 - x0);
      return sec[(k - 1) * 2 + 1] + (sec[k * 2 + 1] - sec[(k - 1) * 2 + 1]) * t;
    }
  }
  return sec[(n - 1) * 2 + 1];
}

/** Resample the dense section to `count+1` points evenly spaced by arc length. */
function resample(sec: Float64Array, count: number): Float64Array {
  const n = sec.length / 2;
  const acc = new Float64Array(n);
  for (let k = 1; k < n; k++) acc[k] = acc[k - 1] + Math.hypot(sec[k * 2] - sec[k * 2 - 2], sec[k * 2 + 1] - sec[k * 2 - 1]);
  const out = new Float64Array((count + 1) * 2);
  const total = acc[n - 1];
  let k = 1;
  for (let j = 0; j <= count; j++) {
    const s = (j / count) * total;
    while (k < n - 1 && acc[k] < s) k++;
    const t = acc[k] === acc[k - 1] ? 0 : (s - acc[k - 1]) / (acc[k] - acc[k - 1]);
    out[j * 2] = sec[k * 2 - 2] + (sec[k * 2] - sec[k * 2 - 2]) * t;
    out[j * 2 + 1] = sec[k * 2 - 1] + (sec[k * 2 + 1] - sec[k * 2 - 1]) * t;
  }
  return out;
}

/** z of the stem at height y (bow profile). */
function stemZ(y: number): number {
  let a = 4.0;
  let b = Z_STEM;
  for (let i = 0; i < 40; i++) {
    const m = (a + b) / 2;
    if (keelY.at(m) < y) a = m;
    else b = m;
  }
  return (a + b) / 2;
}

/** Hull stations, denser toward the bow where the profile curves fast. */
function hullStations(): number[] {
  const fine: number[] = [];
  const acc: number[] = [];
  let s = 0;
  let pz = Z_TR;
  let pk = keelY.at(Z_TR);
  let pb = beamS.at(Z_TR);
  for (let z = Z_TR; z <= Z_STEM + 1e-9; z += 0.005) {
    const k = keelY.at(z);
    const b = beamS.at(z);
    s += Math.sqrt((z - pz) ** 2 + 0.8 * (k - pk) ** 2 + 0.6 * (b - pb) ** 2);
    fine.push(z);
    acc.push(s);
    pz = z;
    pk = k;
    pb = b;
  }
  const N = 96;
  const zs: number[] = [];
  let i = 0;
  for (let j = 0; j <= N; j++) {
    const target = (j / N) * s;
    while (i < acc.length - 1 && acc[i] < target) i++;
    zs.push(j === N ? Z_STEM : fine[i]);
  }
  zs[0] = Z_TR;
  for (const extra of [Z_TR + T_BUL, Z_STEP]) {
    for (let k = 0; k < zs.length; k++) if (Math.abs(zs[k] - extra) < 0.03) zs.splice(k--, 1);
    zs.push(extra);
  }
  zs.sort((a, b) => a - b);
  return zs;
}

// ---------------------------------------------------------------------------------------
// Geometry helpers

type V3 = [number, number, number];

function makeGeo(pos: number[], idx: number[], uv?: number[], normals?: number[]): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv ?? new Array((pos.length / 3) * 2).fill(0), 2));
  g.setIndex(idx);
  if (normals) g.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  else g.computeVertexNormals();
  return g;
}

/** Flips triangle winding so face normals agree (on aggregate) with hint(centroid). */
function orient(pos: number[], idx: number[], hint: (x: number, y: number, z: number) => V3): void {
  let sum = 0;
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t] * 3;
    const b = idx[t + 1] * 3;
    const c = idx[t + 2] * 3;
    const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const h = hint((pos[a] + pos[b] + pos[c]) / 3, (pos[a + 1] + pos[b + 1] + pos[c + 1]) / 3, (pos[a + 2] + pos[b + 2] + pos[c + 2]) / 3);
    sum += nx * h[0] + ny * h[1] + nz * h[2];
  }
  if (sum < 0) {
    for (let t = 0; t < idx.length; t += 3) {
      const tmp = idx[t + 1];
      idx[t + 1] = idx[t + 2];
      idx[t + 2] = tmp;
    }
  }
}

/** Regular grid (rows x cols vertices) -> indexed triangles, oriented by hint. */
function gridGeo(
  rows: number,
  cols: number,
  fn: (i: number, j: number) => V3,
  hint: (x: number, y: number, z: number) => V3,
  uvFn?: (x: number, y: number, z: number) => [number, number],
): THREE.BufferGeometry {
  const pos: number[] = [];
  const uv: number[] = [];
  for (let i = 0; i < rows; i++) {
    for (let j = 0; j < cols; j++) {
      const p = fn(i, j);
      pos.push(p[0], p[1], p[2]);
      if (uvFn) uv.push(...uvFn(p[0], p[1], p[2]));
    }
  }
  const idx: number[] = [];
  for (let i = 0; i < rows - 1; i++) {
    for (let j = 0; j < cols - 1; j++) {
      const a = i * cols + j;
      const b = (i + 1) * cols + j;
      const c = i * cols + j + 1;
      const d = (i + 1) * cols + j + 1;
      idx.push(a, b, d, a, d, c);
    }
  }
  orient(pos, idx, hint);
  return makeGeo(pos, idx, uvFn ? uv : undefined);
}

/** Planar UVs chosen by dominant normal axis (in boat space), `span` metres per tile. */
function planarUV(g: THREE.BufferGeometry, span: number): THREE.BufferGeometry {
  const p = g.getAttribute('position');
  const n = g.getAttribute('normal');
  const uv = g.getAttribute('uv') as THREE.BufferAttribute;
  for (let i = 0; i < p.count; i++) {
    const ax = Math.abs(n.getX(i));
    const ay = Math.abs(n.getY(i));
    const az = Math.abs(n.getZ(i));
    let u: number;
    let v: number;
    if (ax >= ay && ax >= az) {
      u = p.getZ(i) * Math.sign(n.getX(i) || 1);
      v = p.getY(i);
    } else if (ay >= az) {
      u = p.getX(i);
      v = p.getZ(i);
    } else {
      u = -p.getX(i) * Math.sign(n.getZ(i) || 1);
      v = p.getY(i);
    }
    uv.setXY(i, u / span, v / span);
  }
  uv.needsUpdate = true;
  return g;
}

/** Hull-style side projection UVs (for anything painted like the hull). */
function hullUV(g: THREE.BufferGeometry): THREE.BufferGeometry {
  const p = g.getAttribute('position');
  const n = g.getAttribute('normal');
  const uv = g.getAttribute('uv') as THREE.BufferAttribute;
  for (let i = 0; i < p.count; i++) {
    const side = Math.abs(n.getX(i)) > 0.05 ? Math.sign(n.getX(i)) : Math.sign(p.getX(i) || 1);
    uv.setXY(i, hullU(side, p.getZ(i)), hullV(p.getY(i)));
  }
  uv.needsUpdate = true;
  return g;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _s = new THREE.Vector3();
const _p = new THREE.Vector3();

function place(g: THREE.BufferGeometry, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0): THREE.BufferGeometry {
  _q.setFromEuler(_e.set(rx, ry, rz, 'YXZ'));
  _m.compose(_p.set(x, y, z), _q, _s.set(1, 1, 1));
  g.applyMatrix4(_m);
  return g;
}

function box(w: number, h: number, d: number, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0): THREE.BufferGeometry {
  return place(new THREE.BoxGeometry(w, h, d), x, y, z, rx, ry, rz);
}

function cyl(rt: number, rb: number, h: number, x: number, y: number, z: number, seg = 12, rx = 0, ry = 0, rz = 0): THREE.BufferGeometry {
  return place(new THREE.CylinderGeometry(rt, rb, h, seg), x, y, z, rx, ry, rz);
}

const _up = new THREE.Vector3(0, 1, 0);
/** Cylinder between two points. */
function rod(a: THREE.Vector3, b: THREE.Vector3, r: number, seg = 8): THREE.BufferGeometry {
  const d = _p.subVectors(b, a);
  const len = d.length();
  const g = new THREE.CylinderGeometry(r, r, len, seg, 1);
  _q.setFromUnitVectors(_up, d.normalize());
  _m.compose(_s.addVectors(a, b).multiplyScalar(0.5), _q, new THREE.Vector3(1, 1, 1));
  g.applyMatrix4(_m);
  return g;
}

function tube(pts: THREE.Vector3[], r: number, radial = 8, tension = 0.5): THREE.BufferGeometry {
  const curve = new THREE.CatmullRomCurve3(pts, false, 'catmullrom', tension);
  return new THREE.TubeGeometry(curve, Math.max(8, pts.length * 4), r, radial, false);
}

/** Lofted flat-shaded walls between two closed rings (same vertex count), outward from centroid. */
function ringWalls(bottom: THREE.Vector3[], top: THREE.Vector3[]): THREE.BufferGeometry {
  const pos: number[] = [];
  const idx: number[] = [];
  const nrm: number[] = [];
  const cx = bottom.reduce((s, p) => s + p.x, 0) / bottom.length;
  const cz = bottom.reduce((s, p) => s + p.z, 0) / bottom.length;
  const n = bottom.length;
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const nn = new THREE.Vector3();
  for (let k = 0; k < n; k++) {
    const a = bottom[k];
    const b = bottom[(k + 1) % n];
    const c = top[(k + 1) % n];
    const d = top[k];
    e1.subVectors(b, a);
    e2.subVectors(d, a);
    nn.crossVectors(e1, e2).normalize();
    const mx = (a.x + b.x) / 2 - cx;
    const mz = (a.z + b.z) / 2 - cz;
    const flip = nn.x * mx + nn.z * mz < 0;
    if (flip) nn.negate();
    const base = pos.length / 3;
    for (const p of [a, b, c, d]) {
      pos.push(p.x, p.y, p.z);
      nrm.push(nn.x, nn.y, nn.z);
    }
    if (flip) idx.push(base, base + 2, base + 1, base, base + 3, base + 2);
    else idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return makeGeo(pos, idx, undefined, nrm);
}

/** Convex polygon (in XZ) extruded between y0 and y1, closed. */
function slab(poly: [number, number][], y0: number, y1: number): THREE.BufferGeometry {
  const bottom = poly.map(([x, z]) => new THREE.Vector3(x, y0, z));
  const top = poly.map(([x, z]) => new THREE.Vector3(x, y1, z));
  const walls = ringWalls(bottom, top);
  const capPos: number[] = [];
  const capIdx: number[] = [];
  const capN: number[] = [];
  for (const [y, ny] of [[y1, 1], [y0, -1]] as [number, number][]) {
    const base = capPos.length / 3;
    for (const [x, z] of poly) {
      capPos.push(x, y, z);
      capN.push(0, ny, 0);
    }
    const tri: number[] = [];
    for (let k = 1; k < poly.length - 1; k++) tri.push(base, base + k, base + k + 1);
    orient(capPos, tri, () => [0, ny, 0]);
    capIdx.push(...tri);
  }
  const caps = makeGeo(capPos, capIdx, undefined, capN);
  return mergeGeometries([walls, caps])!;
}

// ---------------------------------------------------------------------------------------
// Wheelhouse interior (seen through the windows): a dark room lit only by its screens.

interface InteriorLight {
  p: THREE.Vector3;
  n: THREE.Vector3;
  c: THREE.Color;
  power: number;
}

const SCREEN_N = new THREE.Vector3(0, 0.55, -0.83).normalize();
const INTERIOR_LIGHTS: InteriorLight[] = [
  { p: new THREE.Vector3(0.55, 2.98, 2.3), n: SCREEN_N, c: new THREE.Color(0.55, 0.2, 0.05), power: 0.25 }, // chart plotter (night mode)
  { p: new THREE.Vector3(-0.2, 2.98, 2.3), n: SCREEN_N, c: new THREE.Color(0.62, 0.33, 0.07), power: 0.45 }, // radar (night mode)
  { p: new THREE.Vector3(1.05, 2.95, 2.2), n: SCREEN_N, c: new THREE.Color(0.1, 0.16, 0.4), power: 0.12 }, // echo sounder (dimmed)
  { p: new THREE.Vector3(0.1, 3.92, 1.0), n: new THREE.Vector3(0, -1, 0), c: new THREE.Color(1, 0.06, 0.03), power: 0.15 }, // red night light
  { p: new THREE.Vector3(-1.3, 2.75, 0.05), n: new THREE.Vector3(0, -1, 0), c: new THREE.Color(1, 0.5, 0.18), power: 0.2 }, // shaded chart-table lamp
];

/** Bakes the screens' light into a geometry's vertex colours (radiance = albedo/PI * E). */
function bakeInterior(g: THREE.BufferGeometry, albedo: number): THREE.BufferGeometry {
  const p = g.getAttribute('position');
  const n = g.getAttribute('normal');
  const col = new Float32Array(p.count * 3);
  const P = new THREE.Vector3();
  const N = new THREE.Vector3();
  const d = new THREE.Vector3();
  for (let i = 0; i < p.count; i++) {
    P.fromBufferAttribute(p, i);
    N.fromBufferAttribute(n, i);
    let r = 0.006, gg = 0.008, b = 0.01; // a little light from outside through the glass
    for (const l of INTERIOR_LIGHTS) {
      d.subVectors(P, l.p);
      const r2 = d.lengthSq();
      d.multiplyScalar(1 / Math.sqrt(r2 + 1e-9));
      const e = (l.power * Math.max(0, d.dot(l.n)) * Math.max(0, -d.dot(N))) / (r2 + 0.05);
      r += l.c.r * e;
      gg += l.c.g * e;
      b += l.c.b * e;
    }
    const k = (albedo / Math.PI) * 1.3;
    col[i * 3] = r * k;
    col[i * 3 + 1] = gg * k;
    col[i * 3 + 2] = b * k;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  if (!g.getAttribute('uv')) g.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(p.count * 2), 2));
  return g;
}

/** Polygon (xz) offset inward by d. */
function insetPlan(plan: [number, number][], d: number): [number, number][] {
  const cx = plan.reduce((s, q) => s + q[0], 0) / plan.length;
  const cz = plan.reduce((s, q) => s + q[1], 0) / plan.length;
  const n = plan.length;
  const lines: { px: number; pz: number; ex: number; ez: number }[] = [];
  for (let k = 0; k < n; k++) {
    const [x0, z0] = plan[k];
    const [x1, z1] = plan[(k + 1) % n];
    const ex = x1 - x0, ez = z1 - z0;
    const el = Math.hypot(ex, ez);
    let nx = -ez / el, nz = ex / el;
    if (nx * (cx - x0) + nz * (cz - z0) < 0) {
      nx = -nx;
      nz = -nz;
    }
    lines.push({ px: x0 + nx * d, pz: z0 + nz * d, ex, ez });
  }
  const out: [number, number][] = [];
  for (let k = 0; k < n; k++) {
    const a = lines[(k + n - 1) % n];
    const b = lines[k];
    const den = a.ex * b.ez - a.ez * b.ex;
    const t = ((b.px - a.px) * b.ez - (b.pz - a.pz) * b.ex) / den;
    out.push([a.px + a.ex * t, a.pz + a.ez * t]);
  }
  return out;
}

function buildInterior(planB: [number, number][], planT: [number, number][], y0: number, y1: number, out: THREE.BufferGeometry[], screens: THREE.BufferGeometry[]): void {
  const pb = insetPlan(planB, 0.1);
  const pt = insetPlan(planT, 0.1);
  const fy = y0 + 0.02;
  const cy = y1 - 0.03;
  const cx = pb.reduce((s, q) => s + q[0], 0) / pb.length;
  const cz = pb.reduce((s, q) => s + q[1], 0) / pb.length;
  const nE = pb.length;
  // walls (normals facing into the room)
  for (let k = 0; k < nE; k++) {
    const k1 = (k + 1) % nE;
    const NSd = 8, NY = 8;
    const at = (i: number, j: number): V3 => {
      const s = i / NSd, v = j / NY;
      const bx = pb[k][0] + (pb[k1][0] - pb[k][0]) * s, bz = pb[k][1] + (pb[k1][1] - pb[k][1]) * s;
      const tx = pt[k][0] + (pt[k1][0] - pt[k][0]) * s, tz = pt[k][1] + (pt[k1][1] - pt[k][1]) * s;
      return [bx + (tx - bx) * v, fy + (cy - fy) * v, bz + (tz - bz) * v];
    };
    const g = gridGeo(NSd + 1, NY + 1, at, (x, _y, z) => [cx - x, 0, cz - z]);
    out.push(bakeInterior(g, 0.12));
  }
  // floor and deckhead: rings toward the centre
  for (const [ring, y, up, alb] of [[pb, fy, 1, 0.08], [pt, cy, -1, 0.25]] as [[number, number][], number, number, number][]) {
    const tcx = ring.reduce((s, q) => s + q[0], 0) / ring.length;
    const tcz = ring.reduce((s, q) => s + q[1], 0) / ring.length;
    const pts: [number, number][] = [];
    const SUB = 6;
    for (let k = 0; k < ring.length; k++) {
      const k1 = (k + 1) % ring.length;
      for (let j = 0; j < SUB; j++) {
        const t = j / SUB;
        pts.push([ring[k][0] + (ring[k1][0] - ring[k][0]) * t, ring[k][1] + (ring[k1][1] - ring[k][1]) * t]);
      }
    }
    const R = 6;
    const g = gridGeo(R + 1, pts.length + 1, (i, j) => {
      const q = pts[j % pts.length];
      const t = i / R;
      return [tcx + (q[0] - tcx) * t, y, tcz + (q[1] - tcz) * t];
    }, () => [0, up, 0]);
    out.push(bakeInterior(g, alb));
  }
  // console under the front windows, chart table aft to port
  out.push(bakeInterior(box(2.5, 1.2, 0.42, 0, y0 + 0.6, 2.3).toNonIndexed(), 0.06));
  out.push(bakeInterior(box(0.75, 0.05, 0.6, -1.2, 2.45, 0.15).toNonIndexed(), 0.25));
  out.push(bakeInterior(box(0.7, 0.8, 0.55, -1.2, 2.0, 0.15).toNonIndexed(), 0.05));
  // helmsman standing at the wheel: head and shoulders above the sill, lit from below by the screens
  {
    const body = new THREE.CapsuleGeometry(0.2, 0.75, 4, 10);
    body.scale(1.35, 1, 0.8);
    out.push(bakeInterior(place(body, 0.35, 2.52, 1.75), 0.03));
    const head = new THREE.SphereGeometry(0.115, 12, 8);
    head.scale(0.9, 1.1, 1);
    out.push(bakeInterior(place(head, 0.35, 3.27, 1.8), 0.04));
    const cap = new THREE.SphereGeometry(0.12, 12, 6, 0, Math.PI * 2, 0, Math.PI / 2);
    out.push(bakeInterior(place(cap, 0.35, 3.31, 1.8), 0.04));
  }
  // screens: housings plus emissive faces turned to the helm (up and aft)
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), SCREEN_N);
  const m = new THREE.Matrix4();
  const screenAt = (x: number, y: number, z: number, w: number, h: number, variant: number): void => {
    const c = new THREE.Vector3(x, y, z);
    const hb = new THREE.BoxGeometry(w + 0.06, h + 0.06, 0.07);
    hb.applyMatrix4(m.compose(c.clone().addScaledVector(SCREEN_N, -0.04), q, new THREE.Vector3(1, 1, 1)));
    out.push(bakeInterior(hb.toNonIndexed(), 0.04));
    const pl = new THREE.PlaneGeometry(w, h);
    const uv = pl.getAttribute('uv') as THREE.BufferAttribute;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, (variant + 0.03 + uv.getX(i) * 0.94) / 4, 0.03 + uv.getY(i) * 0.94);
    pl.applyMatrix4(m.compose(c, q, new THREE.Vector3(1, 1, 1)));
    screens.push(pl);
  };
  screenAt(0.55, 2.98, 2.3, 0.44, 0.32, 0);
  screenAt(-0.2, 2.98, 2.3, 0.4, 0.32, 1);
  screenAt(1.05, 2.95, 2.2, 0.3, 0.24, 2);
  screenAt(-0.9, 2.88, 2.25, 0.4, 0.2, 3);
}

// ---------------------------------------------------------------------------------------

export interface BoatDims {
  length: number;
  beam: number;
  draft: number;
  deckY: number;
  bulwarkTopY: number;
  freeboardBow: number;
  freeboardStern: number;
  mass: number;
}

const RHO = 1025;

/** Deck floodlight: aim (boat-local, down and aft at the work deck), cone half-angle and penumbra. */
const LANTERN_AIM = new THREE.Vector3(0, -2.92, -4.53).normalize();
const LANTERN_OUTER = 1.15;
const LANTERN_PENUMBRA = 0.45;
/**
 * Work floods (a pair of ~1 kW heads under the yardarms): aimed down, ~24 deg aft and a little
 * outboard so the wide cones cover the work deck and the sea 0-25 m around the hull.
 */
const FLOOD_AFT = 0.45; // aim: ~24 deg aft of straight down
const FLOOD_TOE = 0.3; // and ~16 deg outboard
const FLOOD_OUTER = 1.12; // ~64 deg half-angle
const FLOOD_PENUMBRA = 0.5;
/**
 * Luminous intensity (cd) of the pair along the axis. Comfort: 400 -> 220 (~-45%) so under the ~5 pm
 * overcast the floods read as working lamps that are on, not as the scene's main lighting.
 */
const FLOOD_CD = 220;

/**
 * Wet-surface extras injected into the boat's physical materials:
 *  - The clearcoat (water film) reflects the lit rain around the boat: the searchlight beam's
 *    single-scattered glow (closest approach of the reflected ray to the beam axis, Gaussian beam
 *    profile, HG phase) and the deck flood's lit cone (point-light airlight integral along the
 *    reflected ray). This is what gives a wet hull its rim highlights at night.
 *  - Optional grime: a brown-grey film and run-off streaks over the lowest ~0.9 m above each
 *    deck (splash zone), rougher where it lies, in boat-local space (boatInvL) so it tiles nowhere.
 */
const SHEEN_VERT_PARS = /* glsl */ `
uniform mat4 uBoatInv;
out vec3 vSheenW;
out vec3 vSheenL;
`;
const SHEEN_VERT = /* glsl */ `
  vSheenW = (modelMatrix * vec4(transformed, 1.0)).xyz;
  vSheenL = (uBoatInv * vec4(vSheenW, 1.0)).xyz;
`;
const SHEEN_FRAG_PARS = /* glsl */ `
in vec3 vSheenW;
in vec3 vSheenL;
uniform vec3 uSpPos;
uniform vec3 uSpDir;
uniform vec3 uSpCol;
uniform vec2 uSpCos;
uniform vec3 uLaPos;
uniform vec3 uLaDir;
uniform vec3 uLaCol;
uniform vec2 uLaCos;
uniform vec3 uFlPos;
uniform vec3 uFlDir;
uniform vec3 uFlCol;
uniform vec2 uFlCos;
uniform float uGlowSigma;
uniform float uLampGlowGain;
uniform float uSheenTime;
uniform float uSheenRain;
uniform mat4 uBoatInv;
float sheenHG(float c, float g) {
  float d = 1.0 + g * g - 2.0 * g * c;
  return (1.0 - g * g) / (12.566371 * d * sqrt(d));
}
// Radiance of the lit rain seen from P along direction R (world).
vec3 boatGlow(vec3 P, vec3 R) {
  vec3 col = vec3(0.0);
  // Searchlight beam.
  vec3 w0 = P - uSpPos;
  float b = dot(R, uSpDir);
  float den = max(1.0 - b * b, 0.02);
  float d = dot(R, w0);
  float e = dot(uSpDir, w0);
  float t = (b * e - d) / den;
  float u = (e - b * d) / den;
  if (t > 0.0 && u > 0.3) {
    float dist = length((P + R * t) - (uSpPos + uSpDir * u));
    float cO = clamp(uSpCos.y, 0.2, 0.9999);
    float tanO = sqrt(1.0 - cO * cO) / cO;
    float rb = u * tanO + 0.12;
    float ph = 0.02 + sheenHG(dot(uSpDir, -R), 0.7);
    col += uSpCol * (uGlowSigma * ph * 2.0 * tanO / (max(u, 1.0) * sqrt(den)) * exp(-dist * dist / (rb * rb)) * exp(-u * 0.008));
  }
  // Deck flood: airlight of a point source along the ray, weighted by its cone.
  vec3 q = uLaPos - P;
  float t0 = dot(q, R);
  float h = sqrt(max(dot(q, q) - t0 * t0, 0.09));
  vec3 cp = P + R * max(t0, 0.0);
  vec3 toC = normalize(cp - uLaPos + vec3(1e-4));
  float cone = 0.035 + 0.965 * smoothstep(uLaCos.x, uLaCos.y, dot(toC, uLaDir));
  float integ = (1.5707963 + atan(t0 / h)) / h;
  col += uLaCol * (uLampGlowGain * uGlowSigma * (0.02 + sheenHG(dot(toC, -R), 0.6)) * cone * integ);
  // Mast work flood: the same airlight integral (no eye-adaptation gain: it is a real kW flood).
  if (dot(uFlCol, vec3(1.0)) > 0.0) {
    vec3 qf = uFlPos - P;
    float tf = dot(qf, R);
    float hf = sqrt(max(dot(qf, qf) - tf * tf, 0.25));
    vec3 cpf = P + R * max(tf, 0.0);
    vec3 toF = normalize(cpf - uFlPos + vec3(1e-4));
    float conef = smoothstep(uFlCos.x, uFlCos.y, dot(toF, uFlDir));
    float integf = (1.5707963 + atan(tf / hf)) / hf;
    col += uFlCol * (uGlowSigma * (0.02 + sheenHG(dot(toF, -R), 0.6)) * conef * integf);
  }
  return col;
}
float sheenH(vec3 p) { return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453); }
float sheenN(vec3 p) {
  vec3 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(sheenH(i), sheenH(i + vec3(1, 0, 0)), f.x), mix(sheenH(i + vec3(0, 1, 0)), sheenH(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(sheenH(i + vec3(0, 0, 1)), sheenH(i + vec3(1, 0, 1)), f.x), mix(sheenH(i + vec3(0, 1, 1)), sheenH(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
float sheenDeckY(float z) {
  if (z < ${Z_STEP.toFixed(3)}) return ${DECK_AFT.toFixed(3)};
  float s = clamp((z - (${Z_STEP.toFixed(3)})) / ${(Z_STEM - Z_STEP).toFixed(3)}, 0.0, 1.0);
  s = s * s * (3.0 - 2.0 * s);
  return 1.72 + 0.5 * pow(s, 1.3);
}
`;
const SHEEN_GRIME = /* glsl */ `
  float boatGrime = 0.0;
#ifdef BOAT_GRIME
  {
    vec3 lp = vSheenL;
    float n = sheenN(lp * vec3(2.5, 1.1, 2.5)) * 0.6 + sheenN(lp * 8.0 + 3.1) * 0.4;
    float gh = lp.y - sheenDeckY(lp.z);
    float g = (1.0 - smoothstep(0.0, 0.9, gh + 0.35 * (n - 0.5))) * (0.4 + 0.6 * n);
    // run-off streaks: long vertical cells
    float run = smoothstep(0.62, 0.92, sheenN(vec3((lp.x + lp.z) * 6.0, lp.y * 0.35, lp.x * 2.0)));
    g = max(g, run * 0.4 * (1.0 - smoothstep(1.2, 3.0, gh)));
    // Weeps under the wheelhouse windows and the roof's drip edge: streaky, some of them rust.
    float wh = step(-0.4, lp.z) * step(lp.z, 3.5) * step(abs(lp.x), 1.85);
    float under = smoothstep(2.1, 2.9, lp.y) * (1.0 - smoothstep(2.93, 2.97, lp.y))
                + smoothstep(3.3, 3.95, lp.y) * (1.0 - smoothstep(3.96, 3.99, lp.y)) * 0.7;
    float weep = smoothstep(0.5, 0.82, sheenN(vec3((lp.x - lp.z) * 9.0, lp.y * 0.5, 1.7))) * under * wh;
    float rustW = weep * step(0.55, sheenN(vec3((lp.x - lp.z) * 2.0, 0.3, 5.0)));
    // Soot down the exhaust stack and on the roof aft of it.
    float soot = smoothstep(4.3, 5.2, lp.y) * (1.0 - smoothstep(0.25, 0.9, length(lp.xz - vec2(1.22, -0.55))));
    // Old paint: large blotches of yellowed, chalky white.
    float age = sheenN(lp * 0.9 + 7.0);
    // Roof and other flats up top: trodden dirt, soot fall-out and green algae in the corners.
    float roof = smoothstep(4.06, 4.1, lp.y) * (1.0 - smoothstep(4.14, 4.18, lp.y));
    float rd = roof * (0.35 + 0.65 * sheenN(lp * vec3(1.6, 0.0, 1.6) + 2.0)) * (0.6 + 0.4 * sheenN(lp * 7.0));
    float rim = roof * smoothstep(1.3, 1.75, abs(lp.x));
    g = max(g, rd * 0.75);
    boatGrime = max(g, weep * 0.6);
    diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.55, 0.6, 0.45), rim * 0.6);
    diffuseColor.rgb *= mix(vec3(1.0), vec3(0.84, 0.8, 0.68), smoothstep(0.3, 0.8, age) * 0.85);
    diffuseColor.rgb *= 0.88 + 0.12 * sheenN(lp * 3.7 + 1.3);
    diffuseColor.rgb *= mix(vec3(1.0), vec3(0.52, 0.47, 0.39), g * 0.8);
    diffuseColor.rgb *= mix(vec3(1.0), vec3(0.5, 0.46, 0.4), weep * 0.75);
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.32, 0.12, 0.04), rustW * 0.55);
    diffuseColor.rgb *= 1.0 - 0.75 * soot;
  }
#endif
`;
// Rain on the wet paint (clearcoat normal only): rivulets meandering down vertical faces with beads
// sliding along them, and impact rings on upward-facing surfaces. Branch-free (derivatives below).
const SHEEN_RAINFILM = /* glsl */ `
#ifdef USE_CLEARCOAT
  {
    vec3 nW = normalize((vec4(clearcoatNormal, 0.0) * viewMatrix).xyz);
    vec3 nL = normalize(mat3(uBoatInv) * nW);
    vec3 lp = vSheenL;
    float vert = 1.0 - smoothstep(0.45, 0.7, abs(nL.y));
    float hz = lp.x + lp.z;
    // Rivulets: contour lines of a vertically stretched noise (thin meandering ridges), only in
    // some lanes, with beads of water running down them.
    float lane = smoothstep(0.5, 0.78, sheenN(vec3(hz * 3.0, lp.y * 0.5, 3.0)));
    float rn = sheenN(vec3(hz * 8.0 + 0.4 * sin(lp.y * 2.3), lp.y * 0.7, 0.0));
    float ridge = 1.0 - abs(2.0 * rn - 1.0);
    ridge *= ridge; ridge *= ridge;
    float bead = smoothstep(0.55, 0.9, sheenN(vec3(hz * 8.0, lp.y * 5.0 + uSheenTime * 2.6, 1.0)));
    float hf = vert * lane * ridge * (0.4 + 0.6 * bead) * 0.0012;
    // Impacts on upward faces: sparse expanding rings, two staggered layers.
    float upF = smoothstep(0.6, 0.85, nL.y);
    vec2 c = lp.xz * 9.0;
    vec2 ci = floor(c);
    float ph = fract(uSheenTime * 2.3 + sheenH(vec3(ci, 1.0)) * 7.0);
    float rr = length(fract(c) - 0.5 - (vec2(sheenH(vec3(ci, 3.1)), sheenH(vec3(ci, 7.7))) - 0.5) * 0.4);
    float ring = sin((rr - ph * 0.5) * 60.0) * exp(-rr * 9.0) * (1.0 - ph);
    vec2 c2 = lp.xz * 13.0 + 0.37;
    vec2 ci2 = floor(c2);
    float ph2 = fract(uSheenTime * 2.9 + sheenH(vec3(ci2, 5.0)) * 7.0);
    float rr2 = length(fract(c2) - 0.5);
    ring += sin((rr2 - ph2 * 0.4) * 80.0) * exp(-rr2 * 12.0) * (1.0 - ph2);
    float h = (hf + upF * ring * 0.0012) * uSheenRain;
    vec3 dpx = dFdx(-vViewPosition);
    vec3 dpy = dFdy(-vViewPosition);
    vec3 r1 = cross(dpy, clearcoatNormal);
    vec3 r2 = cross(clearcoatNormal, dpx);
    float det = dot(dpx, r1);
    vec3 grad = sign(det) * (dFdx(h) * r1 + dFdy(h) * r2);
    // Fade with distance: once a rivulet is sub-pixel the derivatives are noise, not detail.
    float px = length(dpx) + length(dpy);
    grad *= 1.0 - smoothstep(0.015, 0.06, px);
    clearcoatNormal = normalize(abs(det) * clearcoatNormal - grad);
  }
#endif
`;
const SHEEN_ROUGH = /* glsl */ `
  roughnessFactor = mix(roughnessFactor, 0.85, boatGrime * 0.6);
`;
const SHEEN_LIGHT = /* glsl */ `
#ifdef USE_CLEARCOAT
  {
    vec3 Rv = reflect(-geometryViewDir, geometryClearcoatNormal);
    vec3 Rw = normalize((vec4(Rv, 0.0) * viewMatrix).xyz);
    clearcoatSpecularIndirect += boatGlow(vSheenW, Rw) * EnvironmentBRDF(geometryClearcoatNormal, geometryViewDir, material.clearcoatF0, material.clearcoatF90, material.clearcoatRoughness);
  }
#endif
`;

/** A lamp for wet-air halo rendering (boat-local). */
export interface BoatLamp {
  /** Position, boat-local (m). */
  pos: THREE.Vector3;
  /** Centre of the lit sector, boat-local unit vector. */
  dir: THREE.Vector3;
  /** Cosine of the sector half-angle (-2 = all-round). */
  cosHalf: number;
  /** Linear colour (max channel 1). */
  color: THREE.Color;
  /** Luminous intensity (cd); colour × intensity is the irradiance at 1 m. */
  intensity: number;
  /** True for the deck lantern (shadowed by the wheelhouse via lanternVis). */
  lantern: boolean;
}

export class BoatModel {
  readonly group = new THREE.Group();
  readonly deckMask: THREE.Mesh;
  readonly probes: THREE.Vector3[] = [];
  readonly probeAreas: number[] = [];
  /** Column height (m) above each probe that still displaces water (up to the local deck). */
  readonly probeMaxDepth: number[] = [];
  /** Local rise of the hull bottom/flare at each probe (dy/dz): how hard forward speed drives it into the water. */
  readonly probeRake: number[] = [];
  /** Local centre of gravity (below the deck, over the centre of buoyancy). */
  readonly cg = new THREE.Vector3();
  /** Displaced volume at the design waterline (m^3) and waterplane area (m^2). */
  readonly displacement: number;
  readonly waterplaneArea: number;
  readonly dims: BoatDims;
  readonly bowSprayPoints: THREE.Vector3[] = [];
  readonly deckEdgePoints: THREE.Vector3[] = [];
  /** Topside points just above the design waterline (boat-local), for hull run-up / shedding spray. */
  readonly hullSidePoints: THREE.Vector3[] = [];
  /** Outward unit normals (boat-local, horizontal) matching hullSidePoints. */
  readonly hullSideNormals: THREE.Vector3[] = [];
  /**
   * Work deck inside the bulwarks (boat-local): from just inside the transom to the fo'c'sle
   * break, deck height at the side, centreline camber and the inner bulwark half-width at z.
   */
  readonly workDeck = {
    z0: Z_TR + T_BUL + 0.02,
    z1: Z_STEP - 0.02,
    y: DECK_AFT,
    camber: CAMBER_AFT,
    halfWidth: (z: number): number => Math.max(hbAt(section(z), DECK_AFT + 0.05) - T_BUL, 0.05),
  };
  /** Navigation lights and the deck lantern, for the rain-halo pass (the searchlight uses lighting.spot*). */
  readonly lamps: BoatLamp[] = [];
  /** Deck floodlight (aimed down/aft at the work deck); `lanternSpill` is the light around its shade. */
  readonly lantern: THREE.SpotLight;
  readonly lanternSpill: THREE.PointLight;
  readonly searchlight: THREE.SpotLight;
  /**
   * Work flood (deck and the sea around the hull). A proxy carrying the pair's combined intensity,
   * colour, mean position/aim and cone, mirrored into lighting.flood*; set its intensity (or
   * `floodOn`) to drive both heads.
   */
  readonly workFlood: THREE.SpotLight;
  /** The two real heads (port, starboard) that light the boat's own materials. */
  readonly floodHeads: THREE.SpotLight[];
  /** Work floods switched on. */
  floodOn = true;
  /** Searchlight aim relative to straight ahead (radians); applied in update(). */
  searchYaw = 0;
  searchPitch = -0.07;
  /** Rudder deflection -1..1 for the visible rudder blade (set from input). */
  rudder = 0;

  readonly materials: THREE.Material[] = [];
  private radar = new THREE.Group();
  private prop = new THREE.Group();
  private rudderPivot = new THREE.Group();
  private searchPivot = new THREE.Group();
  private whips: THREE.Object3D[] = [];
  private glassMat: THREE.MeshPhysicalMaterial;
  private screenMat: THREE.MeshBasicMaterial;
  private runnelTex: THREE.Texture;
  private runnelSlant = 0;
  private runnelFlow = 0;
  /** Sidelight and stern-light sources that light the boat's own gear. */
  readonly navLights: THREE.Light[] = [];
  /** Light bounced back onto the transom and quarters by the flood-lit water astern. */
  readonly sternBounce: THREE.PointLight;
  /** The lamps that cast shadows: the two flood heads and the deck lantern (see syncShadows). */
  readonly shadowLamps: THREE.SpotLight[];
  private propSpeed = 0;
  /**
   * Scattering coefficient (1/m) of the rain and spray around the boat that the wet paint reflects
   * (the same air LampHalos.sigma lights; spray makes it denser than the open-air beam value).
   */
  readonly glowSigma = { value: 0.007 };
  /** Gain on the deck flood's lit-rain glow (the eye adapts to it; see Rain.lampGain). */
  readonly lampGlowGain = { value: 5 };
  /** Rain on the paint (0..1; set from rain.intensity): rivulets and impact rings in the clearcoat. */
  readonly rain = { value: 0.85 };
  private readonly sheenTime = { value: 0 };
  private tmpA = new THREE.Vector3();
  private tmpB = new THREE.Vector3();

  constructor() {
    this.group.name = 'boat';
    const stations = hullStations();
    const secs = stations.map((z) => section(z));

    // ---------------- textures & materials
    const hullT = makeHullTextures({
      sheerAt: (z) => sheerY.at(z),
      deckAt,
      freeingPorts: [-6.05, -4.75, -3.45, -2.15].map((z) => ({ z, w: 0.5, h: 0.24 })),
      scuppers: [-6.6, -5.4, -4.1, -2.8, -1.5, 0.2, 1.8, 3.4],
      hawse: { z: 5.95, y: 2.3 },
      fenders: [-5.2, -3.0, -0.8, 1.6],
      haulerZ: -1.4,
      name: 'KESTREL',
      reg: 'SP 117',
    });
    const paintT = makePaintTextures(11, 0.5);
    const bulT = makePaintTextures(23, 0.85);
    const deckT = makeDeckTextures();
    const sheen = (m: THREE.MeshPhysicalMaterial, grime: boolean): void => {
      if (grime) m.defines = { ...(m.defines ?? {}), BOAT_GRIME: '' };
      m.onBeforeCompile = (sh) => {
        Object.assign(sh.uniforms, {
          uBoatInv: lighting.boatInvL,
          uSpPos: lighting.spotPos,
          uSpDir: lighting.spotDir,
          uSpCol: lighting.spotColor,
          uSpCos: lighting.spotCos,
          uLaPos: lighting.lanternPos,
          uLaDir: lighting.lanternDir,
          uLaCol: lighting.lanternColor,
          uLaCos: lighting.lanternCos,
          uFlPos: lighting.floodPos,
          uFlDir: lighting.floodDir,
          uFlCol: lighting.floodColor,
          uFlCos: lighting.floodCos,
          uGlowSigma: this.glowSigma,
          uLampGlowGain: this.lampGlowGain,
          uSheenTime: this.sheenTime,
          uSheenRain: this.rain,
        });
        sh.vertexShader = sh.vertexShader
          .replace('#include <common>', '#include <common>\n' + SHEEN_VERT_PARS)
          .replace('#include <project_vertex>', '#include <project_vertex>\n' + SHEEN_VERT);
        sh.fragmentShader = sh.fragmentShader
          .replace('#include <common>', '#include <common>\n' + SHEEN_FRAG_PARS)
          .replace('#include <map_fragment>', '#include <map_fragment>\n' + SHEEN_GRIME)
          .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\n' + SHEEN_ROUGH)
          .replace('#include <clearcoat_normal_fragment_maps>', '#include <clearcoat_normal_fragment_maps>\n' + SHEEN_RAINFILM)
          .replace('#include <lights_fragment_end>', '#include <lights_fragment_end>\n' + SHEEN_LIGHT);
      };
      m.customProgramCacheKey = () => (grime ? 'boatSheenGrime' : 'boatSheen');
    };
    const phys = (maps: MaterialMaps | null, p: THREE.MeshPhysicalMaterialParameters, grime = false): THREE.MeshPhysicalMaterial => {
      const m = new THREE.MeshPhysicalMaterial({
        roughness: 1,
        metalness: 0,
        clearcoat: 1,
        clearcoatRoughness: 0.1,
        ...(maps ? { map: maps.map, roughnessMap: maps.orm, clearcoatMap: maps.orm, normalMap: maps.normal } : {}),
        ...p,
      });
      sheen(m, grime);
      this.materials.push(m);
      return m;
    };
    const hullMat = phys(hullT, { color: new THREE.Color(0.8, 0.8, 0.8), normalScale: new THREE.Vector2(0.7, 0.7), clearcoatRoughness: 0.08 });
    const paintMat = phys(paintT, { color: new THREE.Color(0.8, 0.79, 0.75), normalScale: new THREE.Vector2(0.18, 0.18) }, true);
    const bulMat = phys(bulT, { color: new THREE.Color(0.66, 0.66, 0.63), normalScale: new THREE.Vector2(0.5, 0.5) }, true);
    const deckMat = phys(deckT, { color: new THREE.Color(0.48, 0.48, 0.47), normalScale: new THREE.Vector2(0.5, 0.5), clearcoatRoughness: 0.03 }); // awash: darkened, glossy
    const darkMat = phys(bulT, { color: new THREE.Color(0.06, 0.06, 0.065), normalScale: new THREE.Vector2(0.3, 0.3), clearcoat: 0.7 });
    const metalMat = phys(null, { color: new THREE.Color(0.5, 0.5, 0.48), metalness: 0.85, roughness: 0.38, clearcoat: 0.3 });
    const rubberMat = phys(null, { color: new THREE.Color(0.022, 0.022, 0.022), roughness: 0.75, clearcoat: 0.5, clearcoatRoughness: 0.25 });
    const orangeMat = phys(null, { color: new THREE.Color(0.75, 0.12, 0.02), roughness: 0.5, clearcoat: 1 });
    const ropeMat = phys(null, { color: new THREE.Color(0.34, 0.28, 0.09), roughness: 0.85, clearcoat: 0.25, clearcoatRoughness: 0.4 });
    // Loose gear (buoys, fish boxes, a drum): per-vertex colour carries each item's paint and wear.
    const gearMat = phys(null, { color: new THREE.Color(1, 1, 1), vertexColors: true, roughness: 0.55, clearcoat: 0.9, clearcoatRoughness: 0.12 });
    const bronzeMat = phys(null, { color: new THREE.Color(0.55, 0.36, 0.18), metalness: 1, roughness: 0.35, clearcoat: 0 });
    const blackMat = phys(null, { color: new THREE.Color(0.012, 0.012, 0.014), roughness: 0.45, clearcoat: 0.8 });
    const netTex = makeNetTexture();
    netTex.repeat.set(1, 1);
    const netMat = phys(null, {
      color: new THREE.Color(0.06, 0.16, 0.13),
      map: netTex,
      alphaTest: 0.5,
      side: THREE.DoubleSide,
      roughness: 0.7,
      clearcoat: 0.4,
    });
    // Wet wheelhouse glass: a clear pane (the dark room behind it shows through) carrying beaded
    // drops and runnels that catch the lamps and the sky. Blended as "add reflection, attenuate what
    // is behind": colour is not scaled by opacity, the room behind is scaled by (1 - opacity).
    const rainT = makeGlassRainTextures();
    // Glass UVs span ~0.21 in u and 1 in v per pane (~0.9 x 0.8 m): ~0.4 m per texture tile.
    for (const t of [rainT.drops, rainT.rough, rainT.runnels]) t.repeat.set(10.5, 2.0);
    this.runnelTex = rainT.runnels;
    this.runnelSlant = rainT.slant;
    this.glassMat = phys(null, {
      color: new THREE.Color(0.02, 0.02, 0.02),
      roughness: 1,
      roughnessMap: rainT.rough,
      normalMap: rainT.drops,
      normalScale: new THREE.Vector2(0.8, 0.8),
      specularIntensity: 0.6,
      clearcoat: 1,
      clearcoatRoughness: 0.03,
      clearcoatNormalMap: rainT.runnels,
      clearcoatNormalScale: new THREE.Vector2(0.7, 0.7),
      transparent: true,
      opacity: 0.2,
      premultipliedAlpha: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    const transomT = makeTransomTextures({
      halfBeam: beamS.at(Z_TR),
      yBottom: keelY.at(Z_TR),
      yTop: sheerY.at(Z_TR),
      drains: [1.15, -1.15],
      drainY: DECK_AFT + 0.06,
      name: 'KESTREL',
      port: 'SP 117',
    });
    const transomMat = phys(transomT, { color: new THREE.Color(0.8, 0.8, 0.8), normalScale: new THREE.Vector2(0.7, 0.7), clearcoatRoughness: 0.08 });
    // Wheelhouse interior: unlit, its light baked into vertex colours from the screens (the only
    // light in a wheelhouse at night). Screens use the electronics texture as emitters.
    const interiorMat = new THREE.MeshBasicMaterial({ vertexColors: true });
    this.materials.push(interiorMat);
    this.screenMat = new THREE.MeshBasicMaterial({ map: makeWindowGlowTexture(), color: new THREE.Color(1.6, 1.6, 1.6) }); // dimmed for night watch
    this.materials.push(this.screenMat);
    const glowMat = (r: number, g: number, b: number, k: number): THREE.MeshBasicMaterial => {
      const m = new THREE.MeshBasicMaterial({ color: new THREE.Color(r * k, g * k, b * k) });
      this.materials.push(m);
      return m;
    };
    // Navigation lights: a real lens has a sharp cut-off at the edge of its COLREG arc (a few
    // degrees). The emitter is masked by the camera's bearing from the lamp in the lamp's sector,
    // so a sidelight goes dark from astern and the stern light from ahead.
    const sectorMat = (r: number, g: number, b: number, k: number, dirL: THREE.Vector3, cosHalf: number): THREE.MeshBasicMaterial => {
      const m = glowMat(r, g, b, k);
      const uSecDir = { value: dirL.clone().normalize() };
      const uSecCos = { value: cosHalf };
      m.onBeforeCompile = (sh) => {
        sh.uniforms.uSecDir = uSecDir;
        sh.uniforms.uSecCos = uSecCos;
        sh.vertexShader = sh.vertexShader
          .replace('#include <common>', '#include <common>\nout vec3 vSecW;\nout vec3 vSecD;\nuniform vec3 uSecDir;')
          .replace('#include <project_vertex>', '#include <project_vertex>\n  vSecW = (modelMatrix * vec4(transformed, 1.0)).xyz;\n  vSecD = normalize(mat3(modelMatrix) * uSecDir);');
        sh.fragmentShader = sh.fragmentShader
          .replace('#include <common>', '#include <common>\nin vec3 vSecW;\nin vec3 vSecD;\nuniform float uSecCos;')
          .replace(
            '#include <opaque_fragment>',
            `#include <opaque_fragment>
  {
    float cs = dot(normalize(cameraPosition - vSecW), normalize(vSecD));
    // ~2 deg cut-off; outside the arc only the lit edge of the lens and its screen remain.
    gl_FragColor.rgb *= 0.004 + 0.996 * smoothstep(uSecCos - 0.03, uSecCos + 0.012, cs);
  }`,
          );
      };
      m.customProgramCacheKey = () => 'navSector';
      return m;
    };
    const SIDE_A = (56.25 * Math.PI) / 180;
    const redLamp = sectorMat(1, 0.015, 0.008, 14, new THREE.Vector3(Math.sin(SIDE_A), 0, Math.cos(SIDE_A)), Math.cos(SIDE_A));
    const greenLamp = sectorMat(0.02, 1, 0.35, 10, new THREE.Vector3(-Math.sin(SIDE_A), 0, Math.cos(SIDE_A)), Math.cos(SIDE_A));
    const mastLamp = sectorMat(1, 0.86, 0.68, 18, new THREE.Vector3(0, 0, 1), Math.cos((112.5 * Math.PI) / 180));
    const sternLamp = sectorMat(1, 0.86, 0.68, 18, new THREE.Vector3(0, 0, -1), Math.cos((67.5 * Math.PI) / 180));
    const lanternGlass = glowMat(1, 0.46, 0.15, 25); // ~3000 K halogen, linear
    const searchLens = glowMat(1, 0.97, 0.92, 150);

    const L = {
      hull: [] as THREE.BufferGeometry[],
      bul: [] as THREE.BufferGeometry[],
      deck: [] as THREE.BufferGeometry[],
      paint: [] as THREE.BufferGeometry[],
      dark: [] as THREE.BufferGeometry[],
      metal: [] as THREE.BufferGeometry[],
      rubber: [] as THREE.BufferGeometry[],
      orange: [] as THREE.BufferGeometry[],
      rope: [] as THREE.BufferGeometry[],
      gear: [] as THREE.BufferGeometry[],
      black: [] as THREE.BufferGeometry[],
      net: [] as THREE.BufferGeometry[],
      glass: [] as THREE.BufferGeometry[],
      transom: [] as THREE.BufferGeometry[],
      interior: [] as THREE.BufferGeometry[],
      screen: [] as THREE.BufferGeometry[],
    };

    // ---------------- hull shell (both sides)
    const NS = 44;
    const rs = secs.map((s) => resample(s, NS));
    for (const side of [1, -1]) {
      L.hull.push(
        gridGeo(
          stations.length,
          NS + 1,
          (i, j) => [side * rs[i][j * 2], rs[i][j * 2 + 1], stations[i]],
          (_x, _y, _z) => [side, 0, 0],
          (x, y, z) => [hullU(Math.sign(x) || side, z), hullV(y)],
        ),
      );
    }
    // transom: cambered (a shallow pillow, deepest at the centre, flush with the shell at its edges)
    // so the lamps and the sky give it a gradient instead of one flat value; its own plating
    // texture carries the name, the deck drains and their rust runs.
    const transomHB = beamS.at(Z_TR);
    const transomTop = sheerY.at(Z_TR);
    const transomBot = keelY.at(Z_TR);
    {
      const r0 = rs[0];
      const ring: number[][] = [];
      for (let j = NS; j >= 0; j--) ring.push([-r0[j * 2], r0[j * 2 + 1]]);
      for (let j = 1; j <= NS; j++) ring.push([r0[j * 2], r0[j * 2 + 1]]);
      const yc = (transomBot + transomTop) / 2;
      const ts = [0, 0.2, 0.4, 0.58, 0.72, 0.84, 0.93, 1];
      const pos: number[] = [];
      const uv: number[] = [];
      const nR = ring.length;
      for (const t of ts) {
        const bulge = 0.06 * (1 - t * t);
        for (const [x0, y0] of ring) {
          const x = x0 * t;
          const y = yc + (y0 - yc) * t;
          pos.push(x, y, Z_TR - bulge);
          uv.push((transomHB - x) / (2 * transomHB), (y - transomBot) / (transomTop - transomBot));
        }
      }
      const idx: number[] = [];
      for (let i = 0; i < ts.length - 1; i++) {
        for (let k = 0; k < nR; k++) {
          const k1 = (k + 1) % nR;
          const a = i * nR + k, b = i * nR + k1, c = (i + 1) * nR + k, d = (i + 1) * nR + k1;
          idx.push(a, c, d, a, d, b);
        }
      }
      orient(pos, idx, () => [0, 0, -1]);
      L.transom.push(makeGeo(pos, idx, uv));
    }
    // transom fittings: rubber D-fenders down both quarters, a central fender plate, drain lips,
    // a boarding ladder and the towing eye.
    {
      const secT = secs[0];
      for (const side of [1, -1]) {
        const pts: THREE.Vector3[] = [];
        for (let k = 0; k <= 8; k++) {
          const y = 0.25 + (k / 8) * (transomTop - 0.12 - 0.25);
          pts.push(new THREE.Vector3(side * (hbAt(secT, y) - 0.03), y, Z_TR - 0.035));
        }
        L.rubber.push(tube(pts, 0.065, 8));
        L.black.push(box(0.16, 0.07, 0.06, side * 1.15, DECK_AFT + 0.06, Z_TR - 0.015));
      }
      L.rubber.push(box(0.34, transomTop - 0.75, 0.14, 0, (transomTop + 0.65) / 2 - 0.05, Z_TR - 0.08));
      for (const x of [1.42, 1.78]) L.metal.push(rod(new THREE.Vector3(x, 0.3, Z_TR - 0.08), new THREE.Vector3(x, transomTop - 0.05, Z_TR - 0.06), 0.018, 6));
      for (let k = 0; k < 5; k++) {
        const y = 0.45 + k * 0.3;
        L.metal.push(rod(new THREE.Vector3(1.42, y, Z_TR - 0.08), new THREE.Vector3(1.78, y, Z_TR - 0.08), 0.014, 5));
      }
      L.dark.push(place(new THREE.TorusGeometry(0.09, 0.025, 6, 14), 0.75, transomTop - 0.3, Z_TR - 0.03, 0, 0, 0));
      L.dark.push(place(new THREE.TorusGeometry(0.09, 0.025, 6, 14), -0.75, transomTop - 0.3, Z_TR - 0.03, 0, 0, 0));
    }

    // ---------------- bulwarks (inner faces), cap rail, decks
    const zIn = Z_TR + T_BUL;
    const iStep = stations.indexOf(Z_STEP);
    const iIn = stations.indexOf(zIn);
    const xin = (i: number, y: number): number => Math.max(hbAt(secs[i], y) - T_BUL, 0.004);
    const NB = 6;
    for (const side of [1, -1]) {
      for (const [i0, i1, fwd] of [[iIn, iStep, false], [iStep, stations.length - 1, true]] as [number, number, boolean][]) {
        L.bul.push(
          gridGeo(
            i1 - i0 + 1,
            NB + 1,
            (i, j) => {
              const ii = i0 + i;
              const z = stations[ii];
              const yb = fwd ? deckFwd(z) : DECK_AFT;
              const y = yb + ((sheerY.at(z) - yb) * j) / NB;
              return [side * xin(ii, y), y, z];
            },
            () => [-side, 0, 0],
          ),
        );
      }
      // cap rail
      L.bul.push(
        gridGeo(
          stations.length,
          2,
          (i, j) => {
            const z = stations[i];
            const S = sheerY.at(z);
            const x = j === 0 ? Math.max(beamS.at(z) - T_BUL, 0.004) : beamS.at(z);
            return [side * x, S, z];
          },
          () => [0, 1, 0],
        ),
      );
    }
    // transom bulwark inner face + cap across the stern
    {
      const S = sheerY.at(zIn);
      L.bul.push(
        gridGeo(NB + 1, 9, (i, j) => {
          const y = DECK_AFT + ((S - DECK_AFT) * i) / NB;
          const x = xin(iIn, y) * (j / 4 - 1);
          return [x, y, zIn];
        }, () => [0, 0, 1]),
      );
      const xs = Math.max(beamS.at(Z_TR) - T_BUL, 0.004);
      L.bul.push(gridGeo(2, 2, (i, j) => [(j * 2 - 1) * xs, sheerY.at(Z_TR + i * T_BUL), Z_TR + i * T_BUL], () => [0, 1, 0]));
    }
    // decks
    const NX = 12;
    L.deck.push(
      gridGeo(iStep - iIn + 1, NX + 1, (i, j) => {
        const ii = iIn + i;
        const u = (j / NX) * 2 - 1;
        return [u * xin(ii, DECK_AFT), DECK_AFT + CAMBER_AFT * (1 - u * u), stations[ii]];
      }, () => [0, 1, 0]),
    );
    L.deck.push(
      gridGeo(stations.length - iStep, NX + 1, (i, j) => {
        const ii = iStep + i;
        const z = stations[ii];
        const u = (j / NX) * 2 - 1;
        const yd = deckFwd(z);
        return [u * xin(ii, yd), yd + CAMBER_FWD * (1 - u * u), z];
      }, () => [0, 1, 0]),
    );
    // fo'c'sle break bulkhead (faces aft)
    L.paint.push(
      gridGeo(5, NX + 1, (i, j) => {
        const u = (j / NX) * 2 - 1;
        const v = i / 4;
        const yTop = deckFwd(Z_STEP) + CAMBER_FWD * (1 - u * u);
        const y = DECK_AFT + (yTop - DECK_AFT) * v;
        const yRef = DECK_AFT + (deckFwd(Z_STEP) - DECK_AFT) * v;
        return [u * xin(iStep, yRef), y, Z_STEP];
      }, () => [0, 0, -1]),
    );
    // inner freeing-port flaps (dark rectangles on the inside of the bulwark)
    for (const side of [1, -1]) {
      for (const z of [-6.05, -4.75, -3.45, -2.15]) {
        const sec = section(z);
        const x = hbAt(sec, DECK_AFT + 0.15) - T_BUL - 0.01;
        L.black.push(box(0.03, 0.24, 0.5, side * x, DECK_AFT + 0.15, z));
      }
    }

    // ---------------- keel, skeg, stem bar, rubbing strakes
    const keelBot = new Pchip([[-6.3, -1.6], [-3, -1.56], [1, -1.42], [3.4, -1.18], [4.7, -0.9]]);
    {
      const ringsB: THREE.Vector3[][] = [];
      for (let k = 0; k <= 24; k++) {
        const z = -6.3 + (k / 24) * (4.7 + 6.3);
        const yb = keelBot.at(z);
        const yt = keelY.at(z) + 0.25;
        const w = 0.1 * (k === 24 ? 0.3 : 1);
        ringsB.push([new THREE.Vector3(-w, yt, z), new THREE.Vector3(w, yt, z), new THREE.Vector3(w * 0.7, yb, z), new THREE.Vector3(-w * 0.7, yb, z)]);
      }
      const pos: number[] = [];
      const idx: number[] = [];
      for (let k = 0; k < ringsB.length; k++) for (const p of ringsB[k]) pos.push(p.x, p.y, p.z);
      for (let k = 0; k < ringsB.length - 1; k++) {
        for (let e = 0; e < 4; e++) {
          const a = k * 4 + e;
          const b = k * 4 + ((e + 1) % 4);
          const c = (k + 1) * 4 + e;
          const d = (k + 1) * 4 + ((e + 1) % 4);
          idx.push(a, c, d, a, d, b);
        }
      }
      // end caps
      idx.push(0, 1, 2, 0, 2, 3);
      const last = (ringsB.length - 1) * 4;
      idx.push(last, last + 2, last + 1, last, last + 3, last + 2);
      orient(pos, idx, (x, y, z) => [x, y - (keelBot.at(z) + keelY.at(z)) / 2, 0]);
      const kn = makeGeo(pos, idx).toNonIndexed();
      kn.computeVertexNormals();
      kn.setIndex([...Array(kn.getAttribute('position').count).keys()]);
      L.hull.push(hullUV(kn));
    }
    // skeg shoe under the rudder
    L.hull.push(hullUV(box(0.14, 0.08, 0.75, 0, -1.56, -6.62)));
    // stem bar
    {
      const pts: THREE.Vector3[] = [];
      for (let k = 0; k <= 30; k++) {
        const y = -0.5 + (k / 30) * (sheerY.at(Z_STEM) + 0.5);
        pts.push(new THREE.Vector3(0, y, stemZ(y) + 0.01));
      }
      L.hull.push(hullUV(tube(pts, 0.045, 8)));
    }
    // rubbing strake (at deck level) and gunwale bar (at the sheer)
    for (const side of [1, -1]) {
      const strake: THREE.Vector3[] = [];
      const gun: THREE.Vector3[] = [];
      for (let k = 0; k <= 40; k++) {
        const z = Z_TR + 0.02 + (k / 40) * (6.55 - Z_TR);
        const sec = section(z);
        const yr = sheerY.at(z) - 1.0;
        strake.push(new THREE.Vector3(side * (hbAt(sec, yr) + 0.03), yr, z));
      }
      for (let k = 0; k <= 60; k++) {
        const z = Z_TR + 0.01 + (k / 60) * (Z_STEM - 0.02 - Z_TR);
        gun.push(new THREE.Vector3(side * (beamS.at(z) - 0.01), sheerY.at(z) - 0.03, z));
      }
      L.hull.push(hullUV(tube(strake, 0.065, 8)));
      L.hull.push(hullUV(tube(gun, 0.045, 8)));
    }
    // aft gunwale across the transom
    {
      const S = sheerY.at(Z_TR);
      const b = beamS.at(Z_TR);
      L.hull.push(hullUV(rod(new THREE.Vector3(-b, S - 0.03, Z_TR - 0.01), new THREE.Vector3(b, S - 0.03, Z_TR - 0.01), 0.045)));
      L.hull.push(hullUV(rod(new THREE.Vector3(-b + 0.05, S - 1.0, Z_TR - 0.03), new THREE.Vector3(b - 0.05, S - 1.0, Z_TR - 0.03), 0.065)));
    }

    // ---------------- wheelhouse
    const WH_Y0 = 1.6;
    const WH_Y1 = 3.98;
    const ROOF = 4.12;
    const planB: [number, number][] = [[1.72, -0.35], [1.72, 2.35], [0.95, 2.95], [-0.95, 2.95], [-1.72, 2.35], [-1.72, -0.35]];
    const planT: [number, number][] = [[1.66, -0.35], [1.66, 2.47], [0.92, 3.2], [-0.92, 3.2], [-1.66, 2.47], [-1.66, -0.35]];
    const ringB = planB.map(([x, z]) => new THREE.Vector3(x, WH_Y0, z));
    const ringT = planT.map(([x, z]) => new THREE.Vector3(x, WH_Y1, z));
    L.paint.push(slab([[1.8, -0.95], [1.8, 2.55], [1.0, 3.45], [-1.0, 3.45], [-1.8, 2.55], [-1.8, -0.95]], WH_Y1, ROOF));
    // drip rail / roof edge trim
    L.dark.push(slab([[1.82, -0.97], [1.82, 2.56], [1.01, 3.47], [-1.01, 3.47], [-1.82, 2.56], [-1.82, -0.97]], WH_Y1 - 0.025, WH_Y1 + 0.005));
    // window helper on facet k (from vertex k to k+1), s0..s1 along the facet, y0..y1
    const facetPoint = (k: number, s: number, y: number, out: THREE.Vector3): THREE.Vector3 => {
      const b0 = ringB[k], b1 = ringB[(k + 1) % 6], t0 = ringT[k], t1 = ringT[(k + 1) % 6];
      const v = (y - WH_Y0) / (WH_Y1 - WH_Y0);
      const bx = b0.x + (b1.x - b0.x) * s, bz = b0.z + (b1.z - b0.z) * s;
      const tx = t0.x + (t1.x - t0.x) * s, tz = t0.z + (t1.z - t0.z) * s;
      return out.set(bx + (tx - bx) * v, y, bz + (tz - bz) * v);
    };
    const facetNormal = (k: number): THREE.Vector3 => {
      const b0 = ringB[k], b1 = ringB[(k + 1) % 6], t0 = ringT[k];
      const n = new THREE.Vector3().subVectors(b1, b0).cross(new THREE.Vector3().subVectors(t0, b0)).normalize();
      const mid = new THREE.Vector3().addVectors(b0, b1).multiplyScalar(0.5);
      if (n.x * mid.x + n.z * (mid.z - 1.2) < 0) n.negate();
      return n;
    };
    let variant = 0;
    const quadOn = (k: number, s0: number, s1: number, y0: number, y1: number, off: number, uvr: [number, number, number, number] | null): THREE.BufferGeometry => {
      const n = facetNormal(k);
      const pts = [
        facetPoint(k, s0, y0, new THREE.Vector3()),
        facetPoint(k, s1, y0, new THREE.Vector3()),
        facetPoint(k, s1, y1, new THREE.Vector3()),
        facetPoint(k, s0, y1, new THREE.Vector3()),
      ].map((p) => p.addScaledVector(n, off));
      const pos: number[] = [];
      const nrm: number[] = [];
      for (const p of pts) {
        pos.push(p.x, p.y, p.z);
        nrm.push(n.x, n.y, n.z);
      }
      const idx = [0, 1, 2, 0, 2, 3];
      orient(pos, idx, () => [n.x, n.y, n.z]);
      const uv = uvr ? [uvr[0], uvr[1], uvr[2], uvr[1], uvr[2], uvr[3], uvr[0], uvr[3]] : undefined;
      return makeGeo(pos, idx, uv, nrm);
    };
    // A facet (or a panel on it) with rectangular openings: emits the solid cells around the holes.
    const holedOn = (k: number, s0: number, s1: number, y0: number, y1: number, off: number, holes: number[][], out: THREE.BufferGeometry[]): void => {
      const ss = [s0, s1];
      const ys = [y0, y1];
      for (const h of holes) {
        ss.push(h[0], h[1]);
        ys.push(h[2], h[3]);
      }
      const us = [...new Set(ss.filter((v) => v >= s0 && v <= s1))].sort((p, q) => p - q);
      const vs = [...new Set(ys.filter((v) => v >= y0 && v <= y1))].sort((p, q) => p - q);
      for (let i = 0; i < us.length - 1; i++) {
        for (let j = 0; j < vs.length - 1; j++) {
          const sm = (us[i] + us[i + 1]) / 2;
          const ym = (vs[j] + vs[j + 1]) / 2;
          if (holes.some((h) => sm > h[0] && sm < h[1] && ym > h[2] && ym < h[3])) continue;
          out.push(quadOn(k, us[i], us[i + 1], vs[j], vs[j + 1], off, null));
        }
      }
    };
    // Window openings per facet (s0, s1, y0, y1). The glass sits a little inside the frame; the
    // opening's reveal gives the wall its thickness.
    const winList: number[][][] = [[], [], [], [], [], []];
    const doorPort = [0.19, 0.29, 3.05, 3.4];
    const windowAt = (k: number, s0: number, s1: number, y0: number, y1: number): void => {
      winList[k].push([s0, s1, y0, y1]);
      const len = ringB[k].distanceTo(ringB[(k + 1) % 6]);
      const fs = 0.045 / len;
      // rubber-gasketed frame ring
      holedOn(k, s0 - fs, s1 + fs, y0 - 0.045, y1 + 0.045, 0.012, [[s0, s1, y0, y1]], L.black);
      // reveal (sill, head, jambs), from the frame face back into the wall
      const n = facetNormal(k);
      const c = [
        facetPoint(k, s0, y0, new THREE.Vector3()),
        facetPoint(k, s1, y0, new THREE.Vector3()),
        facetPoint(k, s1, y1, new THREE.Vector3()),
        facetPoint(k, s0, y1, new THREE.Vector3()),
      ];
      const ctr = c[0].clone().add(c[2]).multiplyScalar(0.5);
      for (let e = 0; e < 4; e++) {
        const p0 = c[e], p1 = c[(e + 1) % 4];
        const pts = [p0.clone().addScaledVector(n, 0.012), p1.clone().addScaledVector(n, 0.012), p1.clone().addScaledVector(n, -0.09), p0.clone().addScaledVector(n, -0.09)];
        const pos: number[] = [];
        for (const p of pts) pos.push(p.x, p.y, p.z);
        const idx = [0, 1, 2, 0, 2, 3];
        const mid = p0.clone().add(p1).multiplyScalar(0.5);
        const hn = ctr.clone().sub(mid).normalize();
        orient(pos, idx, () => [hn.x, hn.y, hn.z]);
        L.dark.push(makeGeo(pos, idx));
      }
      const u0 = (variant % 4) * 0.25 + 0.02;
      variant++;
      L.glass.push(quadOn(k, s0, s1, y0, y1, -0.02, [u0, 0.0, u0 + 0.21, 1.0]));
    };
    windowAt(2, 0.05, 0.48, 2.95, 3.75);
    windowAt(2, 0.52, 0.95, 2.95, 3.75);
    windowAt(1, 0.12, 0.9, 2.95, 3.75);
    windowAt(3, 0.1, 0.88, 2.95, 3.75);
    for (const k of [0, 4]) {
      const a = k === 0 ? [0.3, 0.5, 0.6, 0.84] : [0.16, 0.4, 0.5, 0.7];
      windowAt(k, a[0], a[1], 3.08, 3.7);
      windowAt(k, a[2], a[3], 3.08, 3.7);
    }
    windowAt(5, 0.58, 0.86, 3.05, 3.65);
    // walls with the window openings cut out
    for (let k = 0; k < 6; k++) holedOn(k, 0, 1, WH_Y0, WH_Y1, 0, k === 5 ? [...winList[k], doorPort] : winList[k], L.paint);
    // aft door with a small port light
    holedOn(5, 0.12, 0.36, 1.78, 3.55, 0.008, [doorPort], L.dark);
    holedOn(5, 0.13, 0.35, 1.79, 3.54, 0.02, [doorPort], L.paint);
    {
      const u0 = 0.77;
      L.glass.push(quadOn(5, doorPort[0], doorPort[1], doorPort[2], doorPort[3], 0.0, [u0, 0.3, u0 + 0.06, 0.9]));
    }
    buildInterior(planB, planT, WH_Y0, WH_Y1, L.interior, L.screen);
    // clear-view screen on the port front pane, wipers on the others
    {
      const n = facetNormal(2);
      const c = facetPoint(2, 0.27, 3.38, new THREE.Vector3()).addScaledVector(n, 0.03);
      const g = new THREE.TorusGeometry(0.24, 0.022, 6, 28);
      _q.setFromUnitVectors(new THREE.Vector3(0, 0, 1), n);
      g.applyMatrix4(_m.compose(c, _q, _s.set(1, 1, 1)));
      L.black.push(g);
      const hub = new THREE.CylinderGeometry(0.04, 0.04, 0.06, 10);
      _q.setFromUnitVectors(_up, n);
      hub.applyMatrix4(_m.compose(c, _q, _s.set(1, 1, 1)));
      L.black.push(hub);
      for (const [k, s] of [[2, 0.73], [1, 0.5], [3, 0.5]] as [number, number][]) {
        const nn = facetNormal(k);
        const a = facetPoint(k, s, 2.98, new THREE.Vector3()).addScaledVector(nn, 0.035);
        const b = facetPoint(k, s - 0.12, 3.62, new THREE.Vector3()).addScaledVector(nn, 0.035);
        L.black.push(rod(a, b, 0.012, 5));
      }
    }
    // overhang posts aft
    for (const x of [1.72, -1.72]) L.paint.push(cyl(0.05, 0.05, WH_Y1 - DECK_AFT, x, (WH_Y1 + DECK_AFT) / 2, -0.88, 10));
    // ladder at the break, port side
    for (let k = 0; k < 3; k++) L.metal.push(box(0.6, 0.04, 0.22, 0.9, DECK_AFT + 0.22 + k * 0.25, Z_STEP - 0.13));
    // life ring on aft wall
    {
      const g = new THREE.TorusGeometry(0.3, 0.065, 8, 24);
      L.orange.push(place(g, 1.05, 2.55, -0.43));
    }

    // ---------------- roof gear: mast, radar, antennas, searchlight, life raft, rails
    const MZ = 0.45;
    L.paint.push(cyl(0.075, 0.09, 7.45 - ROOF, 0, (7.45 + ROOF) / 2, MZ, 12));
    L.paint.push(box(1.7, 0.08, 0.08, 0, 6.3, MZ));
    L.paint.push(box(0.55, 0.05, 0.55, 0, 5.4, MZ + 0.42)); // radar platform
    L.paint.push(rod(new THREE.Vector3(0, 5.0, MZ + 0.05), new THREE.Vector3(0, 5.38, MZ + 0.55), 0.03));
    L.paint.push(cyl(0.3, 0.3, 0.2, 0, 5.53, MZ + 0.42, 20)); // radome
    L.paint.push(place(new THREE.SphereGeometry(0.3, 20, 8, 0, Math.PI * 2, 0, Math.PI / 2), 0, 5.62, MZ + 0.42));
    // open-array radar on a pedestal (rotating)
    L.paint.push(box(0.36, 0.38, 0.4, 0, ROOF + 0.19, 1.85));
    {
      const bar = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.14, 0.16), paintMat);
      const g = bar.geometry;
      planarUV(g, 3);
      const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.12, 10), blackMat);
      neck.position.y = -0.12;
      this.radar.add(bar, neck);
      this.radar.position.set(0, ROOF + 0.56, 1.85);
      // No shadow: it is the only moving caster, and without it the lamps' shadow maps are drawn once
      // and stay valid (syncShadows). What is lost is its narrow shadow turning on the wheelhouse roof.
      bar.castShadow = false;
      bar.receiveShadow = true;
      this.group.add(this.radar);
    }
    // whip antennas (sway in update)
    for (const [x, z, h] of [[1.45, -0.6, 2.8], [-1.45, -0.6, 2.4], [0.35, MZ, 1.4]] as [number, number, number][]) {
      const base = x === 0.35 ? 7.45 : ROOF;
      const w = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.02, h, 6), paintMat);
      w.geometry.translate(0, h / 2, 0);
      planarUV(w.geometry, 3);
      const holder = new THREE.Object3D();
      holder.position.set(x === 0.35 ? 0.08 : x, base, z);
      holder.add(w);
      this.group.add(holder);
      this.whips.push(holder);
      L.black.push(cyl(0.03, 0.035, 0.14, x === 0.35 ? 0.08 : x, base + 0.07, z, 8));
    }
    // GPS / sat domes
    for (const x of [0.6, -0.6]) L.paint.push(place(new THREE.SphereGeometry(0.11, 12, 6, 0, Math.PI * 2, 0, Math.PI / 2), x, ROOF + 0.1, -0.1));
    for (const x of [0.6, -0.6]) L.paint.push(cyl(0.02, 0.02, 0.1, x, ROOF + 0.05, -0.1, 6));
    // life raft canister on a cradle
    {
      const g = new THREE.CapsuleGeometry(0.27, 0.6, 6, 14);
      L.paint.push(place(g, -0.85, ROOF + 0.38, -0.55, Math.PI / 2, 0, 0));
      L.dark.push(box(0.6, 0.12, 0.06, -0.85, ROOF + 0.1, -0.85));
      L.dark.push(box(0.6, 0.12, 0.06, -0.85, ROOF + 0.1, -0.25));
      L.dark.push(box(0.04, 0.04, 0.7, -0.85, ROOF + 0.66, -0.55));
    }
    // roof rails
    {
      const rail: [number, number][] = [[1.7, -0.85], [1.7, 2.5], [0.95, 3.35], [-0.95, 3.35], [-1.7, 2.5], [-1.7, -0.85]];
      const H = 0.5;
      for (let k = 0; k < rail.length; k++) {
        const [x0, z0] = rail[k];
        const [x1, z1] = rail[(k + 1) % rail.length];
        if (k === 5) continue; // aft side open (ladder access)
        L.metal.push(rod(new THREE.Vector3(x0, ROOF + H, z0), new THREE.Vector3(x1, ROOF + H, z1), 0.022));
        L.metal.push(rod(new THREE.Vector3(x0, ROOF + H * 0.5, z0), new THREE.Vector3(x1, ROOF + H * 0.5, z1), 0.014));
        const len = Math.hypot(x1 - x0, z1 - z0);
        const n = Math.max(1, Math.round(len / 0.9));
        for (let s = 0; s <= n; s++) {
          if (k > 0 && s === 0) continue;
          const x = x0 + ((x1 - x0) * s) / n;
          const z = z0 + ((z1 - z0) * s) / n;
          L.metal.push(cyl(0.018, 0.018, H, x, ROOF + H / 2, z, 6));
        }
      }
    }
    // side light boards + nav lights
    const navMeshes: THREE.Mesh[] = [];
    const lamp = (g: THREE.BufferGeometry, m: THREE.Material): void => {
      const mesh = new THREE.Mesh(g, m);
      mesh.castShadow = false;
      navMeshes.push(mesh);
      this.group.add(mesh);
    };
    for (const side of [1, -1]) {
      L.black.push(box(0.03, 0.22, 0.42, side * 1.66, ROOF + 0.18, 2.25));
      L.black.push(box(0.18, 0.22, 0.03, side * 1.57, ROOF + 0.18, 2.05));
      lamp(box(0.07, 0.11, 0.11, side * 1.72, ROOF + 0.2, 2.38), side > 0 ? redLamp : greenLamp);
      // Sidelight sector: dead ahead to 22.5 deg abaft the beam on its own side (112.5 deg).
      const a = (56.25 * Math.PI) / 180;
      this.lamps.push({
        pos: new THREE.Vector3(side * 1.76, ROOF + 0.2, 2.38),
        dir: new THREE.Vector3(side * Math.sin(a), 0, Math.cos(a)),
        cosHalf: Math.cos(a),
        color: side > 0 ? new THREE.Color(1, 0.015, 0.008) : new THREE.Color(0.02, 1, 0.35),
        intensity: 5,
        lantern: false,
      });
      // The sidelight also lights the gear around it (rails, roof edge, spray) in its colour.
      const sl = new THREE.SpotLight(side > 0 ? new THREE.Color(1, 0.015, 0.008) : new THREE.Color(0.02, 1, 0.35), 5, 7, a, 0.3, 2);
      sl.position.set(side * 1.8, ROOF + 0.2, 2.38);
      sl.target.position.set(side * (1.8 + Math.sin(a)), ROOF + 0.2, 2.38 + Math.cos(a));
      sl.castShadow = false;
      this.group.add(sl, sl.target);
      this.navLights.push(sl);
    }
    // masthead (white, forward-facing) and a pair of all-round working lights on the yard
    L.black.push(box(0.12, 0.16, 0.1, 0, 6.85, MZ + 0.11));
    lamp(box(0.08, 0.1, 0.04, 0, 6.85, MZ + 0.17), mastLamp);
    this.lamps.push({
      pos: new THREE.Vector3(0, 6.85, MZ + 0.2),
      dir: new THREE.Vector3(0, 0, 1),
      cosHalf: Math.cos((112.5 * Math.PI) / 180), // 225 deg forward sector
      color: new THREE.Color(1, 0.86, 0.68),
      intensity: 12,
      lantern: false,
    });

    // ---------------- work floods: one head under each end of the yard, aimed down, aft and a little
    // outboard (mounted out on the yardarms, so the mast itself stays out of their cones)
    {
      const fy = 6.18;
      const base = new THREE.Color(1, 0.88, 0.72).multiplyScalar(30);
      // ~4000 K (linear, white-balanced ~4300 K): near-white with a little warmth.
      const fcol = new THREE.Color(1.0, 0.9, 0.78);
      const q = new THREE.Quaternion();
      const eul = new THREE.Euler();
      const fwdZ = new THREE.Vector3(0, 0, -1);
      const heads: { light: THREE.SpotLight; aim: THREE.Vector3; glass: THREE.Mesh; mat: THREE.MeshBasicMaterial }[] = [];
      for (const side of [1, -1]) {
        const aim = new THREE.Vector3(side * FLOOD_TOE, -1, -FLOOD_AFT).normalize();
        q.setFromUnitVectors(fwdZ, aim);
        eul.setFromQuaternion(q, 'YXZ');
        const c = new THREE.Vector3(side * 0.8, fy, MZ - 0.05);
        const at = (v: THREE.Vector3): THREE.Vector3 => v.applyQuaternion(q).add(c);
        // Hanger from the yard, housing (dark cast body), visor and cheeks around the glass.
        L.black.push(box(0.05, 0.1, 0.05, c.x, fy + 0.08, MZ));
        const hb = at(new THREE.Vector3(0, 0, 0.07));
        L.black.push(box(0.3, 0.22, 0.13, hb.x, hb.y, hb.z, eul.x, eul.y, eul.z));
        const vz = at(new THREE.Vector3(0, 0.12, -0.04));
        L.black.push(box(0.32, 0.012, 0.1, vz.x, vz.y, vz.z, eul.x, eul.y, eul.z));
        for (const s2 of [1, -1]) {
          const ch = at(new THREE.Vector3(s2 * 0.155, 0, -0.03));
          L.black.push(box(0.012, 0.22, 0.08, ch.x, ch.y, ch.z, eul.x, eul.y, eul.z));
        }
        const gp = at(new THREE.Vector3(0, 0, 0));
        // Each head has its own glass material: its brightness follows its own aim and the view.
        const glassMat = glowMat(1, 0.88, 0.72, 30);
        const g = new THREE.Mesh(box(0.27, 0.19, 0.006, gp.x, gp.y, gp.z, eul.x, eul.y, eul.z), glassMat);
        g.castShadow = false;
        this.group.add(g);
        const lp = at(new THREE.Vector3(0, 0, -0.06));
        const fl = new THREE.SpotLight(fcol, FLOOD_CD / 2, 0, FLOOD_OUTER, FLOOD_PENUMBRA, 2);
        fl.position.copy(lp);
        fl.target.position.copy(lp).addScaledVector(aim, 8);
        fl.castShadow = true;
        fl.shadow.mapSize.set(1024, 1024);
        fl.shadow.camera.near = 0.3;
        fl.shadow.camera.far = 60;
        fl.shadow.bias = -0.0006;
        fl.shadow.normalBias = 0.04;
        this.group.add(fl, fl.target);
        heads.push({ light: fl, aim, glass: g, mat: glassMat });
      }
      this.floodHeads = [heads[0].light, heads[1].light];
      // The shared lighting.flood* (one source for the custom shaders): between the heads, on the
      // mean aim, carrying both heads' intensity. Its intensity drives the heads (see syncLighting).
      const mid = new THREE.Vector3().addVectors(heads[0].light.position, heads[1].light.position).multiplyScalar(0.5);
      const fl = new THREE.SpotLight(fcol, FLOOD_CD, 0, FLOOD_OUTER + 0.04, FLOOD_PENUMBRA, 2);
      fl.position.copy(mid);
      fl.target.position.copy(mid).add(new THREE.Vector3(0, -1, -FLOOD_AFT).normalize().multiplyScalar(8));
      fl.visible = false; // a proxy: the two heads light the scene
      this.group.add(fl, fl.target);
      this.workFlood = fl;
      // Glass: blinding from inside the cone, a lit edge and the hot reflector seen at a slant from
      // outside it (the visor hides the lamp from above and ahead).
      const toCam = new THREE.Vector3();
      const aimW = new THREE.Vector3();
      const pW = new THREE.Vector3();
      const cosO = Math.cos(FLOOD_OUTER);
      const cosI = Math.cos(FLOOD_OUTER * (1 - FLOOD_PENUMBRA));
      for (const h of heads) {
        h.glass.onBeforeRender = (_r, _s, cam) => {
          h.light.getWorldPosition(pW);
          aimW.copy(h.aim).transformDirection(this.group.matrixWorld);
          toCam.setFromMatrixPosition(cam.matrixWorld).sub(pW).normalize();
          const c = toCam.dot(aimW);
          const k = THREE.MathUtils.smoothstep(c, cosO, cosI);
          const on = this.floodOn ? fl.intensity / FLOOD_CD : 0;
          h.mat.color.copy(base).multiplyScalar(on * (0.03 + 0.5 * THREE.MathUtils.smoothstep(c, -0.1, cosO) + 12 * k));
        };
      }
    }

    // searchlight (pivot group on the roof front)
    {
      const sp = this.searchPivot;
      sp.position.set(0.55, ROOF + 0.42, 2.95);
      this.group.add(sp);
      L.black.push(cyl(0.05, 0.07, 0.28, 0.55, ROOF + 0.14, 2.95, 10));
      const housing = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.12, 0.34, 18).rotateX(Math.PI / 2), blackMat);
      const rim = new THREE.Mesh(new THREE.TorusGeometry(0.14, 0.018, 6, 20), metalMat);
      rim.position.z = 0.17;
      const lens = new THREE.Mesh(new THREE.CircleGeometry(0.125, 20), searchLens);
      lens.position.z = 0.172;
      lens.castShadow = false;
      housing.castShadow = true;
      sp.add(housing, rim, lens);
      // Parabolic reflector: a defined shaft (core ~2.8 deg, edge 4 deg) as real searchlights throw;
      // the soft stray-light skirt around it is the beam shader's and the halos' job.
      // Comfort: 35000 -> 19000 (~-45%): a lamp on in daylight, not a glaring beam that drives exposure.
      const spot = new THREE.SpotLight(new THREE.Color(1, 0.93, 0.86), 19000, 0, 0.07, 0.3, 2);
      spot.position.set(0, 0, 0.2);
      spot.target.position.set(0, 0, 10);
      sp.add(spot, spot.target);
      spot.castShadow = false;
      this.searchlight = spot;
      // The arc/bulb seen through the lens: a hard pin-point glint, visible from ahead and the sides.
      const bulbMat = glowMat(1, 0.9, 0.75, 400);
      const bulbBase = bulbMat.color.clone();
      const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.02, 8, 6), bulbMat);
      bulb.position.z = 0.176;
      bulb.castShadow = false;
      sp.add(bulb);
      // The lens is a hard source: from inside the beam it is a blinding point (35 kcd from 0.05 m^2),
      // from the side only the lit rim of the reflector. Its brightness follows the view angle.
      const lensBase = searchLens.color.clone();
      const toCam = new THREE.Vector3();
      const sPos = new THREE.Vector3();
      const sTgt = new THREE.Vector3();
      lens.onBeforeRender = (_r, _s, cam) => {
        spot.getWorldPosition(sPos);
        spot.target.getWorldPosition(sTgt);
        sTgt.sub(sPos).normalize();
        toCam.setFromMatrixPosition(cam.matrixWorld).sub(sPos).normalize();
        const c = toCam.dot(sTgt);
        const inner = Math.cos(spot.angle * (1 - spot.penumbra));
        const outer = Math.cos(spot.angle);
        const beam = THREE.MathUtils.smoothstep(c, outer, inner);
        const rimK = THREE.MathUtils.smoothstep(c, 0.0, outer);
        const on = spot.visible ? 1 : 0;
        // Off-axis the front glass is nearly dark (a little lit rim); inside the beam it is blinding.
        searchLens.color.copy(lensBase).multiplyScalar(on * (0.01 + 0.05 * rimK + 60 * beam));
        bulbMat.color.copy(bulbBase).multiplyScalar(on * THREE.MathUtils.smoothstep(c, -0.2, 0.3));
      };
    }

    // ---------------- exhaust stack
    {
      const x = 1.22;
      const z = -0.55;
      L.paint.push(cyl(0.15, 0.15, 5.0 - 1.72, x, (5.0 + 1.72) / 2, z, 16));
      L.black.push(cyl(0.135, 0.15, 0.7, x, 5.35, z, 16));
      L.black.push(cyl(0.2, 0.2, 0.02, x, 5.72, z + 0.06, 16, 0.5, 0, 0));
      L.dark.push(box(0.5, 0.06, 0.06, x - 0.2, 3.4, z + 0.12));
    }

    // ---------------- deck floodlight under the aft roof edge, aimed down and aft at the work deck
    {
      // Fixture centre and aim (boat-local). The glass faces along AIM; the shade hides it from
      // ahead and above, so from most angles you see a dark housing and the lit cone of rain.
      const fx = 0, fy = 3.82, fz = -0.97;
      const aim = LANTERN_AIM;
      const rx = Math.atan2(aim.y, -aim.z); // tilts the box's -z face down onto AIM
      const shade = (g: THREE.BufferGeometry): void => {
        const m = new THREE.Mesh(g, blackMat);
        m.castShadow = false; // the lamp sits inside it
        m.receiveShadow = true;
        this.group.add(m);
      };
      // Housing: back shell, top visor and side cheeks around the glass.
      const back = new THREE.Vector3(0, 0, 0.055);
      const face = (v: THREE.Vector3): THREE.Vector3 => v.applyEuler(new THREE.Euler(rx, 0, 0, 'YXZ')).add(new THREE.Vector3(fx, fy, fz));
      const b0 = face(back.clone());
      shade(box(0.26, 0.18, 0.1, b0.x, b0.y, b0.z, rx, 0, 0));
      const vis = face(new THREE.Vector3(0, 0.1, -0.03));
      shade(box(0.28, 0.015, 0.12, vis.x, vis.y, vis.z, rx, 0, 0));
      for (const s of [1, -1]) {
        const ch = face(new THREE.Vector3(s * 0.135, 0, -0.02));
        shade(box(0.012, 0.19, 0.1, ch.x, ch.y, ch.z, rx, 0, 0));
      }
      // Bracket to the roof underside.
      L.black.push(rod(new THREE.Vector3(fx, WH_Y1 - 0.01, fz + 0.12), b0, 0.018, 6));
      // Glass (its brightness follows the view angle; see onBeforeRender below).
      const gl = face(new THREE.Vector3(0, 0, -0.004));
      const glass = new THREE.Mesh(box(0.22, 0.14, 0.008, gl.x, gl.y, gl.z, rx, 0, 0), lanternGlass);
      glass.castShadow = false;
      this.group.add(glass);
      // ~3000 K halogen flood (linear RGB): gold-white on wet paint, not candle orange.
      const col = new THREE.Color(1.0, 0.46, 0.15);
      const lp = face(new THREE.Vector3(0, 0, -0.05));
      // Comfort: 45 -> 25 (~-45%): reads as a deck lamp switched on in daylight, not the key light.
      const lan = new THREE.SpotLight(col, 25, 0, LANTERN_OUTER, LANTERN_PENUMBRA, 2);
      lan.position.copy(lp);
      lan.target.position.copy(lp).addScaledVector(aim, 6);
      lan.castShadow = true;
      lan.shadow.mapSize.set(1024, 1024);
      lan.shadow.camera.near = 0.1;
      lan.shadow.camera.far = 40;
      lan.shadow.bias = -0.0008;
      lan.shadow.normalBias = 0.03;
      this.group.add(lan, lan.target);
      this.lantern = lan;
      // Light the shade throws around: the bulkhead, roof underside and deck outside the cone.
      const spill = new THREE.PointLight(col, lan.intensity * 0.035, 0, 2);
      spill.position.copy(lp).addScaledVector(aim, 0.02);
      this.group.add(spill);
      this.lanternSpill = spill;
      this.lamps.push({
        pos: lan.position.clone(),
        dir: aim.clone(),
        cosHalf: Math.cos(LANTERN_OUTER),
        color: col.clone(),
        intensity: lan.intensity,
        lantern: true,
      });
      // A shaded flood is blinding only from inside its cone; from outside you see the rim of the glass.
      const glassBase = lanternGlass.color.clone();
      const toCam = new THREE.Vector3();
      const aimW = new THREE.Vector3();
      const lpW = new THREE.Vector3();
      const cosO = Math.cos(LANTERN_OUTER);
      const cosI = Math.cos(LANTERN_OUTER * (1 - LANTERN_PENUMBRA));
      glass.onBeforeRender = (_r, _s, cam) => {
        lan.getWorldPosition(lpW);
        aimW.copy(aim).transformDirection(this.group.matrixWorld);
        toCam.setFromMatrixPosition(cam.matrixWorld).sub(lpW).normalize();
        const c = toCam.dot(aimW);
        const k = THREE.MathUtils.smoothstep(c, cosO, cosI);
        const on = lan.visible ? 1 : 0;
        lanternGlass.color.copy(glassBase).multiplyScalar(on * (0.15 + 0.6 * THREE.MathUtils.smoothstep(c, -0.2, cosO) + 14 * k));
      };
    }

    // ---------------- stern gantry with stern light and hanging block
    {
      const GY = 4.45;
      const GZ = -6.72;
      for (const side of [1, -1]) {
        L.paint.push(box(0.18, GY - DECK_AFT, 0.18, side * 1.86, (GY + DECK_AFT) / 2, GZ));
        L.paint.push(rod(new THREE.Vector3(side * 1.86, 3.3, GZ + 0.05), new THREE.Vector3(side * 1.86, DECK_AFT + 0.05, -5.95), 0.06));
        L.dark.push(box(0.32, 0.03, 0.32, side * 1.86, DECK_AFT + 0.015, GZ));
      }
      L.paint.push(box(3.9, 0.22, 0.22, 0, GY, GZ));
      L.dark.push(box(0.1, 0.25, 0.1, 0, GY - 0.22, GZ - 0.02));
      L.dark.push(cyl(0.16, 0.16, 0.08, 0, GY - 0.48, GZ, 16, 0, 0, Math.PI / 2));
      L.metal.push(cyl(0.01, 0.01, 1.6, 0.0, GY - 1.3, GZ, 4));
      L.dark.push(place(new THREE.TorusGeometry(0.07, 0.018, 6, 12), 0, GY - 2.12, GZ));
      L.black.push(box(0.12, 0.12, 0.08, 0, GY + 0.17, GZ - 0.08));
      lamp(box(0.08, 0.08, 0.03, 0, GY + 0.17, GZ - 0.13), sternLamp);
      this.lamps.push({
        pos: new THREE.Vector3(0, GY + 0.17, GZ - 0.16),
        dir: new THREE.Vector3(0, 0, -1),
        cosHalf: Math.cos((67.5 * Math.PI) / 180), // 135 deg aft sector
        color: new THREE.Color(1, 0.86, 0.68),
        intensity: 5,
        lantern: false,
      });
      // (Nav lights throw their light near the horizontal: a modest cone, tipped slightly down.)
      const st = new THREE.SpotLight(new THREE.Color(1, 0.86, 0.68), 5, 9, 0.9, 0.4, 2);
      st.position.set(0, GY + 0.17, GZ - 0.18);
      st.target.position.set(0, GY - 0.1, GZ - 1.2);
      st.castShadow = false;
      this.group.add(st, st.target);
      this.navLights.push(st);
      // The lantern's pool on the sea astern (and the white water in it) is a broad, dim source
      // that lights the transom from below: warm, strongest near the waterline.
      const bounce = new THREE.PointLight(new THREE.Color(1.0, 0.5, 0.2), 0.5, 7, 2);
      bounce.position.set(0, -0.6, -9.2);
      bounce.castShadow = false;
      this.group.add(bounce);
      this.sternBounce = bounce;
      // work light on the gantry (unlit)
      L.black.push(box(0.25, 0.18, 0.12, 0.9, GY - 0.2, GZ + 0.15, -0.6, 0, 0));
    }

    // ---------------- crab pots, buoys, rope coils
    {
      const PW = 1.12;
      const PH = 0.6;
      const PD = 1.12;
      const potAt = (x: number, y: number, z: number, ry: number): void => {
        const e = 0.035;
        const hx = PW / 2, hy = PH / 2, hz = PD / 2;
        const parts: THREE.BufferGeometry[] = [];
        for (const sy of [-1, 1]) for (const sz of [-1, 1]) parts.push(box(PW, e, e, 0, sy * hy, sz * hz));
        for (const sx of [-1, 1]) for (const sz of [-1, 1]) parts.push(box(e, PH, e, sx * hx, 0, sz * hz));
        for (const sx of [-1, 1]) for (const sy of [-1, 1]) parts.push(box(e, e, PD, sx * hx, sy * hy, 0));
        const frame = mergeGeometries(parts)!;
        place(frame, x, y, z, 0, ry, 0);
        L.dark.push(frame);
        const net = new THREE.BoxGeometry(PW - 0.02, PH - 0.02, PD - 0.02);
        place(net, x, y, z, 0, ry, 0);
        L.net.push(net);
        // tunnel entrance ring
        L.dark.push(place(new THREE.TorusGeometry(0.13, 0.012, 5, 14), x, y + 0.02, z + hz - 0.01, 0, ry, 0));
      };
      const rr = (() => {
        let a = 12345;
        return () => {
          a = (a * 16807) % 2147483647;
          return a / 2147483647;
        };
      })();
      const cols = [0.6, -0.6];
      const rows = [-5.5, -4.32];
      for (const x of cols) {
        for (const z of rows) {
          const tiers = x > 0 && z < -5 ? 3 : 2;
          for (let t = 0; t < tiers; t++) {
            potAt(x + (rr() - 0.5) * 0.05, DECK_AFT + 0.05 + PH / 2 + t * (PH + 0.01), z + (rr() - 0.5) * 0.05, (rr() - 0.5) * 0.04);
          }
        }
      }
      const stackTop = DECK_AFT + 0.05 + 2 * (PH + 0.01);
      // Lashings: ropes from the bulwark eyes up over the stack's top edge and across, sagging
      // between the corners they bear on.
      for (const z of [-5.5, -4.32]) {
        const zz = z + 0.2 + (rr() - 0.5) * 0.12;
        const pts: THREE.Vector3[] = [];
        pts.push(new THREE.Vector3(1.78, DECK_AFT + 0.12, zz + 0.05));
        pts.push(new THREE.Vector3(1.45, stackTop - 0.25, zz + 0.03));
        pts.push(new THREE.Vector3(1.18, stackTop + 0.02, zz));
        for (let k = 1; k < 8; k++) {
          const x = 1.18 - (2.36 * k) / 8;
          pts.push(new THREE.Vector3(x, stackTop + 0.015 - 0.03 * Math.sin((Math.PI * k) / 8), zz + 0.03 * Math.sin(k * 1.7)));
        }
        pts.push(new THREE.Vector3(-1.18, stackTop + 0.02, zz - 0.02));
        pts.push(new THREE.Vector3(-1.47, stackTop - 0.3, zz - 0.04));
        pts.push(new THREE.Vector3(-1.78, DECK_AFT + 0.12, zz - 0.05));
        L.rope.push(tube(pts, 0.011, 5, 0.3));
      }
      // Gear colour helper: paint colour with grime toward the bottom and scuffed patches.
      const tint = (g: THREE.BufferGeometry, base: THREE.Color, wear: number, seed: number): THREE.BufferGeometry => {
        const gi = g.index ? g.toNonIndexed() : g;
        const pos = gi.getAttribute('position');
        gi.computeBoundingBox();
        const bb = gi.boundingBox!;
        const col = new Float32Array(pos.count * 3);
        const wr = (() => {
          let a = seed * 9301 + 49297;
          return () => {
            a = (a * 16807) % 2147483647;
            return a / 2147483647;
          };
        })();
        const spots: [number, number, number, number][] = [];
        for (let k = 0; k < 6; k++) spots.push([bb.min.x + wr() * (bb.max.x - bb.min.x), bb.min.y + wr() * (bb.max.y - bb.min.y), bb.min.z + wr() * (bb.max.z - bb.min.z), 0.04 + wr() * 0.08]);
        for (let i = 0; i < pos.count; i++) {
          const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
          const v = (y - bb.min.y) / Math.max(bb.max.y - bb.min.y, 1e-3);
          let k = 1 - wear * 0.55 * (1 - v) * (1 - v); // grime and weed toward the bottom
          for (const sp of spots) {
            const d = Math.hypot(x - sp[0], y - sp[1], z - sp[2]);
            if (d < sp[3]) k *= 1 - wear * 0.45 * (1 - d / sp[3]);
          }
          col[i * 3] = base.r * k * (1 - 0.15 * wear * (1 - v));
          col[i * 3 + 1] = base.g * k;
          col[i * 3 + 2] = base.b * k * (1 - 0.25 * wear * (1 - v));
        }
        gi.setAttribute('color', new THREE.BufferAttribute(col, 3));
        return gi;
      };
      // Buoys: odd sizes, colours and ages, some lying over, tied on, none in a row.
      const buoys: [number, number, number, number, THREE.Color, number, number][] = [
        // x, z, radius, elongation, colour (linear), wear, tilt
        [-0.78, -3.98, 0.2, 1.25, new THREE.Color(0.75, 0.12, 0.02), 0.5, 0.15],
        [-0.28, -4.72, 0.15, 1.0, new THREE.Color(0.8, 0.55, 0.02), 0.7, 1.35],
        [-0.92, -5.78, 0.24, 1.15, new THREE.Color(0.55, 0.16, 0.08), 0.9, 0.4],
        [0.85, -5.95, 0.13, 1.35, new THREE.Color(0.62, 0.6, 0.55), 0.8, 1.5],
        [0.18, -5.05, 0.18, 1.1, new THREE.Color(0.7, 0.07, 0.03), 0.35, 0.08],
      ];
      for (const [x, z, rad, el, c, wear, tilt] of buoys) {
        const g = new THREE.SphereGeometry(rad, 16, 10);
        g.scale(1, el, 1);
        // a little squashed and dented where it has been crushed against the pots
        const pa = g.getAttribute('position');
        for (let i = 0; i < pa.count; i++) {
          const y = pa.getY(i);
          const dn = 1 - 0.06 * Math.max(0, Math.sin(pa.getX(i) * 17 + z * 3) * Math.cos(y * 13 + x * 5));
          pa.setXYZ(i, pa.getX(i) * dn, y, pa.getZ(i) * dn);
        }
        g.computeVertexNormals();
        const lying = tilt > 1;
        const yy = stackTop + (lying ? rad * 0.95 : rad * el * 0.95);
        const ry = rr() * Math.PI;
        L.gear.push(tint(place(g, x, yy, z, 0, ry, tilt), c, wear, Math.floor(x * 100 + z * 10)));
        // rope eye on top and a short tail tied off to the pot frame
        const top = new THREE.Vector3(0, rad * el + 0.03, 0).applyEuler(new THREE.Euler(0, ry, tilt, 'YXZ')).add(new THREE.Vector3(x, yy, z));
        L.rope.push(place(new THREE.TorusGeometry(0.04, 0.009, 5, 10), top.x, top.y, top.z, 0, ry, tilt));
        const tie = new THREE.Vector3(x + (rr() - 0.5) * 0.5, stackTop - 0.01, z + (rr() < 0.5 ? -0.35 : 0.35));
        L.rope.push(tube([top, new THREE.Vector3((top.x + tie.x) / 2, Math.max(top.y, tie.y) + 0.02, (top.z + tie.z) / 2), tie], 0.009, 4));
      }
      // Rope coils: hand-flaked, uneven loops (one in figure-eights) with loose tails, not tori.
      const coil = (cx: number, cy: number, cz: number, R: number, loops: number, seed: number, fig8: boolean, edge: ((x: number, z: number) => number) | null): void => {
        let a0 = seed * 12.9898;
        const wr = (): number => {
          a0 = (a0 * 16807 + 11) % 2147483647;
          return (a0 % 100000) / 100000;
        };
        const pts: THREE.Vector3[] = [];
        let y = cy + 0.025;
        let ox = 0, oz = 0;
        const rot = wr() * Math.PI;
        for (let k = 0; k < loops; k++) {
          const r = R * (0.82 + 0.3 * wr());
          ox += (wr() - 0.5) * R * 0.18;
          oz += (wr() - 0.5) * R * 0.18;
          const ph = wr() * 6.28;
          const N = 18;
          for (let j = 0; j < N; j++) {
            const a = (j / N) * Math.PI * 2;
            let lx: number, lz: number;
            if (fig8) {
              lx = r * 1.25 * Math.sin(a);
              lz = r * 0.75 * Math.sin(a) * Math.cos(a) * 2;
            } else {
              const rr2 = r * (1 + 0.1 * Math.sin(3 * a + ph) + 0.05 * Math.sin(5 * a + ph * 2));
              lx = rr2 * Math.cos(a);
              lz = rr2 * Math.sin(a);
            }
            const xr = lx * Math.cos(rot) - lz * Math.sin(rot) + ox;
            const zr = lx * Math.sin(rot) + lz * Math.cos(rot) + oz;
            let py = y + 0.012 * Math.sin(2 * a + ph) + (fig8 ? 0.02 * Math.cos(a) * Math.cos(a) : 0);
            // loops that reach past the edge they lie on droop over it
            if (edge) py -= edge(cx + xr, cz + zr);
            pts.push(new THREE.Vector3(cx + xr, py, cz + zr));
          }
          y += 0.018 + 0.02 * wr();
        }
        // loose tail running off across the surface
        const last = pts[pts.length - 1];
        const ta = wr() * 6.28;
        for (let k = 1; k <= 4; k++) {
          const px = last.x + Math.cos(ta) * 0.25 * k;
          const pz = last.z + Math.sin(ta) * 0.25 * k;
          pts.push(new THREE.Vector3(px, cy + 0.025 - (edge ? edge(px, pz) : 0) + 0.01 * Math.sin(k * 2.1), pz));
        }
        const curve = new THREE.CatmullRomCurve3(pts, false, 'catmullrom', 0.5);
        L.rope.push(new THREE.TubeGeometry(curve, pts.length * 3, 0.021, 5, false));
      };
      // Overhang of the pot stack's top (|x| <= 1.16, z -6.06..-3.76): beyond it a loop sags.
      const stackEdge = (x: number, z: number): number => {
        const ex = Math.max(0, Math.abs(x) - 1.16);
        const ez = Math.max(0, z + 3.76, -6.06 - z);
        return Math.min(0.5, (ex + ez) * 1.6);
      };
      coil(0.42, stackTop, -3.95, 0.28, 6, 17, false, stackEdge);
      coil(-0.25, stackTop, -5.38, 0.3, 5, 41, false, stackEdge);
      // figure-eight flaked down on deck by the hauler, ready to run
      coil(-1.35, DECK_AFT + 0.04, -2.95, 0.3, 7, 73, true, null);
      // Fish boxes stacked against the wheelhouse aft bulkhead, the top one knocked askew, and a
      // drum lashed to the port bulwark.
      {
        const boxG = (w: number, h: number, d: number): THREE.BufferGeometry => {
          const parts: THREE.BufferGeometry[] = [];
          const t = 0.02;
          parts.push(box(w, t, d, 0, -h / 2 + t / 2, 0));
          parts.push(box(t, h, d, -w / 2, 0, 0), box(t, h, d, w / 2, 0, 0));
          parts.push(box(w, h, t, 0, 0, -d / 2), box(w, h, t, 0, 0, d / 2));
          const m = mergeGeometries(parts.map((q) => q.toNonIndexed()))!;
          m.deleteAttribute('uv');
          m.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(m.getAttribute('position').count * 2), 2));
          return m;
        };
        const blue = new THREE.Color(0.035, 0.085, 0.2);
        L.gear.push(tint(place(boxG(0.8, 0.3, 0.5), 0.55, DECK_AFT + 0.06 + 0.15, -1.02, 0, 0.04, 0), blue, 0.7, 5));
        L.gear.push(tint(place(boxG(0.8, 0.3, 0.5), 0.6, DECK_AFT + 0.06 + 0.46, -1.05, 0.0, -0.13, 0.04), blue, 0.6, 6));
        L.gear.push(tint(place(boxG(0.8, 0.3, 0.5), -0.35, DECK_AFT + 0.06 + 0.15, -1.04, 0, 0.21, 0), new THREE.Color(0.3, 0.3, 0.32), 0.8, 7));
        const dz = -3.0;
        const dx = hbAt(section(dz), DECK_AFT + 0.4) - T_BUL - 0.32;
        L.gear.push(tint(cyl(0.29, 0.29, 0.88, dx, DECK_AFT + 0.46, dz, 18), new THREE.Color(0.18, 0.22, 0.06), 0.9, 8));
        for (const hy of [0.25, 0.65]) L.rope.push(place(new THREE.TorusGeometry(0.3, 0.012, 4, 18), dx, DECK_AFT + hy, dz, Math.PI / 2, 0, 0));
        L.rope.push(rod(new THREE.Vector3(dx + 0.3, DECK_AFT + 0.65, dz), new THREE.Vector3(dx + 0.36, DECK_AFT + 0.75, dz + 0.1), 0.01, 4));
      }
    }

    // ---------------- hauler davit (starboard), hatch, bollards, windlass, anchor
    {
      const hz = -1.4;
      const sec = section(hz);
      const xo = hbAt(sec, 2.0);
      L.paint.push(cyl(0.09, 0.1, 1.9, -(xo - 0.3), DECK_AFT + 0.95, hz, 12));
      L.paint.push(rod(new THREE.Vector3(-(xo - 0.3), 2.8, hz), new THREE.Vector3(-(xo + 0.38), 2.75, hz), 0.07));
      L.dark.push(cyl(0.3, 0.3, 0.1, -(xo + 0.38), 2.48, hz, 20, 0, 0, Math.PI / 2));
      L.dark.push(place(new THREE.TorusGeometry(0.28, 0.05, 8, 20), -(xo + 0.38), 2.48, hz, 0, Math.PI / 2, 0));
      L.dark.push(box(0.36, 0.32, 0.3, -(xo - 0.3), DECK_AFT + 0.16, hz));
      // hydraulic hoses
      L.black.push(tube([new THREE.Vector3(-(xo - 0.3), 2.3, hz + 0.08), new THREE.Vector3(-(xo - 0.1), 1.6, hz + 0.3), new THREE.Vector3(-(xo - 0.6), DECK_AFT + 0.06, hz + 0.6), new THREE.Vector3(-0.5, DECK_AFT + 0.06, Z_STEP - 0.05)], 0.018, 5));
    }
    L.paint.push(box(1.2, 0.3, 1.2, 0, DECK_AFT + 0.15, -2.35));
    L.dark.push(box(1.3, 0.06, 1.3, 0, DECK_AFT + 0.33, -2.35));
    for (const sx of [1, -1]) {
      for (const [z, y] of [[-6.2, DECK_AFT], [-1.25, DECK_AFT], [5.55, deckFwd(5.55)]] as [number, number][]) {
        const xb = sx * (hbAt(section(z), y + 0.2) - T_BUL - 0.3);
        for (const dz of [-0.14, 0.14]) L.dark.push(cyl(0.075, 0.08, 0.32, xb, y + 0.16, z + dz, 12));
        L.dark.push(box(0.2, 0.05, 0.5, xb, y + 0.02, z));
      }
    }
    {
      const wz = 4.35;
      const wy = deckFwd(wz) + CAMBER_FWD;
      L.dark.push(box(0.8, 0.25, 0.5, 0, wy + 0.12, wz));
      L.dark.push(cyl(0.17, 0.17, 0.7, 0, wy + 0.4, wz, 16, 0, 0, Math.PI / 2));
      L.metal.push(cyl(0.22, 0.22, 0.08, 0.44, wy + 0.4, wz, 14, 0, 0, Math.PI / 2));
      // chain to the hawse pipe
      const hz = 5.95;
      const hx = hbAt(section(hz), 2.3) - 0.3;
      L.black.push(tube([new THREE.Vector3(0.44, wy + 0.25, wz), new THREE.Vector3(0.8, deckFwd(5.1) + 0.12, 5.1), new THREE.Vector3(hx, deckFwd(hz) + 0.1, hz)], 0.03, 5));
      L.dark.push(cyl(0.1, 0.12, 0.1, hx, deckFwd(hz) + 0.08, hz, 12));
      // anchor stowed in the hawse (port side, outside)
      const ax = hbAt(section(hz), 2.3) + 0.08;
      L.dark.push(box(0.06, 0.55, 0.07, ax, 2.0, hz, 0, 0, -0.25));
      L.dark.push(box(0.08, 0.12, 0.55, ax + 0.06, 1.72, hz, 0, 0, -0.25));
    }
    // bow rail on the fo'c'sle bulwark
    for (const side of [1, -1]) {
      const pts: THREE.Vector3[] = [];
      const z0 = 2.9;
      const z1 = Z_STEM - 0.12;
      for (let k = 0; k <= 10; k++) {
        const z = z0 + ((z1 - z0) * k) / 10;
        const x = side * (beamS.at(z) - T_BUL * 0.5);
        const y = sheerY.at(z) + 0.5;
        pts.push(new THREE.Vector3(x, y, z));
        if (k % 2 === 0) L.metal.push(cyl(0.02, 0.02, 0.5, x, y - 0.25, z, 6));
      }
      pts.push(new THREE.Vector3(0, sheerY.at(Z_STEM) + 0.5, Z_STEM - 0.02));
      L.metal.push(tube(pts, 0.025, 6));
    }

    // ---------------- tyre fenders
    for (const side of [1, -1]) {
      for (const z of [-5.2, -3.0, -0.8, 1.6]) {
        const sec = section(z);
        const S = sheerY.at(z);
        const yc = S - 0.9;
        const x = hbAt(sec, yc) + 0.13;
        const g = new THREE.TorusGeometry(0.3, 0.125, 10, 22);
        g.scale(1, 1, 0.8);
        _q.setFromEuler(_e.set(0, side * Math.PI / 2 + 0.05 * side, 0.12));
        g.applyMatrix4(_m.compose(_p.set(side * x, yc, z), _q, _s.set(1, 1, 1)));
        L.rubber.push(g);
        L.rope.push(rod(new THREE.Vector3(side * x, yc + 0.38, z), new THREE.Vector3(side * (beamS.at(z) - 0.02), S + 0.02, z), 0.014, 4));
      }
    }

    // ---------------- rudder & propeller
    {
      const rp = this.rudderPivot;
      rp.position.set(0, 0, -6.72);
      const blade = new THREE.Mesh(hullUV(box(0.07, 1.0, 0.55, 0, -1.03, -0.27)), hullMat);
      const stock = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.5, 8), darkMat);
      stock.position.set(0, -0.35, 0);
      rp.add(blade, stock);
      this.group.add(rp);
      const pp = this.prop;
      pp.position.set(0, -1.03, -6.42);
      const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.1, 0.22, 12).rotateX(Math.PI / 2), bronzeMat);
      pp.add(hub);
      for (let k = 0; k < 4; k++) {
        const b = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.34, 0.025), bronzeMat);
        b.geometry.translate(0, 0.24, 0);
        b.rotation.set(0, 0, (k / 4) * Math.PI * 2, 'ZYX');
        b.rotateY(0.6);
        pp.add(b);
      }
      L.dark.push(cyl(0.05, 0.05, 0.25, 0, -1.03, -6.25, 8, Math.PI / 2, 0, 0));
      this.group.add(pp);
    }

    // ---------------- merge per material and add
    const meshes: [THREE.BufferGeometry[], THREE.Material, 'keep' | 'planar' | 'hull', boolean][] = [
      [L.hull, hullMat, 'keep', true],
      [L.bul, bulMat, 'planar', true],
      [L.deck, deckMat, 'planar', true],
      [L.paint, paintMat, 'planar', true],
      [L.dark, darkMat, 'planar', true],
      [L.metal, metalMat, 'keep', true],
      [L.rubber, rubberMat, 'keep', true],
      [L.orange, orangeMat, 'keep', true],
      [L.rope, ropeMat, 'keep', true],
      [L.gear, gearMat, 'keep', true],
      [L.black, blackMat, 'keep', true],
      [L.net, netMat, 'keep', true],
      [L.glass, this.glassMat, 'keep', false],
      [L.transom, transomMat, 'keep', true],
      [L.interior, interiorMat, 'keep', false],
      [L.screen, this.screenMat, 'keep', false],
    ];
    for (const [list, mat, uvMode, shadow] of meshes) {
      if (list.length === 0) continue;
      const clean = list.map((g) => {
        const gi = g.index ? g : g.setIndex([...Array(g.getAttribute('position').count).keys()]);
        for (const name of Object.keys(gi.attributes)) if (name !== 'position' && name !== 'normal' && name !== 'uv' && name !== 'color') gi.deleteAttribute(name);
        if (uvMode === 'planar') planarUV(gi, mat === deckMat ? 4 : 3);
        return gi;
      });
      const merged = mergeGeometries(clean, false);
      if (!merged) throw new Error('boat: merge failed');
      const mesh = new THREE.Mesh(merged, mat);
      mesh.castShadow = shadow;
      mesh.receiveShadow = true;
      this.group.add(mesh);
    }
    for (const o of [this.radar, this.rudderPivot, this.prop, this.searchPivot, ...this.whips]) {
      o.traverse((c) => {
        if ((c as THREE.Mesh).isMesh && c.castShadow !== false) {
          c.castShadow = true;
          c.receiveShadow = true;
        }
      });
    }
    for (const m of navMeshes) m.castShadow = false;
    this.searchPivot.traverse((c) => {
      if ((c as THREE.Mesh).isMesh && (c as THREE.Mesh).material === searchLens) c.castShadow = false;
    });

    this.shadowLamps = [...this.floodHeads, this.lantern];

    // ---------------- deck mask (stencil lid inside the bulwarks)
    {
      const pos: number[] = [];
      const idx: number[] = [];
      const zs = stations.filter((z) => z >= zIn - 1e-6);
      for (const z of zs) {
        const ii = stations.indexOf(z);
        const y = sheerY.at(z) - 0.05;
        const x = Math.max(hbAt(secs[ii], y) - T_BUL, 0.0);
        pos.push(x, y, z, -x, y, z);
      }
      for (let k = 0; k < zs.length - 1; k++) idx.push(k * 2, k * 2 + 2, k * 2 + 3, k * 2, k * 2 + 3, k * 2 + 1);
      orient(pos, idx, () => [0, 1, 0]);
      const mat = new THREE.MeshBasicMaterial({
        colorWrite: false,
        depthWrite: false,
        depthTest: true,
        stencilWrite: true,
        stencilRef: 1,
        stencilFunc: THREE.AlwaysStencilFunc,
        stencilZPass: THREE.ReplaceStencilOp,
        stencilFail: THREE.KeepStencilOp,
        stencilZFail: THREE.KeepStencilOp,
        side: THREE.DoubleSide,
      });
      this.deckMask = new THREE.Mesh(makeGeo(pos, idx), mat);
      this.deckMask.renderOrder = 10;
      this.deckMask.castShadow = false;
      this.deckMask.receiveShadow = false;
      this.deckMask.name = 'deckMask';
      this.group.add(this.deckMask);
    }

    // ---------------- buoyancy probes (column model matched to the lofted hull)
    const wlStem = stemZ(0);
    const ranges: [number, number][] = [[Z_TR, -4.9], [-4.9, -2.6], [-2.6, -0.3], [-0.3, 2.0], [2.0, 4.2], [4.2, wlStem]];
    let vTot = 0;
    let aTot = 0;
    let lcb = 0;
    const DZ = 0.05;
    for (const [z0, z1] of ranges) {
      for (const [f0, f1] of [[0, 0.55], [0.55, 1.0]] as [number, number][]) {
        let V = 0, A = 0, xm = 0, zm = 0;
        for (let z = z0 + DZ / 2; z < z1; z += DZ) {
          const sec = section(z);
          if (keelY.at(z) >= 0) continue;
          const b = hbAt(sec, 0);
          const xa = f0 * b, xb = f1 * b;
          const nx = 10;
          for (let k = 0; k < nx; k++) {
            const x = xa + ((k + 0.5) / nx) * (xb - xa);
            const d = Math.max(0, -bottomAt(sec, x));
            const dA = ((xb - xa) / nx) * DZ;
            V += d * dA;
            A += dA;
            xm += x * d * dA;
            zm += z * d * dA;
          }
        }
        if (V <= 1e-6) continue;
        for (const side of [1, -1]) {
          const zc = zm / V;
          this.probes.push(new THREE.Vector3(side * (xm / V), -V / A, zc));
          this.probeAreas.push(A);
          this.probeMaxDepth.push(deckAt(zc) + V / A);
          this.probeRake.push(Math.max(0, (keelY.at(zc + 0.25) - keelY.at(zc - 0.25)) / 0.5));
          vTot += V;
          aTot += A;
          lcb += zc * V;
        }
      }
    }
    // flare reserve buoyancy at the bow (hull wider above the waterline than at it)
    for (const [z0, z1] of [[3.4, 5.3], [5.3, Z_STEM - 0.1]] as [number, number][]) {
      let A = 0, xm = 0, zm = 0;
      for (let z = z0 + DZ / 2; z < z1; z += DZ) {
        const sec = section(z);
        const b = keelY.at(z) < 0 ? hbAt(sec, 0) : 0;
        const xt = hbAt(sec, deckAt(z));
        const w = Math.max(0, xt - b);
        A += w * DZ;
        xm += ((b + xt) / 2) * w * DZ;
        zm += z * w * DZ;
      }
      for (const side of [1, -1]) {
        const zc = zm / A;
        const y0 = Math.max(0.05, keelY.at(zc) * 0.5);
        this.probes.push(new THREE.Vector3(side * (xm / A), y0, zc));
        this.probeAreas.push(A);
        this.probeMaxDepth.push(deckAt(zc) - y0);
        this.probeRake.push(0.7); // flared topsides meet the water at a shallow angle
      }
    }
    this.displacement = vTot;
    this.waterplaneArea = aTot;
    this.cg.set(0, 0.3, lcb / vTot);
    const mass = RHO * vTot;

    // ---------------- spray / green-water hot spots
    for (const z of [3.3, 4.1, 4.8, 5.4, 5.9]) {
      const sec = section(z);
      for (const side of [1, -1]) this.bowSprayPoints.push(new THREE.Vector3(side * hbAt(sec, 0.25), 0.25, z));
    }
    this.bowSprayPoints.push(new THREE.Vector3(0, 0.3, stemZ(0.3)));
    // Waterline points along both topsides (about 8 per side) with outward normals.
    for (let z = -6.3; z <= 5.4; z += 1.65) {
      const yW = 0.25;
      const hb = hbAt(section(z), yW);
      if (hb < 0.3) continue;
      const dhb = (hbAt(section(z + 0.2), yW) - hbAt(section(z - 0.2), yW)) / 0.4;
      for (const side of [1, -1]) {
        this.hullSidePoints.push(new THREE.Vector3(side * hb, yW, z));
        this.hullSideNormals.push(new THREE.Vector3(side, 0, -dhb).normalize());
      }
    }
    for (const z of [-6.6, -5.2, -3.8, -2.4, -1.0, 0.6, 2.2, 3.8, 5.3]) {
      const S = sheerY.at(z);
      const x = beamS.at(z) - T_BUL * 0.5;
      for (const side of [1, -1]) this.deckEdgePoints.push(new THREE.Vector3(side * x, S, z));
    }
    this.deckEdgePoints.push(new THREE.Vector3(0, sheerY.at(Z_STEM - 0.1), Z_STEM - 0.1));
    this.deckEdgePoints.push(new THREE.Vector3(0, sheerY.at(Z_TR), Z_TR + 0.05));

    this.dims = {
      length: Z_STEM - Z_TR,
      beam: 2 * beamS.at(0.5),
      draft: -keelBot.at(-6.3),
      deckY: DECK_AFT,
      bulwarkTopY: sheerY.at(Z_TR),
      freeboardBow: deckFwd(Z_STEM - 0.6),
      freeboardStern: DECK_AFT,
      mass,
    };
  }

  /** Shadow-map size of the lamps (quality). Changed maps are redrawn on the next frame. */
  setShadowSize(size: number): void {
    if (this.lantern.shadow.mapSize.x === size) return;
    for (const l of this.shadowLamps) l.shadow.mapSize.set(size, size);
    this.invalidateShadows();
  }

  /** Drops the shadow maps, so the next frame draws them again (new size, WebGL context restored). */
  invalidateShadows(): void {
    for (const l of this.shadowLamps) {
      l.shadow.map?.dispose();
      l.shadow.map = null;
    }
  }

  /**
   * Keeps the lamps' shadows right without redrawing them: call every frame once the boat's world
   * matrices are final, before the main render (renderer.shadowMap.autoUpdate must be false).
   *
   * Lamps and casters are one rigid body, so a map drawn once stays valid as long as its camera is
   * rigid too. three.js aims that camera with the world's up, which rolls it about the beam as the
   * boat heels (a 15 deg roll twists a flood's view by 20-33 deg); given the boat's own up, only the
   * matrix has to follow the boat. Asks for a redraw when a lit lamp has no map (start, new size,
   * restored context, first switched on).
   */
  syncShadows(renderer: THREE.WebGLRenderer): void {
    const up = this.tmpA.set(0, 1, 0).transformDirection(this.group.matrixWorld);
    for (const l of this.shadowLamps) {
      const sh = l.shadow;
      sh.camera.up.copy(up);
      sh.updateMatrices(l);
      if (l.visible && !sh.map) renderer.shadowMap.needsUpdate = true; // cleared by the renderer once drawn
    }
  }

  /** Reflections for the wet clearcoat: EnvCapture.reflectionTexture (already prefiltered). */
  setEnvMap(envMap: THREE.Texture | null, intensity = 1): void {
    for (const m of this.materials) {
      if ((m as THREE.MeshPhysicalMaterial).isMeshPhysicalMaterial) {
        const pm = m as THREE.MeshPhysicalMaterial;
        pm.envMap = envMap;
        pm.envMapIntensity = intensity;
        pm.needsUpdate = true;
      }
    }
  }

  update(dt: number, time: number, s: { throttle: number; flash: number }): void {
    this.radar.rotation.y -= 2.6 * dt;
    const target = s.throttle * 22;
    this.propSpeed += (target - this.propSpeed) * Math.min(1, dt * 1.5);
    this.prop.rotation.z += this.propSpeed * dt;
    this.rudderPivot.rotation.y = -this.rudder * 0.6;
    // screens: steady backlights with a faint refresh shimmer
    const flick = 1 + 0.01 * Math.sin(time * 13.1) + 0.006 * Math.sin(time * 31.7 + 1.3);
    this.screenMat.color.setScalar(1.6 * flick);
    // water streaming down the glass: the runnel layer slides along its own slant (fixed paths,
    // moving beads); faster when the boat is working hard.
    this.runnelFlow += dt * (0.25 + 0.1 * Math.abs(s.throttle));
    const fx = -Math.sin(this.runnelSlant) * this.runnelFlow;
    const fy = Math.cos(this.runnelSlant) * this.runnelFlow;
    this.runnelTex.offset.set(fx - Math.floor(fx), fy - Math.floor(fy));
    this.sheenTime.value = time % 600;
    for (let k = 0; k < this.whips.length; k++) {
      const w = this.whips[k];
      w.rotation.x = 0.035 * Math.sin(time * (2.3 + k * 0.7) + k) + 0.01 * Math.abs(s.throttle) * Math.sin(time * 37 + k);
      w.rotation.z = 0.03 * Math.sin(time * (1.9 + k * 0.5) + k * 2);
    }
    this.searchPivot.rotation.set(-this.searchPitch, this.searchYaw, 0, 'YXZ');
  }

  syncLighting(lighting: typeof import('../render/lighting').lighting): void {
    const p = this.tmpA;
    const t = this.tmpB;
    this.lantern.getWorldPosition(p);
    lighting.lanternPos.value.copy(p);
    lighting.lanternColor.value.copy(this.lantern.color).multiplyScalar(this.lantern.visible ? this.lantern.intensity : 0);
    this.lanternSpill.visible = this.lantern.visible;
    this.sternBounce.intensity = this.lantern.visible ? this.lantern.intensity * 0.014 : 0;
    this.lantern.target.getWorldPosition(t);
    lighting.lanternDir.value.subVectors(t, p).normalize();
    const la = this.lantern.angle;
    lighting.lanternCos.value.set(Math.cos(la), Math.cos(la * (1 - this.lantern.penumbra)));
    const sp = this.searchlight;
    sp.getWorldPosition(p);
    sp.target.getWorldPosition(t);
    lighting.spotPos.value.copy(p);
    lighting.spotDir.value.subVectors(t, p).normalize();
    lighting.spotColor.value.copy(sp.color).multiplyScalar(sp.visible ? sp.intensity : 0);
    lighting.spotCos.value.set(Math.cos(sp.angle * (1 - sp.penumbra)), Math.cos(sp.angle));
    const fl = this.workFlood;
    const fi = this.floodOn ? fl.intensity : 0;
    for (const h of this.floodHeads) {
      h.intensity = fi * 0.5; // (never toggle visibility: that would recompile every lit material)
      h.color.copy(fl.color);
    }
    fl.getWorldPosition(p);
    fl.target.getWorldPosition(t);
    lighting.floodPos.value.copy(p);
    lighting.floodDir.value.subVectors(t, p).normalize();
    lighting.floodColor.value.copy(fl.color).multiplyScalar(fi);
    lighting.floodCos.value.set(Math.cos(fl.angle), Math.cos(fl.angle * (1 - fl.penumbra)));
  }
}
