import * as THREE from 'three';
import { LIGHTING_GLSL, lighting } from '../render/lighting';

/** What DeckWater needs from the boat model (BoatModel satisfies it). */
export interface DeckWaterBoat {
  group: THREE.Object3D;
  /** Work deck inside the bulwarks (boat-local): aft/forward z, deck height at the side, camber. */
  workDeck: { z0: number; z1: number; y: number; camber: number; halfWidth(z: number): number };
}

/** Rigid body (BoatPhysics satisfies it). */
export interface DeckWaterBody {
  velocity: THREE.Vector3;
}

const NX = 16; // across the deck
const NZ = 48; // fore and aft
const GX = 12; // CPU volume grid
const GZ = 24;

const VERT = /* glsl */ `
in float aDeck;        // deck height (boat-local y) under this vertex, camber included
uniform vec4 uSurf;    // free surface, boat space: y = uSurf.x + uSurf.y * x + uSurf.z * z
out vec3 vWorld;
out vec3 vLocal;
out float vDepth;
out float vDeck;
void main() {
  vec3 p = position;
  float depth = uSurf.x + uSurf.y * p.x + uSurf.z * p.z - aDeck;
  vDepth = depth;
  vDeck = aDeck;
  p.y = aDeck + max(depth, 0.0) + 0.006;
  vLocal = p;
  vec4 w = modelMatrix * vec4(p, 1.0);
  vWorld = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}`;

