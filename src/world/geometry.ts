import * as THREE from 'three';
import { mergeGeometries, mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { IsletDef, LighthouseStyle, RGB } from './layout';
import { fbm3, rng, vnoise3 } from './noise';

/**
 * Procedural landmark geometry. Everything is built once, merged per material:
 *  - rock: islets, boulders, stacks (attributes position, normal, color, pat, emit)
 *  - structure: towers, cottages, hulls, steel (same attributes; `pat` drives the tower day-mark /
 *    rust in the shader, `emit` marks windows (1) and lantern glass (2)).
 * All in the landmark's local frame (+Y up, metres, sea level y = 0).
 */

export interface Circle {
  x: number;
  z: number;
  r: number;
}

const TAU = Math.PI * 2;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

export interface PartOpts {
  emit?: number;
  /** Faceted normals (recomputed after the transform). */
  flat?: boolean;
  /** 1 = tower day-mark, 2 = rust weathering. */
  pat?: number;
  /** Day-mark coordinates (height fraction, angle fraction) from the untransformed vertex. */
  patFn?: (x: number, y: number, z: number, u: number, v: number) => [number, number];
  at?: [number, number, number];
  rot?: [number, number, number];
  scale?: [number, number, number];
  /** Extra transform applied after at/rot/scale. */
  matrix?: THREE.Matrix4;
}

/** Collects parts with uniform attributes, merged into one geometry. */
export class Parts {
  readonly list: THREE.BufferGeometry[] = [];

  add(g: THREE.BufferGeometry, color: RGB, o: PartOpts = {}): void {
    const geo = g.index ? g.toNonIndexed() : g;
    if (geo !== g) g.dispose();
    const pos = geo.attributes.position as THREE.BufferAttribute;
    const n = pos.count;
    const uv = geo.attributes.uv as THREE.BufferAttribute | undefined;
    const pat = new Float32Array(n * 3);
    if (o.pat) {
      for (let i = 0; i < n; i++) {
        const u = uv ? uv.getX(i) : 0;
        const v = uv ? uv.getY(i) : 0;
        const hv = o.patFn ? o.patFn(pos.getX(i), pos.getY(i), pos.getZ(i), u, v) : [v, u];
        pat[i * 3] = o.pat;
        pat[i * 3 + 1] = hv[0];
        pat[i * 3 + 2] = hv[1];
      }
    }
    _p.set(...(o.at ?? [0, 0, 0]));
    _q.setFromEuler(_e.set(...(o.rot ?? [0, 0, 0]), 'YXZ'));
    _s.set(...(o.scale ?? [1, 1, 1]));
    _m.compose(_p, _q, _s);
    geo.applyMatrix4(_m);
    if (o.matrix) geo.applyMatrix4(o.matrix);
    if (!geo.attributes.normal || o.flat) geo.computeVertexNormals();
    for (const k of Object.keys(geo.attributes)) if (k !== 'position' && k !== 'normal' && k !== 'color') geo.deleteAttribute(k);
    if (!geo.attributes.color) {
      const c = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) c.set(color, i * 3);
      geo.setAttribute('color', new THREE.BufferAttribute(c, 3));
    }
    geo.setAttribute('pat', new THREE.BufferAttribute(pat, 3));
    geo.setAttribute('emit', new THREE.BufferAttribute(new Float32Array(n).fill(o.emit ?? 0), 1));
    this.list.push(geo);
  }

  /** Cylinder strut between two points. */
  strut(a: THREE.Vector3, b: THREE.Vector3, r: number, color: RGB, seg = 6, o: PartOpts = {}): void {
    const d = new THREE.Vector3().subVectors(b, a);
    const len = d.length();
    if (len < 1e-3) return;
    const g = new THREE.CylinderGeometry(r, r, len, seg, 1, true);
    const q = new THREE.Quaternion().setFromUnitVectors(UP, d.divideScalar(len));
    const m = new THREE.Matrix4().compose(new THREE.Vector3().addVectors(a, b).multiplyScalar(0.5), q, new THREE.Vector3(1, 1, 1));
    this.add(g, color, { ...o, matrix: o.matrix ? o.matrix.clone().multiply(m) : m });
  }

  merge(): THREE.BufferGeometry | null {
    if (this.list.length === 0) return null;
    const g = mergeGeometries(this.list, false);
    for (const p of this.list) p.dispose();
    this.list.length = 0;
    g.computeBoundingSphere();
    return g;
  }
}

