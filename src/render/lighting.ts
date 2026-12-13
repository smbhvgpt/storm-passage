import * as THREE from 'three';

/**
 * Shared lighting state for every custom shader (water, sky, spray, rain, deck water).
 * The boat's standard materials receive the same values through real three.js lights.
 */
export const lighting = {
  time: { value: 0 },
  // Ambient storm light (linear HDR): fading daylight (~6:30 pm) under a thick cloud deck, enough to
  // read the sea around the boat while the lights and lightning still dominate.
  skyZenith: { value: new THREE.Color(0.071, 0.087, 0.117) },
  skyHorizon: { value: new THREE.Color(0.228, 0.29, 0.343) },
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
  // Searchlight (spot light) on the wheelhouse roof.
  spotPos: { value: new THREE.Vector3(0, 7, 0) },
  spotDir: { value: new THREE.Vector3(0, -0.2, 1).normalize() },
  spotColor: { value: new THREE.Color(0, 0, 0) },
  spotCos: { value: new THREE.Vector2(Math.cos(0.09), Math.cos(0.16)) },
  // Atmosphere
  // Matches the sky's horizon haze so sea and sky merge into murk instead of meeting at a line.
  fogColor: { value: new THREE.Color(0.23, 0.294, 0.357) },
  fogDensity: { value: 0.0011 },
  envMap: { value: null as THREE.Texture | null },
  windDir: { value: new THREE.Vector2(1, 0) },
  windSpeed: { value: 20 },
};

export type LightingUniforms = typeof lighting;

/** GLSL declarations and helpers matching `lighting`. Include in GLSL3 ShaderMaterials. */
export const LIGHTING_GLSL = /* glsl */ `
uniform float time;
uniform vec3 skyZenith;
uniform vec3 skyHorizon;
uniform vec3 flashDir;
uniform vec3 flashColor;
uniform vec3 flashPos;
uniform float flashSky;
uniform vec3 lanternPos;
uniform vec3 lanternColor;
uniform mat4 boatInvL;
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
// four steps dissolve into the grain. Works in vertex and fragment shaders alike.
float lanternVis(vec3 p) {
  vec3 a = (boatInvL * vec4(p, 1.0)).xyz;
  vec3 b = (boatInvL * vec4(lanternPos, 1.0)).xyz;
  vec3 dl = normalize(mat3(boatInvL) * lanternDir);
  vec3 gu = normalize(cross(vec3(1.0, 0.0, 0.0), dl) + vec3(0.0, 1e-4, 0.0));
  vec3 hp = fract(p * vec3(0.1031, 0.1030, 0.0973) * 37.0);
  hp += dot(hp, hp.yzx + 33.33);
  float ang = 6.2831853 * fract((hp.x + hp.y) * hp.z);
  float v = 0.0;
  for (int k = 0; k < 4; k++) {
    float ph = ang + 1.5707963 * float(k);
    vec3 o = vec3(0.2 * cos(ph), 0.0, 0.0) + gu * (0.14 * sin(ph));
    v += lanternVis1(a, b + o);
  }
  return v * 0.25;
}

// Mast flood: hidden only by the hull below deck and the bulwarks (it is above everything else).
float floodVis(vec3 p) {
  vec3 a = (boatInvL * vec4(p, 1.0)).xyz;
  vec3 b = (boatInvL * vec4(floodPos, 1.0)).xyz;
  if (segHitsBox(a, b, vec3(-2.3, -2.0, -7.0), vec3(2.3, 0.88, 7.4))) return 0.0;
  if (segHitsBox(a, b, vec3(2.08, 0.88, -7.0), vec3(2.4, 1.95, 7.4))) return 0.0;
  if (segHitsBox(a, b, vec3(-2.4, 0.88, -7.0), vec3(-2.08, 1.95, 7.4))) return 0.0;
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

// Ambient sky radiance for a direction (cheap analytic version of the sky dome).
vec3 ambientSky(vec3 n) {
  float h = n.y * 0.5 + 0.5;
  vec3 base = mix(skyHorizon * 0.7, skyZenith * 1.3 + skyHorizon * 0.35, h);
  // Lightning: the whole cloud deck glows, brightest toward the strike.
  // Matched to the lit cloud deck the sky shader (and env cube) actually shows during a flash.
  vec3 flashGlow = vec3(0.55, 0.6, 0.78) * flashSky * 0.45 + flashColor * 0.12 * (0.15 + 0.85 * saturate1(dot(n, flashDir)));
  return base + flashGlow * h;
}

// Lightning light scattered toward the viewer by rain and spume along direction v: the low murk
// under a strike glows, strongest looking toward it. Shared by the fog and the sky's horizon haze.
vec3 flashInscatter(vec3 v) {
  vec2 a = normalize(v.xz + 1e-5);
  vec2 b = normalize(flashDir.xz + 1e-5);
  float fw = saturate1(dot(a, b));
  return vec3(0.55, 0.6, 0.75) * flashSky * (0.03 + 0.5 * fw * fw * fw) + flashColor * (0.02 + 0.06 * pow(fw, 6.0));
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
