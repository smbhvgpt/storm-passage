import * as THREE from 'three';
import type { RGB } from './layout';
import { type Built, type Circle, Parts, noisyRock } from './geometry';
import { rng, vnoise3 } from './noise';

// Non-lighthouse landmarks: the wreck, the sea stacks and arch, the gas platform, the pillar buoy.

const TAU = Math.PI * 2;
const UP = new THREE.Vector3(0, 1, 0);

const RUST_BLACK: RGB = [0.035, 0.03, 0.028];
const ANTIFOUL: RGB = [0.2, 0.04, 0.03];
const RUST_DECK: RGB = [0.1, 0.065, 0.045];
const SUPER_WHITE: RGB = [0.46, 0.45, 0.42];
const STEEL_GREY: RGB = [0.2, 0.2, 0.2];
const SAFETY_YELLOW: RGB = [0.5, 0.36, 0.06];
const OXIDE_RED: RGB = [0.3, 0.07, 0.035];
const DARK: RGB = [0.018, 0.018, 0.02];
const GLASS: RGB = [0.03, 0.032, 0.035];

/** A lofted hull shell: stations along z, sections from port deck edge round the keel to starboard. */
function hullGeometry(L: number, beam: number): { hull: THREE.BufferGeometry; deck: THREE.BufferGeometry } {
  const NS = 26;
  const xs = [1, 1, 0.97, 0.8, 0, -0.8, -0.97, -1, -1];
  const pos: number[] = [];
  const deck: number[] = [];
  const sec = (u: number): { hb: number; dy: number; ky: number } => {
    let hb = beam / 2;
    if (u > 0.3) hb *= Math.sqrt(Math.max(0, 1 - ((u - 0.3) / 0.7) ** 2));
    if (u < -0.62) hb *= 1 - 0.28 * ((-0.62 - u) / 0.38) ** 2;
    const dy = 4 + 2.4 * Math.max(0, (u - 0.55) / 0.45) ** 1.5 + 0.6 * Math.max(0, (-u - 0.7) / 0.3);
    const ky = -6 + 3.5 * Math.max(0, (u - 0.82) / 0.18) ** 2;
    return { hb, dy, ky };
  };
  const ring = (u: number): THREE.Vector3[] => {
    const { hb, dy, ky } = sec(u);
    const ys = [dy, ky + 2.6, ky + 1.0, ky + 0.25, ky, ky + 0.25, ky + 1.0, ky + 2.6, dy];
    const z = (u * L) / 2;
    return xs.map((f, k) => new THREE.Vector3(f * hb, ys[k], z));
  };
  const quad = (out: number[], a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, d: THREE.Vector3): void => {
    out.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z, b.x, b.y, b.z, d.x, d.y, d.z, c.x, c.y, c.z);
  };
  let prev = ring(-1);
  // Transom: fan over the stern section.
  const c0 = new THREE.Vector3(0, (prev[0].y + prev[4].y) / 2, prev[0].z);
  for (let k = 0; k < prev.length - 1; k++) pos.push(c0.x, c0.y, c0.z, prev[k + 1].x, prev[k + 1].y, prev[k + 1].z, prev[k].x, prev[k].y, prev[k].z);
  deck.push(prev[0].x, prev[0].y, prev[0].z, prev[8].x, prev[8].y, prev[8].z, c0.x, prev[0].y, c0.z);
  for (let i = 1; i <= NS; i++) {
    const u = -1 + (2 * i) / NS;
    const cur = ring(u);
    for (let k = 0; k < cur.length - 1; k++) quad(pos, prev[k], prev[k + 1], cur[k], cur[k + 1]);
    quad(deck, prev[8], prev[0], cur[8], cur[0]);
    prev = cur;
  }
  const mk = (a: number[]): THREE.BufferGeometry => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(a, 3));
    return g;
  };
  return { hull: mk(pos), deck: mk(deck) };
}