const mixC = (a: RGB, b: RGB, t: number): RGB => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const mulC = (a: RGB, k: number): RGB => [a[0] * k, a[1] * k, a[2] * k];

/** Rock colouring: weathered base, dark weed band at the waterline, paler lichen and guano on top. */
function rockColor(base: RGB, x: number, y: number, z: number, topY: number, seed: number): RGB {
  const n = vnoise3(x * 0.21, y * 0.35, z * 0.21, seed + 5);
  let c = mulC(base, 0.72 + 0.56 * n);
  const weed = 1 - THREE.MathUtils.smoothstep(y, 0.5, 3.2);
  c = mixC(c, [0.03, 0.035, 0.025], weed * 0.75);
  const top = THREE.MathUtils.smoothstep(y, topY * 0.55, topY * 0.9);
  const lichen = vnoise3(x * 0.4, y * 0.4, z * 0.4, seed + 9);
  c = mixC(c, [0.4, 0.39, 0.33], top * THREE.MathUtils.smoothstep(lichen, 0.45, 0.8) * 0.55);
  return c;
}

function paintRock(g: THREE.BufferGeometry, base: RGB, topY: number, seed: number): void {
  const pos = g.attributes.position as THREE.BufferAttribute;
  const c = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) c.set(rockColor(base, pos.getX(i), pos.getY(i), pos.getZ(i), topY, seed), i * 3);
  g.setAttribute('color', new THREE.BufferAttribute(c, 3));
}

/** Displace a closed solid along its (welded) normals with fractal noise: a weathered rock mass. */
export function noisyRock(g: THREE.BufferGeometry, amp: number, freq: number, seed: number, strata = 0): THREE.BufferGeometry {
  g.deleteAttribute('uv');
  g.deleteAttribute('normal');
  const w = mergeVertices(g, 1e-3);
  g.dispose();
  w.computeVertexNormals();
  const pos = w.attributes.position as THREE.BufferAttribute;
  const nor = w.attributes.normal as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    let d = fbm3(x * freq, y * freq * 1.3, z * freq, seed, 5) * amp;
    // Bedding planes: horizontal ledges cut into the cliff faces.
    if (strata > 0) d += strata * (Math.abs(Math.sin(y * 0.55 + fbm3(x * 0.05, 0, z * 0.05, seed + 3) * 2)) - 0.5);
    pos.setXYZ(i, x + nor.getX(i) * d, y + nor.getY(i) * d * 0.6, z + nor.getZ(i) * d);
  }
  w.computeVertexNormals();
  return w;
}

export interface Islet {
  geo: THREE.BufferGeometry;
  /** Waterline radius per angle (N samples over 2 pi, angle = atan2(z, x)). */
  waterR: Float32Array;
  /** Height of the plateau at the centre (where a tower stands). */
  topY: number;
  /** Extra collision circles (boulders). */
  circles: Circle[];
  radiusAt(ang: number): number;
}

export const WATER_SAMPLES = 72;

