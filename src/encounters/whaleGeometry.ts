import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

export type WhaleSpecies = 'humpback' | 'fin';

export interface WhaleSpec {
  species: WhaleSpecies;
  /** Snout to the end of the tail stock (m); the flukes extend behind it. */
  length: number;
  /** Max body radius (m). */
  radius: number;
  /** Dorsal fin: base start/end (fraction of length), height (m), sweep (m). */
  finA: number;
  finB: number;
  finH: number;
  finSweep: number;
  /** Fluke span and root chord (m). */
  flukeSpan: number;
  flukeChord: number;
  /** Pectoral flipper length (m) and whiteness. */
  flipperLen: number;
  flipperTint: number;
  /** Blowhole position (fraction of length). */
  blowAt: number;
  swimSpeed: number;
}

export const SPECS: Record<WhaleSpecies, WhaleSpec> = {
  humpback: { species: 'humpback', length: 13.2, radius: 1.75, finA: 0.6, finB: 0.71, finH: 0.42, finSweep: 0.55, flukeSpan: 4.3, flukeChord: 1.15, flipperLen: 4.0, flipperTint: 0.85, blowAt: 0.22, swimSpeed: 2.3 },
  fin: { species: 'fin', length: 19.0, radius: 1.55, finA: 0.7, finB: 0.76, finH: 0.62, finSweep: 0.75, flukeSpan: 4.2, flukeChord: 1.05, flipperLen: 2.0, flipperTint: 0.1, blowAt: 0.2, swimSpeed: 3.6 },
};

/** Body radius profile 0..1 along t = u / length. */
export function profile(t: number): number {
  if (t <= 0.32) {
    const q = 1 - t / 0.32;
    return 0.08 + 0.92 * Math.sqrt(Math.max(0, 1 - q * q));
  }
  const s = THREE.MathUtils.smoothstep(t, 0.32, 1.0);
  return 1 - 0.9 * Math.pow(s, 1.25);
}

function widthK(t: number): number {
  return THREE.MathUtils.lerp(1.08, 1.0, THREE.MathUtils.smoothstep(t, 0, 0.35)) * THREE.MathUtils.lerp(1.0, 0.42, THREE.MathUtils.smoothstep(t, 0.6, 0.95));
}

/** Height of the dorsal surface above the spine at t (m). */
export function topHeight(spec: WhaleSpec, t: number): number {
  const keel = THREE.MathUtils.lerp(1, 1.25, THREE.MathUtils.smoothstep(t, 0.68, 0.95));
  const flat = THREE.MathUtils.lerp(spec.species === 'humpback' ? 0.66 : 0.6, 0.92, THREE.MathUtils.smoothstep(t, 0.0, 0.32));
  return spec.radius * profile(t) * flat * keel;
}

function bottomHeight(spec: WhaleSpec, t: number): number {
  const keel = THREE.MathUtils.lerp(1, 1.2, THREE.MathUtils.smoothstep(t, 0.68, 0.95));
  const belly = spec.species === 'humpback' ? 1.08 : 1.0;
  return spec.radius * profile(t) * belly * keel;
}

const NA = 28;
const NU = 72;

