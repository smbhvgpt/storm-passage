import * as THREE from 'three';

/**
 * Low sun hidden behind the overcast (~5 pm): ~12 deg above the horizon at a fixed world azimuth
 * (bearings from +X toward +Z, as WIND_ANGLE). Called "west"; chosen off the storm's upwind side
 * (WIND_ANGLE + PI ~ 3.5 rad) so the brighter break sits away from where most lightning is.
 */
const SUN_AZIMUTH = 1.9;
const SUN_ELEVATION = (12 * Math.PI) / 180;

/**
 * Shared lighting state for every custom shader (water, sky, spray, rain, deck water).
 * The boat's standard materials receive the same values through real three.js lights.
 */
export const lighting = {
  time: { value: 0 },
  // Ambient storm light (linear HDR): late-afternoon daylight (~5 pm) under heavy overcast. Comfort:
  // ~+1.2 EV over the old 6:30 pm dusk and desaturated (blue/red ~1.3 instead of ~1.6), so the sea
  // reads clearly in daylight and the lamps and lightning are accents, not the main lighting.
  skyZenith: { value: new THREE.Color(0.13, 0.155, 0.19) },
  skyHorizon: { value: new THREE.Color(0.38, 0.44, 0.5) },
  /**
   * Low sun behind the deck: unit direction toward it, and the radiance (linear) its soft, slightly
   * warm break adds under the cloud deck at the centre of the band (~+35% over the horizon there).
   * No disc and no hard light: the overcast diffuses it into a broad brighter region of sky.
   */
  sunDir: {
    value: new THREE.Vector3(
      Math.cos(SUN_ELEVATION) * Math.cos(SUN_AZIMUTH),
      Math.sin(SUN_ELEVATION),
      Math.cos(SUN_ELEVATION) * Math.sin(SUN_AZIMUTH),
    ),
  },
  sunColor: { value: new THREE.Color(1.0, 0.93, 0.85).multiplyScalar(0.17) },
  // Lightning: direction toward the flash, colour*intensity, and strike position.
  flashDir: { value: new THREE.Vector3(0, 1, 0) },
  flashColor: { value: new THREE.Color(0, 0, 0) },
  flashPos: { value: new THREE.Vector3(0, 1200, -3000) },
  /** Overall cloud illumination by the current flash (0..~1+). */
  flashSky: { value: 0 },
  // Warm lantern on the wheelhouse (point light).
  lanternPos: { value: new THREE.Vector3(0, 6, 0) },
  lanternColor: { value: new THREE.Color(0, 0, 0) },
  /** World-space aim of the lantern floodlight and its cone (cos outer, cos inner). */
  lanternDir: { value: new THREE.Vector3(0, -1, 0) },
  lanternCos: { value: new THREE.Vector2(-2, -1) },
  /**
   * Mast-top work flood (crabbers carry several): wide cone aimed down/outboard, lighting the
   * sea and white water around the hull. Irradiance convention as the lantern (color = cd).
   */
  floodPos: { value: new THREE.Vector3(0, 8, 0) },
  floodDir: { value: new THREE.Vector3(0, -1, 0) },
  floodColor: { value: new THREE.Color(0, 0, 0) },
  floodCos: { value: new THREE.Vector2(-2, -1) },
  /** World -> boat-local transform, for the lantern's occlusion by the hull and wheelhouse. */
  boatInvL: { value: new THREE.Matrix4() },
  /**
   * Boat-local lamp positions and the lantern's second tap axis, derived from the values above by
   * syncLampsLocal() once per frame (lanternVis / floodVis used to redo it on every call).
   */
  lanternPosL: { value: new THREE.Vector3(0, 6, 0) },
  lanternTapL: { value: new THREE.Vector3(0, 0, -1) },
  floodPosL: { value: new THREE.Vector3(0, 8, 0) },
  // Searchlight (spot light) on the wheelhouse roof.
  spotPos: { value: new THREE.Vector3(0, 7, 0) },
  spotDir: { value: new THREE.Vector3(0, -0.2, 1).normalize() },
  spotColor: { value: new THREE.Color(0, 0, 0) },
  spotCos: { value: new THREE.Vector2(Math.cos(0.09), Math.cos(0.16)) },
  // Atmosphere
  // Matches the sky's horizon haze so sea and sky merge into murk instead of meeting at a line.
  // ~0.00075: the swell reads ~1.5x farther than before (less murk to squint through), while the
  // distant crests still melt into the haze.
  fogColor: { value: new THREE.Color(0.38, 0.44, 0.5) },
  fogDensity: { value: 0.00075 },
  envMap: { value: null as THREE.Texture | null },
  windDir: { value: new THREE.Vector2(1, 0) },
  windSpeed: { value: 20 },
};