/** A rock islet: polar height field with cliffs, an underwater apron, and boulders around it. */
export function buildIslet(def: IsletDef, seed: number): Islet {
  const R = def.radius;
  const H = def.height;
  const M = WATER_SAMPLES;
  const rings = [0, 0.12, 0.24, 0.36, 0.46, 0.55, 0.63, 0.7, 0.77, 0.83, 0.88, 0.93, 0.97, 1.01, 1.06, 1.13, 1.24, 1.4, 1.62];
  const lo = THREE.MathUtils.lerp(0.35, 0.86, def.cliff);
  const pos: number[] = [];
  const idx: number[] = [];
  const rTheta = new Float32Array(M);
  for (let j = 0; j < M; j++) {
    const a = (j / M) * TAU;
    rTheta[j] = R * (1 + 0.2 * fbm3(Math.cos(a) * 1.2, Math.sin(a) * 1.2, 0.5, seed, 3) + 0.08 * fbm3(Math.cos(a) * 4, Math.sin(a) * 4, 2.5, seed + 1, 2));
  }
  const heightAt = (rho: number, x: number, z: number): number => {
    const k = 1 - THREE.MathUtils.smoothstep(rho, lo, 1.0);
    const n = fbm3(x * 0.06, 0.3, z * 0.06, seed + 2, 4);
    const top = H * (1 + 0.12 * n * THREE.MathUtils.smoothstep(rho, 0.15, 0.5)) - 0.06 * H * rho * rho;
    let y = top * Math.pow(k, 0.85);
    // Cliff faces: craggy detail grows with steepness.
    y += fbm3(x * 0.18, y * 0.1, z * 0.18, seed + 4, 3) * Math.min(1.5, H * 0.15) * THREE.MathUtils.smoothstep(rho, 0.3, 0.8);
    // Underwater apron.
    if (rho > 0.95) y -= (rho - 0.95) * 26 * (1 + 0.3 * n);
    return y;
  };
  // Centre vertex.
  pos.push(0, heightAt(0, 0, 0), 0);
  for (let i = 1; i < rings.length; i++) {
    for (let j = 0; j < M; j++) {
      const a = (j / M) * TAU;
      const rr = rings[i] * rTheta[j];
      let x = Math.cos(a) * rr;
      let z = Math.sin(a) * rr;
      const y = heightAt(rings[i], x, z);
      // Horizontal crag displacement (breaks the lathe look of the cliffs).
      const hd = 2.2 * THREE.MathUtils.smoothstep(rings[i], 0.4, 0.9) * Math.min(1, R / 30);
      x += fbm3(x * 0.09, y * 0.12, z * 0.09, seed + 6, 3) * hd;
      z += fbm3(x * 0.09 + 13, y * 0.12, z * 0.09, seed + 7, 3) * hd;
      pos.push(x, y, z);
    }
  }
  const vi = (ring: number, j: number): number => (ring === 0 ? 0 : 1 + (ring - 1) * M + (((j % M) + M) % M));
  for (let j = 0; j < M; j++) idx.push(0, vi(1, j + 1), vi(1, j));
  for (let i = 1; i < rings.length - 1; i++) {
    for (let j = 0; j < M; j++) {
      const a = vi(i, j), b = vi(i, j + 1), c = vi(i + 1, j), d = vi(i + 1, j + 1);
      idx.push(a, b, c, b, d, c);
    }
  }
  let geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  // Waterline radius per angle: first ring where the surface drops below y = 0.
  const waterR = new Float32Array(M);
  for (let j = 0; j < M; j++) {
    let wr = rTheta[j];
    for (let i = 1; i < rings.length - 1; i++) {
      const p0 = vi(i, j) * 3, p1 = vi(i + 1, j) * 3;
      const y0 = pos[p0 + 1], y1 = pos[p1 + 1];
      if (y0 >= 0 && y1 < 0) {
        const t = y0 / (y0 - y1);
        const r0 = Math.hypot(pos[p0], pos[p0 + 2]);
        const r1 = Math.hypot(pos[p1], pos[p1 + 2]);
        wr = r0 + (r1 - r0) * t;
        break;
      }
    }
    waterR[j] = wr;
  }
  const topY = Math.min(pos[1], heightAt(0.12, 0, 0));
  paintRock(geo, def.color, H, seed);
  const rocks = new Parts();
  rocks.add(geo, def.color);
  // Boulders strewn round the foot of the islet.
  const rnd = rng(seed * 7 + 1);
  const circles: Circle[] = [];
  for (let k = 0; k < def.boulders; k++) {
    const a = rnd() * TAU;
    const j = Math.round((a / TAU) * M) % M;
    const rr = waterR[j] * (0.98 + rnd() * 0.32);
    const br = 1.8 + rnd() * rnd() * 5.5;
    const x = Math.cos(a) * rr, z = Math.sin(a) * rr;
    const y = -br * 0.35 + rnd() * br * 0.5;
    let b: THREE.BufferGeometry = new THREE.IcosahedronGeometry(br, 1);
    b = noisyRock(b, br * 0.28, 0.45 / br, seed + k * 31);
    b.applyMatrix4(_m.compose(_p.set(x, y, z), _q.setFromEuler(_e.set(rnd() * 3, rnd() * 3, rnd() * 3)), _s.set(1, 0.7, 1)));
    paintRock(b, def.color, H, seed + k);
    rocks.add(b, def.color);
    if (y + br * 0.6 > -0.8) circles.push({ x, z, r: br * 0.9 });
  }
  geo = rocks.merge()!;
  const radiusAt = (ang: number): number => {
    const f = ((((ang / TAU) * M) % M) + M) % M;
    const i0 = Math.floor(f);
    const t = f - i0;
    return waterR[i0] * (1 - t) + waterR[(i0 + 1) % M] * t;
  };
  return { geo, waterR, topY, circles, radiusAt };
}

