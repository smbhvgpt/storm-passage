import * as THREE from 'three';
import { LIGHTING_GLSL, lighting } from '../render/lighting';

/**
 * Lighthouse light seen through the storm (FX layer, additive, after DOF/motion blur):
 *
 *  - LightGlare: one instanced draw for every landmark light. Per light two camera-facing quads:
 *    the lamp core (energy-conserving: the illuminance I/d^2 at the lens spread over a ~pixel-sized
 *    spot, so bloom turns a far flash into a star) and the forward-scattered aureole of the rain
 *    between (pulled toward the camera so near swells do not cut it). Attenuated by the murk, but
 *    with a fraction of the geometry's extinction: a light of a million candela is seen far beyond
 *    the range at which its tower melts into the fog.
 *
 *  - BeamMaterial: the rotating beams as closed truncated cones. Per pixel the ray is clipped to
 *    the cone and the sea surface, and the single-scattering integral of the point source along that
 *    chord is taken in closed form (∫ I / r² dt = I / b · Δatan), times the rain phase function,
 *    the beam's radial profile, drifting rain-band density and the murk's transmittance.
 */

const GLARE_VS = /* glsl */ `
in vec4 aPos;   // xyz world, w: 0 core / > 0 aureole (its quad half-size, rad)
in vec4 aCol;   // rgb colour * observed intensity (cd), w: lamp radius (m)
uniform float uPxAng;   // radians per pixel (vertical)
out vec2 vQ;
flat out vec4 vCol;
flat out float vAng;    // quad half-size (rad)
flat out float vCore;   // core sigma (rad)
flat out float vKind;
flat out float vDist;
flat out float vTrans;
uniform float uPunch;
uniform float fogDensity;
void main() {
  vec4 c = viewMatrix * vec4(aPos.xyz, 1.0);
  float d = length(c.xyz);
  if (c.z > -1.0 || dot(aCol.rgb, vec3(1.0)) <= 0.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  float core = max(uPxAng * 0.75, 0.6 * aCol.w / d);
  float halo = aPos.w;
  float ang = halo <= 0.0 ? core * 4.0 : halo;
  // Pull toward the camera: the core just in front of the lantern glass, the aureole well forward.
  // (The aureole is in-scattered along the whole path: only crests within ~25 m may hide it.)
  float pull = halo <= 0.0 ? min(6.0, d * 0.5) : max(d - 25.0, min(6.0, d * 0.5));
  float s = (d - pull) / d;
  vec3 cv = c.xyz * s;
  cv.xy += position.xy * tan(ang) * (d - pull);
  gl_Position = projectionMatrix * vec4(cv, 1.0);
  vQ = position.xy;
  vCol = aCol;
  vAng = ang;
  vCore = core;
  vKind = halo <= 0.0 ? 0.0 : 1.0;
  vDist = d;
  // Murk between lamp and lens: applyFog's law, but light punches through (uPunch < 1).
  float hAvg = max(0.5 * (aPos.y + cameraPosition.y), 0.0);
  vTrans = exp(-d * fogDensity * (1.0 + 2.5 * exp(-hAvg / 6.0)) * uPunch);
}`;

const GLARE_FS = /* glsl */ `
${LIGHTING_GLSL}
uniform float uGain;
uniform float uMaxRad;
uniform float uHaloK;
uniform float uRain;
in vec2 vQ;
flat in vec4 vCol;
flat in float vAng;
flat in float vCore;
flat in float vKind;
flat in float vDist;
flat in float vTrans;
layout(location = 0) out vec4 outColor;
void main() {
  float r2 = dot(vQ, vQ);
  if (r2 > 1.0) discard;
  float th = sqrt(r2) * vAng;
  vec3 E = vCol.rgb / (vDist * vDist) * vTrans * uGain; // illuminance at the lens
  vec3 col;
  float edge = 1.0 - r2;
  if (vKind < 0.5) {
    float s2 = vCore * vCore;
    col = min(E * exp(-0.5 * th * th / s2) / (6.2831853 * s2), vec3(uMaxRad));
  } else {
    // Aureole: light scattered out of the direct beam by the rain over the path, spread with a
    // forward-peaked angular profile (two widths), normalised over the plane.
    float scat = uHaloK * (1.0 - exp(-vDist * (0.0015 + 0.004 * uRain)));
    float b1 = 0.006, b2 = 0.035;
    float p1 = 1.0 / (6.2831853 * b1 * b1) * pow(1.0 + th * th / (b1 * b1), -1.5);
    float p2 = 1.0 / (6.2831853 * b2 * b2) * pow(1.0 + th * th / (b2 * b2), -1.5);
    col = min(E * scat * (0.35 * p1 + 0.65 * p2), vec3(uMaxRad * 0.2));
  }
  outColor = vec4(col * edge * edge, 1.0);
}`;