export type LightingUniforms = typeof lighting;

const dirL = new THREE.Vector3();

/**
 * Refreshes lanternPosL / lanternTapL / floodPosL. Call after boatInvL, lanternPos, lanternDir and
 * floodPos are set for the frame and before anything lit by them is drawn (LampHalos.update does).
 */
export function syncLampsLocal(): void {
  const m = lighting.boatInvL.value;
  lighting.lanternPosL.value.copy(lighting.lanternPos.value).applyMatrix4(m);
  lighting.floodPosL.value.copy(lighting.floodPos.value).applyMatrix4(m);
  // normalize(cross(+X, aim) + (0, 1e-4, 0)): the lantern glass's axis across the boat's X.
  dirL.copy(lighting.lanternDir.value).transformDirection(m);
  lighting.lanternTapL.value.set(0, 1e-4 - dirL.z, dirL.y).normalize();
}

/** GLSL declarations and helpers matching `lighting`. Include in GLSL3 ShaderMaterials. */
export const LIGHTING_GLSL = /* glsl */ `
uniform float time;
uniform vec3 skyZenith;
uniform vec3 skyHorizon;
uniform vec3 sunDir;
uniform vec3 sunColor;
uniform vec3 flashDir;
uniform vec3 flashColor;
uniform vec3 flashPos;
uniform float flashSky;
uniform vec3 lanternPos;
uniform vec3 lanternColor;
uniform mat4 boatInvL;
uniform vec3 lanternPosL; // boat-local lantern, its second tap axis and the mast flood (syncLampsLocal)
uniform vec3 lanternTapL;
uniform vec3 floodPosL;
uniform vec3 lanternDir;
uniform vec2 lanternCos;
uniform vec3 floodPos;
uniform vec3 floodDir;
uniform vec3 floodColor;
uniform vec2 floodCos;
uniform vec3 spotPos;
uniform vec3 spotDir;
uniform vec3 spotColor;
uniform vec2 spotCos;
uniform vec3 fogColor;
uniform float fogDensity;
uniform vec2 windDir;
uniform float windSpeed;

const float PI = 3.141592653589793;

float saturate1(float x) { return clamp(x, 0.0, 1.0); }

// Segment a->b against an axis-aligned box; true if the open segment (5%..95%) passes through it.
bool segHitsBox(vec3 a, vec3 b, vec3 bmin, vec3 bmax) {
  vec3 d = b - a;
  vec3 inv = 1.0 / (d + vec3(1e-6));
  vec3 t0 = (bmin - a) * inv;
  vec3 t1 = (bmax - a) * inv;
  vec3 tn3 = min(t0, t1);
  vec3 tf3 = max(t0, t1);
  float tn = max(max(tn3.x, tn3.y), tn3.z);
  float tf = min(min(tf3.x, tf3.y), tf3.z);
  return tf >= max(tn, 0.05) && tn <= 0.95;
}

// The lantern hangs under the aft roof overhang: the wheelhouse, roof, hull and bulwarks
// shadow it. Boxes are in boat-local metres (+Z bow, +X port).
float lanternVis1(vec3 a, vec3 b) {
  if (segHitsBox(a, b, vec3(-1.72, 1.6, -0.35), vec3(1.72, 3.98, 2.95))) return 0.0; // wheelhouse
  if (segHitsBox(a, b, vec3(-1.8, 3.98, -0.95), vec3(1.8, 4.12, 3.45))) return 0.0;  // roof
  if (segHitsBox(a, b, vec3(-2.3, -2.0, -7.0), vec3(2.3, 0.88, 7.4))) return 0.0;    // hull below deck
  if (segHitsBox(a, b, vec3(2.08, 0.88, -7.0), vec3(2.4, 1.95, 7.4))) return 0.0;    // port bulwark
  if (segHitsBox(a, b, vec3(-2.4, 0.88, -7.0), vec3(-2.08, 1.95, 7.4))) return 0.0;  // starboard bulwark
  return 1.0;
}
// Soft shadow: the mean of 4 taps on the lamp's wet glass (an extended ~0.4 x 0.28 m source once
// the water film and the shade's reflections are counted), rotated per point by a hash so the
// four steps dissolve. Comfort: the hash is keyed to the BOAT-LOCAL position, so on the moving
// boat the pattern stays put instead of re-rolling every frame (the old world-position hash
// boiled in the lantern pool). Works in vertex and fragment shaders alike.
float lanternVis(vec3 p) {
  vec3 a = (boatInvL * vec4(p, 1.0)).xyz;
  vec3 hp = fract(a * vec3(0.1031, 0.1030, 0.0973) * 37.0);
  hp += dot(hp, hp.yzx + 33.33);
  float ang = 6.2831853 * fract((hp.x + hp.y) * hp.z);
  // The taps are a quarter turn apart: one sine and cosine, swapped round, place all four.
  float cs = cos(ang), sn = sin(ang);
  vec3 ox = vec3(0.2, 0.0, 0.0), oy = lanternTapL * 0.14;
  float v = lanternVis1(a, lanternPosL + ox * cs + oy * sn) + lanternVis1(a, lanternPosL - ox * sn + oy * cs)
          + lanternVis1(a, lanternPosL - ox * cs - oy * sn) + lanternVis1(a, lanternPosL + ox * sn - oy * cs);
  return v * 0.25;
}

// Mast flood: hidden only by the hull below deck and the bulwarks (it is above everything else).
float floodVis(vec3 p) {
  vec3 a = (boatInvL * vec4(p, 1.0)).xyz;
  if (segHitsBox(a, floodPosL, vec3(-2.3, -2.0, -7.0), vec3(2.3, 0.88, 7.4))) return 0.0;
  if (segHitsBox(a, floodPosL, vec3(2.08, 0.88, -7.0), vec3(2.4, 1.95, 7.4))) return 0.0;
  if (segHitsBox(a, floodPosL, vec3(-2.4, 0.88, -7.0), vec3(-2.08, 1.95, 7.4))) return 0.0;
  return 1.0;
}

// Incoming irradiance from the mast flood at p, and its direction. Zero when floodColor is 0.
vec3 floodLight(vec3 p, out vec3 L) {
  vec3 d = floodPos - p;
  float dist2 = dot(d, d);
  L = d * inversesqrt(dist2);
  if (dot(floodColor, vec3(1.0)) <= 0.0) return vec3(0.0);
  float cone = smoothstep(floodCos.x, floodCos.y, dot(-L, floodDir));
  if (cone <= 0.0) return vec3(0.0);
  return floodColor * cone * floodVis(p) / (dist2 + 0.25);
}

// Incoming radiance from the lantern (point light) at p, and its direction.
vec3 lanternLight(vec3 p, out vec3 L) {
  vec3 d = lanternPos - p;
  float dist2 = dot(d, d);
  L = d * inversesqrt(dist2);
  if (dot(lanternColor, vec3(1.0)) <= 0.0) return vec3(0.0);
  // Floodlight cone (a shaded deck lamp) with a little spill outside it.
  float cone = 0.035 + 0.965 * smoothstep(lanternCos.x, lanternCos.y, dot(-L, lanternDir));
  return lanternColor * cone * lanternVis(p) / (dist2 + 0.25);
}

// Incoming radiance from the searchlight at p, and its direction.
vec3 spotLight(vec3 p, out vec3 L) {
  vec3 d = spotPos - p;
  float dist2 = dot(d, d);
  L = d * inversesqrt(dist2);
  float c = dot(-L, spotDir);
  float cone = smoothstep(spotCos.y, spotCos.x, c);
  return spotColor * cone / (dist2 + 1.0);
}

// Azimuthal weight (0..1) of the low sun's brighter break for direction v: ~35 deg wide (FWHM) plus
// a faint broad skirt, so the sky has a lighter side instead of a flat grey.
float sunAzim(vec3 v) {
  float hl = length(v.xz);
  float da = 1.0 - dot(v.xz / max(hl, 1e-5), normalize(sunDir.xz + 1e-5));
  float az = 0.8 * exp(-da * 14.0) + 0.2 * exp(-da * 2.5);
  // Near vertical directions have no azimuth: fade to the azimuthal mean (~0.15).
  return mix(0.15, az, smoothstep(0.05, 0.5, hl));
}

// Ambient sky radiance for a direction (cheap analytic version of the sky dome).
vec3 ambientSky(vec3 n) {
  float h = n.y * 0.5 + 0.5;
  vec3 base = mix(skyHorizon * 0.7, skyZenith * 1.3 + skyHorizon * 0.35, h);
  // Lightning: the whole cloud deck glows, brightest toward the strike.
  // Matched to the lit cloud deck the sky shader (and env cube) actually shows during a flash.
  vec3 flashGlow = vec3(0.55, 0.6, 0.78) * flashSky * 0.45 + flashColor * 0.12 * (0.15 + 0.85 * saturate1(dot(n, flashDir)));
  // The low sun's brighter break: surfaces turned toward it (wave faces, foam, spray) pick up a
  // faint, slightly warm sheen; nothing hard-lit.
  float sf = 0.5 + 0.5 * dot(n, sunDir);
  vec3 sunGlow = sunColor * 0.3 * sf * sf * (0.3 + 0.7 * sunAzim(n));
  return base + flashGlow * h + sunGlow;
}

// Lightning light scattered toward the viewer by rain and spume along direction v: the low murk
// under a strike glows, strongest looking toward it.
vec3 flashInscatterOnly(vec3 v) {
  vec2 a = normalize(v.xz + 1e-5);
  vec2 b = normalize(flashDir.xz + 1e-5);
  float fw = saturate1(dot(a, b));
  return vec3(0.55, 0.6, 0.75) * flashSky * (0.03 + 0.5 * fw * fw * fw) + flashColor * (0.02 + 0.06 * pow(fw, 6.0));
}
// The low sun's light scattered by the murk toward the viewer: the haze is brighter and a touch
// warmer looking toward the sun (a ~35 deg wide break plus a faint wide skirt).
vec3 sunInscatter(vec3 v) {
  return sunColor * sunAzim(v);
}
// All directional in-scatter of the murk along v (lightning + low sun). Shared by the fog (applyFog,
// Post's fog, the water's far field) and the sky's horizon haze, so sea and sky meet with no seam.
vec3 flashInscatter(vec3 v) {
  return flashInscatterOnly(v) + sunInscatter(v);
}

// Fog: exponential with a dense spray layer near the sea surface.
vec3 applyFog(vec3 col, vec3 p, vec3 cam) {
  float dist = length(p - cam);
  float hAvg = max(0.5 * (p.y + cam.y), 0.0);
  // Rain plus a dense layer of spume and spindrift in the lowest few metres.
  float dens = fogDensity * (1.0 + 2.5 * exp(-hAvg / 6.0));
  float f = 1.0 - exp(-dist * dens);
  vec3 fc = fogColor + flashInscatter(normalize(p - cam));
  return mix(col, fc, f);
}

// GGX specular for a light of radiance rad from direction L.
vec3 ggxSpec(vec3 N, vec3 V, vec3 L, float rough, vec3 rad, float F0) {
  vec3 H = normalize(L + V);
  float NdL = saturate1(dot(N, L));
  float NdV = max(dot(N, V), 1e-3);
  float NdH = saturate1(dot(N, H));
  float a = rough * rough;
  float a2 = a * a;
  float dd = NdH * NdH * (a2 - 1.0) + 1.0;
  float D = a2 / (PI * dd * dd);
  float k = a * 0.5;
  float Gv = NdV / (NdV * (1.0 - k) + k);
  float Gl = NdL / (NdL * (1.0 - k) + k);
  float F = F0 + (1.0 - F0) * pow(1.0 - saturate1(dot(H, V)), 5.0);
  return rad * D * Gv * Gl * F / (4.0 * NdV + 1e-3) ;
}
`;

/** Uniform object for ShaderMaterials: shares the live lighting values. */
export function lightingUniforms(): Record<string, THREE.IUniform> {
  return lighting as unknown as Record<string, THREE.IUniform>;
}