// ---------------------------------------------------------------- lighthouses

export interface Built {
  structure: Parts;
  rock: Parts;
  /** Local light position(s) computed by the builder. */
  lightPos: THREE.Vector3[];
  circles: Circle[];
}

/** TorusGeometry lies in the XY plane: this rotation lays a ring flat. */
const RING: [number, number, number] = [Math.PI / 2, 0, 0];
const DARK: RGB = [0.018, 0.018, 0.02];
const GLASS: RGB = [0.03, 0.032, 0.035];
const STONE_PLINTH: RGB = [0.3, 0.29, 0.27];
const SLATE: RGB = [0.05, 0.055, 0.06];
const WHITEWASH: RGB = [0.6, 0.59, 0.55];

function lanternAssembly(P: Parts, st: LighthouseStyle, yt: number, galleryR: number, towerTopR: number): THREE.Vector3 {
  const L = st.lantern;
  const segs = L.segments;
  const rl = L.radius;
  const sq = st.gallery === 'square';
  // Gallery deck and railing.
  if (sq) P.add(new THREE.BoxGeometry(galleryR * 2, 0.4, galleryR * 2), STONE_PLINTH, { at: [0, yt + 0.2, 0], flat: true });
  else P.add(new THREE.CylinderGeometry(galleryR, galleryR * 0.94, 0.4, 32), STONE_PLINTH, { at: [0, yt + 0.2, 0] });
  const railC: RGB = st.lantern.color[0] > 0.3 && st.lantern.color[1] < 0.2 ? [0.02, 0.02, 0.02] : st.lantern.color;
  const posts = sq ? 16 : 22;
  for (let k = 0; k < posts; k++) {
    let x: number, z: number;
    if (sq) {
      const side = Math.floor(k / 4), f = ((k % 4) + 0.5) / 4 - 0.5;
      const r = galleryR - 0.1;
      x = side === 0 ? r : side === 1 ? -r : f * 2 * r;
      z = side === 2 ? r : side === 3 ? -r : f * 2 * r;
    } else {
      const a = (k / posts) * TAU;
      x = Math.cos(a) * (galleryR - 0.1);
      z = Math.sin(a) * (galleryR - 0.1);
    }
    P.add(new THREE.BoxGeometry(0.06, 1.05, 0.06), railC, { at: [x, yt + 0.92, z] });
  }
  if (sq) {
    for (const h of [1.42, 0.9]) {
      const r = galleryR - 0.1;
      P.add(new THREE.BoxGeometry(2 * r, 0.06, 0.06), railC, { at: [0, yt + h, r] });
      P.add(new THREE.BoxGeometry(2 * r, 0.06, 0.06), railC, { at: [0, yt + h, -r] });
      P.add(new THREE.BoxGeometry(0.06, 0.06, 2 * r), railC, { at: [r, yt + h, 0] });
      P.add(new THREE.BoxGeometry(0.06, 0.06, 2 * r), railC, { at: [-r, yt + h, 0] });
    }
  } else {
    for (const h of [1.42, 0.9]) P.add(new THREE.TorusGeometry(galleryR - 0.1, 0.035, 4, 40), railC, { at: [0, yt + h, 0], rot: RING });
  }
  // Watch room (a short drum carrying the lantern), then the glazed lantern itself.
  const skeletal = st.shape === 'skeletal';
  const wr = Math.min(rl + 0.3, towerTopR + 0.2);
  const yWatch = skeletal ? 0 : 2.0;
  if (!skeletal) P.add(new THREE.CylinderGeometry(wr, wr, yWatch, Math.max(segs, 12)), st.colA, { at: [0, yt + 0.4 + yWatch / 2, 0] });
  const y0 = yt + 0.4 + yWatch;
  const gh = skeletal ? 1.3 : 2.6;
  P.add(new THREE.CylinderGeometry(rl, rl, gh, segs, 1, true), GLASS, { at: [0, y0 + gh / 2, 0], emit: 2 });
  P.add(new THREE.CylinderGeometry(rl + 0.05, rl + 0.05, 0.35, segs), L.color, { at: [0, y0 + 0.17, 0] });
  for (let k = 0; k < segs; k++) {
    const a = (k / segs) * TAU + Math.PI / segs;
    P.add(new THREE.BoxGeometry(0.07, gh, 0.07), L.color, { at: [Math.cos(a) * (rl + 0.02), y0 + gh / 2, Math.sin(a) * (rl + 0.02)] });
  }
  if (!skeletal) P.add(new THREE.TorusGeometry(rl + 0.02, 0.04, 4, segs), L.color, { at: [0, y0 + gh * 0.55, 0], rot: RING });
  const yr = y0 + gh;
  let ytop: number;
  if (L.roof === 'dome') {
    P.add(new THREE.SphereGeometry(rl * 1.12, 20, 7, 0, TAU, 0, Math.PI / 2), L.color, { at: [0, yr, 0], scale: [1, 0.78, 1] });
    ytop = yr + rl * 1.12 * 0.78;
  } else if (L.roof === 'cone') {
    const h = rl * 1.05;
    P.add(new THREE.ConeGeometry(rl * 1.18, h, segs), L.color, { at: [0, yr + h / 2, 0], flat: segs <= 10 });
    ytop = yr + h;
  } else {
    P.add(new THREE.CylinderGeometry(rl * 1.25, rl * 1.25, 0.35, segs), L.color, { at: [0, yr + 0.17, 0], flat: true });
    P.add(new THREE.CylinderGeometry(rl * 0.45, rl * 0.55, 0.6, segs), L.color, { at: [0, yr + 0.65, 0], flat: true });
    ytop = yr + 0.95;
  }
  // Ventilator ball and lightning rod.
  P.add(new THREE.SphereGeometry(skeletal ? 0.16 : 0.32, 10, 6), L.color, { at: [0, ytop + 0.25, 0] });
  P.add(new THREE.CylinderGeometry(0.03, 0.03, 1.6, 4), DARK, { at: [0, ytop + 1.1, 0] });
  if (st.gallery === 'double' && !skeletal) {
    // Narrow upper catwalk round the lantern base (cleaning gallery).
    P.add(new THREE.TorusGeometry(rl + 0.55, 0.04, 4, 32), railC, { at: [0, y0 + 1.0, 0], rot: RING });
    P.add(new THREE.CylinderGeometry(rl + 0.6, rl + 0.6, 0.12, 24), STONE_PLINTH, { at: [0, y0 + 0.1, 0] });
  }
  return new THREE.Vector3(0, y0 + gh * 0.5, 0);
}


