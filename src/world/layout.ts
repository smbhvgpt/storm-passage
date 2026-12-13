// The charted world: fixed landmarks at fixed positions (deterministic; no randomness at runtime).
// Pure data + pure math (no three.js), so it can be sanity-checked in node.

import { WIND_ANGLE } from '../config';

export type RGB = [number, number, number];

/** A rotating optic: beams (bearing offsets in degrees) sweep round once per `period` seconds. */
export interface RotatingPattern {
  kind: 'rotating';
  beams: number[];
  period: number;
}
/** A fixed (non-rotating) light switched on during `on` intervals (s) of every `period` seconds. */
export interface FixedPattern {
  kind: 'fixed';
  on: [number, number][];
  period: number;
}
export type LightPattern = RotatingPattern | FixedPattern;

export interface LightDef {
  /** Position in the landmark's local frame (metres; landmark yaw applied). */
  pos: [number, number, number];
  /** Linear chromaticity (max component 1). */
  color: RGB;
  /** Peak luminous intensity (cd, scene units). */
  intensity: number;
  pattern: LightPattern;
  /** Steady glow between flashes, as a fraction of the peak (the lit lantern room). */
  floor: number;
  /** Time offset (s) so lights don't flash in step. */
  phase: number;
  /** On/off ramp (s): ~0.03 LED, ~0.12 incandescent/rotating. */
  ramp: number;
  /** Horizontal beam spread (1-sigma, degrees) for rotating optics. */
  spread?: number;
  /** Radius of the optic (m): the lamp's apparent size close up. */
  lampRadius: number;
  /** Lens/beam half-angle (deg) of the visible shafts (rotating optics only). */
  beamHalfAngle?: number;
  /** Float with the sea (the wreck buoy). */
  floating?: boolean;
}

export type TowerShape = 'round' | 'octagonal' | 'square' | 'skeletal';
export type TowerPattern = 'plain' | 'bands' | 'spiral' | 'checker' | 'midband';

export interface LighthouseStyle {
  shape: TowerShape;
  /** Tower height from the plinth top to the gallery floor (m). */
  height: number;
  baseRadius: number;
  topRadius: number;
  pattern: TowerPattern;
  colA: RGB;
  colB: RGB;
  /** Bands count / spiral turns / checker rows. */
  patN: number;
  lantern: { color: RGB; roof: 'dome' | 'cone' | 'flat'; segments: number; radius: number };
  gallery: 'round' | 'square' | 'double';
  cottage: 'none' | 'side' | 'attached' | 'hut';
  jetty: boolean;
}

export interface IsletDef {
  radius: number;
  height: number;
  color: RGB;
  boulders: number;
  /** Cliff sharpness 0..1 (1 = sheer). */
  cliff: number;
}

export type LandmarkKind = 'lighthouse' | 'wreck' | 'stack' | 'platform';

export interface LandmarkDef {
  id: string;
  name: string;
  kind: LandmarkKind;
  x: number;
  z: number;
  /** Orientation about +Y (rad). */
  yaw: number;
  seed: number;
  islet: IsletDef | null;
  tower?: LighthouseStyle;
  lights: LightDef[];
  /** Chart notation shown on discovery. */
  characteristic: string;
  /** One-line note under the name. */
  note: string;
}

// --- colours (linear) ---
const W_HALOGEN: RGB = [1, 0.9, 0.74];
const W_LED: RGB = [1, 0.97, 0.93];
const RED: RGB = [1, 0.055, 0.025];
const GREEN: RGB = [0.08, 1, 0.42];
const PAINT_WHITE: RGB = [0.68, 0.67, 0.63];
const PAINT_RED: RGB = [0.38, 0.045, 0.03];
const PAINT_BLACK: RGB = [0.028, 0.028, 0.03];
const STONE: RGB = [0.34, 0.33, 0.3];

/** The boat's opening heading (main.ts: quartering into the sea). Landmarks are laid out around it. */
const H0 = Math.atan2(-Math.cos(WIND_ANGLE), -Math.sin(WIND_ANGLE)) + 0.75;
/** Position at `dist` metres on heading `H0 + rel` (heading h -> direction (sin h, cos h)). */
function at(rel: number, dist: number): { x: number; z: number } {
  const h = H0 + rel;
  return { x: Math.round(Math.sin(h) * dist), z: Math.round(Math.cos(h) * dist) };
}

const lh = (
  id: string,
  name: string,
  rel: number,
  dist: number,
  yaw: number,
  seed: number,
  islet: IsletDef,
  tower: LighthouseStyle,
  light: Omit<LightDef, 'pos'>,
  characteristic: string,
  note: string,
): LandmarkDef => ({ id, name, kind: 'lighthouse', ...at(rel, dist), yaw, seed, islet, tower, lights: [{ pos: [0, 0, 0], ...light }], characteristic, note });

/**
 * Nine charted marks, 1.7-5.8 km from the start, spread round the compass. Lighthouse light
 * positions are filled in by the builder (top of the tower); the rest are given here.
 */
