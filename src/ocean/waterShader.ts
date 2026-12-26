import { ROGUE_GLSL } from '../encounters/rogueField';
import { GATE_GLSL } from './whitecapGate';

// Long-wave modulation of the short waves (hydrodynamic/aerodynamic MTF): short chop bunches up
// and steepens on compressed long-wave crests and their forward (downwind) faces, and is stretched
// smooth in the troughs. Shared by the vertex (geometry) and fragment (normals, roughness) stages.
const MTF_GLSL = /* glsl */ `
float mtfOf(vec4 g, float h) {
  return 1.0 + 3.0 * (1.0 - g.z) + 0.12 * h - 1.2 * dot(g.xy, windDir);
}
`;

// The four fixed directions of the low-sky ring (0-45 deg) that lights the water and the foam.
const RING_GLSL = /* glsl */ `
vec3 ringDir(int k) {
  float ak = float(k) * 1.5708 + 0.3927;
  return vec3(cos(ak) * 0.94, 0.34, sin(ak) * 0.94);
}
`;

// Compile-time switches (set through OceanMesh.setDefines):
//   WAVE_SHADOW    the waves shadow the boat's lamps (heightfield marches); off on Low.
//   WATER_DEBUG    the debugMode views. This build also runs the foam terms and the lifted lamp
//                  marches where their weight is zero (FULL), so the views stay complete.
//   WHITECAP_SKIP  no whitecap lookups on calm water. NOT exact: drops faint flecks on ~2% of it.
//   ENV_RING_VS    the low-sky ring is read per vertex (flat varyings) instead of per pixel. Same
//                  picture; trades four tiny cube reads per pixel for 48 bytes per vertex.

export const WATER_VS = /* glsl */ `
in vec4 inst; // node x, z, size, level
uniform sampler2D disp0;
uniform sampler2D disp1;
uniform sampler2D disp2;
uniform sampler2D deriv0;
uniform vec3 tileSize;
uniform vec3 texelWorld;
uniform float halfTexel;
uniform float patchRes;
uniform float rangeK;
uniform vec2 windDir;
uniform sampler2D wakeTex;
uniform vec2 wakeCenter;
uniform float wakeSize;
uniform vec3 lodFocus; // boat xz, distance bias: the mesh stays fine around the hull at any range
uniform float time;
out vec3 vWorld;
out vec2 vRest;
out float vDist;
out float vHeight;
out float vH0;
#ifdef ENV_RING_VS
uniform samplerCube envMap;
flat out vec3 vRing[4];
${RING_GLSL}
#endif

float lodFor(float cell, float texel) { return max(log2(max(cell / texel, 1e-4)), 0.0); }
float hashV(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float vnoiseV(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hashV(i), hashV(i + vec2(1, 0)), u.x), mix(hashV(i + vec2(0, 1)), hashV(i + vec2(1, 1)), u.x), u.y);
}
${MTF_GLSL}
${ROGUE_GLSL}
void main() {
  vec2 grid = position.xz;
  float size = inst.z;
  vec2 wp = inst.xy + grid * size;
  float range = rangeK * size;
  vec2 dxz = wp - cameraPosition.xz;
  float dy = max(abs(cameraPosition.y) - 8.0, 0.0);
  float d = sqrt(dot(dxz, dxz) + dy * dy);
  d = min(d, length(wp - lodFocus.xy) + lodFocus.z);
  float morph = clamp((d - 0.62 * range) / (0.33 * range), 0.0, 1.0);
  vec2 fracPart = fract(grid * patchRes * 0.5) * 2.0 / patchRes;
  wp -= fracPart * size * morph;

  float cell = size / patchRes * (1.0 + morph);
  vec2 uvb = wp / tileSize.x + halfTexel;
  float lod0 = lodFor(cell, texelWorld.x);
  // (Under the monster wave the wind sea riding it is flattened: seaScale, identical on the CPU.)
  vec3 D = textureLod(disp0, uvb, lod0).xyz * seaScale(wp);
  // Rare rogue / monster wave packets (analytic, identical on the CPU twin): part of the long-wave field.
  vec2 rgSlope;
  float rgJac;
  D += rogueEval(wp, rgSlope, rgJac);
  vH0 = D.y;
  // Keep the (mip-filtered) chop in the geometry far out, so distant crest silhouettes are
  // serrated by the medium waves riding them instead of rolling as smooth dunes. The mip follows
  // the cell size (including the morph), so only what the mesh can resolve survives: no crawl.
  float w1 = 1.0 - smoothstep(tileSize.y / 8.0, tileSize.y / 4.0, cell);
  float w2 = 1.0 - smoothstep(tileSize.z / 24.0, tileSize.z / 10.0, cell);
  if (w1 > 0.0) {
    // Chop stands up on the long-wave crests and lies down in the troughs (milder than the
    // shading modulation so the geometry never folds).
    float mg = clamp(mtfOf(textureLod(deriv0, uvb, lod0), D.y), 0.6, 1.6);
    D += w1 * mg * textureLod(disp1, wp / tileSize.y + halfTexel, lodFor(cell, texelWorld.y)).xyz;
    if (w2 > 0.0) D += w2 * mg * textureLod(disp2, wp / tileSize.z + halfTexel, lodFor(cell, texelWorld.z)).xyz;
    // Wind-torn crest tops: on the compressed long-wave crests the gale rips the lip into a ragged
    // +-6 cm serration (0.5-1 m scale, streaming downwind), so a backlit crest never shows a clean
    // dune-like outline. Only where the mesh resolves it (w1) and only on the crests (mg high).
    vec2 wq = vec2(dot(wp, windDir), dot(wp, vec2(-windDir.y, windDir.x)));
    float serr = vnoiseV(wq * vec2(0.9, 2.2) - vec2(time * 6.0, 0.0)) * 0.65 + vnoiseV(wq * vec2(2.1, 4.7) - vec2(time * 9.0, 0.0)) * 0.35;
    D.y += w1 * 0.12 * smoothstep(1.2, 1.6, mg) * smoothstep(0.5, 2.0, D.y) * (serr - 0.5);
  }

  // Hull/water interaction height (bow cushion, midship trough, run-up) from the wake map.
  vec2 wuvV = (wp + D.xz - wakeCenter) / wakeSize + 0.5;
  if (all(greaterThan(wuvV, vec2(0.0))) && all(lessThan(wuvV, vec2(1.0)))) D.y += textureLod(wakeTex, wuvV, 0.0).b;

  vec3 world = vec3(wp.x + D.x, D.y, wp.y + D.z);
  vWorld = world;
  vRest = wp;
  vDist = length(world - cameraPosition);
  vHeight = D.y;
#ifdef ENV_RING_VS
  float ringMip = log2(float(textureSize(envMap, 0).x)) - 1.0;
  for (int k = 0; k < 4; k++) vRing[k] = textureLod(envMap, ringDir(k), ringMip - 1.0).rgb;
#endif
  gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
}
`;