function cottage(P: Parts, at: [number, number, number], yaw: number, w: number, h: number, d: number, wallC: RGB, roofC: RGB, lit: boolean): void {
  const M = new THREE.Matrix4().compose(new THREE.Vector3(...at), new THREE.Quaternion().setFromAxisAngle(UP, yaw), new THREE.Vector3(1, 1, 1));
  P.add(new THREE.BoxGeometry(w, h + 3, d), wallC, { at: [0, (h - 3) / 2, 0], matrix: M, flat: true });
  // Gable roof: a triangular prism along x.
  const rr = (d * 1.12) / Math.sqrt(3);
  P.add(new THREE.CylinderGeometry(rr, rr, w + 0.6, 3, 1, false, Math.PI / 2), roofC, { at: [0, h + rr / 2, 0], rot: [0, 0, Math.PI / 2], matrix: M, flat: true });
  for (const cx of [-w / 2 + 0.6, w / 2 - 0.6]) P.add(new THREE.BoxGeometry(0.8, 2.2, 0.8), wallC, { at: [cx, h + rr * 0.9, 0], matrix: M, flat: true });
  const nW = Math.max(2, Math.round(w / 3));
  for (let k = 0; k < nW; k++) {
    const x = -w / 2 + (w * (k + 0.5)) / nW;
    const on = lit && k % 2 === 0;
    P.add(new THREE.BoxGeometry(0.9, 1.1, 0.12), on ? [0.05, 0.04, 0.03] : GLASS, { at: [x, h * 0.55, d / 2 + 0.03], matrix: M, emit: on ? 1 : 0 });
    P.add(new THREE.BoxGeometry(0.9, 1.1, 0.12), GLASS, { at: [x, h * 0.55, -d / 2 - 0.03], matrix: M });
  }
  P.add(new THREE.BoxGeometry(1.0, 2.0, 0.12), [0.05, 0.035, 0.025], { at: [w / 2 - 1.2, 1.0, d / 2 + 0.03], matrix: M });
}