function finish(pos: number[], idx: number[], tint: number[]): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('tint', new THREE.Float32BufferAttribute(tint, 1));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** Body: elliptical rings, flat rostrum, laterally compressed keeled tail stock. +Z = forward, u = -z. */
function body(spec: WhaleSpec): THREE.BufferGeometry {
  const pos: number[] = [];
  const tint: number[] = [];
  const idx: number[] = [];
  const L = spec.length;
  pos.push(0, -0.05, 0.02); // snout tip
  tint.push(0);
  for (let i = 1; i <= NU; i++) {
    const t = Math.pow(i / NU, 1.15);
    const u = t * L;
    const rx = spec.radius * profile(t) * widthK(t);
    const ryT = topHeight(spec, t);
    const ryB = bottomHeight(spec, t);
    for (let k = 0; k < NA; k++) {
      const a = (k / NA) * Math.PI * 2;
      const c = Math.cos(a);
      const sn = Math.sin(a);
      // Dorsal / ventral keels on the tail stock.
      const keelSharp = THREE.MathUtils.smoothstep(t, 0.72, 0.97) * 0.35 * Math.pow(Math.abs(c), 12);
      const x = rx * sn * (1 - keelSharp);
      const y = (c >= 0 ? ryT : ryB) * c;
      pos.push(x, y, -u);
      let w = 0;
      if (spec.species === 'fin') {
        // White belly; the right lower jaw is white (fin whale asymmetry), right side = -x.
        w = THREE.MathUtils.smoothstep(-c, 0.25, 0.7) * 0.8;
        if (t < 0.24 && x < 0) w = Math.max(w, THREE.MathUtils.smoothstep(-c, -0.35, 0.1) * 0.75 * (1 - THREE.MathUtils.smoothstep(t, 0.18, 0.24)));
      } else {
        // Humpback: pale pleated throat/belly patches, variable.
        w = THREE.MathUtils.smoothstep(-c, 0.45, 0.85) * 0.55 * (1 - THREE.MathUtils.smoothstep(t, 0.45, 0.65));
      }
      tint.push(w);
    }
  }
  for (let k = 0; k < NA; k++) idx.push(0, 1 + ((k + 1) % NA), 1 + k);
  for (let i = 0; i < NU - 1; i++) {
    const r0 = 1 + i * NA;
    const r1 = r0 + NA;
    for (let k = 0; k < NA; k++) {
      const k1 = (k + 1) % NA;
      idx.push(r0 + k, r0 + k1, r1 + k);
      idx.push(r0 + k1, r1 + k1, r1 + k);
    }
  }
  // Cap the tail stock end (hidden inside the fluke root).
  const last = 1 + (NU - 1) * NA;
  pos.push(0, 0, -L - 0.05);
  tint.push(0);
  const cap = pos.length / 3 - 1;
  for (let k = 0; k < NA; k++) idx.push(last + k, last + ((k + 1) % NA), cap);
  return finish(pos, idx, tint);
}

/** A thin surface from a (s, v) grid; `pt` fills [x, y, z] and returns the tint. Both sides built. */
function plate(ns: number, nv: number, pt: (s: number, v: number, side: number, out: number[]) => number): THREE.BufferGeometry {
  const pos: number[] = [];
  const tint: number[] = [];
  const idx: number[] = [];
  const o = [0, 0, 0];
  for (let side = 0; side < 2; side++) {
    const base = pos.length / 3;
    for (let j = 0; j <= nv; j++) {
      for (let i = 0; i <= ns; i++) {
        const tw = pt(i / ns, j / nv, side === 0 ? 1 : -1, o);
        pos.push(o[0], o[1], o[2]);
        tint.push(tw);
      }
    }
    for (let j = 0; j < nv; j++) {
      for (let i = 0; i < ns; i++) {
        const a = base + j * (ns + 1) + i;
        const b = a + 1;
        const c = a + ns + 1;
        const d = c + 1;
        if (side === 0) idx.push(a, b, d, a, d, c);
        else idx.push(a, d, b, a, c, d);
      }
    }
  }
  return finish(pos, idx, tint);
}

function dorsalFin(spec: WhaleSpec): THREE.BufferGeometry {
  const L = spec.length;
  const uA = spec.finA * L;
  const uB = spec.finB * L;
  const hump = spec.species === 'humpback';
  return plate(10, 8, (s, v, side, o) => {
    const uTip = uB + spec.finSweep;
    // Leading edge rises gently (humpback: a long low hump), trailing edge concave (falcate).
    const le = uA + (uTip - uA) * Math.pow(v, hump ? 0.5 : 0.8);
    const te = uB + (uTip - uB) * Math.pow(v, hump ? 1.6 : 2.4);
    const u = THREE.MathUtils.lerp(le, te, s);
    const t = u / L;
    const top = topHeight(spec, t) - 0.06;
    const th = (hump ? 0.16 : 0.12) * (1 - v * 0.85) * Math.pow(Math.sin(Math.PI * s), 0.5);
    o[0] = side * th * (0.3 + 0.7 * (1 - v));
    o[1] = top + spec.finH * v * (0.85 + 0.15 * Math.sin(Math.PI * s));
    o[2] = -u;
    return 0;
  });
}

