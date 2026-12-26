import * as THREE from 'three';
import { lighting } from '../render/lighting';
import type { LighthouseStyle, RGB } from './layout';

/**
 * Standard (three.js-lit) materials for the landmarks, patched so they fade into the storm murk with
 * exactly the law of lighting.ts applyFog() (the boat never needs it: it is always close; these
 * stand kilometres off). Post adds the structured murk and spume layer on top, from the depth buffer.
 * envMap is EnvCapture.reflectionTexture: already prefiltered, so three.js has nothing to convert.
 */

/** Uniforms shared by every landmark material (live values; ocean textures re-pointed per frame). */
export const worldUniforms = {
  lmFogColor: lighting.fogColor,
  lmFogDensity: lighting.fogDensity,
  lmFlashDir: lighting.flashDir,
  lmFlashColor: lighting.flashColor,
  lmFlashSky: lighting.flashSky,
  lmSunDir: lighting.sunDir,
  lmSunColor: lighting.sunColor,
  lmTime: lighting.time,
  lmDisp0: { value: null as THREE.Texture | null },
  lmDisp1: { value: null as THREE.Texture | null },
  /** Cascade tile sizes (m) of disp0 / disp1, and half a texel (uv). */
  lmTile: { value: new THREE.Vector3(613, 89, 0.5 / 256) },
};

const COMMON_PARS = /* glsl */ `
uniform vec3 lmFogColor;
uniform float lmFogDensity;
uniform vec3 lmFlashDir;
uniform vec3 lmFlashColor;
uniform float lmFlashSky;
uniform vec3 lmSunDir;
uniform vec3 lmSunColor;
uniform float lmTime;
varying vec3 vLmW;
float lmHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float lmNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(lmHash(i), lmHash(i + vec2(1, 0)), u.x), mix(lmHash(i + vec2(0, 1)), lmHash(i + vec2(1, 1)), u.x), u.y);
}
// lighting.ts flashInscatter / applyFog, verbatim law.
vec3 lmFlashIn(vec3 v) {
  vec2 a = normalize(v.xz + 1e-5);
  vec2 b = normalize(lmFlashDir.xz + 1e-5);
  float fw = clamp(dot(a, b), 0.0, 1.0);
  // + lighting.ts sunInscatter (sunAzim law), so landmarks fog toward the same sun-side haze as the sky.
  float hl = length(v.xz);
  float da = 1.0 - dot(v.xz / max(hl, 1e-5), normalize(lmSunDir.xz + 1e-5));
  float az = mix(0.15, 0.8 * exp(-da * 14.0) + 0.2 * exp(-da * 2.5), smoothstep(0.05, 0.5, hl));
  return vec3(0.55, 0.6, 0.75) * lmFlashSky * (0.03 + 0.5 * fw * fw * fw) + lmFlashColor * (0.02 + 0.06 * pow(fw, 6.0))
       + lmSunColor * az;
}
vec3 lmFog(vec3 col) {
  vec3 d = vLmW - cameraPosition;
  float dist = length(d);
  float hAvg = max(0.5 * (vLmW.y + cameraPosition.y), 0.0);
  float dens = lmFogDensity * (1.0 + 2.5 * exp(-hAvg / 6.0));
  float f = 1.0 - exp(-dist * dens);
  return mix(col, lmFogColor + lmFlashIn(d / max(dist, 1e-3)), f);
}
`;

function patchCommon(sh: THREE.WebGLProgramParametersWithUniforms, vertPars: string, vertMain: string, fragPars: string): void {
  Object.assign(sh.uniforms, worldUniforms);
  sh.vertexShader = sh.vertexShader
    .replace('#include <common>', '#include <common>\nvarying vec3 vLmW;\n' + vertPars)
    .replace('#include <project_vertex>', '#include <project_vertex>\n  vLmW = (modelMatrix * vec4(transformed, 1.0)).xyz;\n' + vertMain);
  sh.fragmentShader = sh.fragmentShader
    .replace('#include <common>', '#include <common>\n' + COMMON_PARS + fragPars)
    .replace('#include <fog_fragment>', 'gl_FragColor.rgb = lmFog(gl_FragColor.rgb);');
}

const PATTERN_ID: Record<LighthouseStyle['pattern'], number> = { plain: 0, bands: 1, spiral: 2, checker: 3, midband: 4 };

export interface StructureUniforms {
  uLamp: { value: THREE.Color };
  uWindow: { value: THREE.Color };
}

/**
 * Painted / rusted structure: vertex colours, tower day-mark from the `pat` attribute
 * (x: 1 = day-mark, 2 = rust; y: height fraction; z: angle fraction), and emissive windows (emit 1),
 * lantern glass (2, uLamp) and steady red obstruction lamps (3).
 */