/** A lighthouse on its islet. */
export function buildLighthouse(st: LighthouseStyle, islet: Islet, seed: number): Built {
  const P = new Parts();
  const R = new Parts();
  const rnd = rng(seed * 13 + 3);
  const y0 = islet.topY;
  const rb = st.baseRadius, rt = st.topRadius, H = st.height;
  // Plinth: masonry base sunk into the rock.
  const pr = rb + 1.4;
  if (st.shape === 'square') P.add(new THREE.BoxGeometry(pr * 1.6, 4.5, pr * 1.6), STONE_PLINTH, { at: [0, y0 - 1.0, 0], flat: true });
  else P.add(new THREE.CylinderGeometry(pr, pr + 0.3, 4.5, st.shape === 'octagonal' ? 8 : 28), STONE_PLINTH, { at: [0, y0 - 1.0, 0], flat: st.shape === 'octagonal' });
  const yb = y0 + 1.25;
  const yt = yb + H;
  const radiusAtH = (h: number): number => rt + (rb - rt) * Math.pow(1 - h, 1.25);
  if (st.shape === 'round') {
    const pts: THREE.Vector2[] = [];
    const n = 16;
    for (let i = 0; i <= n; i++) {
      const h = (i / n) * 0.96;
      pts.push(new THREE.Vector2(radiusAtH(h), h * H));
    }
    // Corbelled top flaring out under the gallery.
    pts.push(new THREE.Vector2(radiusAtH(0.985) + 0.35, H * 0.985));
    pts.push(new THREE.Vector2(radiusAtH(1) + 0.75, H));
    pts.push(new THREE.Vector2(0.01, H));
    P.add(new THREE.LatheGeometry(pts, 48), [1, 1, 1], { at: [0, yb, 0], pat: 1, patFn: (_x, y, _z, u) => [y / H, u] });
  } else if (st.shape === 'octagonal' || st.shape === 'square') {
    const segs = st.shape === 'octagonal' ? 8 : 4;
    const k = st.shape === 'square' ? Math.SQRT2 : 1 / Math.cos(Math.PI / 8);
    P.add(new THREE.CylinderGeometry(rt * k, rb * k, H, segs, 8), [1, 1, 1], {
      at: [0, yb + H / 2, 0], rot: [0, Math.PI / segs, 0], flat: true, pat: 1, patFn: (_x, y, _z, u) => [(y + H / 2) / H, u],
    });
    // Cornice under the gallery.
    P.add(new THREE.CylinderGeometry((rt + 0.7) * k, rt * k, 0.8, segs), STONE_PLINTH, { at: [0, yt - 0.4, 0], rot: [0, Math.PI / segs, 0], flat: true });
  } else {
    // Skeletal iron tower: six legs splayed on the reef, rings and cross-bracing, a central stair tube.
    const legs = 6;
    const leg = (i: number, h: number): THREE.Vector3 => {
      const a = (i / legs) * TAU;
      const r = rb + (rt - rb) * h;
      return new THREE.Vector3(Math.cos(a) * r, yb + h * H, Math.sin(a) * r);
    };
    const iron = st.colA;
    for (let i = 0; i < legs; i++) P.strut(leg(i, -0.08), leg(i, 1), 0.2, iron, 6);
    const levels = 5;
    for (let l = 0; l <= levels; l++) {
      const h = l / levels;
      for (let i = 0; i < legs; i++) {
        P.strut(leg(i, h), leg(i + 1, h), 0.09, iron, 4);
        if (l < levels) {
          P.strut(leg(i, h), leg(i + 1, h + 1 / levels), 0.06, iron, 4);
          P.strut(leg(i + 1, h), leg(i, h + 1 / levels), 0.06, iron, 4);
        }
      }
    }
    P.add(new THREE.CylinderGeometry(0.75, 0.75, H, 12), st.colB, { at: [0, yb + H / 2, 0] });
    P.add(new THREE.CylinderGeometry(rt + 0.9, rt + 0.9, 0.5, 6), iron, { at: [0, yt, 0], flat: true });
    // Concrete footings.
    for (let i = 0; i < legs; i++) {
      const p = leg(i, -0.08);
      P.add(new THREE.CylinderGeometry(0.9, 1.1, 2.5, 8), STONE_PLINTH, { at: [p.x, p.y - 0.4, p.z] });
    }
  }
  // Door and windows up the tower (round / polygonal towers).
  if (st.shape !== 'skeletal') {
    const doorA = rnd() * TAU;
    const r0 = radiusAtH(0.02) + 0.05;
    P.add(new THREE.BoxGeometry(1.2, 2.3, 0.35), [0.05, 0.035, 0.025], { at: [Math.cos(doorA) * r0, yb + 1.15, Math.sin(doorA) * r0], rot: [0, -doorA + Math.PI / 2, 0] });
    const nW = Math.max(2, Math.floor(H / 6.5));
    for (let k = 1; k <= nW; k++) {
      const h = k / (nW + 1);
      const a = doorA + (k % 2 === 0 ? 0.4 : Math.PI + 0.4);
      const r = (st.shape === 'round' ? radiusAtH(h) : rt + (rb - rt) * (1 - h)) + 0.04;
      const lit = st.cottage !== 'none' && k === nW;
      P.add(new THREE.BoxGeometry(0.6, 1.0, 0.3), lit ? [0.05, 0.04, 0.03] : GLASS, { at: [Math.cos(a) * r, yb + h * H, Math.sin(a) * r], rot: [0, -a + Math.PI / 2, 0], emit: lit ? 1 : 0 });
    }
  }
  const galleryR = st.shape === 'skeletal' ? rt + 0.85 : rt + (st.shape === 'round' ? 1.25 : 1.0);
  const light = lanternAssembly(P, st, yt, galleryR, rt);
  // Keeper's buildings.
  const ca = rnd() * TAU;
  if (st.cottage === 'side' || st.cottage === 'attached') {
    const attached = st.cottage === 'attached';
    const dist = attached ? rb + 4.4 : rb + 8.5;
    const cx = Math.cos(ca) * dist, cz = Math.sin(ca) * dist;
    const w = attached ? 9 : 10, h = attached ? 6.5 : 3.8, d = attached ? 7 : 6;
    cottage(P, [cx, y0, cz], -ca + Math.PI / 2, w, h, d, attached ? st.colA : WHITEWASH, SLATE, true);
    if (!attached) {
      // Low boundary wall round the yard.
      const wallR = dist + 5;
      for (let k = 0; k < 18; k++) {
        const a0 = ca - 1.1 + (k / 18) * 2.2;
        P.add(new THREE.BoxGeometry(0.5, 1.4, (wallR * 2.2) / 18 + 0.1), WHITEWASH, { at: [Math.cos(a0) * wallR, y0 + 0.4, Math.sin(a0) * wallR], rot: [0, -a0, 0] });
      }
    }
  } else if (st.cottage === 'hut') {
    const cx = Math.cos(ca) * (rb + 4), cz = Math.sin(ca) * (rb + 4);
    P.add(new THREE.BoxGeometry(3, 4.5, 2.6), [0.42, 0.41, 0.38], { at: [cx, y0 + 0.6, cz], rot: [0, -ca, 0], flat: true });
    P.add(new THREE.BoxGeometry(3.4, 0.2, 3.0), DARK, { at: [cx, y0 + 2.95, cz], rot: [0, -ca, 0.08], flat: true });
  }
  if (st.jetty) {
    // Concrete landing stage from the cliff top down to the sea, with a davit post.
    const ja = ca + Math.PI * 0.8;
    const wr = islet.radiusAt(ja);
    const M = new THREE.Matrix4().compose(new THREE.Vector3(0, 0, 0), new THREE.Quaternion().setFromAxisAngle(UP, -ja + Math.PI / 2), new THREE.Vector3(1, 1, 1));
    const rise = y0 + 0.5;
    const run = wr * 0.55;
    const slope = Math.atan2(rise + 1.0, run);
    const lr = Math.hypot(rise + 1.0, run);
    P.add(new THREE.BoxGeometry(3.2, 1.0, lr), [0.33, 0.32, 0.3], { at: [0, (rise - 1.0) / 2 - 0.4, wr * 0.72], rot: [slope, 0, 0], matrix: M, flat: true });
    P.add(new THREE.BoxGeometry(5, 1.4, 6), [0.33, 0.32, 0.3], { at: [0, 0.1, wr + 2.5], matrix: M, flat: true });
    P.add(new THREE.CylinderGeometry(0.15, 0.15, 5, 6), [0.2, 0.06, 0.03], { at: [1.8, 3.2, wr + 1.5], matrix: M });
  }
  return { structure: P, rock: R, lightPos: [light], circles: [] };
}