/** The freighter Hesper: aground on a low reef, down by the stern, listing to port. */
export function buildWreck(islet: { geo: THREE.BufferGeometry }, seed: number): Built & { buoyAt: THREE.Vector3 } {
  void islet;
  const P = new Parts();
  const R = new Parts();
  const L = 78, B = 13;
  // Pose: bow up 7 deg, list 15 deg, stern sunk; the bow rests over the reef at the landmark origin.
  const pose = new THREE.Matrix4().compose(
    new THREE.Vector3(0, -4.4, -28),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.125, 0.0, 0.26, 'YXZ')),
    new THREE.Vector3(1, 1, 1),
  );
  const { hull, deck } = hullGeometry(L, B);
  // Paint the hull: black topsides above the old waterline, red bottom below it.
  const hp = hull.attributes.position as THREE.BufferAttribute;
  const hc = new Float32Array(hp.count * 3);
  for (let i = 0; i < hp.count; i++) {
    const y = hp.getY(i);
    hc.set(y > -0.3 ? RUST_BLACK : ANTIFOUL, i * 3);
  }
  hull.setAttribute('color', new THREE.BufferAttribute(hc, 3));
  P.add(hull, RUST_BLACK, { matrix: pose, flat: true, pat: 2, patFn: () => [0, 0] });
  P.add(deck, RUST_DECK, { matrix: pose, flat: true, pat: 2, patFn: () => [0, 0] });
  const box = (w: number, h: number, d: number, x: number, y: number, z: number, c: RGB, emit = 0): void =>
    P.add(new THREE.BoxGeometry(w, h, d), c, { at: [x, y, z], matrix: pose, flat: true, pat: 2, patFn: () => [0, 0], emit });
  // Aft accommodation, bridge, funnel.
  box(12, 9, 10, 0, 4 + 4.5, -29, SUPER_WHITE);
  box(11, 3, 8, 0, 4 + 10.5, -30, SUPER_WHITE);
  box(15, 2.6, 3.5, 0, 4 + 13.3, -26.5, SUPER_WHITE);
  for (let k = 0; k < 6; k++) box(1.6, 1.0, 0.15, -5 + k * 2, 4 + 13.4, -24.7, GLASS);
  for (let k = 0; k < 5; k++) for (const s of [-1, 1]) box(0.15, 0.9, 1.1, s * 6.05, 4 + 6.5, -33 + k * 2, GLASS);
  P.add(new THREE.CylinderGeometry(1.9, 2.2, 6.5, 14), RUST_BLACK, { at: [0, 4 + 15.5, -33.5], rot: [-0.12, 0, 0], matrix: pose, pat: 2, patFn: () => [0, 0] });
  P.add(new THREE.CylinderGeometry(2.21, 2.21, 1.0, 14, 1, true), [0.32, 0.05, 0.03], { at: [0, 4 + 16.2, -33.6], rot: [-0.12, 0, 0], matrix: pose });
  // Hatch coamings (one cover gone: a black hole into the flooded hold).
  for (const z of [-12, 3, 18]) box(8.5, 1.4, 10, 0, 4.6, z, z === 3 ? DARK : [0.12, 0.1, 0.07]);
  // Kingposts and derricks, foremast.
  const kp = (z: number, h: number, boomA: number): void => {
    for (const s of [-1, 1]) P.add(new THREE.CylinderGeometry(0.35, 0.45, h, 8), [0.35, 0.3, 0.22], { at: [s * 3.2, 4 + h / 2, z], matrix: pose, pat: 2, patFn: () => [0, 0] });
    P.add(new THREE.BoxGeometry(7, 0.6, 0.6), [0.35, 0.3, 0.22], { at: [0, 4 + h - 0.6, z], matrix: pose, flat: true });
    const a = new THREE.Vector3(3.2, 5.5, z).applyMatrix4(pose);
    const b = new THREE.Vector3(3.2 + Math.sin(boomA) * 13, 9, z + Math.cos(boomA) * 13).applyMatrix4(pose);
    P.strut(a, b, 0.22, [0.3, 0.26, 0.2], 6);
  };
  kp(-19, 11, 0.4);
  kp(11, 11, 2.2);
  P.add(new THREE.CylinderGeometry(0.3, 0.45, 15, 8), [0.35, 0.3, 0.22], { at: [0, 4 + 2.4 + 7.5, 33], matrix: pose });
  // Forecastle bulwark.
  box(B * 0.7, 1.2, 0.3, 0, 7.2, 30, RUST_BLACK);
  // Collision: circles along the hull's centreline.
  const circles: Circle[] = [];
  for (let z = -36; z <= 34; z += 10) {
    const p = new THREE.Vector3(0, 0, z).applyMatrix4(pose);
    circles.push({ x: p.x, z: p.z, r: 7.5 });
  }
  const rnd = rng(seed);
  void rnd;
  return { structure: P, rock: R, lightPos: [], circles, buoyAt: new THREE.Vector3(55, 0, 40) };
}