export const LANDMARKS: LandmarkDef[] = [
  lh('skerrow', 'Skerrow Light', 0.22, 1750, 0.4, 11,
    { radius: 34, height: 9, color: [0.2, 0.2, 0.19], boulders: 9, cliff: 0.7 },
    {
      shape: 'round', height: 26, baseRadius: 3.7, topRadius: 2.4, pattern: 'plain', colA: PAINT_WHITE, colB: PAINT_WHITE, patN: 0,
      lantern: { color: PAINT_BLACK, roof: 'dome', segments: 14, radius: 1.75 }, gallery: 'round', cottage: 'side', jetty: true,
    },
    { color: W_HALOGEN, intensity: 2.6e6, pattern: { kind: 'rotating', beams: [0, 20], period: 10 }, floor: 0.004, phase: 0, ramp: 0.12, spread: 2.0, lampRadius: 0.9, beamHalfAngle: 2.2 },
    'Fl(2) W 10s', 'white tower, keeper’s cottage'),
  lh('duncarrow', 'Duncarrow Light', 0.1, 3950, 1.3, 23,
    { radius: 26, height: 6, color: [0.12, 0.12, 0.125], boulders: 7, cliff: 0.85 },
    {
      shape: 'round', height: 36, baseRadius: 4.2, topRadius: 2.6, pattern: 'bands', colA: PAINT_WHITE, colB: PAINT_RED, patN: 5,
      lantern: { color: PAINT_RED, roof: 'dome', segments: 16, radius: 1.9 }, gallery: 'double', cottage: 'none', jetty: false,
    },
    { color: W_HALOGEN, intensity: 3.2e6, pattern: { kind: 'rotating', beams: [0, 180], period: 10 }, floor: 0.004, phase: 3.1, ramp: 0.12, spread: 2.2, lampRadius: 1.0, beamHalfAngle: 2.4 },
    'Fl W 5s', 'red and white bands'),
  lh('varra', 'Varra Ness Light', 2.6, 3400, -0.6, 37,
    { radius: 52, height: 14, color: [0.27, 0.24, 0.21], boulders: 12, cliff: 0.55 },
    {
      shape: 'octagonal', height: 21, baseRadius: 4.6, topRadius: 3.5, pattern: 'plain', colA: STONE, colB: STONE, patN: 0,
      lantern: { color: [0.06, 0.16, 0.12], roof: 'dome', segments: 12, radius: 2.3 }, gallery: 'square', cottage: 'attached', jetty: false,
    },
    { color: W_HALOGEN, intensity: 1.6e5, pattern: { kind: 'fixed', on: [[0, 4.5]], period: 6 }, floor: 0, phase: 1.3, ramp: 0.15, lampRadius: 1.2 },
    'Oc W 6s', 'granite octagon, green dome'),
  lh('sgeir', 'Black Sgeir Beacon', -1.12, 4500, 0.9, 41,
    { radius: 21, height: 3.2, color: [0.075, 0.075, 0.08], boulders: 10, cliff: 0.4 },
    {
      shape: 'skeletal', height: 18, baseRadius: 5, topRadius: 1.5, pattern: 'plain', colA: [0.16, 0.05, 0.03], colB: PAINT_WHITE, patN: 0,
      lantern: { color: PAINT_WHITE, roof: 'cone', segments: 8, radius: 0.9 }, gallery: 'round', cottage: 'hut', jetty: false,
    },
    { color: GREEN, intensity: 4e4, pattern: { kind: 'fixed', on: [[0, 0.5]], period: 3 }, floor: 0, phase: 0.7, ramp: 0.03, lampRadius: 0.45 },
    'Fl G 3s', 'iron lattice on a low reef'),
  lh('corran', 'Corran Spit Light', Math.PI - 0.05, 5250, 2.2, 53,
    { radius: 30, height: 7, color: [0.25, 0.25, 0.24], boulders: 8, cliff: 0.75 },
    {
      shape: 'round', height: 45, baseRadius: 4.4, topRadius: 2.5, pattern: 'spiral', colA: PAINT_WHITE, colB: PAINT_BLACK, patN: 2,
      lantern: { color: RED, roof: 'cone', segments: 16, radius: 1.85 }, gallery: 'round', cottage: 'side', jetty: false,
    },
    { color: W_HALOGEN, intensity: 3.6e6, pattern: { kind: 'rotating', beams: [0, 12, 24], period: 15 }, floor: 0.004, phase: 6.0, ramp: 0.12, spread: 1.8, lampRadius: 1.0, beamHalfAngle: 2.0 },
    'Fl(3) W 15s', 'tall black and white spiral'),
  lh('kilbrannan', 'Kilbrannan Light', 0.78, 5800, -1.0, 67,
    { radius: 30, height: 18, color: [0.19, 0.18, 0.17], boulders: 6, cliff: 0.95 },
    {
      shape: 'square', height: 15, baseRadius: 3.1, topRadius: 2.6, pattern: 'midband', colA: PAINT_WHITE, colB: PAINT_BLACK, patN: 0,
      lantern: { color: PAINT_BLACK, roof: 'flat', segments: 8, radius: 1.6 }, gallery: 'square', cottage: 'none', jetty: false,
    },
    { color: RED, intensity: 1.8e6, pattern: { kind: 'rotating', beams: [0, 180], period: 12 }, floor: 0.005, phase: 2.2, ramp: 0.12, spread: 2.0, lampRadius: 0.8, beamHalfAngle: 2.2 },
    'Fl R 6s', 'square tower on a high rock'),
  {
    id: 'mara', name: 'Old Mara Rock', kind: 'stack', ...at(-0.72, 2350), yaw: 0.3, seed: 79,
    islet: { radius: 30, height: 2.5, color: [0.17, 0.105, 0.075], boulders: 12, cliff: 0.3 },
    lights: [], characteristic: 'unlit', note: 'sea stacks and the arch',
  },
  {
    id: 'hesper', name: 'Wreck of the Hesper', kind: 'wreck', ...at(-1.95, 3050), yaw: 1.9, seed: 83,
    islet: { radius: 24, height: 1.6, color: [0.1, 0.1, 0.1], boulders: 9, cliff: 0.2 },
    lights: [
      // Isolated-danger pillar buoy, ~70 m off the wreck: floats with the sea.
      { pos: [55, 6.2, 40], color: W_LED, intensity: 9e3, pattern: { kind: 'fixed', on: [[0, 0.4], [1.2, 1.6]], period: 5 }, floor: 0, phase: 0.4, ramp: 0.03, lampRadius: 0.25, floating: true },
    ],
    characteristic: 'buoy Fl(2) W 5s', note: 'freighter aground on the reef',
  },
  {
    id: 'brenna', name: 'Brenna Alpha', kind: 'platform', ...at(1.32, 2650), yaw: 0.55, seed: 97,
    islet: null,
    lights: [
      // Morse "U" (..-) from the deck corner; steady red obstruction lights on the derrick and flare boom.
      { pos: [14.5, 29.5, 14.5], color: W_LED, intensity: 6e4, pattern: { kind: 'fixed', on: [[0, 0.5], [1.0, 1.5], [2.0, 3.5]], period: 15 }, floor: 0, phase: 4.0, ramp: 0.03, lampRadius: 0.35 },
      { pos: [6, 63.9, -6], color: RED, intensity: 4e3, pattern: { kind: 'fixed', on: [[0, 1]], period: 1 }, floor: 1, phase: 0, ramp: 0.03, lampRadius: 0.3 },
      { pos: [-14, 30.6, 12], color: RED, intensity: 2e3, pattern: { kind: 'fixed', on: [[0, 1]], period: 1 }, floor: 1, phase: 0, ramp: 0.03, lampRadius: 0.25 },
      { pos: [-44.5, 49.7, -14], color: RED, intensity: 2e3, pattern: { kind: 'fixed', on: [[0, 1]], period: 1 }, floor: 1, phase: 0, ramp: 0.03, lampRadius: 0.25 },
    ],
    characteristic: 'Mo(U) W 15s', note: 'abandoned gas platform',
  },
];

