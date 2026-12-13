// Global tuning for the storm scene. Units: metres, seconds, radians. +Y is up.

export const G = 9.81;

/** Direction the wind blows TOWARD, in the XZ plane (radians from +X toward +Z). */
export const WIND_ANGLE = 0.35;
export const WIND_DIR = { x: Math.cos(WIND_ANGLE), z: Math.sin(WIND_ANGLE) };
/** Mean 10 m wind speed (m/s). ~24 m/s is Beaufort 9–10. */
export const WIND_SPEED = 24;

export interface SeaComponent {
  hs: number; // significant wave height (m)
  tp: number; // peak period (s)
  gamma: number; // JONSWAP peak enhancement
  angle: number; // mean direction of travel (radians)
  spreadScale: number; // multiplies the directional spreading exponent (higher = narrower)
}

/** A wind sea plus a crossing swell: two systems make the sea irregular. */
export const SEA: SeaComponent[] = [
  { hs: 5.4, tp: 8.2, gamma: 3.3, angle: WIND_ANGLE, spreadScale: 1.0 },
  { hs: 3.0, tp: 12.5, gamma: 5.0, angle: WIND_ANGLE + 0.85, spreadScale: 3.0 },
];

export const FFT_SIZE = 256;

export interface CascadeDef {
  size: number; // tile size (m)
  kMin: number; // lowest wavenumber stored in this cascade (rad/m)
  kMax: number; // highest wavenumber stored (exclusive)
  choppy: number; // horizontal displacement scale (lambda)
}

const L0 = 613;
const L1 = 89;
const L2 = 13.7;
const TAU = Math.PI * 2;

export const CASCADES: CascadeDef[] = [
  { size: L0, kMin: 0.0001, kMax: (TAU / L1) * 4, choppy: 1.2 },
  { size: L1, kMin: (TAU / L1) * 4, kMax: (TAU / L2) * 5, choppy: 1.15 },
  { size: L2, kMin: (TAU / L2) * 5, kMax: 9999, choppy: 0.75 },
];

/** Resolution of the CPU copy of cascade 0 used for physics and camera clearance. */
export const CPU_FFT_SIZE = 128;

export const SEED = 1337;