/** Old Mara Rock: a great stack, a second leaning stack, and an arch to a third pillar. */
export function buildStacks(seed: number, color: RGB): Built {
  const R = new Parts();
  const rnd = rng(seed);
  const paint = (g: THREE.BufferGeometry, topY: number): void => {
    const pos = g.attributes.position as THREE.BufferAttribute;
    const c = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      const n = vnoise3(x * 0.15, y * 0.45, z * 0.15, seed + 3);
      // Sandstone strata: banded tone with height, dark wet weed at the foot, pale bird-lime on ledges.
      const band = 0.8 + 0.35 * Math.sin(y * 0.9 + n * 3);
      let r = color[0] * band * (0.75 + 0.5 * n), gg = color[1] * band * (0.75 + 0.5 * n), b = color[2] * band * (0.75 + 0.5 * n);
      const weed = 1 - THREE.MathUtils.smoothstep(y, 0.5, 3.5);
      r += (0.03 - r) * weed * 0.8;
      gg += (0.035 - gg) * weed * 0.8;
      b += (0.025 - b) * weed * 0.8;
      const lime = THREE.MathUtils.smoothstep(vnoise3(x * 0.5, y * 2.0, z * 0.5, seed + 8), 0.7, 0.9) * THREE.MathUtils.smoothstep(y, topY * 0.3, topY * 0.7);
      c.set([r + (0.45 - r) * lime * 0.6, gg + (0.44 - gg) * lime * 0.6, b + (0.4 - b) * lime * 0.6], i * 3);
    }
    g.setAttribute('color', new THREE.BufferAttribute(c, 3));
  };
  const stack = (x: number, z: number, r0: number, r1: number, h: number, lean: number, s: number): void => {
    let g: THREE.BufferGeometry = new THREE.CylinderGeometry(r1, r0, h + 12, 26, 18);
    g.translate(0, (h + 12) / 2 - 12, 0);
    // Rounded weathered top.
    const pp = g.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < pp.count; i++) {
      const y = pp.getY(i);
      if (y > h - 0.01) pp.setY(i, h + 0.8 * Math.cos(Math.hypot(pp.getX(i), pp.getZ(i)) / r1));
    }
    g = noisyRock(g, Math.min(r0, 8) * 0.32, 0.07, s, 1.4);
    g.applyMatrix4(new THREE.Matrix4().compose(new THREE.Vector3(x, 0, z), new THREE.Quaternion().setFromEuler(new THREE.Euler(lean, rnd() * TAU, lean * 0.5)), new THREE.Vector3(1, 1, 1)));
    paint(g, h);
    R.add(g, color);
  };
  stack(0, 0, 17, 10, 52, 0.02, seed + 1);
  stack(58, -20, 10, 6, 34, 0.09, seed + 2);
  stack(-36, 18, 8.5, 7, 30, -0.03, seed + 3);
  // The arch: a thick half ring springing from the great stack to the third pillar.
  const ax = -18, az = 9;
  const span = Math.hypot(36, 18) / 2;
  let arch: THREE.BufferGeometry = new THREE.TorusGeometry(span, 5.5, 10, 22, Math.PI);
  arch = noisyRock(arch, 1.8, 0.09, seed + 4, 0.6);
  arch.applyMatrix4(new THREE.Matrix4().compose(new THREE.Vector3(ax, 15, az), new THREE.Quaternion().setFromAxisAngle(UP, Math.atan2(9, 18)), new THREE.Vector3(1, 0.85, 1)));
  paint(arch, 30);
  R.add(arch, color);
  return {
    structure: new Parts(),
    rock: R,
    lightPos: [],
    circles: [
      // Slightly inside the craggy faces, so a careful helmsman can thread the arch.
      { x: 0, z: 0, r: 16 },
      { x: 58, z: -20, r: 10 },
      { x: -36, z: 18, r: 8 },
    ],
  };
}