const MAX_LIGHTS = 24;

export class LightGlare {
  readonly mesh: THREE.Mesh;
  readonly mat: THREE.ShaderMaterial;
  private readonly geo: THREE.InstancedBufferGeometry;
  private readonly aPos: THREE.InstancedBufferAttribute;
  private readonly aCol: THREE.InstancedBufferAttribute;
  private n = 0;

  constructor() {
    this.geo = new THREE.InstancedBufferGeometry();
    this.geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
    this.geo.setIndex([0, 1, 2, 0, 2, 3]);
    this.aPos = new THREE.InstancedBufferAttribute(new Float32Array(MAX_LIGHTS * 2 * 4), 4);
    this.aCol = new THREE.InstancedBufferAttribute(new Float32Array(MAX_LIGHTS * 2 * 4), 4);
    this.aPos.setUsage(THREE.DynamicDrawUsage);
    this.aCol.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('aPos', this.aPos);
    this.geo.setAttribute('aCol', this.aCol);
    this.geo.instanceCount = 0;
    this.mat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: {
        ...(lighting as unknown as Record<string, THREE.IUniform>),
        uPxAng: { value: 0.0003 },
        uPunch: { value: 0.35 },
        uGain: { value: 1 },
        uMaxRad: { value: 2500 },
        uHaloK: { value: 0.15 },
        uRain: { value: 0.85 },
      },
      vertexShader: GLARE_VS,
      fragmentShader: GLARE_FS,
      blending: THREE.AdditiveBlending,
      transparent: true,
      depthWrite: false,
      depthTest: true,
    });
    this.mesh = new THREE.Mesh(this.geo, this.mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 47;
    this.mesh.name = 'LandmarkGlare';
  }

  begin(): void {
    this.n = 0;
  }

  /** Max aureole quad half-size (rad); each light's quad is sized to where its halo fades out. */
  haloMax = 0.09;

  /**
   * Queue one light: world position, colour (linear chromaticity) * observed intensity (cd), lamp
   * radius (m), camera position. The aureole quad is sized on the CPU to the angle where its
   * radiance drops below ~0.003 (dim lights get a small quad or none): keeps the fill cost tiny.
   */
  push(p: THREE.Vector3, r: number, g: number, b: number, lampRadius: number, cam: THREE.Vector3, fogDensity: number): void {
    if (this.n >= MAX_LIGHTS) return;
    const u = this.mat.uniforms;
    const dx = p.x - cam.x, dy = p.y - cam.y, dz = p.z - cam.z;
    const d = Math.max(Math.sqrt(dx * dx + dy * dy + dz * dz), 1);
    const hAvg = Math.max(0.5 * (p.y + cam.y), 0);
    const T = Math.exp(-d * fogDensity * (1 + 2.5 * Math.exp(-hAvg / 6)) * u.uPunch.value);
    const E = (Math.max(r, g, b) / (d * d)) * T * u.uGain.value;
    const scat = u.uHaloK.value * (1 - Math.exp(-d * (0.0015 + 0.004 * u.uRain.value)));
    // Tail of the wide lobe: L(th) ~ E scat 0.65 b2 / (2 pi th^3); solve L = 0.003.
    let halo = Math.cbrt((E * scat * 0.65 * 0.035) / (2 * Math.PI * 0.003));
    halo = halo < 0.004 ? -1 : Math.min(halo * 1.2, this.haloMax);
    const P = this.aPos.array as Float32Array;
    const C = this.aCol.array as Float32Array;
    for (let h = 0; h < 2; h++) {
      const k = (this.n * 2 + h) * 4;
      P[k] = p.x;
      P[k + 1] = p.y;
      P[k + 2] = p.z;
      P[k + 3] = h === 0 ? 0 : halo;
      const on = h === 0 || halo > 0 ? 1 : 0;
      C[k] = r * on;
      C[k + 1] = g * on;
      C[k + 2] = b * on;
      C[k + 3] = lampRadius;
    }
    this.n++;
  }

  end(camera: THREE.PerspectiveCamera, heightPx: number, rain: number): void {
    this.geo.instanceCount = this.n * 2;
    this.aPos.needsUpdate = true;
    this.aCol.needsUpdate = true;
    const u = this.mat.uniforms;
    u.uPxAng.value = (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2)) / camera.zoom / Math.max(heightPx, 1);
    u.uRain.value = rain;
  }

  dispose(): void {
    this.geo.dispose();
    this.mat.dispose();
  }
}