const TAU = Math.PI * 2;
const wrapPi = (a: number): number => a - TAU * Math.floor((a + Math.PI) / TAU);

/** Bearing (heading, rad) of beam 0 of a rotating light at time t. Matches Object3D.rotation.y. */
export function beamYaw(l: LightDef, t: number): number {
  const p = l.pattern;
  if (p.kind !== 'rotating') return 0;
  return ((t + l.phase) / p.period) * TAU;
}

/**
 * Intensity seen by an observer, as a fraction of the light's peak (floor included).
 * bearing: heading from the light to the observer (atan2(dx, dz)), world. landmarkYaw: the
 * landmark's yaw (rotating optics are defined in its frame). elev: observer elevation angle (rad).
 */
export function observedFraction(l: LightDef, t: number, bearing: number, elev: number, landmarkYaw: number): number {
  const p = l.pattern;
  if (p.kind === 'rotating') {
    const y0 = beamYaw(l, t) + landmarkYaw;
    const sig = ((l.spread ?? 2) * Math.PI) / 180;
    let best = 0;
    for (const b of p.beams) {
      const d = wrapPi(bearing - (y0 + (b * Math.PI) / 180));
      const v = Math.exp(-0.5 * (d / sig) * (d / sig));
      if (v > best) best = v;
    }
    const ev = elev / 0.09;
    return l.floor + (1 - l.floor) * best * Math.exp(-0.5 * ev * ev);
  }
  const ph = (((t + l.phase) % p.period) + p.period) % p.period;
  let v = 0;
  for (const [a, b] of p.on) {
    const r = Math.max(l.ramp, 1e-3);
    const u = Math.min(Math.max((ph - a) / r, 0), 1) * Math.min(Math.max((b - ph) / r, 0), 1);
    if (u > v) v = u;
  }
  return l.floor + (1 - l.floor) * v;
}