/** Brenna Alpha: an abandoned four-legged gas platform with a derrick, helideck and flare boom. */
export function buildPlatform(): Built {
  const P = new Parts();
  const v = (x: number, y: number, z: number): THREE.Vector3 => new THREE.Vector3(x, y, z);
  const S = 12;
  const deckY = 24;
  // Legs (yellow above the splash zone, black-rusted below), braces.
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      P.add(new THREE.CylinderGeometry(1.4, 1.6, deckY + 14, 16), SAFETY_YELLOW, { at: [sx * S, (deckY - 14) / 2, sz * S], pat: 2, patFn: () => [0, 0] });
      P.add(new THREE.CylinderGeometry(1.65, 1.65, 6, 16, 1, true), [0.05, 0.04, 0.03], { at: [sx * S, 0, sz * S], pat: 2, patFn: () => [0, 0] });
    }
  }
  const corners = [v(S, 0, S), v(-S, 0, S), v(-S, 0, -S), v(S, 0, -S)];
  for (const y of [5, 15]) {
    for (let i = 0; i < 4; i++) {
      const a = corners[i].clone().setY(y), b = corners[(i + 1) % 4].clone().setY(y);
      P.strut(a, b, 0.45, SAFETY_YELLOW, 8, { pat: 2, patFn: () => [0, 0] });
      if (y === 5) {
        P.strut(a, b.clone().setY(15), 0.35, SAFETY_YELLOW, 6, { pat: 2, patFn: () => [0, 0] });
        P.strut(a.clone().setY(15), b, 0.35, SAFETY_YELLOW, 6, { pat: 2, patFn: () => [0, 0] });
      }
    }
  }
  // Deck, modules.
  P.add(new THREE.BoxGeometry(34, 3, 34), STEEL_GREY, { at: [0, deckY + 1.5, 0], flat: true, pat: 2, patFn: () => [0, 0] });
  P.add(new THREE.BoxGeometry(20, 8, 13), SUPER_WHITE, { at: [-5, deckY + 3 + 4, 9], flat: true, pat: 2, patFn: () => [0, 0] });
  P.add(new THREE.BoxGeometry(10, 5, 10), [0.4, 0.38, 0.3], { at: [8, deckY + 3 + 2.5, -10], flat: true, pat: 2, patFn: () => [0, 0] });
  for (let k = 0; k < 6; k++) P.add(new THREE.BoxGeometry(1.4, 1.0, 0.15), GLASS, { at: [-13 + k * 3.2, deckY + 8.5, 15.55], flat: true });
  // Helideck on stilts over the accommodation.
  P.add(new THREE.CylinderGeometry(10, 10, 0.6, 8), [0.12, 0.13, 0.12], { at: [-14, deckY + 6.3, 12], flat: true });
  for (let k = 0; k < 4; k++) {
    const a = (k / 4) * TAU + 0.4;
    P.strut(v(-14 + Math.cos(a) * 6, deckY + 3, 12 + Math.sin(a) * 6), v(-14 + Math.cos(a) * 8, deckY + 6, 12 + Math.sin(a) * 8), 0.3, STEEL_GREY, 6);
  }
  // Derrick: four-legged lattice tower.
  const dx = 6, dz = -6, base = deckY + 3, top = 62;
  const dl = (i: number, h: number): THREE.Vector3 => {
    const hw = 4 + (0.9 - 4) * h;
    const sx = i === 0 || i === 3 ? 1 : -1, sz = i < 2 ? 1 : -1;
    return v(dx + sx * hw, base + h * (top - base), dz + sz * hw);
  };
  for (let i = 0; i < 4; i++) P.strut(dl(i, 0), dl(i, 1), 0.28, OXIDE_RED, 6);
  const lv = 6;
  for (let l = 0; l < lv; l++) {
    const h0 = l / lv, h1 = (l + 1) / lv;
    for (let i = 0; i < 4; i++) {
      P.strut(dl(i, h1), dl((i + 1) % 4, h1), 0.14, OXIDE_RED, 4);
      P.strut(dl(i, h0), dl((i + 1) % 4, h1), 0.1, OXIDE_RED, 4);
    }
  }
  P.add(new THREE.BoxGeometry(2.6, 1.6, 2.6), OXIDE_RED, { at: [dx, top + 0.6, dz], flat: true });
  // Crane: pedestal and a boom resting at 35 deg.
  P.add(new THREE.CylinderGeometry(1.1, 1.3, 6, 10), SAFETY_YELLOW, { at: [13, deckY + 6, 13], pat: 2, patFn: () => [0, 0] });
  P.strut(v(13, deckY + 9, 13), v(13 + 22, deckY + 9 + 15, 13 - 6), 0.45, SAFETY_YELLOW, 6, { pat: 2, patFn: () => [0, 0] });
  // Flare boom reaching out from the west corner (cold: the platform is shut in).
  P.strut(v(-17, deckY + 2, -14), v(-44, 47.5, -14), 0.7, STEEL_GREY, 8);
  P.strut(v(-17, deckY - 2, -14), v(-42, 46, -14), 0.35, STEEL_GREY, 6);
  P.add(new THREE.CylinderGeometry(0.9, 0.7, 2.2, 10), DARK, { at: [-44.5, 48.3, -14] });
  // Lamp housings (the glass is the emissive bit; the glare sprites do the rest).
  // emit 2 = the main (white) light, 3 = steady red obstruction lights.
  for (const [p, e] of [[v(14.5, 29.5, 14.5), 2], [v(6, 63.9, -6), 3], [v(-14, 30.6, 12), 3], [v(-44.5, 49.7, -14), 3]] as const) {
    P.add(new THREE.CylinderGeometry(0.4, 0.4, 0.6, 10), GLASS, { at: [p.x, p.y, p.z], emit: e });
  }
  const circles: Circle[] = corners.map((c) => ({ x: c.x, z: c.z, r: 2.4 }));
  return { structure: P, rock: new Parts(), lightPos: [], circles };
}