// ------------------------------------------------------------------------------------------ beams

const BEAM_VS = /* glsl */ `
in vec3 aAxis;
out vec3 vWorld;
flat out vec3 vAx;
flat out vec3 vOrigin;
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  vWorld = w.xyz;
  vAx = normalize(mat3(modelMatrix) * aAxis);
  vOrigin = modelMatrix[3].xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}`;

const BEAM_FS = /* glsl */ `
${LIGHTING_GLSL}
uniform vec3 uCol;    // colour * peak intensity (cd)
uniform float uK;     // tan(half angle)
uniform float uR0;    // radius at the lens (m)
uniform float uLen;   // beam length (m)
uniform float uSigma; // scattering coefficient of the rain/spume (1/m)
uniform float uPunch; // extinction relative to the scene fog
uniform float uGain;
uniform float uNoise; // 0 = smooth medium (low quality)
in vec3 vWorld;
flat in vec3 vAx;
flat in vec3 vOrigin;
layout(location = 0) out vec4 outColor;
float bHash(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}
float bNoise(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(bHash(i), bHash(i + vec3(1, 0, 0)), f.x), mix(bHash(i + vec3(0, 1, 0)), bHash(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(bHash(i + vec3(0, 0, 1)), bHash(i + vec3(1, 0, 1)), f.x), mix(bHash(i + vec3(0, 1, 1)), bHash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
float hgB(float c, float g) {
  float d = 1.0 + g * g - 2.0 * g * c;
  return (1.0 - g * g) / (4.0 * PI * d * sqrt(d));
}
void main() {
  vec3 ro = cameraPosition;
  vec3 rd = normalize(vWorld - ro);
  vec3 a = vAx;
  float sMin = uR0 / uK;
  float sMax = sMin + uLen;
  vec3 V = vOrigin - a * sMin; // virtual apex
  float c2 = 1.0 / (1.0 + uK * uK);
  vec3 co = ro - V;
  float da = dot(rd, a);
  float ca = dot(co, a);
  float cc = dot(co, co);
  bool camIn = ca > sMin && ca < sMax && ca * ca > c2 * cc;
  // Each ray is counted once: on the front face from outside, on the back face from inside.
  if (gl_FrontFacing == camIn) discard;
  // Ray against the (single-nappe) cone.
  float A = da * da - c2;
  float B = 2.0 * (da * ca - c2 * dot(rd, co));
  float C = ca * ca - c2 * cc;
  float t0 = 0.0, t1 = 1e7;
  float disc = B * B - 4.0 * A * C;
  if (abs(A) < 1e-6) {
    // Ray parallel to a generator: one crossing.
    float tx = -C / B;
    if (da > 0.0) t0 = max(t0, tx); else t1 = min(t1, tx);
  } else if (disc < 0.0) {
    if (A < 0.0) discard;
  } else {
    float sq = sqrt(disc);
    float r1 = (-B - sq) / (2.0 * A);
    float r2 = (-B + sq) / (2.0 * A);
    float lo = min(r1, r2), hi = max(r1, r2);
    if (A < 0.0) {
      if (ca + 0.5 * (lo + hi) * da < 0.0) discard;
      t0 = max(t0, lo);
      t1 = min(t1, hi);
    } else if (da > 0.0) {
      t0 = max(t0, hi);
    } else {
      t1 = min(t1, lo);
    }
  }
  // Between the lens and the end of the beam.
  if (abs(da) > 1e-6) {
    float ta = (sMin - ca) / da, tb = (sMax - ca) / da;
    t0 = max(t0, min(ta, tb));
    t1 = min(t1, max(ta, tb));
  }
  // Above the sea.
  if (rd.y < 0.0) t1 = min(t1, max(ro.y, 0.0) / -rd.y);
  else if (ro.y < 0.0) t0 = max(t0, -ro.y / max(rd.y, 1e-5));
  if (t1 <= t0) discard;
  // Point source at the lantern: closed-form ∫ dt / r² over the chord.
  vec3 w = vOrigin - ro;
  float tc = dot(w, rd);
  float b = max(length(ro + rd * tc - vOrigin), 0.5);
  float integ = (atan((t1 - tc) / b) - atan((t0 - tc) / b)) / b;
  // Representative point: the part of the chord nearest the lantern (where most light scatters).
  float tm = clamp(tc, t0, t1);
  vec3 xm = ro + rd * tm;
  vec3 lx = xm - vOrigin;
  float rl = max(length(lx), 1e-3);
  float cs = dot(lx / rl, -rd);
  // Rain drops: forward lobe plus a broad floor (the sharp aureole is the glare sprite's job).
  float ph = 0.3 * hgB(cs, 0.8) + 0.25 * hgB(cs, 0.45) + 0.45 / (4.0 * PI);
  // Radial profile: hot core, soft edges, from the chord's deepest point into the beam.
  float tq = clamp((da * ca - dot(co, rd)) / max(1.0 - da * da, 1e-4), t0, t1); // ray point nearest the axis
  vec3 xq = ro + rd * tq - V;
  float sq2 = max(dot(xq, a), 1e-3);
  float e = length(xq - a * sq2) / (sq2 * uK);
  float prof = (1.0 - smoothstep(0.0, 1.0, e)) * (0.35 + 0.65 * exp(-4.0 * e * e));
  // Rain bands drifting through the beam.
  float med = 1.0;
  if (uNoise > 0.5) {
    vec3 wd = vec3(windDir.x, 0.0, windDir.y);
    vec3 xp = xm - wd * windSpeed * 0.8 * time;
    med = 0.45 + 1.1 * bNoise(xp * vec3(0.03, 0.06, 0.03)) * (0.6 + 0.4 * bNoise(xp * 0.11 + 3.1));
  }
  float hAvg = max(0.5 * (xm.y + ro.y), 0.0);
  float T = exp(-(rl + tm) * fogDensity * (1.0 + 2.5 * exp(-hAvg / 6.0)) * uPunch);
  vec3 L = uCol * (uSigma * ph * integ * prof * med * T * uGain);
  outColor = vec4(min(L, vec3(60.0)), 1.0);
}`;

