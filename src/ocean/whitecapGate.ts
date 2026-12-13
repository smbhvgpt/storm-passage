import { CASCADES, WIND_DIR } from '../config';

/**
 * Whitecap segmentation gate shared by the foam source (OceanSim MERGE_FS) and the whitecap
 * shading (waterShader). Real whitecaps break in patches a few to ~15 m long along a crest and
 * last a few seconds: a wave group carries the breaking zone at the group velocity (half the phase
 * speed), so each crest runs through it, breaks for ~3 s and stops. The gate is value noise in a
 * wind-aligned frame that drifts downwind at c_g. It must tile with the cascade, so the frame axis
 * is the integer lattice vector closest to the wind (all lattice coordinates stay periodic).
 */

function latticeAxis(): [number, number] {
  let best: [number, number] = [1, 0];
  let bestErr = Infinity;
  const a0 = Math.atan2(WIND_DIR.z, WIND_DIR.x);
  for (let a = -3; a <= 3; a++) {
    for (let b = -3; b <= 3; b++) {
      if (a === 0 && b === 0) continue;
      let e = Math.atan2(b, a) - a0;
      e = Math.abs(Math.atan2(Math.sin(e), Math.cos(e)));
      // Prefer short vectors (longer lattice period) unless the angle is clearly better.
      const score = e + 0.01 * Math.hypot(a, b);
      if (score < bestErr) {
        bestErr = score;
        best = [a, b];
      }
    }
  }
  return best;
}

export const GATE_AXIS = latticeAxis();
const AXIS_LEN = Math.hypot(GATE_AXIS[0], GATE_AXIS[1]);

/** Gate parameters for a cascade tile: cells per lattice period (coarse along/cross, fine along/cross). */
export function gateCells(tileSize: number): [number, number, number, number] {
  const period = tileSize / AXIS_LEN;
  // Coarse cells ~30 m along the wind, ~12 m along the crest; fine octave ~2.5x smaller.
  const ca = Math.max(2, Math.round(period / 30));
  const cc = Math.max(2, Math.round(period / 12));
  return [ca, cc, Math.max(3, Math.round(ca * 2.5)), Math.max(3, Math.round(cc * 2.5))];
}

/** Group velocity of the waves whose breaking each cascade's foam comes from (m/s). */
export const GATE_CG = [6.4, 3.0, 0.0];

/** smoothstep edges applied to the gate value (foam source and whitecap shading alike). */
export const GATE_EDGES: [number, number] = [0.22, 0.5];

const f = (x: number): string => x.toFixed(4);
const c0 = gateCells(CASCADES[0].size);

/**
 * GLSL: whitecapGate(rest, tile, cells, cg) in 0..1 (uniform-ish, mean ~0.5). `rest` is the
 * rest-frame position in metres, `windDir` must be declared by the including shader.
 * GATE0_CELLS / GATE0_CG are the cascade-0 constants for shaders that only need that cascade.
 */
export const GATE_GLSL = /* glsl */ `
const vec2 GATE_AXIS = vec2(${f(GATE_AXIS[0])}, ${f(GATE_AXIS[1])});
const vec4 GATE0_CELLS = vec4(${f(c0[0])}, ${f(c0[1])}, ${f(c0[2])}, ${f(c0[3])});
const float GATE0_CG = ${f(GATE_CG[0])};
// Gate pass band (smoothstep edges on the gate value): ~3/4 of the crest length can break at a
// time, in patches with dark gaps between them. Shared so the foam source and the shading agree.
const float GATE_LO = ${f(GATE_EDGES[0])};
const float GATE_HI = ${f(GATE_EDGES[1])};
float gateHash(vec2 c) {
  vec3 p3 = fract(vec3(c.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float gateNoise(vec2 q, vec2 n, float seed) {
  vec2 i = floor(q);
  vec2 fr = q - i;
  vec2 u = fr * fr * (3.0 - 2.0 * fr);
  vec2 i0 = mod(i, n) + seed;
  vec2 i1 = mod(i + 1.0, n) + seed;
  return mix(mix(gateHash(i0), gateHash(vec2(i1.x, i0.y)), u.x),
             mix(gateHash(vec2(i0.x, i1.y)), gateHash(i1), u.x), u.y);
}
float whitecapGate(vec2 rest, float tile, vec4 cells, float cg, float t) {
  vec2 drift = mod(windDir * (t * cg), vec2(tile));
  vec2 x = (rest - drift) / tile;
  vec2 q = vec2(dot(x, GATE_AXIS), dot(x, vec2(-GATE_AXIS.y, GATE_AXIS.x)));
  return gateNoise(q * cells.xy, cells.xy, 11.0) * 0.7 + gateNoise(q * cells.zw, cells.zw, 47.0) * 0.3;
}
`;