/** Isolated-danger pillar buoy (black with a red band, two black balls), origin at its waterline. */
export function buildBuoy(): THREE.BufferGeometry {
  const P = new Parts();
  const RED: RGB = [0.36, 0.035, 0.025];
  P.add(new THREE.CylinderGeometry(1.5, 1.2, 2.2, 16), DARK, { at: [0, 0.2, 0] });
  P.add(new THREE.CylinderGeometry(1.55, 1.55, 0.35, 16), [0.05, 0.05, 0.05], { at: [0, 1.2, 0] });
  P.add(new THREE.CylinderGeometry(0.55, 0.7, 1.4, 12), DARK, { at: [0, 2.0, 0] });
  P.add(new THREE.CylinderGeometry(0.52, 0.55, 1.2, 12), RED, { at: [0, 3.3, 0] });
  P.add(new THREE.CylinderGeometry(0.48, 0.52, 1.0, 12), DARK, { at: [0, 4.4, 0] });
  P.add(new THREE.SphereGeometry(0.33, 12, 8), DARK, { at: [0, 5.15, 0] });
  P.add(new THREE.SphereGeometry(0.33, 12, 8), DARK, { at: [0, 5.85, 0] });
  P.add(new THREE.CylinderGeometry(0.03, 0.03, 1.2, 4), DARK, { at: [0, 5.5, 0] });
  P.add(new THREE.CylinderGeometry(0.16, 0.16, 0.3, 10), GLASS, { at: [0, 6.25, 0], emit: 2 });
  P.add(new THREE.CylinderGeometry(0.2, 0.2, 0.06, 10), DARK, { at: [0, 6.43, 0] });
  return P.merge()!;
}
