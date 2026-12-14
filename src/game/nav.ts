/**
 * Navigation conventions, shared by the compass, chart, radio and passage.
 *
 * World: three.js x/z plane. North = -Z, East = +X. A boat heading h (radians, as in
 * BoatPhysics / main.ts) points along (sin h, cos h). Compass bearings are degrees clockwise
 * from north in [0, 360).
 */
export const NM = 1852; // metres per nautical mile

const wrap360 = (d: number): number => ((d % 360) + 360) % 360;

/** Compass bearing (deg) of the world direction (dx, dz). */
export function bearingDeg(dx: number, dz: number): number {
  return wrap360((Math.atan2(dx, -dz) * 180) / Math.PI);
}

/** Compass bearing (deg) of a boat/camera heading h (radians, direction (sin h, cos h)). */
export function headingToBearingDeg(h: number): number {
  return wrap360(180 - (h * 180) / Math.PI);
}

/** World unit direction (x, z) for a compass bearing in degrees. */
export function bearingToDir(deg: number): { x: number; z: number } {
  const r = (deg * Math.PI) / 180;
  return { x: Math.sin(r), z: -Math.cos(r) };
}

/** Signed smallest difference a - b in degrees, in (-180, 180]. */
export function bearingDiff(a: number, b: number): number {
  const d = wrap360(a - b);
  return d > 180 ? d - 360 : d;
}

const POINTS16 = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
const WORDS8 = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];

/** 16-point abbreviation, e.g. 'WSW'. */
export function cardinal16(deg: number): string {
  return POINTS16[Math.round(wrap360(deg) / 22.5) % 16];
}

/** 8-point words for radio speech, e.g. 'south-west'. */
export function cardinalWords(deg: number): string {
  return WORDS8[Math.round(wrap360(deg) / 45) % 8];
}

/** '172°' (three digits, as read off a compass). */
export function formatBearing(deg: number): string {
  return `${Math.round(wrap360(deg)) % 360}`.padStart(3, '0') + '°';
}

/** Distance in nautical miles, e.g. '2.8 nm' ('0.4 nm' below one mile). */
export function formatDistance(m: number): string {
  return `${(m / NM).toFixed(1)} nm`;
}