export const WATER_FS = /* glsl */ `
uniform sampler2D disp0;
uniform sampler2D disp1;
uniform sampler2D disp2;
uniform sampler2D deriv0;
uniform sampler2D deriv1;
uniform sampler2D deriv2;
uniform sampler2D foamTex;
uniform sampler2D wakeTex;
uniform samplerCube envMap;
uniform vec3 tileSize;
uniform float halfTexel;
uniform vec2 wakeCenter;
uniform float wakeSize;
uniform vec3 boatPos;
uniform vec3 boatFwd;
#ifdef WATER_DEBUG
uniform int debugMode;
#endif
uniform float spumeHaze;
uniform float rainAmt;
// Navigation lamps (world): position, colour x cd (irradiance at 1 m), sector axis + cos half-angle.
uniform vec3 navPos[4];
uniform vec3 navCol[4];
uniform vec4 navDir[4];
in vec3 vWorld;
in vec2 vRest;
in float vDist;
in float vHeight;
in float vH0;
#ifdef ENV_RING_VS
flat in vec3 vRing[4];
#endif
layout(location = 0) out vec4 outColor;
#ifdef WAVE_SHADOW
const bool LAMP_SHADOW = true;
#else
const bool LAMP_SHADOW = false;
#endif
// Terms that end up multiplied by zero are skipped, except in the debug build, whose views show them.
#ifdef WATER_DEBUG
const bool FULL = true;
#else
const bool FULL = false;
#endif
${GATE_GLSL}
${ROGUE_GLSL}
float hashW(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float vnoiseW(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hashW(i), hashW(i + vec2(1, 0)), u.x), mix(hashW(i + vec2(0, 1)), hashW(i + vec2(1, 1)), u.x), u.y);
}
// Rain on the sea: each drop leaves a ring wave (a few cm, ~0.5 s) that runs out from the impact.
// Two staggered layers of ~0.3 m cells, one drop per cell per cycle at a fresh random spot. Returns
// the slope (dh/dx, dh/dz) of the ring field at world p.
vec2 rainRings(vec2 p, float t) {
  vec2 s = vec2(0.0);
  for (int k = 0; k < 2; k++) {
    float fk = float(k);
    vec2 q = p * 3.2 + fk * vec2(0.37, 0.71);
    vec2 c = floor(q);
    float h0 = hashW(c + fk * 17.0);
    float rate = 1.4 + 0.8 * hashW(c + 3.1 + fk * 9.0);
    float cyc = t * rate + h0 * 7.0;
    float n = floor(cyc);
    float ph = cyc - n;
    vec2 ctr = 0.28 + 0.44 * vec2(hashW(c + n * 0.173 + 31.7), hashW(c - n * 0.291 + 11.3));
    vec2 d = (q - c - ctr) / 3.2;
    float r = length(d);
    float x = (r - (0.012 + ph * 0.07)) / 0.01;
    float amp = (1.0 - ph) * (1.0 - ph) * step(hashW(c + n * 0.37 + 5.9), rainAmt);
    s += d / max(r, 1e-4) * (-x * exp(-x * x) * amp * 0.45);
  }
  return s;
}
// One-tap C1-smooth (smoothstep-weighted) bilinear lookup: hides the diamond/kink pattern of
// plain bilinear filtering on the coarse foam fields. Keeps the true derivatives for mip choice.
vec4 texSmooth4(sampler2D s, vec2 uv) {
  vec2 res = vec2(textureSize(s, 0));
  vec2 x = uv * res + 0.5;
  vec2 i = floor(x);
  vec2 f = x - i;
  f = f * f * (3.0 - 2.0 * f);
  return textureGrad(s, (i + f - 0.5) / res, dFdx(uv), dFdy(uv));
}
// Smoothed sea height for light occlusion: long waves (cascade 0, mip 1: ~5 m texels) plus the
// chop (cascade 1, mip 1: ~0.7 m texels), whose steep short faces cut grazing lamp light into
// lit bands. World xz is treated as rest xz (horizontal displacement error ~1-2 m).
float waveH(vec2 xz) {
  return textureLod(disp0, xz / tileSize.x + halfTexel, 1.0).y + textureLod(disp1, xz / tileSize.y + halfTexel, 1.0).y;
}
// Visibility of a lamp at lp from the sea surface at p: short heightfield march along the ray.
// Samples bunch up near the surface point (t^2), where a grazing ray is blocked by the next crest.
// The start height h0 comes from the same smoothed field (surfH at p, read once and shared by all
// the lamps), so the march never shadows itself.
// lift raises the start point above the surface (spindrift blown off a crest sees the lamp over it).
// Analytic packets near the shaded point as a plane: height gPk.x at rest gPkP, slope gPk.yz (they
// are hundreds of metres long, so over a lamp's reach a plane is exact enough).
vec3 gPk = vec3(0.0);
vec2 gPkP = vec2(0.0);
float pkH(vec2 xz) { return gPk.x + dot(gPk.yz, xz - gPkP); }
float surfH(vec2 xz) { return waveH(xz) + pkH(xz); }
float waveVis(vec3 p, float h0, vec3 lp, int n, float jit, float lift) {
  vec3 a = vec3(p.x, h0 + lift, p.z);
  float occ = -1.0;
  float inv = 1.0 / float(n + 1);
  for (int i = 1; i <= 12; i++) {
    if (i > n) break;
    float t = float(i) * inv;
    t *= t;
    vec3 q = mix(a, lp, t);
    occ = max(occ, surfH(q.xz) - q.y);
    if (occ + jit >= 0.4) return 0.0; // fully shadowed already (the last line's upper edge)
  }
  // jit: sub-texel surface detail (fine chop, froth) the smoothed field cannot see; it tears the
  // terminator into flecks instead of a clean contour line.
  return 1.0 - smoothstep(0.02, 0.4, occ + jit);
}
// Henyey-Greenstein phase (g = 0.7, forward-peaked spray), normalised to 1 for isotropic
// (i.e. 4*PI times the usual form): ~19 straight into a lamp, ~0.3 side-on.
float hgPhase(float c) {
  const float g = 0.7;
  return (1.0 - g * g) / pow(1.0 + g * g - 2.0 * g * c, 1.5);
}
// Boat-local hull solid (half-breadth and sheer along z; +Z bow), coarse fit of BoatModel's lines.
bool inHull(vec3 q) {
  if (q.z < -7.0 || q.z > 7.4 || q.y < -1.2) return false;
  float z = q.z;
  float hb = z < 2.5 ? mix(2.14, 2.4, smoothstep(-7.0, -4.5, z))
           : z < 4.3 ? mix(2.3, 1.98, (z - 2.5) / 1.8)
           : z < 5.6 ? mix(1.98, 1.52, (z - 4.3) / 1.3)
           : z < 6.5 ? mix(1.52, 1.0, (z - 5.6) / 0.9)
           : max(mix(1.0, 0.05, (z - 6.5) / 0.9), 0.0);
  float sheer = mix(1.95, 3.2, smoothstep(-3.0, 7.4, z));
  return abs(q.x) < hb && q.y < sheer;
}
// The hull and bulwarks screen a deck-level lamp at b from the water at a (both boat-local).
float hullVis(vec3 a, vec3 b) {
  if (inHull(mix(a, b, 0.05)) || inHull(mix(a, b, 0.13)) || inHull(mix(a, b, 0.24))
      || inHull(mix(a, b, 0.38)) || inHull(mix(a, b, 0.55))) return 0.0;
  return 1.0;
}
${MTF_GLSL}
${RING_GLSL}
void main() {
  vec2 uv0 = vRest / tileSize.x + halfTexel;
  vec2 uv1 = vRest / tileSize.y + halfTexel;
  vec2 uv2 = vRest / tileSize.z + halfTexel;
  vec4 g0 = texture(deriv0, uv0);
  // Rogue / monster packets (zero almost always): their slope and Jacobian join the long-wave
  // cascade's, which is itself flattened under the monster (seaScale, as in the vertex stage).
  float bgK = seaScale(vRest);
  g0 = vec4(g0.xy * bgK, 1.0 - (1.0 - g0.z) * bgK, g0.w * bgK * bgK);
  vec2 rgSlope;
  float rgJac;
  vec3 rgD = rogueEval(vRest, rgSlope, rgJac);
  // The monster's breaking crest (x = local amplitude, y = whitewater on the lip and the top of the
  // forward face, z = foam left on the back).
  vec3 mCrest = monsterCrest(vRest);
  // Lamp wave-shadowing marches use the smoothed FFT field; add the packets as a local plane.
  gPk = vec3(rgD.y, rgSlope);
  gPkP = vRest;
  g0.w += 2.0 * dot(g0.xy, rgSlope) + dot(rgSlope, rgSlope); // keeps the slope variance (w - xy^2)
  g0.xy += rgSlope;
  g0.z *= rgJac;
  vec4 g1 = texture(deriv1, uv1);
  vec4 g2 = texture(deriv2, uv2);
  // The 13.7 m chop tile would show as a lattice further out: a second, rotated lookup takes over
  // in ~30 m patches (slope rotated back into world axes; Jacobian and slope variance are
  // rotation-invariant).
  vec2 uv2b = mat2(0.8, 0.6, -0.6, 0.8) * vRest / tileSize.z + 0.31;
  vec4 g2b = texture(deriv2, uv2b);
  g2b.xy = mat2(0.8, -0.6, 0.6, 0.8) * g2b.xy;
  float rotW = smoothstep(0.35, 0.65, vnoiseW(vRest * 0.035 + 5.3));
  g2 = mix(g2, g2b, rotW);
  float f1 = 1.0 - smoothstep(900.0, 3500.0, vDist);
  // The finest chop fades by pixel footprint (same anisotropic rule as the foam), not by world
  // distance: on a 72 mm lens it stays crinkled far out and only goes once a pixel spans about
  // half its dominant wavelength. Its variance moves into the roughness (LEAN) below.
  vec2 rX = dFdx(vRest), rY = dFdy(vRest);
  float lX2 = length(rX), lY2 = length(rY);
  float fp2 = max(max(lX2, lY2) / 8.0, min(lX2, lY2));
  float f2 = 1.0 - smoothstep(0.35, 1.0, fp2);
  float fpA = length(dFdx(vWorld.xz)), fpB = length(dFdy(vWorld.xz)); // pixel footprint, for the glitter
  float mtf = clamp(mtfOf(g0, vH0), 0.4, 2.2);
  vec2 slope = g0.xy + (g1.xy * f1 + g2.xy * f2) * mtf;
  // Wake / hull interaction map: foam (r, g) and the height offset (b) whose slope tilts the normal.
  vec4 wk = vec4(0.0);
  float wkEdge = 0.0;
  vec2 wuv = (vWorld.xz - wakeCenter) / wakeSize + 0.5;
  if (all(greaterThan(wuv, vec2(0.0))) && all(lessThan(wuv, vec2(1.0)))) {
    wk = textureLod(wakeTex, wuv, 0.0);
    wkEdge = smoothstep(0.0, 0.08, min(min(wuv.x, wuv.y), min(1.0 - wuv.x, 1.0 - wuv.y)));
    if (abs(wk.b) > 1e-3) {
      float wt = 1.0 / float(textureSize(wakeTex, 0).x);
      float hbx = textureLod(wakeTex, wuv + vec2(wt, 0.0), 0.0).b - textureLod(wakeTex, wuv - vec2(wt, 0.0), 0.0).b;
      float hbz = textureLod(wakeTex, wuv + vec2(0.0, wt), 0.0).b - textureLod(wakeTex, wuv - vec2(0.0, wt), 0.0).b;
      slope += vec2(hbx, hbz) / (2.0 * wt * wakeSize);
    }
  }
  // Rain-roughened surface: resolved drop rings near the camera, their slope variance (LEAN)
  // once they fall below a pixel.
  float fRain = (1.0 - smoothstep(0.006, 0.02, min(lX2, lY2))) * step(0.01, rainAmt);
  if (fRain > 0.0) slope += rainRings(vWorld.xz, time) * fRain;
  vec3 N = normalize(vec3(-slope.x, 1.0, -slope.y));
  vec3 V = normalize(cameraPosition - vWorld);
  if (dot(N, V) < 0.0) N = normalize(N + V * (0.02 - dot(N, V)));
  vec2 wd = windDir;
  vec2 wdP = vec2(-wd.y, wd.x);

  // ---- Foam sources ----
  float p0 = texSmooth4(disp0, uv0).w;
  float p1 = texSmooth4(disp1, uv1).w;
  vec4 d2 = texture(disp2, uv2);
  float p2 = d2.w * f2;
  // Breaking: the cascade-0 Jacobian has 2.4 m texels, so its iso-contours are straight-sided
  // polygons. Read it C1-smoothed and domain-warped below the texel scale, and a little upwind so
  // the whitewater band sits just down the forward face of the crest.
  vec4 jn = texture(foamTex, vRest * 0.09 + 0.37);
  vec4 jn2 = texture(foamTex, vRest * 0.023 + 0.61);
  vec2 jw = ((jn.gb - 0.5) * 1.3 + (jn2.gb - 0.5) * 2.6) / tileSize.x;
  float J0 = 1.0 - (1.0 - texSmooth4(deriv0, uv0 + jw - wd * (1.2 / tileSize.x)).z) * bgK;
  J0 *= rgJac;
  // Short waves break where the long wave is compressed and high: whitecaps sit on the big crests.
  float crest0 = smoothstep(0.97, 0.75, J0) * smoothstep(0.0, 2.0, vH0);
  float jac = J0 + (g1.z - 1.0) * mix(0.3, 1.2, crest0) * f1;
  float breaking = smoothstep(0.95, 0.70, jac + (jn.a - 0.5) * 0.16);
  // Spilling breakers: a crisp upper edge on the crest line, whitewater tumbling down the forward
  // (downwind) face; the windward back stays dark. lee > 0 on the face sloping down the wind.
  float lee = -dot(g0.xy + g1.xy * 0.35 * f1, wd);
  breaking *= mix(0.12, 1.0, smoothstep(-0.05, 0.1, lee + (jn.r - 0.5) * 0.06));
  // Crests break in patches carried by the wave group (same gate as the foam source in OceanSim):
  // each crest whitens for a few seconds as it runs through a patch, then goes dark again.
  float seg0 = whitecapGate(vRest, tileSize.x, GATE0_CELLS, GATE0_CG, time);
  breaking *= smoothstep(GATE_LO, GATE_HI, seg0);
  float persist = 1.0 - exp(-(p0 * 0.8 + p1 * 0.35 + p2 * 0.15));

  vec2 wp = vec2(dot(vRest, wd), dot(vRest, wdP));
  // Along the crest a spilling break is never one continuous stroke: it comes and goes in 5-15 m
  // dashes (the crest is locally steeper or flatter), which also breaks up the far-field lines.
  breaking *= mix(0.4, 1.0, smoothstep(0.25, 0.7, vnoiseW(wp * vec2(0.1, 0.17) + vec2(-time * 0.3, time * 0.2) + 9.1)));
  // The monster spills along its whole crest (not gated by the wind-sea's breaking patches): a
  // continuous white lip, torn into tongues tumbling down the face, and a wake of foam behind it.
  if (mCrest.y + mCrest.z > 0.0) {
    // Tongues ride with the crest (crest frame: drawn out down the face, sliding slowly down it);
    // the foam left behind stays with the water (world frame).
    vec2 cf = mcFrame;
    float mTear = vnoiseW(vec2(cf.x * 0.045 - time * 0.12, cf.y * 0.028)) * 0.6 + vnoiseW(vec2(cf.x * 0.13 - time * 0.5, cf.y * 0.09 + 7.1)) * 0.4;
    float mLace = vnoiseW(wp * vec2(0.035, 0.09) + 3.7) * 0.6 + vnoiseW(wp * vec2(0.11, 0.3) + 1.3) * 0.4;
    breaking = max(breaking, mCrest.y * smoothstep(0.15, 0.55, mTear + 0.35 * mCrest.y));
    persist = max(persist, mCrest.z * smoothstep(0.3, 0.7, mLace) * 0.9);
  }
  // Residual foam upwind feeds the spume haze, so it trails downwind from where waves broke.
  float up = max(max(texture(disp0, (vRest - wd * 9.0) / tileSize.x + halfTexel).w * 0.8,
                     texture(disp0, (vRest - wd * 18.0) / tileSize.x + halfTexel).w * 0.6),
                 max(texture(disp0, (vRest - wd * 30.0) / tileSize.x + halfTexel).w * 0.4,
                     texture(disp1, (vRest - wd * 6.0) / tileSize.y + halfTexel).w * 0.6));
  float upP = 1.0 - exp(-up);
  // Foam drifts downwind with the surface (~0.45 m/s); low-frequency warp so no line is straight.
  vec2 wpd = wp - vec2(time * 0.45, 0.0);
  vec2 warp = texture(foamTex, wpd * vec2(0.0045, 0.011) + 0.13).gb - 0.5;

  // ---- Force 10 wind streaks: their own continuous filament term ----
  // Langmuir rows 5-15 m apart, each a bundle of long thin parallel filaments (20-60 m long).
  vec2 ws = wpd + warp * vec2(8.0, 5.0);
  float bandN = vnoiseW(ws * vec2(0.012, 0.1));
  // Rows converge on their mean coverage once the pixel spans several of them (no far aliasing).
  float band = mix(smoothstep(0.30, 0.62, bandN), 0.42, smoothstep(0.1, 0.35, fwidth(bandN)));
  // Irregular spacing: the cross-wind coordinate is itself warped, so filaments merge and split.
  float yv = ws.y + 1.6 * vnoiseW(ws * vec2(0.03, 0.35));
  float fil = vnoiseW(vec2(ws.x * 0.022, yv * 1.6)) * 0.72 + (vnoiseW(vec2(ws.x * 0.05, yv * 4.1)) - 0.5) * 0.3 + 0.14 + 0.12 * band;
  float fW = fwidth(fil);
  // Filament envelope; below the pixel scale it converges on its mean instead of aliasing.
  float filEnv = mix(smoothstep(0.58 - fW, 0.8 + fW, fil), 0.2, smoothstep(0.08, 0.3, fW));
  // In Force 10 the whole sea is streaked: nothing gates the lanes but the far fade (f1).
  // Stretched thin on the windward backs, a little broken on the forward faces.
  float streakCore = band * filEnv * f1 * mix(1.0, 0.55, smoothstep(0.0, 0.25, lee));
  float streakMask = band * smoothstep(0.42, 0.72, fil - 0.05) * f1;

  // Fresh foam (active breaking, hull churn) is a thick opaque mat; residual foam (persist,
  // streaks, old wake) is a thinning lacework.
  float dens = clamp(persist * 0.85 + streakMask * 0.45, 0.0, 1.5);
  // Residual foam rides the surface, so its areal density follows the long wave's surface
  // strain: packed into a dense mat on the compressed crests and forward faces, stretched into a
  // sparse web over the troughs and windward backs. (J0 > 1 stretched, < 1 compressed.)
  float compF = smoothstep(1.25, 0.82, J0);
  float densL = dens * mix(0.5, 1.1, compF);
  // Very dense residual foam (packed on a crest just behind a breaker) still reads as a mat.
  float freshR = max((densL - 0.65) * 1.6, 0.0);
  // Wake / hull churn from the interaction map joins the same model. Only the fast-decaying
  // churn (G, ~1 s) makes an opaque mat; the slow residual (R) only ever makes thinning lace, so
  // old wake and slam foam tear open within a couple of seconds instead of lying as a carpet.
  float wakeR = 0.0;
  float wkBreak = texture(foamTex, vWorld.xz * 1.1 + 0.19).r;
  if (wkEdge > 0.0) {
    wakeR = wk.r * wkEdge;
    dens = max(dens, min(wakeR * 0.9, 0.85));
    densL = max(densL, min(wakeR * 0.9, 0.85));
    // Capped below saturation so the erosion below can still tear holes in the churn mat.
    // Realistic churn: ~5% cover at G 0.5, ~40% at 0.7, a ragged 80-90% mat from G 0.9 (the
    // erosion below still tears lighter churn open).
    float fr = min(wk.g * 1.6, 1.45) * wkEdge;
    // The map's 0.39 m texels filter into smooth bands: break the churn up below the texel.
    fr *= mix(0.6, 1.15, wkBreak);
    freshR = max(freshR, fr);
  }

  // ---- Foam structure ----
  // Residual / wake foam lies on the water (drifts with the surface). Pattern sheared along the
  // wind and domain-warped, so no lattice or single cell size shows.
  // Drawn out ~2.4:1 along the wind: Force 10 foam lies in streaks, not in round blotches.
  const vec2 FSC = vec2(0.052, 0.125);
  vec2 fp = wpd * FSC + warp * vec2(1.1, 0.7);
  // Whitewater on a breaker rides with the crest (~8 m/s) instead of the crest sliding over a
  // fixed texture, and is drawn out along the flow down the face.
  vec2 fpF = fp + vec2(0.43 - time * 7.5 * FSC.x, 0.29);
  // Foam-texture footprint: once its cells fall below a pixel, thresholding the (mip-averaged)
  // pattern would flip whole areas between water and foam; widen every threshold instead so
  // unresolved foam converges on its partial coverage (a grey mixture), like real distant foam.
  vec2 dX = dFdx(fp), dY = dFdy(fp);
  // Same footprint rule as the 8x anisotropic filter (foamTex.anisotropy = 8; keep in sync): the
  // mip follows the major axis / 8 or the minor axis, whichever is larger.
  float lX = length(dX), lY = length(dY);
  float texLod = log2(max(max(max(lX, lY) / 8.0, min(lX, lY)) * (0.5 / halfTexel), 1e-4));
  float unres = smoothstep(0.5, 3.0, texLod);
  float ta = texture(foamTex, fp).r;
  float tb = texture(foamTex, mat2(0.825, 0.565, -0.565, 0.825) * fp * 2.71 + 0.31).r;
  float tc = texture(foamTex, fp * 3.1 + 0.71).a;
  float marble = texture(foamTex, wpd * vec2(0.011, 0.03) + warp * 0.9 + 0.57).g;
  float ftr = max(ta, 0.8 * tb);
  // Opaque mats with ragged edges that switch to black water within a pixel. The erosion band is
  // wide, so every boundary tears up at the foam-texture scale.
  float e = 0.5 * ftr + 0.3 * tc + 0.2 * marble;
  float aS = max(freshR, dens * 0.5) * 0.75 - (1.0 - e) * 0.95;
  float wS = max(clamp(fwidth(aS), 0.02, 0.12), 0.12 * unres);
  float solid = smoothstep(0.3 - wS, 0.3 + wS, aS);
  // Aging foam thins into a lacework of bubble filaments; holes open from their centres outward.
  // Streaks are made of foam too: the bubble pattern closes up toward each filament's core.
  float sTex = 0.75 * ftr + 0.25 * tc;
  // Broken along their length into beads and gaps of a few metres; never a clean drawn line.
  float bead = smoothstep(0.2, 0.65, vnoiseW(ws * vec2(0.09, 0.7) + 3.7));
  float tS = 1.0 - 1.0 * streakCore * mix(0.4, 1.0, bead);
  float wSt = max(clamp(fwidth(sTex), 0.015, 0.1), 0.12 * unres);
  float streakLine = smoothstep(tS - wSt, tS + wSt, sTex) * smoothstep(0.0, 0.15, streakCore) * smoothstep(0.0, 0.35, bead);
  // Unresolved filaments converge on their coverage: faint grey lanes down the wind in the far field.
  // Lanes fade in and out along the wind and across it, so the far field never shows regular ribbons.
  float laneVar = smoothstep(0.25, 0.75, vnoiseW(ws * vec2(0.006, 0.05) + 17.3));
  streakLine = mix(streakLine, band * f1 * 0.26 * laneVar, smoothstep(0.08, 0.3, fW));
  // Coverage grows with density but stays a sparse web: only the thickest old foam closes up.
  // Clustered by the large-scale marbling: patches of web with wide dark gaps between them, never
  // an even speckle over a whole wave face.
  float lacey = 0.45 * marble + 0.42 * ftr + 0.13 * tc;
  float tL = mix(1.3, 1.0 - 0.55 * densL, smoothstep(0.0, 0.06, densL));
  float wL = max(clamp(fwidth(lacey), 0.015, 0.1), 0.12 * unres);
  float lace = smoothstep(tL - wL, tL + wL, lacey);
  // Active whitecaps (moving frame). The roller tumbles: within the crest frame the whitewater
  // keeps spilling forward down the face (~1.5 m/s) and re-forms, drawn as two staggered phases of
  // the pattern that cross-fade (each re-seeded per cycle), so the crest boils instead of carrying
  // a fixed decal.
  float tph = time * 0.9;
  float phA = fract(tph);
  float phB = fract(tph + 0.5);
  float wA = 1.0 - abs(phA * 2.0 - 1.0);
  vec2 slideF = vec2(-FSC.x * 1.5 / 0.9, 0.0);
  vec2 fpFA = fpF + slideF * phA + fract(vec2(0.37, 0.61) * floor(tph)) * 4.0;
  vec2 fpFB = fpF + slideF * phB + fract(vec2(0.53, 0.29) * floor(tph + 0.5)) * 4.0 + 0.5;
  float taA = 0.5, tcA = 0.5, taB = 0.5, tcB = 0.5;
  bool wcOn = true;
#ifdef WHITECAP_SKIP
  // (The fwidth term keeps the neighbours of an active pixel active, for the fwidth(wb) below.)
  float wcAct = breaking + solid;
  wcOn = wcAct + fwidth(wcAct) > 0.0;
#endif
  if (wcOn) {
    taA = textureGrad(foamTex, fpFA, dX, dY).r;
    tcA = textureGrad(foamTex, fpFA * 3.1 + 0.71, dX * 3.1, dY * 3.1).a;
    taB = textureGrad(foamTex, fpFB, dX, dY).r;
    tcB = textureGrad(foamTex, fpFB * 3.1 + 0.71, dX * 3.1, dY * 3.1).a;
  }
  float wbA = breaking * 0.95 + (tcA - 0.5) * 0.7 + (taA - 0.5) * 0.55;
  float wbB = breaking * 0.95 + (tcB - 0.5) * 0.7 + (taB - 0.5) * 0.55;
  float wb = mix(wbB, wbA, wA);
  float wB = max(clamp(fwidth(wb), 0.02, 0.12), 0.2 * unres);
  float whitecap = mix(smoothstep(0.5 - wB, 0.5 + wB, wbB), smoothstep(0.5 - wB, 0.5 + wB, wbA), wA);
#ifdef WHITECAP_SKIP
  whitecap *= smoothstep(0.0, 0.05, wcAct); // no edge where the lookups stop
#endif
  float taF = mix(taB, taA, wA);
  float tcF = mix(tcB, tcA, wA);
  float eF = 0.5 * taF + 0.3 * tcF + 0.2 * marble;
  float matte = max(solid, whitecap);
  bool useF = whitecap > solid;
  float eM = useF ? eF : e;
  float foam = max(matte, lace * mix(0.75, 0.95, saturate1(densL)));
  foam = max(foam, streakLine * 0.85);
  foam = clamp(foam, 0.0, 1.0);
  // Foam brightness follows its thickness: thick cores bright, thin edges and old lace greyer.
  float foamAlb = mix(mix(0.7, 0.84, saturate1(densL)), mix(0.88, 1.0, smoothstep(0.3, 0.75, max(aS, wb))), matte);
  // Bubble-size and thickness mottling inside the mat.
  foamAlb *= 0.86 + 0.18 * (useF ? mix(taF, tcF, 0.4) : mix(ftr, tc, 0.4));
  // Cavity occlusion between froth clumps.
  foamAlb *= mix(1.0, mix(0.62, 1.0, smoothstep(0.2, 0.8, eM)), matte);
  foamAlb = mix(foamAlb, 0.82, streakLine * (1.0 - matte));

  // Froth relief: a normal from the foam height field (finite differences in foam-texture space,
  // explicit gradients so switching frames never breaks the mip choice). Fades with the mip.
  // Only opaque foam has relief: elsewhere Nf is the water normal.
  vec3 Nf = N;
  if (matte > 0.0 || FULL) {
    vec2 fpS = fp;
    float ta0 = ta, tc0 = tc;
    if (useF) {
      fpS = fpF;
      ta0 = textureGrad(foamTex, fpF, dX, dY).r;
      tc0 = textureGrad(foamTex, fpF * 3.1 + 0.71, dX * 3.1, dY * 3.1).a;
    }
    float dE = 3.0 * halfTexel;
    float h0 = 0.6 * ta0 + 0.4 * tc0;
    vec2 fx = fpS + vec2(dE, 0.0);
    vec2 fz = fpS + vec2(0.0, dE);
    float hX = 0.6 * textureGrad(foamTex, fx, dX, dY).r + 0.4 * textureGrad(foamTex, fx * 3.1 + 0.71, dX * 3.1, dY * 3.1).a;
    float hZ = 0.6 * textureGrad(foamTex, fz, dX, dY).r + 0.4 * textureGrad(foamTex, fz * 3.1 + 0.71, dX * 3.1, dY * 3.1).a;
    // d(height)/d(metre) in the wind frame (fp = wpd * FSC); ~6 cm of froth relief.
    vec2 dh = vec2(hX - h0, hZ - h0) / dE * FSC * 0.06;
    vec2 dhW = dh.x * wd + dh.y * wdP;
    Nf = normalize(N - vec3(dhW.x, 0.0, dhW.y) * matte * 4.0);
  }

  // ---- Lights (with wave shadowing of the boat's lamps) ----
  vec3 Ll, Ls, Lf;
  vec3 radL = lanternLight(vWorld, Ll);
  vec3 radS = spotLight(vWorld, Ls);
  // Mast-top work flood: wide cone down and outboard, lights the sea 0-25 m around the hull.
  vec3 radF = floodLight(vWorld, Lf);
  float visL = 1.0, visS = 1.0, visF = 1.0;
  bool hasL = radL.r + radL.g + radL.b > 2e-3;
  bool hasS = radS.r + radS.g + radS.b > 1e-3;
  bool hasF = radF.r + radF.g + radF.b > 2e-3;
  // Lamps ~6-9 m up in a 6 m sea: beyond the first crest the troughs and back faces are black.
  float jit = (texture(foamTex, vRest * 0.21 + 0.43).r - 0.5) * 0.5 + d2.y * 0.6;
  bool haveH = LAMP_SHADOW && (hasL || hasS || hasF);
  float hSurf = haveH ? surfH(vWorld.xz) : 0.0;
  if (LAMP_SHADOW && hasL) visL = waveVis(vWorld, hSurf, lanternPos, 7, jit * 0.5, 0.0);
  if (LAMP_SHADOW && hasS) visS = waveVis(vWorld, hSurf, spotPos, 10, jit, 0.0);
  if (LAMP_SHADOW && hasF) visF = waveVis(vWorld, hSurf, floodPos, 7, jit * 0.5, 0.0);
  // Extinction along the light path by rain and the spume layer near the sea (same law as
  // applyFog): far crest hits in the beam are dimmed and drowned in the murk.
  float dSp = distance(spotPos, vWorld);
  float hSp = max(0.5 * (spotPos.y + vWorld.y), 0.0);
  float extS = exp(-dSp * fogDensity * (1.0 + 2.5 * exp(-hSp / 6.0)));
  float dLp = distance(lanternPos, vWorld);
  float hLp = max(0.5 * (lanternPos.y + vWorld.y), 0.0);
  float extL = exp(-dLp * fogDensity * (1.0 + 2.5 * exp(-hLp / 6.0)));
  float dFp = distance(floodPos, vWorld);
  float hFp = max(0.5 * (floodPos.y + vWorld.y), 0.0);
  float extF = exp(-dFp * fogDensity * (1.0 + 2.5 * exp(-hFp / 6.0)));
  // Unshadowed lamp irradiance (with extinction), for the spindrift above the crests.
  vec3 radL0 = radL * extL, radS0 = radS * extS, radF0 = radF * extF;
  radL *= visL * extL;
  radS *= visS * extS;
  radF *= visF * extF;
  // Lamp visibility from ~1 m above the surface: the spray torn off a crest (and the thin lip of
  // the crest itself) sees a lamp over the crest that shadows the slope beneath it.
  // Only crests use it: the haze rim starts at vHeight 0.3 (crestSp), the lit lip at hSea 0.5 (lipT).
  // (hSea: height over the packets' own swell.)
  float hSea = vHeight - rgD.y;
  bool lifted = vHeight > 0.3 || hSea > 0.5 || FULL;
  float hvL = 0.0, hvS = 0.0, hvF = 0.0;
  if (lifted && hasL) hvL = LAMP_SHADOW ? waveVis(vWorld, hSurf, lanternPos, 5, 0.0, 1.0) : 1.0;
  if (lifted && hasS) hvS = LAMP_SHADOW ? waveVis(vWorld, hSurf, spotPos, 5, 0.0, 1.0) : 1.0;
  if (lifted && hasF) hvF = LAMP_SHADOW ? waveVis(vWorld, hSurf, floodPos, 5, 0.0, 1.0) : 1.0;

  // ---- Roughness (LEAN): unresolved slope variance from the mip chain, plus the full variance
  // of cascades faded out of the normal, plus capillaries/rain below the smallest cascade. ----
  float var = max(g0.w - dot(g0.xy, g0.xy), 0.0)
            + (max(g1.w - f1 * dot(g1.xy, g1.xy), 0.0) + max(g2.w - f2 * dot(g2.xy, g2.xy), 0.0)) * mtf * mtf;
  var += 0.006 * rainAmt * (1.0 - fRain);
  // (Base capillary roughness: near the camera the rain rings above are resolved, so less of it
  // is left unresolved and the near water keeps a glossy, sharp sky reflection between them.)
  float alpha = sqrt(0.014 * mtf * (1.0 - 0.5 * fRain) + var + 0.08 * foam);
  float rough = sqrt(alpha); // ggxSpec squares it

  // ---- Navigation lamps: sidelights (sector-screened red/green), masthead and stern light ----
  // They sit 4-7 m up within a few metres of the water: no wave shadowing, but the hull and
  // bulwarks screen the water right under them (tapered hull solid, so the bow wave is not
  // shadowed by a full-beam box).
  vec3 eNav = vec3(0.0), eNavF = vec3(0.0), sNav = vec3(0.0), sNavF = vec3(0.0);
  vec3 aNav = (boatInvL * vec4(vWorld, 1.0)).xyz;
  for (int i = 0; i < 4; i++) {
    if (navCol[i].r + navCol[i].g + navCol[i].b < 1e-4) continue;
    vec3 dN = navPos[i] - vWorld;
    float r2 = dot(dN, dN);
    // Their diffuse light is gone by 40 m, but their mirror glints carry much further: a lamp's
    // reflection keeps the lamp's own luminance, so a column of glitter ties the boat to the sea.
    if (r2 > 62500.0) continue;
    vec3 Ln = dN * inversesqrt(r2);
    float sec = smoothstep(navDir[i].w - 0.08, navDir[i].w + 0.04, dot(-Ln, navDir[i].xyz));
    // Nav-light lenses throw their light near the horizontal (vertical divergence ~ +-20 deg);
    // same profile as the spray's nav lighting.
    sec *= mix(0.08, 1.0, 1.0 - smoothstep(0.3, 0.65, abs(Ln.y)));
    if (sec < 1e-3) continue;
    if (hullVis(aNav, (boatInvL * vec4(navPos[i], 1.0)).xyz) < 0.5) continue;
    // (Diffuse faded out by 40 m, where a 5-12 cd lamp is far below the sky light anyway.)
    float nearN = 1.0 - smoothstep(600.0, 1600.0, r2);
    vec3 rad = navCol[i] * sec / (r2 + 0.25) * exp(-sqrt(r2) * fogDensity * 3.5);
    eNav += rad * nearN * saturate1(dot(N, Ln));
    eNavF += rad * nearN * (0.08 + 0.92 * saturate1(dot(Nf, Ln)));
    vec3 sN = ggxSpec(N, V, Ln, rough, rad, 0.02);
    // Beyond the first crests only the faces that see the lamp over the waves can glint.
    if (LAMP_SHADOW && r2 > 900.0 && sN.r + sN.g + sN.b > 2e-4) {
      if (!haveH) {
        hSurf = surfH(vWorld.xz);
        haveH = true;
      }
      sN *= waveVis(vWorld, hSurf, navPos[i], 6, jit * 0.5, 0.0);
    }
    sNav += sN;
    if (matte > 0.0) sNavF += ggxSpec(Nf, V, Ln, 0.45, rad, 0.02) * nearN; // only the froth's sheen uses it
  }
  float NdV = clamp(dot(N, V), 1e-3, 1.0); // >1 by rounding would make pow(1-NdV, 5) NaN
  float F = 0.02 + 0.98 * pow(1.0 - NdV, 5.0);
  // Lamp glitter: the lamp lobes are made of individual capillary-facet glints, not a satin band.
  // A fine cellular field (A channel: histogram-equalised, so E[a^4] = 1/5 and the sparkle keeps
  // the lobe's mean energy) picks which facets flash; it is keyed to world position and the local
  // facet normal (so it crawls with the waves). Comfort: it used to re-roll at 12 Hz with a pow-10
  // contrast (hard per-pixel twinkle); now two fixed patterns cross-fade at 1 Hz with a gentler
  // pow-4. Where facets are unresolved it fades back to the smooth lobe.
  // (Lightning is not a point source here: the lit cloud deck is in the env map.)
  // (Runs only where some lamp light arrives: outside the cones and in full shadow it is all zero.)
  vec3 spec = vec3(0.0);
  if (radL.r + radL.g + radL.b > 0.0) spec += ggxSpec(N, V, Ll, rough, radL, 0.02);
  if (radS.r + radS.g + radS.b > 0.0) spec += ggxSpec(N, V, Ls, rough, radS, 0.02);
  if (radF.r + radF.g + radF.b > 0.0) spec += ggxSpec(N, V, Lf, rough, radF, 0.02);
  spec += sNav;
  if (spec.r + spec.g + spec.b > 0.0) {
    vec2 gq = vWorld.xz * 0.35 + slope * 1.7;
    float gT = time * 1.0;
    float gPh = mod(floor(gT), 64.0);
    vec2 gO0 = fract(vec2(0.37, 0.61) * gPh) * 7.0;
    // (mod: the 63 -> 0 wrap must land on the same offset the next second starts from, or the whole
    // glitter pattern pops once every 64 s.)
    vec2 gO1 = fract(vec2(0.37, 0.61) * mod(gPh + 1.0, 64.0)) * 7.0;
    float gn0 = textureLod(foamTex, gq + gO0, 0.0).a;
    float gn1 = textureLod(foamTex, gq + gO1, 0.0).a;
    float gX = smoothstep(0.0, 1.0, fract(gT));
    float sparkle = mix(gn0 * gn0 * gn0 * gn0, gn1 * gn1 * gn1 * gn1, gX) * 5.0;
    // A pixel averages ~(footprint / facet area) independent glints, so the twinkle contrast falls as
    // 1/sqrt(N) (facet cells ~7 cm: ~0.005 m^2): strong at the boat, a smooth lobe far away.
    float sk = min(0.9, sqrt(0.005 / max(fpA * fpB, 1e-6)));
    spec *= mix(1.0, sparkle, sk);
    // Comfort: soft-cap specular luminance at a few times display white (linear ~4), so a single
    // sub-pixel facet can't spike to hundreds and flicker pixel by pixel as the waves move.
    const float SPEC_CAP = 4.0;
    float sl = dot(spec, vec3(0.2126, 0.7152, 0.0722));
    if (sl > 1e-5) spec *= SPEC_CAP * (1.0 - exp(-sl / SPEC_CAP)) / sl;
  }

  vec3 amb = ambientSky(N);
  // Diffuse sky light from the same env cube the water reflects (its 2x2-per-face mip is a
  // hemisphere-ish average, i.e. E/PI for a Lambert surface), bent upward off the below-horizon
  // haze texels. At night the analytic value wins; in a flash the lit cloud deck lights the foam,
  // the bubble veil and the water body as brightly as it lights the reflection.
  // The top-face texel only covers the sky above ~45 deg, which delivers just half of a level
  // surface's irradiance; the other half comes from the low sky (0-45 deg), which in a flash is the
  // brightest part of the dome (lit cloud flanks, the lit rain curtain). A ring of four low taps,
  // weighted toward the way the facet leans, supplies that half.
  float envMip = log2(float(textureSize(envMap, 0).x)) - 1.0;
  vec3 eTop = textureLod(envMap, normalize(N * 0.5 + vec3(0.0, 0.85, 0.0)), envMip).rgb;
  vec3 eLow = vec3(0.0), eLowF = vec3(0.0);
  float wLow = 0.0, wLowF = 0.0;
  for (int k = 0; k < 4; k++) {
    vec3 dk = ringDir(k);
#ifdef ENV_RING_VS
    vec3 ek = vRing[k];
#else
    vec3 ek = textureLod(envMap, dk, envMip - 1.0).rgb;
#endif
    float wk1 = saturate1(dot(N, dk)) + 0.15;
    float wk2 = saturate1(dot(Nf, dk)) + 0.15;
    eLow += ek * wk1; wLow += wk1;
    eLowF += ek * wk2; wLowF += wk2;
  }
  vec3 ambE = max(amb, 0.5 * eTop + 0.5 * eLow / wLow);
  // All lights are irradiance at normal incidence (same convention as three.js lights);
  // Lambert diffuse radiance = albedo * E * cos / PI.
  float NdLf = saturate1(dot(N, flashDir));
  float NdLl = saturate1(dot(N, Ll));
  float NdLs = saturate1(dot(N, Ls));
  float NdLfl = saturate1(dot(N, Lf));
  vec3 eFlash = flashColor * (0.25 + 0.75 * NdLf) / PI;
  vec3 eLights = (radL * NdLl + radS * NdLs + radF * NdLfl + eNav) / PI;
  // Light scattered back out of the water column (dark green-blue storm water, ~1.5%).
  // (Nudged toward a dark teal-green from (0.005, 0.016, 0.018) so the 5 pm sea body reads a touch.)
  vec3 scatterAlbedo = vec3(0.005, 0.021, 0.021);
  vec3 body = scatterAlbedo * (ambE * 1.6 + eFlash + eLights);
  // Subsurface glow only through thin, compressed, high crests.
  // (hSea, not vHeight: a 30 m monster face is not a thin crest; only its lip is.)
  float crest = smoothstep(1.0, 4.0, hSea) * smoothstep(0.98, 0.7, g0.z) * (0.4 + 0.6 * saturate1(1.0 - abs(slope.x + slope.y) * 0.3));
  crest = max(crest, 0.8 * mCrest.y);
  float back = pow(saturate1(dot(V, -flashDir) * 0.5 + 0.5), 3.0);
  vec3 sssAlbedo = vec3(0.016, 0.085, 0.07);
  body += sssAlbedo * crest * (flashColor / PI * (0.15 + back * 0.85) + ambE * 0.8);
  vec3 sL = normalize(-Ls);
  body += sssAlbedo * crest * radS / PI * pow(saturate1(dot(V, sL) * 0.5 + 0.5), 4.0) * 0.15;
  body += sssAlbedo * crest * (radL + radF) / PI * 0.1;
  // Backlit crest lip: where the view grazes a thin compressed crest top, lamp light entering the
  // back of the lip (it sees the lamp over the crest, so the unshadowed, lifted visibility) is
  // transmitted through ~0.3-1 m of water toward the camera: a green-gold glowing rim along the
  // silhouette, not a smooth opaque black dune. Forward lobe keeps it to the rim facing the lamp.
  float lipT = smoothstep(0.5, 2.5, hSea) * smoothstep(0.92, 0.65, g0.z) * (1.0 - smoothstep(0.08, 0.4, NdV));
  if (lipT > 0.0) {
    vec3 tLamp = radL0 * hvL * pow(saturate1(dot(-V, Ll)), 4.0)
               + radF0 * hvF * pow(saturate1(dot(-V, Lf)), 4.0)
               + radS0 * hvS * pow(saturate1(dot(-V, Ls)), 8.0);
    body += vec3(0.03, 0.10, 0.06) * lipT * tLamp * (0.8 / PI);
  }

  // Reflection. Rays that leave a facet low (or downward) hit the dark faces of other waves in a
  // 6 m sea, not the sky: back faces go near-black, which is what draws the sea's shape.
  vec3 R = reflect(-V, N);
  float ry = R.y;
  vec3 Rs = vec3(R.x, max(ry, 0.0) * 0.9 + 0.02, R.z);
  vec3 refl = textureLod(envMap, normalize(Rs), clamp(log2(alpha * 128.0) - 0.5, 0.0, 7.0)).rgb;
  // Smith-style escape probability for the reflected ray over a sea of rms slope ~0.15 (long
  // waves + chop): rays below ~8 deg rarely clear the next crest, above ~15 deg mostly do. High
  // crests see over their neighbours; trough facets are boxed in.
  float hOcc = clamp(vHeight, -3.0, 3.0) * 0.025;
  float occR = smoothstep(-0.02 - hOcc, 0.26 - hOcc, ry);
  occR *= occR * (3.0 - 2.0 * occR);
  vec3 seaRefl = body * 2.0 + fogColor * 0.25;
  refl = mix(seaRefl, refl, occR);

  // Environment reflectance of the unresolved (LEAN) roughness: split-sum DFG fit (Karis). At
  // grazing view the micro-facets mask each other, so a rough storm sea reflects less of the
  // low sky than a mirror's Fresnel would say; facing the camera it is ~F.
  vec4 rr = rough * vec4(-1.0, -0.0275, -0.572, 0.022) + vec4(1.0, 0.0425, 1.04, -0.04);
  float a004 = min(rr.x * rr.x, exp2(-9.28 * NdV)) * rr.x + rr.y;
  vec2 AB = vec2(-1.04, 1.04) * a004 + rr.zw;
  // (Full weight: at the grazing views of a 72 mm lens over a 6 m sea, the masking is what keeps
  // plain water well below the brightness of foam lit by the same sky.)
  float Fenv = mix(F, min(0.02 * AB.x + AB.y, F), 1.0);
  vec3 col = body * (1.0 - F) + refl * Fenv + spec;
#ifdef WATER_DEBUG
  vec3 dbgRefl = refl * Fenv, dbgBody = body * (1.0 - F), dbgSpec = spec;
#endif
  // Bubble clouds under residual foam and hull churn scatter a faint aqua glow from below the
  // surface; the specular glints stay on top, so lit water near the boat stays black and glossy.
  // Freshly churned water along the hull and in the wash is milky with entrained air even where its
  // surface foam has torn open: from a distance it reads as a grey band tying the hull to the sea.
  float veil = max(max(persist * 0.10 * f1, wakeR * 0.4), min(wk.g * wkEdge, 1.0) * 0.7);
  vec3 bubbleAlb = vec3(0.025, 0.07, 0.065) * veil;
  col += bubbleAlb * (ambE * 1.6 + eFlash + eLights) * (1.0 - F);

  // Foam: opaque rough bubbles, lit through the froth relief normal. A little wrap for the lamps:
  // froth is a 3D clump field, so grazing lamp light (the searchlight ~6 deg above the sea) still
  // catches the sides of the bubbles instead of falling off as cos on a flat sheet.
  // (Bare water skips all of it: everything here is weighted by the foam cover.)
  vec3 eTopF = vec3(0.0), ambEf = vec3(0.0), foamCol = vec3(0.0);
  if (foam > 0.0 || FULL) {
    eTopF = textureLod(envMap, normalize(Nf * 0.5 + vec3(0.0, 0.85, 0.0)), envMip).rgb;
    ambEf = max(amb, 0.5 * eTopF + 0.5 * eLowF / wLowF);
    float NfLf = saturate1(dot(Nf, flashDir));
    float NfLl = saturate1(dot(Nf, Ll));
    float NfLs = saturate1(dot(Nf, Ls));
    float NfLfl = saturate1(dot(Nf, Lf));
    // Ambient (sky) light on foam: just the cosine-weighted sky it sees, no boost. In a 6 m sea the
    // neighbouring crests hide much of the bright low sky from foam in the troughs and on the faces;
    // only the crests see the whole dome. (Lit by sky alone, foam must read as dull grey froth, not
    // as an emissive white sprite.)
    float skyVisF = mix(0.62, 1.0, smoothstep(-2.5, 2.5, vHeight));
    vec3 foamLight = ambEf * skyVisF + flashColor * (0.15 + 0.85 * NfLf) / PI
                   + radL * (0.2 + 0.8 * NfLl) / PI
                   + radS * (0.2 + 0.8 * NfLs) / PI
                   + radF * (0.2 + 0.8 * NfLfl) / PI
                   + eNavF / PI;
    // Neutral white froth (was tinted 0.97/0.99/1.0 blue) so crest foam reads white, not grey-blue.
    foamCol = foamAlb * foamLight;
    // Foam is wet: its water film mirrors the sky (blurred by the froth relief) with the same
    // Fresnel rise toward grazing as the sea, so froth seen low reads as glossy, not as matte snow.
    vec3 Rf = reflect(-V, Nf);
    float NfV = max(dot(Nf, V), 1e-3);
    // Foam is a volume scatterer: only the outer film mirrors, so it keeps its diffuse brightness
    // at grazing angles instead of turning into a sky mirror.
    float Ff = 0.04 + 0.10 * pow(1.0 - NfV, 5.0);
    vec3 reflF = textureLod(envMap, normalize(vec3(Rf.x, max(Rf.y, 0.0) * 0.9 + 0.02, Rf.z)), 4.5).rgb;
    reflF = mix(seaRefl, reflF, smoothstep(-0.02, 0.22, Rf.y));
    foamCol = foamCol * (1.0 - Ff) + reflF * Ff;
    col = mix(col, foamCol, foam);
    // Wet sheen on fresh froth: small glints of the lamps and the flash.
    if (matte > 0.0) {
      col += foam * matte * 0.35 * (ggxSpec(Nf, V, Ll, 0.45, radL, 0.02)
                                   + ggxSpec(Nf, V, Ls, 0.45, radS, 0.02) + ggxSpec(Nf, V, Lf, 0.45, radF, 0.02) + sNavF
                                   + ggxSpec(Nf, V, flashDir, 0.45, flashColor, 0.02));
    }
  }

  // Light the murk scatters toward the eye along this view ray (shared by the haze and the fog).
  vec3 inScat = flashInscatter(-V);

  // ---- Spume haze: spindrift and blown spray in the lowest metre or two, carried in sheets and
  // streaks at near wind speed, thickest downwind of breaking crests. Integrated along the view
  // ray through an exponential layer (scale height HS above the local surface). Kept subtle: it
  // only lifts and softens the sea a little and drifts.
#ifdef WATER_DEBUG
  vec3 dbgPreHaze = col;
#endif
  float hazeA = 0.0;
  vec3 hazeLamp = vec3(0.0);
  {
    const float HS = 1.6;
    // (Height above the water the camera rides, not above this point: a packet crest towering over
    // the camera is seen through the same near-surface layer as the sea in front of it.)
    float hc = max(cameraPosition.y - (vWorld.y - rgD.y), 0.0);
    float dist = vDist;
    // Mean of exp(-h/HS) along a straight ray from the surface (h = 0) up to the camera (h = hc).
    float layer = hc > 0.05 ? HS * (1.0 - exp(-hc / HS)) / hc : 1.0;
    vec2 sp = wp - vec2(time * 16.0, 0.0);
    float sheet = texture(foamTex, sp * vec2(0.006, 0.02) + 0.27).g * 0.6
                + texture(foamTex, sp * vec2(0.017, 0.05) + 0.81).b * 0.4;
    float spume = 0.35 + 1.3 * smoothstep(0.35, 0.8, sheet) + 1.2 * upP + 1.5 * breaking;
    // Thickest over the crests, where the wind tears the spindrift off.
    spume *= 1.0 + 1.5 * smoothstep(0.5, 3.0, vHeight - rgD.y);
    // The monster's lip smokes: spindrift torn off the whole crest and streaming down the face.
    spume += 7.0 * mCrest.y + 1.5 * mCrest.z;
    float tauS = 0.0035 * spume * layer * dist;
    hazeA = 0.55 * (1.0 - exp(-tauS * spumeHaze));
    // Lit by the sky and the flash like the fog. The lamps light the spray strongly forward
    // (drops ~0.1-1 mm: Henyey-Greenstein g ~0.7), and the spray rides ~1 m above the surface, so
    // it sees a lamp over the crest that shadows the water beneath it: a crest between the camera
    // and the lamps grows a thin glowing rim of blown spray, the slope below it stays black.
    // (Lamp visibility over the crests: hvL / hvS / hvF, computed with the lights above.)
    // (Single scatter of the haze fraction: E * phase / (4 PI). Only the spray torn off the crests
    // rides high enough to matter; over the troughs the water's own shading dominates.)
    // Where the view ray grazes the crest (its silhouette) the slant path through the spray layer
    // is several times the vertical one: the glow gathers into a thin rim along the crest line.
    float crestSp = smoothstep(0.3, 2.5, vHeight) * clamp(0.08 / NdV, 0.4, 4.0);
    if (crestSp > 0.0) {
      hazeLamp = (radL0 * hvL * hgPhase(dot(-V, Ll)) + radS0 * hvS * hgPhase(dot(-V, Ls))
                + radF0 * hvF * hgPhase(dot(-V, Lf))) * crestSp;
    }
    vec3 hazeCol = fogColor * 1.1 + inScat + hazeLamp * (1.0 / (4.0 * PI)) + eNav * (0.04 / PI);
    col = mix(col, hazeCol, hazeA);
  }
  // Fog, applied once with its true fraction. Close in it is the per-pixel applyFog in-scatter;
  // far out the in-scatter converges on the sky's own horizon radiance in this azimuth (curtains
  // and veils included), so luminance falls monotonically from the near sea to the sky with no
  // darker band between them, and the sea melts into the murk instead of meeting it along a line.
  // (applyFog's law from lighting.ts, written out so that one evaluation gives both its colour fcA
  // and its fraction fogF: keep in sync.)
#ifdef WATER_DEBUG
  vec3 dbgPreFog = col;
#endif
  vec3 fcA = fogColor + inScat;
  float fogH = max(0.5 * (vWorld.y + cameraPosition.y), 0.0);
  float fogF = 1.0 - exp(-length(vWorld - cameraPosition) * fogDensity * (1.0 + 2.5 * exp(-fogH / 6.0)));
  // A wall of water standing 20-35 m above the sea is seen over (not through) most of the rain and
  // spume murk lying on the water between it and the lens: its face takes ~70% less optical depth,
  // so the monster reads on the horizon as a dark ridge with a pale smoking lip from ~2 km.
  if (mCrest.x > 4.0) {
    float mVis = smoothstep(4.0, 16.0, mCrest.x) * smoothstep(2.0, 14.0, vH0);
    fogF = 1.0 - pow(max(1.0 - fogF, 1e-6), 1.0 - 0.7 * mVis);
  }
  float hzW = smoothstep(0.2, 0.6, fogF);
  if (hzW > 0.0) fcA = mix(fcA, textureLod(envMap, normalize(vec3(-V.x, 0.004, -V.z)), 2.0).rgb, hzW);
  col = mix(col, fcA, fogF);
#ifdef WATER_DEBUG
  // Debug views: 1 normal, 2 foam/persist/breaking, 3 foam, 4 dens/lace/solid, 5 mtf/alpha/whitecap,
  // 6 foam/whitecap/dist, 7 persist/streaks/lace, 8 lamp wave-shadow (r lantern, g spot, b computed),
  // 9 froth normal, 10 lamp irradiance, 11 ungated wave visibility, 12 whitecap/cascade-0 foam/gate, 17 hull height +/-/wake foam, 13 reflection, 14 body,
  // 15 specular, 16 foam radiance, 18 spume haze opacity (x4), 19 env-lit ambient on foam,
  // 21 foam albedo / Fresnel / env reflectance, 23 sky irradiance top / low ring / horizon (lum),
  // 24 spume haze opacity / forward-scattered lamp haze (x30), 25 lamp irradiance (x0.01) / nav / foam.
  // 26 wake residual / wake churn / fresh-mat drive (freshR).
  // 30 sky fraction of the reflection / reflected-ray elevation / env reflectance.
  // 28 radiance before the spume haze, 29 before the fog.
  // 27 crest-lip transmission mask / flood irradiance (x0.01) / flood wave visibility.
  // 10 includes the nav lamps (x20).
  if (debugMode == 1) col = N * 0.5 + 0.5;
  if (debugMode == 2) col = vec3(foam, persist, breaking);
  if (debugMode == 3) col = vec3(foam);
  if (debugMode == 4) col = vec3(dens, lace, solid);
  if (debugMode == 5) col = vec3(mtf * 0.4, alpha * 2.0, whitecap);
  if (debugMode == 6) col = vec3(foam, whitecap, vDist);
  if (debugMode == 7) col = vec3(persist, streakLine, lace);
  if (debugMode == 8) col = vec3(1.0 - visL, 1.0 - visS, 1.0 - visF) * 0.03;
  if (debugMode == 10) col = vec3(radL + radS + radF + eNav * 20.0) * 0.01;
  if (debugMode == 9) col = Nf * 0.5 + 0.5;
  if (debugMode == 12) col = vec3(whitecap, min(p0 * 0.5, 1.0), smoothstep(GATE_LO, GATE_HI, seg0) * 0.25);
  if (debugMode == 17) col = vec3(max(wk.b, 0.0), max(-wk.b, 0.0) * 3.0, wk.r * 0.3);
  if (debugMode == 13) col = dbgRefl;
  if (debugMode == 14) col = dbgBody;
  if (debugMode == 15) col = dbgSpec;
  if (debugMode == 16) col = foamCol;
  if (debugMode == 18) col = vec3(hazeA * 4.0);
  if (debugMode == 19) col = ambEf;
  if (debugMode == 21) col = vec3(foamAlb, F, Fenv);
  if (debugMode == 23) col = vec3(dot(eTopF, vec3(0.2126, 0.7152, 0.0722)), dot(eLowF / wLowF, vec3(0.2126, 0.7152, 0.0722)), dot(textureLod(envMap, normalize(vec3(-V.x, 0.05, -V.z)), 3.0).rgb, vec3(0.2126, 0.7152, 0.0722)));
  if (debugMode == 24) col = vec3(hazeA, hazeA * (hazeLamp.r + hazeLamp.g) / (4.0 * PI) * 30.0, 0.0);
  if (debugMode == 26) col = vec3(wk.r, wk.g, freshR);
  if (debugMode == 25) col = vec3(dot(radL + radS + radF, vec3(0.2126, 0.7152, 0.0722)), dot(eNav, vec3(0.2126, 0.7152, 0.0722)), foam) * vec3(0.01, 1.0, 1.0);
  if (debugMode == 11) {
    float hD = surfH(vWorld.xz);
    col = vec3(waveVis(vWorld, hD, lanternPos, 7, 0.0, 0.0), waveVis(vWorld, hD, spotPos, 10, 0.0, 0.0), waveVis(vWorld, hD, floodPos, 7, 0.0, 0.0)) * 0.03;
  }
  if (debugMode == 30) col = vec3(occR, max(ry, 0.0), Fenv);
  if (debugMode == 28) col = dbgPreHaze;
  if (debugMode == 29) col = dbgPreFog;
  if (debugMode == 27) col = vec3(lipT, dot(radF, vec3(0.2126, 0.7152, 0.0722)) * 0.01, visF);
#endif
  outColor = vec4(col, 1.0);
}
`;
