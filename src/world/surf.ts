import * as THREE from 'three';
import { LIGHTING_GLSL, lighting } from '../render/lighting';
import { worldUniforms } from './materials';

/**
 * White water round an islet: an annulus riding the live sea surface (the GPU cascades 0 + 1 that
 * the ocean mesh draws), from just inside the waterline out to `width` metres. Foam is torn into
 * streaks running away from the rock, thickest when the sea surges up the cliff, and drawn alpha
 * blended over the water (layer 0, after the opaque sea).
 */

const VS = /* glsl */ `
in float aShore;  // 0 at the rock .. 1 at the outer edge
in float aAng;    // angle fraction round the islet
uniform sampler2D lmDisp0;
uniform sampler2D lmDisp1;
uniform vec3 lmTile;
out vec3 vWorld;
out float vShore;
out float vAngF;
out float vH;
void main() {
  vec4 r = modelMatrix * vec4(position, 1.0);
  vec2 rest = r.xz;
  vec3 D = textureLod(lmDisp0, rest / lmTile.x + lmTile.z, 0.0).xyz + textureLod(lmDisp1, rest / lmTile.y + lmTile.z, 0.0).xyz;
  vec3 w = vec3(rest.x + D.x, D.y + 0.12, rest.y + D.z);
  vWorld = w;
  vShore = aShore;
  vAngF = aAng;
  vH = D.y;
  gl_Position = projectionMatrix * viewMatrix * vec4(w, 1.0);
}`;

const FS = /* glsl */ `
${LIGHTING_GLSL}
uniform float uCirc;  // circumference (m)
uniform float uWidth; // ring width (m)
in vec3 vWorld;
in float vShore;
in float vAngF;
in float vH;
layout(location = 0) out vec4 outColor;
float sHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float sNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(sHash(i), sHash(i + vec2(1, 0)), u.x), mix(sHash(i + vec2(0, 1)), sHash(i + vec2(1, 1)), u.x), u.y);
}
void main() {
  float s = vShore;
  float m = s * uWidth; // metres from the rock
  // Streaks running outward (around the islet: periodic in the angle via the circumference).
  float along = vAngF * uCirc;
  // Blend with the copy one circumference back so the noise closes seamlessly round the ring.
  float al2 = along - uCirc;
  float n1 = mix(sNoise(vec2(along / 4.5, m / 7.0 - time * 0.35)), sNoise(vec2(al2 / 4.5, m / 7.0 - time * 0.35)), vAngF);
  float n2 = mix(sNoise(vec2(along / 1.6, m / 2.2 - time * 0.7) + 7.1), sNoise(vec2(al2 / 1.6, m / 2.2 - time * 0.7) + 7.1), vAngF);
  float n3 = sNoise(vWorld.xz * 0.35 + vec2(time * 0.2, 0.0));
  // The surge: water heaped against the rock throws a broader apron of foam.
  float surge = smoothstep(-2.0, 2.5, vH);
  float reach = mix(0.25, 0.75, surge) * (0.7 + 0.6 * n1);
  float cov = (1.0 - smoothstep(0.0, reach, s)) * (0.55 + 0.45 * n2);
  cov = max(cov, (1.0 - smoothstep(0.0, 0.12, s)) * 0.9);   // solid white at the rock
  cov *= smoothstep(0.25, 0.65, n3 * 0.6 + n2 * 0.4 + 0.3 * (1.0 - s));
  cov *= 1.0 - smoothstep(0.8, 1.0, s);
  if (cov < 0.01) discard;
  vec3 N = vec3(0.0, 1.0, 0.0);
  vec3 Ls;
  vec3 col = vec3(0.82) * (ambientSky(N) + spotLight(vWorld, Ls) * max(Ls.y, 0.0));
  col = applyFog(col, vWorld, cameraPosition);
  outColor = vec4(col, clamp(cov, 0.0, 0.95));
}`;

/** waterR: waterline radius samples over 2 pi (angle = atan2(z, x)) in the landmark frame. */
export function surfRing(waterR: Float32Array, width: number): THREE.Mesh {
  const M = waterR.length * 2;
  const NR = 7;
  const pos: number[] = [];
  const shore: number[] = [];
  const ang: number[] = [];
  const idx: number[] = [];
  let circ = 0;
  for (let j = 0; j <= M; j++) {
    const f = j / M;
    const a = f * Math.PI * 2;
    const fi = (f * waterR.length) % waterR.length;
    const i0 = Math.floor(fi);
    const wr = waterR[i0] * (1 - (fi - i0)) + waterR[(i0 + 1) % waterR.length] * (fi - i0);
    circ += (wr * Math.PI * 2) / M;
    for (let i = 0; i <= NR; i++) {
      const s = i / NR;
      const sr = s * s; // denser near the rock
      const r = wr - 3 + sr * (width + 3);
      pos.push(Math.cos(a) * r, 0, Math.sin(a) * r);
      shore.push(Math.max(0, (r - wr) / width));
      ang.push(f);
    }
  }
  for (let j = 0; j < M; j++) {
    for (let i = 0; i < NR; i++) {
      const a = j * (NR + 1) + i, b = a + 1, c = a + NR + 1, d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aShore', new THREE.Float32BufferAttribute(shore, 1));
  g.setAttribute('aAng', new THREE.Float32BufferAttribute(ang, 1));
  g.setIndex(idx);
  g.computeBoundingSphere();
  g.boundingSphere!.radius += 8; // the surface heaves several metres
  const mat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms: {
      ...(lighting as unknown as Record<string, THREE.IUniform>),
      lmDisp0: worldUniforms.lmDisp0,
      lmDisp1: worldUniforms.lmDisp1,
      lmTile: worldUniforms.lmTile,
      uCirc: { value: Math.round(circ) },
      uWidth: { value: width },
    },
    vertexShader: VS,
    fragmentShader: FS,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: THREE.DoubleSide,
    forceSinglePass: true,
  });
  const mesh = new THREE.Mesh(g, mat);
  mesh.renderOrder = 22;
  mesh.name = 'LandmarkSurf';
  return mesh;
}