export function structureMaterial(envMap: THREE.Texture | null, tower?: LighthouseStyle): { mat: THREE.MeshStandardMaterial; u: StructureUniforms } {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0, envMap, envMapIntensity: 1, side: THREE.DoubleSide });
  const u: StructureUniforms = { uLamp: { value: new THREE.Color(0, 0, 0) }, uWindow: { value: new THREE.Color(0.9, 0.5, 0.2).multiplyScalar(1.6) } };
  const c = (a: RGB): THREE.Vector3 => new THREE.Vector3(...a);
  const pu = {
    uPatType: { value: tower ? PATTERN_ID[tower.pattern] : 0 },
    uPatN: { value: tower ? tower.patN : 1 },
    uColA: { value: c(tower ? tower.colA : [0.6, 0.6, 0.6]) },
    uColB: { value: c(tower ? tower.colB : [0.6, 0.6, 0.6]) },
    uTowerH: { value: tower ? tower.height : 20 },
  };
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, u, pu);
    patchCommon(
      sh,
      'attribute vec3 pat;\nattribute float emit;\nvarying vec3 vPat;\nvarying float vEmit;\nvarying vec3 vLmL;\n',
      '  vPat = pat;\n  vEmit = emit;\n  vLmL = transformed;\n',
      /* glsl */ `
uniform vec3 uLamp;
uniform vec3 uWindow;
uniform float uPatType;
uniform float uPatN;
uniform vec3 uColA;
uniform vec3 uColB;
uniform float uTowerH;
varying vec3 vPat;
varying float vEmit;
varying vec3 vLmL;
vec3 lmDayMark(float h, float a) {
  if (uPatType < 0.5) return uColA;
  if (uPatType < 1.5) {
    // Horizontal bands, colA at the foot.
    float x = h * uPatN;
    float aa = 0.5 * fwidth(x) + 1e-4;
    float b = fract(x * 0.5);
    return mix(uColA, uColB, smoothstep(0.5 - aa, 0.5 + aa, b) * (1.0 - smoothstep(1.0 - 2.0 * aa, 1.0, b)));
  }
  if (uPatType < 2.5) {
    float x = h * uPatN + a;
    float aa = fwidth(x) * 1.2 + 1e-4;
    float s = abs(fract(x) - 0.5);
    return mix(uColA, uColB, smoothstep(0.25 - aa, 0.25 + aa, s));
  }
  if (uPatType < 3.5) {
    float cell = mod(floor(h * uPatN) + floor(a * 8.0), 2.0);
    return cell > 0.5 ? uColB : uColA;
  }
  float band = smoothstep(0.55, 0.555, h) * (1.0 - smoothstep(0.75, 0.755, h));
  return mix(uColA, uColB, band);
}
`,
    );
    sh.fragmentShader = sh.fragmentShader
      .replace(
        '#include <color_fragment>',
        /* glsl */ `#include <color_fragment>
  if (vPat.x > 0.5 && vPat.x < 1.5) {
    float h = vPat.y;
    diffuseColor.rgb = lmDayMark(h, vPat.z);
    // Weathering: rain streaks down from the gallery and window sills, dirt at the foot.
    float st = lmNoise(vec2(vPat.z * 140.0, h * uTowerH * 0.35)) * lmNoise(vec2(vPat.z * 37.0, h * uTowerH * 0.08));
    diffuseColor.rgb *= 1.0 - 0.35 * smoothstep(0.25, 0.7, st);
    diffuseColor.rgb *= mix(0.55, 1.0, smoothstep(0.0, 0.1, h));
  } else if (vPat.x > 1.5) {
    // Rust: blotches and long runs streaked down the steel.
    float r1 = lmNoise(vLmL.xz * 0.35 + vec2(vLmL.y * 0.9, 0.0));
    float r2 = lmNoise(vec2(dot(vLmL.xz, vec2(0.7, 0.7)) * 1.6, vLmL.y * 0.12));
    float rust = smoothstep(0.55, 0.85, r1) * 0.7 + smoothstep(0.6, 0.9, r2) * 0.6;
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.16, 0.06, 0.025) * (0.7 + 0.6 * r2), clamp(rust, 0.0, 0.85));
  }`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        /* glsl */ `#include <emissivemap_fragment>
  totalEmissiveRadiance += vEmit > 2.5 ? vec3(14.0, 0.5, 0.25) : (vEmit > 1.5 ? uLamp : (vEmit > 0.5 ? uWindow : vec3(0.0)));`,
      );
  };
  mat.customProgramCacheKey = () => 'lmStructure';
  return { mat, u };
}

/**
 * Wet rock: vertex colours, darkened and glossy where the spray reaches, with white water running up
 * the foot of the cliffs where the live sea (cascade 0 + 1 heights) meets them.
 */
export function rockMaterial(envMap: THREE.Texture | null): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.82, metalness: 0, envMap, envMapIntensity: 0.8 });
  mat.onBeforeCompile = (sh) => {
    patchCommon(
      sh,
      '',
      '',
      /* glsl */ `
uniform sampler2D lmDisp0;
uniform sampler2D lmDisp1;
uniform vec3 lmTile;
float lmWet = 0.0;
float lmFoam = 0.0;
`,
    );
    sh.fragmentShader = sh.fragmentShader
      .replace(
        '#include <color_fragment>',
        /* glsl */ `#include <color_fragment>
  {
    vec2 xz = vLmW.xz;
    float hw = texture(lmDisp0, xz / lmTile.x + lmTile.z).y + texture(lmDisp1, xz / lmTile.y + lmTile.z).y;
    float above = vLmW.y - hw;
    float n = lmNoise(xz * 0.21 + vLmW.y * 0.13);
    lmWet = 1.0 - smoothstep(0.5, 6.0 + 6.0 * n, above);
    // Run-up: torn white water a metre or two above the live surface, washing back down.
    vec2 q = vec2(dot(xz, vec2(0.31, 0.95)), dot(xz, vec2(-0.95, 0.31)));
    float fn = lmNoise(q * 0.42 + vec2(0.0, lmTime * 0.9)) * 0.6 + lmNoise(q * 1.3 - vec2(lmTime * 0.4, vLmW.y * 0.7)) * 0.4;
    float band = 1.0 - smoothstep(0.2, 2.6, abs(above - 0.7));
    lmFoam = band * smoothstep(0.38, 0.7, fn);
    diffuseColor.rgb *= mix(1.0, 0.5, lmWet);
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.78, 0.8, 0.8), lmFoam * 0.9);
  }`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        /* glsl */ `#include <roughnessmap_fragment>
  roughnessFactor = mix(roughnessFactor, 0.28, lmWet * (1.0 - lmFoam));`,
      );
  };
  mat.customProgramCacheKey = () => 'lmRock';
  return mat;
}