function flukes(spec: WhaleSpec): THREE.BufferGeometry {
  const L = spec.length;
  const uF = L - 0.35;
  const hump = spec.species === 'humpback';
  return plate(24, 6, (s, c, side, o) => {
    const sg = s * 2 - 1;
    const as = Math.abs(sg);
    const le = uF + 0.55 * spec.flukeChord * Math.pow(as, 1.3);
    const chord = spec.flukeChord * (1 - 0.72 * Math.pow(as, 1.6));
    let te = le + chord - 0.32 * spec.flukeChord * Math.exp(-((sg / 0.09) ** 2));
    if (hump) te += 0.04 * Math.sin(sg * 37) * (1 - as * 0.6); // scalloped trailing edge
    const u = THREE.MathUtils.lerp(le, te, c);
    const th = 0.11 * spec.flukeChord * (1 - 0.8 * as) * Math.pow(Math.sin(Math.PI * c), 0.6) + 0.004;
    o[0] = sg * spec.flukeSpan * 0.5;
    o[1] = side * th - 0.04 * sg * sg;
    o[2] = -u;
    // Humpback flukes: pale undersides.
    return hump && side < 0 ? 0.75 : 0;
  });
}

function flipper(spec: WhaleSpec, sideX: number): THREE.BufferGeometry {
  const L = spec.length;
  const u0 = 0.3 * L;
  const t0 = u0 / L;
  const rootX = spec.radius * profile(t0) * widthK(t0) * 0.82 * sideX;
  const rootY = -bottomHeight(spec, t0) * 0.45;
  const dir = new THREE.Vector3(0.78 * sideX, -0.3, -0.55).normalize();
  const chordDir = new THREE.Vector3(0, 0, -1).addScaledVector(dir, dir.z).normalize();
  const nrm = new THREE.Vector3().crossVectors(dir, chordDir).normalize();
  const hump = spec.species === 'humpback';
  return plate(14, 5, (a, cc, side, o) => {
    const c = cc * 2 - 1;
    const chord = spec.flipperLen * (hump ? 0.15 : 0.3) * (1 - 0.75 * a) * (a < 0.08 ? 0.75 + a * 3 : 1);
    // Humpback flippers: knobbly (tubercled) leading edge.
    const knob = hump && c < -0.6 ? 0.03 * Math.max(0, Math.sin(a * 60)) : 0;
    const th = spec.flipperLen * 0.03 * (1 - 0.7 * a) * Math.sqrt(Math.max(0, 1 - c * c)) + 0.005;
    const along = a * spec.flipperLen;
    const cw = c * (chord * 0.5 + knob);
    o[0] = rootX + dir.x * along + chordDir.x * cw + nrm.x * th * side;
    o[1] = rootY + dir.y * along + chordDir.y * cw + nrm.y * th * side;
    o[2] = -u0 + dir.z * along + chordDir.z * cw + nrm.z * th * side;
    return spec.flipperTint * (hump ? 1 : 0.3 + 0.7 * (side < 0 ? 1 : 0));
  });
}

/** The full whale (body, dorsal fin, flukes, flippers) in body-local coordinates (u = -z). */
export function buildWhaleGeometry(spec: WhaleSpec): { geometry: THREE.BufferGeometry; spineLength: number } {
  const parts = [body(spec), dorsalFin(spec), flukes(spec), flipper(spec, 1), flipper(spec, -1)];
  const geometry = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  geometry.computeBoundingBox();
  const spineLength = -geometry.boundingBox!.min.z + 0.05;
  return { geometry, spineLength };
}