const FRAG = /* glsl */ `
${LIGHTING_GLSL}
uniform vec4 uSurf;
uniform vec2 uOff;       // ripple advection offset (m): the slosh velocity integrated over time
uniform float uTimeW;
uniform float uAgit;     // 0..1: how hard the water is moving (slosh speed, fresh green water)
uniform float uHalfW;    // typical half-width of the deck (m), for the bulwark foam band
uniform vec2 uPortZ;     // z range of the freeing ports
uniform mat3 uNormalM;   // boat-local -> world rotation
in vec3 vWorld;
in vec3 vLocal;
in float vDepth;
in float vDeck;
layout(location = 0) out vec4 outColor;

float h21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float vn(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1.0, 0.0)), u.x), mix(h21(i + vec2(0.0, 1.0)), h21(i + vec2(1.0, 1.0)), u.x), u.y);
}
// Ripple height (m): two layers advected by the slosh, plus rain rings (small, everywhere).
float ripple(vec2 q) {
  vec2 a = (q - uOff) * 2.2;
  vec2 b = (q - uOff * 1.6) * 5.5 + vec2(uTimeW * 0.7, -uTimeW * 0.4);
  float h = (vn(a) - 0.5) * 0.010 + (vn(b) - 0.5) * 0.004 * (0.5 + uAgit);
  // Rain hits: sparse expanding rings.
  vec2 c = q * 9.0;
  vec2 ci = floor(c);
  float ph = fract(uTimeW * 1.7 + h21(ci) * 7.0);
  float rr = length(fract(c) - 0.5 - (vec2(h21(ci + 3.1), h21(ci + 7.7)) - 0.5) * 0.4);
  h += 0.0015 * sin((rr - ph * 0.5) * 60.0) * exp(-rr * 9.0) * (1.0 - ph);
  return h;
}

void main() {
  if (vDepth < 0.002) discard;
  float wet = smoothstep(0.002, 0.02, vDepth);
  // Ripple normal (boat space), then to world.
  vec2 q = vLocal.xz;
  float e = 0.02;
  float h0 = ripple(q);
  float hx = ripple(q + vec2(e, 0.0));
  float hz = ripple(q + vec2(0.0, e));
  float amp = 1.0 + 2.5 * uAgit;
  vec3 nL = normalize(vec3(-(hx - h0) / e * amp, 1.0, -(hz - h0) / e * amp));
  vec3 N = normalize(uNormalM * nL);
  vec3 V = normalize(cameraPosition - vWorld);
  if (dot(N, V) < 0.02) N = normalize(N + V * (0.02 - dot(N, V)));
  float NdV = clamp(dot(N, V), 1e-3, 1.0);
  float F = 0.02 + 0.98 * pow(1.0 - NdV, 5.0);

  // Reflections: dim storm sky (and the cloud glow of a flash).
  vec3 R = reflect(-V, N);
  vec3 refl = ambientSky(R) * F * 1.4;
  // Lamp glints: sharp, broken by the ripples.
  vec3 Ll; vec3 radL = lanternLight(vWorld, Ll);
  vec3 Ls; vec3 radS = spotLight(vWorld, Ls);
  vec3 Lf; vec3 radF = floodLight(vWorld, Lf);
  float rough = 0.07;
  vec3 spec = ggxSpec(N, V, Ll, rough, radL, 0.02) + ggxSpec(N, V, Ls, rough, radS, 0.02) + ggxSpec(N, V, Lf, rough, radF, 0.02)
            + ggxSpec(N, V, flashDir, 0.22, flashColor, 0.02);

  // Foam: fresh white water where the flood runs fast, piles against the bulwarks and churns
  // round the ports; it breaks up into streaks that move with the flow.
  float edge = smoothstep(uHalfW - 0.55, uHalfW - 0.05, abs(vLocal.x));
  float port = edge * step(uPortZ.x - 0.4, vLocal.z) * step(vLocal.z, uPortZ.y + 0.4);
  vec2 fq = (q - uOff * 1.2) * vec2(3.0, 1.2);
  float streaks = vn(fq) * 0.65 + vn(fq * 2.7 + 5.0) * 0.35;
  float deep = smoothstep(0.02, 0.15, vDepth);
  float foamAmt = clamp(uAgit * (0.35 + 0.65 * edge + 0.5 * port) * deep, 0.0, 1.0);
  float foam = smoothstep(1.0 - foamAmt, 1.0 - foamAmt * 0.4, streaks) * 0.85;
  vec3 Nf = uNormalM * vec3(0.0, 1.0, 0.0);
  vec3 Ef = radL * (0.15 + 0.85 * saturate1(dot(Nf, Ll))) + radS * saturate1(dot(Nf, Ls)) + radF * saturate1(dot(Nf, Lf))
          + flashColor * saturate1(dot(Nf, flashDir)) + ambientSky(Nf) * PI;
  vec3 foamCol = vec3(0.62, 0.66, 0.66) * Ef / PI;

  // Body: sea water over a dark deck absorbs; little light comes back out of it.
  float absorb = (1.0 - exp(-vDepth * 6.0)) * 0.55;
  vec3 body = vec3(0.012, 0.03, 0.026) * (ambientSky(Nf) + (radL * saturate1(dot(Nf, Ll)) + radF * saturate1(dot(Nf, Lf))) / PI) * absorb;

  vec3 col = (refl + spec) * (1.0 - foam) + body * (1.0 - foam) + foamCol * foam;
  float a = clamp(absorb * (1.0 - foam) + foam + F * 0.5, 0.0, 1.0) * wet;
  col *= wet;
  // Fog between the camera and the deck (same law as applyFog), applied to what this layer adds.
  float dist = length(vWorld - cameraPosition);
  float hAvg = max(0.5 * (vWorld.y + cameraPosition.y), 0.0);
  float fT = exp(-dist * fogDensity * (1.0 + 2.5 * exp(-hAvg / 6.0)));
  outColor = vec4(col * fT, a * fT);
}`;

/**
 * Water on the work deck: a free-surface sheet that sloshes inside the bulwarks.
 * The surface is a plane in the boat frame, perpendicular to the effective gravity (gravity minus
 * the hull's acceleration), followed by an underdamped spring so the flood overshoots and runs
 * back and forth across the deck as the boat rolls and pitches. Its level is solved each frame for
 * the volume of water aboard (from HullSpray.deckWater), so a heeled deck is dry on the high side
 * and deep against the low bulwark. Rendered as a thin blended layer: rippled reflections of the
 * lamps and sky, absorption, and foam where it runs fast.
 *
 * update(dt, deckWater) every frame after the physics step and boat matrix update.
 */