/** Closed truncated cones (one per beam), apex at the group origin, axes in the group frame. */
export function beamGeometry(beamYawsDeg: number[], halfAngleDeg: number, r0: number, len: number, dipDeg = 0.25): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const k = Math.tan(THREE.MathUtils.degToRad(halfAngleDeg));
  const dip = THREE.MathUtils.degToRad(dipDeg);
  for (const yd of beamYawsDeg) {
    const y = THREE.MathUtils.degToRad(yd);
    const ax = new THREE.Vector3(Math.sin(y) * Math.cos(dip), -Math.sin(dip), Math.cos(y) * Math.cos(dip));
    // Slightly fatter than the analytic cone so its edges are always rasterised.
    const g = new THREE.CylinderGeometry(r0 * 1.15, (r0 + len * k) * 1.08, len, 18, 1, false);
    g.translate(0, -len / 2, 0); // small end at the origin, extending down -Y
    g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, -1, 0), ax));
    g.deleteAttribute('uv');
    g.deleteAttribute('normal');
    const n = g.attributes.position.count;
    const axis = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) axis.set([ax.x, ax.y, ax.z], i * 3);
    g.setAttribute('aAxis', new THREE.BufferAttribute(axis, 3));
    parts.push(g.index ? g.toNonIndexed() : g);
  }
  const out = new THREE.BufferGeometry();
  let total = 0;
  for (const p of parts) total += p.attributes.position.count;
  const P = new Float32Array(total * 3);
  const X = new Float32Array(total * 3);
  let o = 0;
  for (const p of parts) {
    P.set(p.attributes.position.array as Float32Array, o * 3);
    X.set(p.attributes.aAxis.array as Float32Array, o * 3);
    o += p.attributes.position.count;
    p.dispose();
  }
  out.setAttribute('position', new THREE.BufferAttribute(P, 3));
  out.setAttribute('aAxis', new THREE.BufferAttribute(X, 3));
  // Rotation-invariant bound: the group spins about its origin.
  out.boundingSphere = new THREE.Sphere(new THREE.Vector3(), len + r0 + len * k);
  return out;
}

export function beamMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms: {
      ...(lighting as unknown as Record<string, THREE.IUniform>),
      uCol: { value: new THREE.Color(0, 0, 0) },
      uK: { value: 0.04 },
      uR0: { value: 0.9 },
      uLen: { value: 3000 },
      uSigma: { value: 0.008 },
      uPunch: { value: 0.35 },
      uGain: { value: 1 },
      uNoise: { value: 1 },
    },
    vertexShader: BEAM_VS,
    fragmentShader: BEAM_FS,
    blending: THREE.AdditiveBlending,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: THREE.DoubleSide,
    // The shader picks the face itself (front from outside, back from inside): one pass is enough.
    forceSinglePass: true,
  });
}