export class DeckWater {
  readonly mesh: THREE.Mesh;
  /** Mean depth (m) of the film left by rain/spray with no water aboard; added to deckWater. */
  film = 0.012;
  /** Mean depth (m) per unit of HullSpray.deckWater. */
  depthPerUnit = 0.1;
  /** Natural period (s) and damping ratio of the slosh. */
  period = 1.2;
  damping = 0.3;

  private readonly mat: THREE.ShaderMaterial;
  private readonly gx: Float32Array; // CPU grid x
  private readonly gz: Float32Array; // CPU grid z
  private readonly gd: Float32Array; // deck height at grid points
  private readonly area: number;
  private readonly cellA: number;
  private readonly zMid: number;
  private sx = 0;
  private sz = 0;
  private vx = 0;
  private vz = 0;
  private level = 0;
  private agit = 0;
  private lastDW = 0;
  private time = 0;
  private offX = 0;
  private offZ = 0;
  private hasVel = false;
  private readonly lastVel = new THREE.Vector3();
  private readonly acc = new THREE.Vector3();
  private readonly g = new THREE.Vector3();
  private readonly q = new THREE.Quaternion();

  constructor(
    private readonly boat: DeckWaterBoat,
    private readonly body: DeckWaterBody,
  ) {
    const wd = boat.workDeck;
    const pos = new Float32Array((NX + 1) * (NZ + 1) * 3);
    const deck = new Float32Array((NX + 1) * (NZ + 1));
    const idx: number[] = [];
    let maxHW = 0;
    for (let j = 0; j <= NZ; j++) {
      const z = wd.z0 + ((wd.z1 - wd.z0) * j) / NZ;
      const hw = Math.max(wd.halfWidth(z) - 0.01, 0.05);
      maxHW = Math.max(maxHW, hw);
      for (let i = 0; i <= NX; i++) {
        const u = (i / NX) * 2 - 1;
        const k = j * (NX + 1) + i;
        pos[k * 3] = u * hw;
        pos[k * 3 + 1] = wd.y;
        pos[k * 3 + 2] = z;
        deck[k] = wd.y + wd.camber * (1 - u * u);
      }
    }
    for (let j = 0; j < NZ; j++) {
      for (let i = 0; i < NX; i++) {
        const a = j * (NX + 1) + i;
        const b = a + NX + 1;
        idx.push(a, b, a + 1, a + 1, b, b + 1);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aDeck', new THREE.BufferAttribute(deck, 1));
    geo.setIndex(idx);
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, wd.y, (wd.z0 + wd.z1) / 2), 6);

    // CPU grid for the volume solve (cell centres).
    this.gx = new Float32Array(GX * GZ);
    this.gz = new Float32Array(GX * GZ);
    this.gd = new Float32Array(GX * GZ);
    let area = 0;
    const dz = (wd.z1 - wd.z0) / GZ;
    for (let j = 0; j < GZ; j++) {
      const z = wd.z0 + (j + 0.5) * dz;
      const hw = wd.halfWidth(z);
      area += 2 * hw * dz;
      for (let i = 0; i < GX; i++) {
        const u = ((i + 0.5) / GX) * 2 - 1;
        const k = j * GX + i;
        this.gx[k] = u * hw;
        this.gz[k] = z;
        this.gd[k] = wd.y + wd.camber * (1 - u * u);
      }
    }
    this.area = area;
    this.cellA = area / (GX * GZ);
    this.zMid = (wd.z0 + wd.z1) / 2;
    this.level = wd.y + wd.camber;

    this.mat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: {
        ...(lighting as unknown as Record<string, THREE.IUniform>),
        uSurf: { value: new THREE.Vector4(this.level, 0, 0, 0) },
        uOff: { value: new THREE.Vector2() },
        uTimeW: { value: 0 },
        uAgit: { value: 0 },
        uHalfW: { value: maxHW },
        uPortZ: { value: new THREE.Vector2(-6.3, -1.9) },
        uNormalM: { value: new THREE.Matrix3() },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      premultipliedAlpha: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    this.mesh = new THREE.Mesh(geo, this.mat);
    this.mesh.name = 'DeckWater';
    this.mesh.renderOrder = 35;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.frustumCulled = true;
    boat.group.add(this.mesh);
  }

  /** Water volume aboard (m^3) for the given surface; plane y = L + sx x + sz z. */
  private volume(L: number): number {
    let v = 0;
    for (let k = 0; k < this.gd.length; k++) {
      const d = L + this.sx * this.gx[k] + this.sz * (this.gz[k] - this.zMid) - this.gd[k];
      if (d > 0) v += d;
    }
    return v * this.cellA;
  }

  update(dt: number, deckWater: number): void {
    if (!(dt > 0)) return;
    this.time += dt;
    const M = this.boat.group.matrixWorld;
    // Effective gravity in the boat frame: g - a (a: the hull's linear acceleration, smoothed).
    const v = this.body.velocity;
    if (this.hasVel) {
      const k = 1 - Math.exp(-dt / 0.15);
      this.acc.lerp(this.g.subVectors(v, this.lastVel).divideScalar(dt), k);
    }
    this.lastVel.copy(v);
    this.hasVel = true;
    this.acc.clampLength(0, 6);
    this.g.set(-this.acc.x, -9.81 - this.acc.y, -this.acc.z);
    this.q.setFromRotationMatrix(M).invert();
    this.g.applyQuaternion(this.q);
    const gy = Math.min(this.g.y, -2);
    // Water surface perpendicular to g (boat frame): y = L + tx x + tz z with t = g_xz / -g_y.
    const tx = THREE.MathUtils.clamp(this.g.x / -gy, -0.8, 0.8);
    const tz = THREE.MathUtils.clamp(this.g.z / -gy, -0.5, 0.5);
    // Underdamped slosh toward it (substepped for stability at low frame rates).
    const w = (2 * Math.PI) / this.period;
    const n = Math.max(1, Math.ceil(dt / (1 / 120)));
    const h = dt / n;
    for (let s = 0; s < n; s++) {
      this.vx += (w * w * (tx - this.sx) - 2 * this.damping * w * this.vx) * h;
      this.vz += (w * w * (tz - this.sz) - 2 * this.damping * w * this.vz) * h;
      this.sx += this.vx * h;
      this.sz += this.vz * h;
    }
    // Level for the volume aboard (bisection; volume is monotone in L).
    const V = this.area * (this.film + this.depthPerUnit * Math.max(deckWater, 0));
    let lo = this.boat.workDeck.y - 3;
    let hi = this.boat.workDeck.y + 3;
    for (let it = 0; it < 22; it++) {
      const mid = 0.5 * (lo + hi);
      if (this.volume(mid) < V) lo = mid;
      else hi = mid;
    }
    this.level = 0.5 * (lo + hi);

    // Agitation: fast slosh and water just shipped (deckWater rising).
    const fresh = Math.max(0, deckWater - this.lastDW) / dt;
    this.lastDW = deckWater;
    const slosh = Math.hypot(this.vx, this.vz) * 2.5;
    const target = Math.min(1, slosh * 0.8 + fresh * 0.6 + 0.15 * Math.min(deckWater, 1));
    this.agit += (target - this.agit) * (1 - Math.exp(-dt / (target > this.agit ? 0.1 : 1.2)));

    const u = this.mat.uniforms;
    // Slopes about the deck's middle: shift the level so the shader can use plain z.
    (u.uSurf.value as THREE.Vector4).set(this.level - this.sz * this.zMid, this.sx, this.sz, 0);
    // Surface velocity across the deck: the water runs downhill as the slope changes. The ripple
    // and foam patterns are carried by it (offset integrated here, wrapped to keep precision).
    this.offX += -this.vx * 3.0 * dt + 0.05 * dt;
    this.offZ += -this.vz * 6.0 * dt - 0.12 * dt; // a slow drain aft toward the ports and transom
    if (Math.abs(this.offX) > 500) this.offX = 0;
    if (Math.abs(this.offZ) > 500) this.offZ = 0;
    (u.uOff.value as THREE.Vector2).set(this.offX, this.offZ);
    u.uTimeW.value = this.time;
    u.uAgit.value = this.agit;
    (u.uNormalM.value as THREE.Matrix3).setFromMatrix4(M);
  }
}
