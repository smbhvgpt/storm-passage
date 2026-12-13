import * as THREE from 'three';
import { lighting } from '../render/lighting';
import { SEED, WIND_ANGLE } from '../config';
import { flashState } from '../fx/flashState';

/**
 * Lightning: storm-cell scheduler, physically shaped flash envelopes, the shared lighting
 * uniforms (flashDir / flashColor / flashPos / flashSky), a DirectionalLight for standard
 * materials, and procedurally generated branching bolts for cloud-to-ground flashes.
 *
 * Units: metres, seconds. Bearings are world angles in the XZ plane measured from +X toward +Z
 * (the same convention as WIND_ANGLE), so a bearing b points along (cos b, 0, sin b).
 */

export interface StrikeEvent {
  /** Horizontal distance from the camera at the time of the strike (m). */
  distance: number;
  /** Source strength of the discharge, 0..1 (not distance-attenuated). */
  intensity: number;
  /** World bearing from the camera toward the strike (radians, from +X toward +Z). */
  bearing: number;
  cloudToGround: boolean;
}

const CLOUD_BASE = 900;
const MAX_FLASHES = 4;
const MAX_STROKES = 10;
const BOLT_SLOTS = 3;
const MAX_PTS = 6000;
const MAX_POLYS = 200;
const MD_MAX_LEVELS = 10;
const MAX_WALK = 512;
const TAU = Math.PI * 2;

/** Bolt channel colour (linear): blue-violet white. */
const CORE_COLOR = new THREE.Color(0.86, 0.89, 1.0);
const GLOW_COLOR = new THREE.Color(0.6, 0.64, 1.0);

class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0;
  }
  next(): number {
    let t = (this.s = (this.s + 0x6d2b79f5) | 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  range(a: number, b: number): number {
    return a + (b - a) * this.next();
  }
  gauss(): number {
    const u = Math.max(this.next(), 1e-9);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(TAU * this.next());
  }
}

/** Mean over [a, b] of H(x)·exp(-x/tau) — exact shutter integration of a decaying stroke. */
function expAvg(a: number, b: number, tau: number): number {
  if (b <= 0) return 0;
  const w = b - a;
  if (w < 1e-5) return Math.exp(-b / tau);
  const a0 = Math.max(a, 0);
  return (tau * (Math.exp(-a0 / tau) - Math.exp(-b / tau))) / w;
}

/** Linear radiance of the stepped-leader channel core (a dim thread at the night exposure). */
const LEADER_RADIANCE = 0.6;

function hash1(n: number): number {
  const s = Math.sin(n * 12.9898 + 4.1414) * 43758.5453;
  return s - Math.floor(s);
}

// ---------------------------------------------------------------------------------------------
// Bolt geometry: camera-facing ribbons (core + glow) built from polylines.
// ---------------------------------------------------------------------------------------------

const BOLT_VERT = /* glsl */ `
in vec3 aTan;
in vec4 aPar; // x: side (-1/+1), y: half width (m), z: brightness, w: 0 main channel / 1 branch
uniform float uMain;
uniform float uBranch;
uniform float uLeader;   // stepped-leader channel level (faint), lit above uLeaderY
uniform float uLeaderY;  // current height of the descending leader tip (m)
uniform float uPeak;
uniform float uGlow;
uniform float uGlowGain;
uniform float uMinPx;
uniform vec2 uVp;
uniform float fogDensity;
out float vSide;
out float vRad;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vec3 vp = (viewMatrix * wp).xyz;
  vec3 vt = mat3(viewMatrix) * mat3(modelMatrix) * aTan;
  vec3 nrm = cross(vt, vp);
  float nl = length(nrm);
  nrm = nl > 1e-6 ? nrm / nl : vec3(1.0, 0.0, 0.0);
  float depth = max(-vp.z, 0.1);
  float pxWorld = depth * 2.0 / (projectionMatrix[1][1] * uVp.y);
  float dist = length(wp.xyz - cameraPosition);
  // Extinction by rain and spume along the line of sight. The channel is bright enough to punch
  // through more murk than reflected light does, but the low part of the path runs through the
  // dense spume/rain layer near the sea (scale height ~350 m), so the foot of a distant bolt
  // drowns in its own glow while the top stays visible.
  float T = exp(-dist * fogDensity * (0.5 + 0.6 * exp(-max(wp.y, 0.0) / 350.0)));
  float level = mix(uMain, uBranch, aPar.w) * aPar.z;
  // The stepped leader: a faint, flickering channel (side branches included) creeping down from
  // the cloud ahead of the first return stroke.
  level = max(level, uLeader * step(uLeaderY, wp.y) * aPar.z * mix(1.0, 0.7, aPar.w));
  float hw = aPar.y;
  float rad;
  if (uGlow > 0.5) {
    // Sheath: hot-air glow plus the narrow forward peak of light the rain scatters out of the direct
    // beam: only a few pixels wide (the lens bloom and the fog in-scatter make the broad halo; a
    // wide drawn sheath reads as a neon tube).
    float gw = aPar.y * 2.0 + pxWorld * 2.0;
    float frac = 0.1 + 0.9 * (1.0 - T);
    rad = uPeak * level * frac * (hw / gw) * exp(-dist * fogDensity * 0.12) * uGlowGain;
    hw = gw;
  } else {
    // The channel itself: what reaches the lens unscattered plus the narrow diffraction peak of the
    // rain drops (scattered by less than a pixel, so it still reads as the core): about half the
    // optical depth of diffuse light. A strike a few km off clips to a white core with a halo.
    float Tc = exp(-0.5 * dist * fogDensity * (0.5 + 0.6 * exp(-max(wp.y, 0.0) / 350.0)));
    rad = uPeak * level * Tc;
  }
  // Sub-pixel lines: draw at least uMinPx wide and conserve energy.
  float hwd = max(hw, 0.5 * uMinPx * pxWorld);
  rad *= hw / hwd;
  vp += nrm * aPar.x * hwd;
  gl_Position = projectionMatrix * vec4(vp, 1.0);
  vSide = aPar.x;
  vRad = rad;
}`;

const BOLT_FRAG = /* glsl */ `
uniform vec3 uColor;
uniform float uGlow;
in float vSide;
in float vRad;
layout(location = 0) out vec4 outColor;
void main() {
  float s = abs(vSide);
  // Glow: a scattering point-spread (peaked, long-tailed) rather than a gaussian tube.
  float prof = uGlow > 0.5 ? 2.2 / (1.0 + 30.0 * s * s) * (1.0 - s * s) : 1.5 * (1.0 - s * s);
  // Keep core + sheath (additive, possibly overlapping) under the HalfFloat ceiling (65504).
  outColor = vec4(min(uColor * vRad * prof, vec3(uGlow > 0.5 ? 12000.0 : 24000.0)), 1.0);
}`;

/** Camera-facing ribbon buffers (2 vertices per polyline point). */
class Ribbon {
  readonly geo = new THREE.BufferGeometry();
  readonly vPos: Float32Array;
  readonly vTan: Float32Array;
  readonly vPar: Float32Array;
  readonly idx: Uint16Array;
  private readonly attrs: THREE.BufferAttribute[];
  private readonly aIdx: THREE.BufferAttribute;
  constructor(maxPts: number) {
    this.vPos = new Float32Array(maxPts * 2 * 3);
    this.vTan = new Float32Array(maxPts * 2 * 3);
    this.vPar = new Float32Array(maxPts * 2 * 4);
    this.idx = new Uint16Array(maxPts * 6);
    const aPos = new THREE.BufferAttribute(this.vPos, 3).setUsage(THREE.DynamicDrawUsage);
    const aTan = new THREE.BufferAttribute(this.vTan, 3).setUsage(THREE.DynamicDrawUsage);
    const aPar = new THREE.BufferAttribute(this.vPar, 4).setUsage(THREE.DynamicDrawUsage);
    this.aIdx = new THREE.BufferAttribute(this.idx, 1).setUsage(THREE.DynamicDrawUsage);
    this.attrs = [aPos, aTan, aPar];
    this.geo.setAttribute('position', aPos);
    this.geo.setAttribute('aTan', aTan);
    this.geo.setAttribute('aPar', aPar);
    this.geo.setIndex(this.aIdx);
    this.geo.setDrawRange(0, 0);
    this.geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e5);
  }
  commit(nVerts: number, nIdx: number): void {
    for (const a of this.attrs) {
      a.clearUpdateRanges();
      a.addUpdateRange(0, nVerts * a.itemSize);
      a.needsUpdate = true;
    }
    this.aIdx.clearUpdateRanges();
    this.aIdx.addUpdateRange(0, nIdx);
    this.aIdx.needsUpdate = true;
    this.geo.setDrawRange(0, nIdx);
  }
}

class Bolt {
  /** Full-resolution channel (core) and a smoothed, decimated copy for the wide glow sheath. */
  private readonly coreR = new Ribbon(MAX_PTS);
  private readonly glowR = new Ribbon(MAX_PTS);
  readonly core: THREE.Mesh;
  readonly glow: THREE.Mesh;
  readonly coreMat: THREE.ShaderMaterial;
  readonly glowMat: THREE.ShaderMaterial;
  owner: Flash | null = null;
  age = 0;

  // Point store.
  private readonly px = new Float32Array(MAX_PTS * 3);
  private readonly pb = new Float32Array(MAX_PTS); // brightness
  private readonly pw = new Float32Array(MAX_PTS); // half width
  private readonly pf = new Float32Array(MAX_PTS); // branch flag
  private nPts = 0;
  private readonly polyStart = new Int32Array(MAX_POLYS);
  private readonly polyLen = new Int32Array(MAX_POLYS);
  private nPolys = 0;
  // Midpoint displacement scratch.
  private readonly md = new Float32Array(((1 << MD_MAX_LEVELS) + 1) * 3);
  // Random-walk scratch: macro vertices, their arc length, and the fine lateral offsets.
  private readonly wv = new Float32Array(MAX_WALK * 3);
  private readonly ws = new Float32Array(MAX_WALK);
  private readonly wo = new Float32Array(((1 << MD_MAX_LEVELS) + 1) * 2);
  private cloudBase = CLOUD_BASE;

  constructor(scene: THREE.Scene) {
    const mk = (glow: boolean): THREE.ShaderMaterial =>
      new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        uniforms: {
          uMain: { value: 0 },
          uBranch: { value: 0 },
          uLeader: { value: 0 },
          uLeaderY: { value: 1e5 },
          uPeak: { value: 120 },
          uGlow: { value: glow ? 1 : 0 },
          uGlowGain: { value: 0.12 }, // corePeak rose 450 -> 4000; keep the sheath near its old level so the core clips without a blob
          uMinPx: { value: 2.0 },
          uVp: { value: new THREE.Vector2(1920, 1080) },
          uColor: { value: glow ? GLOW_COLOR : CORE_COLOR },
          fogDensity: lighting.fogDensity,
        },
        vertexShader: BOLT_VERT,
        fragmentShader: BOLT_FRAG,
        // Max blending: where the jagged ribbon folds over itself at a kink (or many sub-pixel
        // segments share one pixel) additive blending stacks the quads into bright beads along the
        // channel. The bolt is far brighter than the cloud behind it, so max ~ add where it matters.
        blending: THREE.CustomBlending,
        blendEquation: THREE.MaxEquation,
        blendSrc: THREE.OneFactor,
        blendDst: THREE.OneFactor,
        transparent: true,
        depthWrite: false,
        depthTest: true,
        side: THREE.DoubleSide,
        forceSinglePass: true,
      });
    this.coreMat = mk(false);
    this.glowMat = mk(true);
    this.core = new THREE.Mesh(this.coreR.geo, this.coreMat);
    this.glow = new THREE.Mesh(this.glowR.geo, this.glowMat);
    for (const m of [this.glow, this.core]) {
      m.frustumCulled = false;
      m.renderOrder = 30;
      m.visible = false;
      m.matrixAutoUpdate = false;
      scene.add(m);
    }
    const vpTmp = new THREE.Vector4();
    const setVp = (renderer: THREE.WebGLRenderer): void => {
      renderer.getCurrentViewport(vpTmp);
      this.coreMat.uniforms.uVp.value.set(vpTmp.z, vpTmp.w);
      this.glowMat.uniforms.uVp.value.set(vpTmp.z, vpTmp.w);
    };
    this.glow.onBeforeRender = setVp;
    this.core.onBeforeRender = setVp;
  }

  setLevels(main: number, branch: number, peak: number): void {
    this.coreMat.uniforms.uMain.value = main;
    this.coreMat.uniforms.uBranch.value = branch;
    this.coreMat.uniforms.uPeak.value = peak;
    this.glowMat.uniforms.uMain.value = main;
    this.glowMat.uniforms.uBranch.value = branch;
    this.glowMat.uniforms.uPeak.value = peak;
    const vis = main > 1e-4 || branch > 1e-4 || this.coreMat.uniforms.uLeader.value > 1e-4;
    this.core.visible = vis;
    this.glow.visible = vis;
  }

  /** Stepped-leader channel: level (relative to the stroke peak) and tip height (m). */
  setLeader(level: number, tipY: number): void {
    this.coreMat.uniforms.uLeader.value = level;
    this.coreMat.uniforms.uLeaderY.value = tipY;
    this.glowMat.uniforms.uLeader.value = level;
    this.glowMat.uniforms.uLeaderY.value = tipY;
  }

  release(): void {
    this.owner = null;
    this.setLeader(0, 1e5);
    this.setLevels(0, 0, 0);
  }

  /** Midpoint displacement from A to B into md[0..2^levels]. Rough = displacement / segment length. */
  private displace(rng: Rng, ax: number, ay: number, az: number, bx: number, by: number, bz: number, levels: number, rough: number): number {
    const md = this.md;
    const n = 1 << levels;
    md[0] = ax; md[1] = ay; md[2] = az;
    md[n * 3] = bx; md[n * 3 + 1] = by; md[n * 3 + 2] = bz;
    let lvl = 0;
    for (let step = n >> 1; step >= 1; step >>= 1, lvl++) {
      // Coarse scales get bigger kinks (macro tortuosity), fine scales stay jagged.
      // Photographed channels are nearly straight overall but jagged at the 10-100 m scale:
      // modest macro tortuosity, strong mid-scale kinks, finer scales still rough.
      const r = rough * (lvl < 2 ? 0.75 : lvl < 7 ? 1.55 : 1.0);
      for (let i = step; i < n; i += 2 * step) {
        const i0 = (i - step) * 3;
        const i1 = (i + step) * 3;
        const dx = md[i1] - md[i0];
        const dy = md[i1 + 1] - md[i0 + 1];
        const dz = md[i1 + 2] - md[i0 + 2];
        const len = Math.sqrt(dx * dx + dy * dy + dz * dz) + 1e-6;
        const ux = dx / len, uy = dy / len, uz = dz / len;
        let qx = rng.gauss(), qy = rng.gauss(), qz = rng.gauss();
        const d = qx * ux + qy * uy + qz * uz;
        qx -= d * ux; qy -= d * uy; qz -= d * uz;
        const ql = Math.sqrt(qx * qx + qy * qy + qz * qz) + 1e-6;
        // Occasional sharp kink, as in photographed channels, but only at fine scales (short segments:
        // jaggedness), never as a macro hook.
        const kink = lvl >= 6 && rng.next() < 0.14 ? 2.4 : 1.0;
        let amp = len * r * kink * (0.35 + 0.65 * Math.abs(rng.gauss())) / ql;
        if (lvl < 7) amp = Math.min(amp, (0.45 * len) / ql);
        md[i * 3] = 0.5 * (md[i0] + md[i1]) + qx * amp;
        md[i * 3 + 1] = 0.5 * (md[i0 + 1] + md[i1 + 1]) + qy * amp;
        md[i * 3 + 2] = 0.5 * (md[i0 + 2] + md[i1 + 2]) + qz * amp;
        if (Math.abs(uy) > 0.5) {
          // Mostly vertical: the midpoint stays between its endpoints' heights (no loop-backs).
          const y0 = md[i0 + 1], y1 = md[i1 + 1];
          const dyy = Math.abs(y0 - y1);
          const lo = Math.min(y0, y1) + 0.15 * dyy, hi = Math.max(y0, y1) - 0.15 * dyy;
          md[i * 3 + 1] = Math.min(hi, Math.max(lo, md[i * 3 + 1]));
        }
      }
    }
    return n + 1;
  }

  /**
   * Main channel as a downward-biased tortuous random walk from A (cloud) to B (ground) into
   * md[0..2^levels]: straight 4-90 m leader steps whose direction jumps by ~15-45 deg at each step
   * (photographed channels are piecewise straight with abrupt kinks), every step descending, so the
   * channel can never curl back into a hook or loop. Fine (1-10 m) jaggedness is added sideways only.
   */
  private walk(rng: Rng, ax: number, ay: number, az: number, bx: number, by: number, bz: number, levels: number): number {
    const md = this.md, wv = this.wv, ws = this.ws, wo = this.wo;
    const n = 1 << levels;
    const H = Math.max(ay - by, 1);
    const sx = (bx - ax) / H, sz = (bz - az) / H;
    let lx = 0, lz = 0;
    let x = ax, y = ay, z = az;
    wv[0] = x; wv[1] = y; wv[2] = z;
    let m = 1;
    while (y > by && m < MAX_WALK) {
      // Step length: lognormal around ~18 m.
      const L = THREE.MathUtils.clamp(18 * Math.exp(0.6 * rng.gauss()), 4, 90);
      // Lateral slope (per unit descent), partly correlated with the previous step so the channel
      // zig-zags about its mean line instead of drifting; |lateral| <= 2 (<= ~63 deg off vertical).
      lx = 0.35 * lx + 0.94 * 0.55 * rng.gauss();
      lz = 0.35 * lz + 0.94 * 0.55 * rng.gauss();
      const ll = Math.hypot(lx, lz);
      if (ll > 2) { lx *= 2 / ll; lz *= 2 / ll; }
      const dx = lx + sx, dz = lz + sz;
      const k = L / Math.sqrt(dx * dx + 1 + dz * dz);
      x += dx * k; y -= k; z += dz * k;
      wv[m * 3] = x; wv[m * 3 + 1] = y; wv[m * 3 + 2] = z;
      m++;
    }
    // Land exactly on B: rescale the descent (keeps it monotonic) and shear the drift away in
    // proportion to the height fallen.
    const yEnd = wv[(m - 1) * 3 + 1];
    const ys = H / Math.max(ay - yEnd, 1e-3);
    for (let i = 0; i < m; i++) wv[i * 3 + 1] = ay - (ay - wv[i * 3 + 1]) * ys;
    const ex = bx - wv[(m - 1) * 3], ez = bz - wv[(m - 1) * 3 + 2];
    ws[0] = 0;
    for (let i = 0; i < m; i++) {
      const f = (ay - wv[i * 3 + 1]) / H;
      wv[i * 3] += ex * f;
      wv[i * 3 + 2] += ez * f;
      if (i > 0) {
        const ddx = wv[i * 3] - wv[i * 3 - 3], ddy = wv[i * 3 + 1] - wv[i * 3 - 2], ddz = wv[i * 3 + 2] - wv[i * 3 - 1];
        ws[i] = ws[i - 1] + Math.sqrt(ddx * ddx + ddy * ddy + ddz * ddz);
      }
    }
    // Resample uniformly in arc length.
    const total = ws[m - 1];
    let seg = 0;
    for (let i = 0; i <= n; i++) {
      const sA = (i / n) * total;
      while (seg < m - 2 && ws[seg + 1] < sA) seg++;
      const l = Math.max(ws[seg + 1] - ws[seg], 1e-6);
      const t = THREE.MathUtils.clamp((sA - ws[seg]) / l, 0, 1);
      for (let c = 0; c < 3; c++) md[i * 3 + c] = wv[seg * 3 + c] + (wv[seg * 3 + 3 + c] - wv[seg * 3 + c]) * t;
    }
    // Fine jaggedness: horizontal midpoint displacement of an offset field (ends pinned), strongest
    // at the 2-10 m scale; horizontal only, so heights stay monotonic.
    const ds = total / n;
    wo[0] = wo[1] = wo[n * 2] = wo[n * 2 + 1] = 0;
    for (let step = n >> 1; step >= 1; step >>= 1) {
      const span = 2 * step * ds;
      const r = span > 40 ? 0.015 : span > 12 ? 0.05 : 0.09;
      for (let i = step; i < n; i += 2 * step) {
        wo[i * 2] = 0.5 * (wo[(i - step) * 2] + wo[(i + step) * 2]) + rng.gauss() * r * span;
        wo[i * 2 + 1] = 0.5 * (wo[(i - step) * 2 + 1] + wo[(i + step) * 2 + 1]) + rng.gauss() * r * span;
      }
    }
    for (let i = 0; i <= n; i++) {
      md[i * 3] += wo[i * 2];
      md[i * 3 + 2] += wo[i * 2 + 1];
    }
    return n + 1;
  }

  private topFade(y: number): number {
    const t = THREE.MathUtils.clamp((y - (this.cloudBase - 50)) / 140, 0, 1);
    return 1 - t * t * (3 - 2 * t);
  }

  /**
   * Adds a channel polyline. If rootPt >= 0 the channel starts at that existing point.
   * Brightness and width taper from b0/hw0 at the root to b0*bTip / hw0*wTip at the tip.
   * Returns the index of the first point of the new polyline (or -1 if out of budget).
   */
  private addChannel(
    rng: Rng, ax: number, ay: number, az: number, bx: number, by: number, bz: number,
    levels: number, rough: number, b0: number, bTip: number, hw0: number, wTip: number, flag: number, walk = false,
  ): number {
    const n = (1 << levels) + 1;
    if (this.nPts + n > MAX_PTS || this.nPolys >= MAX_POLYS) return -1;
    if (walk) this.walk(rng, ax, ay, az, bx, by, bz, levels);
    else this.displace(rng, ax, ay, az, bx, by, bz, levels, rough);
    const start = this.nPts;
    const md = this.md;
    for (let i = 0; i < n; i++) {
      const u = i / (n - 1);
      const k = start + i;
      this.px[k * 3] = md[i * 3];
      this.px[k * 3 + 1] = md[i * 3 + 1];
      this.px[k * 3 + 2] = md[i * 3 + 2];
      const taper = Math.pow(1 - u, 0.8);
      const b = b0 * (bTip + (1 - bTip) * taper) * this.topFade(md[i * 3 + 1]);
      this.pb[k] = b * (0.94 + 0.12 * hash1(k * 0.37 + start));
      this.pw[k] = hw0 * (wTip + (1 - wTip) * taper);
      this.pf[k] = flag;
    }
    this.polyStart[this.nPolys] = start;
    this.polyLen[this.nPolys] = n;
    this.nPolys++;
    this.nPts += n;
    return start;
  }

  /** Recursively adds a branch rooted at point `root` (index into the point store). */
  private addBranch(rng: Rng, root: number, dx: number, dy: number, dz: number, len: number, b0: number, hw0: number, depth: number): void {
    const ax = this.px[root * 3], ay = this.px[root * 3 + 1], az = this.px[root * 3 + 2];
    let ex = ax + dx * len, ey = ay + dy * len, ez = az + dz * len;
    if (ey < 1) {
      // Branches that would hit the sea stop just above it (most never reach the ground).
      const s = (ay - 1) / Math.max(ay - ey, 1e-3);
      ex = ax + (ex - ax) * s; ey = 1; ez = az + (ez - az) * s;
      len *= s;
    }
    // Short spurs are invisible through kilometres of rain (and read as a fuzz of twigs if drawn).
    if (len < 25) return;
    const levels = THREE.MathUtils.clamp(Math.round(Math.log2(len / 2.5)), 2, 8);
    const s0 = this.addChannel(rng, ax, ay, az, ex, ey, ez, levels, 0.2, b0, 0.0, hw0, 0.35, 1);
    if (s0 < 0 || depth >= 2) return;
    const n = (1 << levels) + 1;
    const subs = depth === 0 ? 1 + Math.floor(rng.next() * 2.5) : rng.next() < 0.35 ? 1 : 0;
    for (let k = 0; k < subs; k++) {
      const u = rng.range(0.12, 0.7);
      const i = Math.min(n - 2, Math.max(1, Math.floor(u * (n - 1))));
      const p = s0 + i;
      this.branchDir(rng, p - 1, p + 1, 0.45, 1.1);
      this.addBranch(rng, p, this.bx, this.by, this.bz, len * (1 - u) * rng.range(0.35, 0.8), b0 * Math.pow(1 - u, 0.8) * 0.65, hw0 * 0.7, depth + 1);
    }
  }

  private bx = 0;
  private by = 0;
  private bz = 0;
  /** Direction leaving the channel at points i0→i1 at a random angle in [minA, maxA] with a downward bias. */
  private branchDir(rng: Rng, i0: number, i1: number, minA: number, maxA: number): void {
    let tx = this.px[i1 * 3] - this.px[i0 * 3];
    let ty = this.px[i1 * 3 + 1] - this.px[i0 * 3 + 1];
    let tz = this.px[i1 * 3 + 2] - this.px[i0 * 3 + 2];
    let tl = Math.sqrt(tx * tx + ty * ty + tz * tz) + 1e-6;
    tx /= tl; ty /= tl; tz /= tl;
    let qx = rng.gauss(), qy = rng.gauss() * 0.4, qz = rng.gauss();
    const d = qx * tx + qy * ty + qz * tz;
    qx -= d * tx; qy -= d * ty; qz -= d * tz;
    const ql = Math.sqrt(qx * qx + qy * qy + qz * qz) + 1e-6;
    const a = rng.range(minA, maxA);
    const c = Math.cos(a), s = Math.sin(a) / ql;
    tx = tx * c + qx * s;
    ty = ty * c + qy * s - 0.25;
    tz = tz * c + qz * s;
    tl = Math.sqrt(tx * tx + ty * ty + tz * tz) + 1e-6;
    this.bx = tx / tl; this.by = ty / tl; this.bz = tz / tl;
  }

  /** Generates a new cloud-to-ground channel from (tx,ty,tz) in the cloud to (gx,0,gz). */
  build(rng: Rng, tx: number, ty: number, tz: number, gx: number, gz: number, strength: number): void {
    this.nPts = 0;
    this.nPolys = 0;
    this.cloudBase = CLOUD_BASE + rng.range(-40, 40);
    const hwMain = 0.45 + 0.25 * strength;
    // Main channel: 1024 segments of ~1 m.
    const main = this.addChannel(rng, tx, ty, tz, gx, -3, gz, 10, 0.17, 1.0, 1.0, hwMain, 1.0, 0, true);
    const nMain = (1 << 10) + 1;
    // In-cloud / under-cloud horizontal channels spreading from the top.
    const nSpider = Math.floor(rng.range(1, 4));
    for (let k = 0; k < nSpider; k++) {
      const i = main + Math.floor(rng.range(0.06, 0.16) * nMain);
      const ang = rng.next() * TAU;
      const hx = Math.cos(ang), hz = Math.sin(ang);
      const len = rng.range(250, 900);
      const dy = rng.range(-0.22, -0.05);
      this.addBranch(rng, i, hx, dy, hz, len, rng.range(0.15, 0.35), hwMain * 0.6, 1);
    }
    // Branches along the main channel, mostly in its upper part.
    // A few long branches, mostly in the upper part (what survives the rain at a few km).
    const nBr = Math.floor(rng.range(4, 8) * (0.7 + 0.3 * strength));
    for (let k = 0; k < nBr; k++) {
      const u = Math.pow(rng.next(), 1.35) * 0.85 + 0.03;
      const i = main + Math.min(nMain - 2, Math.max(1, Math.floor(u * (nMain - 1))));
      this.branchDir(rng, i - 2, i + 2, 0.35, 1.0);
      const len = rng.range(70, 160) + rng.range(0, 420) * (1 - u);
      this.addBranch(rng, i, this.bx, this.by, this.bz, len, rng.range(0.1, 0.38), hwMain * 0.55, 0);
    }
    // Sometimes a second ground termination (forked stroke).
    if (rng.next() < 0.18) {
      const u = rng.range(0.45, 0.75);
      const i = main + Math.floor(u * (nMain - 1));
      const ang = rng.next() * TAU;
      const r = rng.range(80, 350);
      const ax = this.px[i * 3], ay = this.px[i * 3 + 1], az = this.px[i * 3 + 2];
      const lv = THREE.MathUtils.clamp(Math.round(Math.log2(ay / 1.5)), 4, 9);
      this.addChannel(rng, ax, ay, az, ax + Math.cos(ang) * r, -3, az + Math.sin(ang) * r, lv, 0.18, 0.55, 0.8, hwMain * 0.8, 0.8, 1);
    }
    this.writeBuffers();
    this.age = 0;
  }

  private writeBuffers(): void {
    this.writeRibbon(this.coreR, false);
    // The glow sheath is tens of metres wide: built on the full 1 m jaggedness its additive ribbons
    // fold over each other into a lumpy rope. Follow a smoothed path (a few metres per segment).
    this.writeRibbon(this.glowR, true);
  }

  private writeRibbon(r: Ribbon, smooth: boolean): void {
    const P = this.px, vP = r.vPos, vT = r.vTan, vR = r.vPar, I = r.idx;
    const maxV = (vP.length / 6) | 0;
    let ii = 0;
    let nv = 0;
    for (let p = 0; p < this.nPolys; p++) {
      const s = this.polyStart[p];
      const n = this.polyLen[p];
      // The sheath is only a few px wide now: it must follow the channel closely.
      const S = smooth ? (n >= 257 ? 2 : 1) : 1;
      const m = Math.ceil((n - 1) / S) + 1;
      if (nv + m > maxV) break;
      const v0 = nv;
      for (let q = 0; q < m; q++) {
        const j = Math.min(q * S, n - 1);
        // Box-filtered position (endpoints exact so branches stay attached).
        let x = 0, y = 0, z = 0, b = 0, c = 0;
        const h = q === 0 || q === m - 1 ? 0 : S >> 1;
        for (let o = Math.max(j - h, 0); o <= Math.min(j + h, n - 1); o++) {
          const k = s + o;
          x += P[k * 3]; y += P[k * 3 + 1]; z += P[k * 3 + 2]; b += this.pb[k]; c++;
        }
        x /= c; y /= c; z /= c; b /= c;
        const ja = s + Math.min(Math.max(q - 1, 0) * S, n - 1);
        const jb = s + Math.min((q + 1) * S, n - 1);
        let tx = P[jb * 3] - P[ja * 3], ty = P[jb * 3 + 1] - P[ja * 3 + 1], tz = P[jb * 3 + 2] - P[ja * 3 + 2];
        const tl = Math.sqrt(tx * tx + ty * ty + tz * tz) + 1e-6;
        tx /= tl; ty /= tl; tz /= tl;
        const k = s + j;
        for (let side = 0; side < 2; side++) {
          const v = nv * 2 + side;
          vP[v * 3] = x; vP[v * 3 + 1] = y; vP[v * 3 + 2] = z;
          vT[v * 3] = tx; vT[v * 3 + 1] = ty; vT[v * 3 + 2] = tz;
          vR[v * 4] = side === 0 ? -1 : 1;
          vR[v * 4 + 1] = this.pw[k];
          vR[v * 4 + 2] = b;
          vR[v * 4 + 3] = this.pf[k];
        }
        if (q < m - 1) {
          const a0 = (v0 + q) * 2, a1 = a0 + 1, a2 = a0 + 2, a3 = a0 + 3;
          I[ii++] = a0; I[ii++] = a2; I[ii++] = a1;
          I[ii++] = a1; I[ii++] = a2; I[ii++] = a3;
        }
        nv++;
      }
    }
    r.commit(nv * 2, ii);
  }
}

// ---------------------------------------------------------------------------------------------
// Flash: one lightning discharge and its temporal envelope.
// ---------------------------------------------------------------------------------------------

class Flash {
  live = false;
  t = 0;
  end = 0;
  cg = false;
  distance = 0;
  bearing = 0;
  strength = 1;
  intensity = 0;
  readonly cloud = new THREE.Vector3(); // point on the cloud base above the strike (flashPos)
  readonly src = new THREE.Vector3(); // effective light source position
  readonly color = new THREE.Color();
  peak = 0; // flashColor magnitude at envelope 1
  skyGain = 0; // flashSky at envelope 1
  corePeak = 0; // bolt core radiance at envelope 1
  nStrokes = 0;
  readonly sT = new Float32Array(MAX_STROKES);
  readonly sA = new Float32Array(MAX_STROKES);
  readonly sTau = new Float32Array(MAX_STROKES);
  readonly sRise = new Float32Array(MAX_STROKES);
  leaderDur = 0;
  leaderAmp = 0;
  ccT = 0;
  ccDur = 0;
  ccAmp = 0;
  emitT = 0;
  emitted = false;
  bolt: Bolt | null = null;
  // Per-frame outputs.
  light = 0;
  main = 0;
  branch = 0;
  sky = 0;
  /** Part of `light` from the sub-millisecond return-stroke spikes (freezes falling rain). */
  spike = 0;
  /** Exposure fraction (0..1) at which the strongest spike in this frame fired. */
  spikePhase = 0.5;
  /** Stepped-leader channel level and tip height (m) this frame. */
  leaderLevel = 0;
  leaderTip = 1e5;

  /** Evaluates the shutter-averaged envelope over [t0, t1] (s since flash start). */
  evaluate(t0: number, t1: number): void {
    let main = 0;
    let first = 0;
    let leader = 0;
    let spike = 0;
    let bestSpike = 0;
    if (this.cg) {
      for (let k = 0; k < this.nStrokes; k++) {
        const a = t0 - this.sT[k];
        const b = t1 - this.sT[k];
        if (b <= 0) continue;
        // Return stroke: sub-ms rise, a very bright brief peak plus the slower channel glow decay.
        const sp = this.sA[k] * 1.6 * expAvg(a, b, 0.0035);
        const v = this.sA[k] * 0.85 * expAvg(a, b, this.sTau[k]) + sp;
        main += v;
        spike += sp;
        if (sp > bestSpike) {
          bestSpike = sp;
          this.spikePhase = t1 - t0 > 1e-5 ? Math.min(Math.max(-a / (t1 - t0), 0), 1) : 0.5;
        }
        if (k === 0) first = v;
      }
      // Preliminary breakdown in the cloud, then the stepped leader: a dim flicker of the cloud
      // base that grows, and over the last ~40% a faint channel stepping down toward the sea.
      this.leaderLevel = 0;
      this.leaderTip = 1e5;
      if (t1 > 0 && t1 < this.leaderDur) {
        const f = hash1(Math.floor(t1 * 260) + this.leaderAmp * 1000);
        const u = t1 / this.leaderDur;
        leader = this.leaderAmp * (0.25 + 0.75 * f * f) * (0.4 + 0.6 * u);
        const desc = Math.max(0, (u - 0.6) / 0.4);
        if (desc > 0 && this.corePeak > 0) {
          // A stepped leader carries ~100 A against the return stroke's ~30 kA: on night video it is
          // at most a faint, broken thread under the cloud base, far below clipping. Its level is set
          // as an absolute radiance (not a fraction of the stroke peak, which is huge).
          this.leaderLevel = (LEADER_RADIANCE * (this.leaderAmp / 0.04) * (0.35 + 0.65 * f)) / this.corePeak;
          this.leaderTip = (CLOUD_BASE + 200) * (1 - Math.pow(desc, 0.85));
        }
      }
      // Continuing current with M-component bumps.
      if (this.ccDur > 0) {
        const x = t1 - this.ccT;
        if (x > 0) {
          const on = Math.min(x / 0.006, 1) * (x < this.ccDur ? 1 : Math.exp(-(x - this.ccDur) / 0.035));
          const m = 0.75 + 0.25 * Math.sin(x * 95 + this.ccAmp * 50) + 0.35 * Math.max(0, Math.sin(x * 31 + 1.7)) ** 6;
          main += this.ccAmp * on * m;
        }
      }
      this.spike = spike;
      this.main = main;
      // Branches are the stepped leader's side channels: the first return stroke lights them
      // briefly; later strokes (dart leaders) follow the main channel only.
      this.branch = 0.8 * first + 0.08 * Math.max(main - first, 0);
      // The leader only flickers the cloud base (flashSky); it hardly lights the sea or the boat.
      this.light = main + 0.1 * leader;
      this.sky = main + 0.6 * leader;
    } else {
      let l = 0;
      for (let k = 0; k < this.nStrokes; k++) {
        const x = t1 - this.sT[k];
        if (x <= 0) continue;
        l += this.sA[k] * (1 - Math.exp(-x / this.sRise[k])) * Math.exp(-x / this.sTau[k]);
      }
      this.leaderLevel = 0;
      this.leaderTip = 1e5;
      // Faint flicker riding on in-cloud pulses.
      l *= 0.85 + 0.3 * hash1(Math.floor(t1 * 90) + this.ccAmp * 777);
      this.main = 0;
      this.branch = 0;
      this.spike = 0;
      this.light = l;
      this.sky = l;
    }
  }
}

interface Cell {
  bearing: number;
  distance: number;
  weight: number;
  life: number;
}

// ---------------------------------------------------------------------------------------------

export class Lightning {
  readonly light: THREE.DirectionalLight;
  readonly strikes: StrikeEvent[] = [];
  /** Current overall flash 0..~1 (for exposure, audio, UI). */
  flashLevel = 0;
  /** Automatic storm schedule on/off. trigger() works either way. */
  auto = true;
  /** Flash rate multiplier (1 = intervals of 3-14 s). */
  activity = 1;
  /** Mean bearing of the storm (world radians from +X toward +Z). Default: upwind. */
  stormBearing = WIND_ANGLE + Math.PI;

  private readonly rng = new Rng(SEED * 7919 + 17);
  private readonly flashes: Flash[] = [];
  private readonly bolts: Bolt[] = [];
  private readonly eventPool: StrikeEvent[] = [];
  private readonly cells: Cell[] = [];
  private lastCell = 0;
  private nextIn = 2.5;
  private clock = 0;
  private readonly camPos = new THREE.Vector3();
  private readonly tmp = new THREE.Vector3();
  private readonly dirAcc = new THREE.Vector3();
  private readonly accColor = new THREE.Color();

  constructor(scene: THREE.Scene) {
    for (let i = 0; i < MAX_FLASHES; i++) this.flashes.push(new Flash());
    for (let i = 0; i < BOLT_SLOTS; i++) this.bolts.push(new Bolt(scene));
    for (let i = 0; i < MAX_FLASHES * 2; i++) this.eventPool.push({ distance: 0, intensity: 0, bearing: 0, cloudToGround: false });
    for (let i = 0; i < 3; i++) {
      const c: Cell = { bearing: 0, distance: 0, weight: 0, life: 0 };
      this.respawnCell(c, i);
      this.cells.push(c);
    }
    this.light = new THREE.DirectionalLight(0xffffff, 0);
    this.light.position.set(0, 1, 0);
    this.light.castShadow = false;
    scene.add(this.light);
    scene.add(this.light.target);
    // Warm up the bolt generator (JIT) once so the first real strike does not hitch.
    const warm = new Rng(1);
    this.bolts[0].build(warm, 0, 1000, 0, 100, 0, 1);
    this.bolts[0].release();
  }

  private respawnCell(c: Cell, i: number): void {
    const r = this.rng;
    if (i === 0) {
      c.bearing = this.stormBearing + r.gauss() * 0.35;
      c.distance = r.range(2500, 6500);
      c.weight = 0.55;
    } else if (i === 1) {
      c.bearing = this.stormBearing + (r.next() < 0.5 ? -1 : 1) * r.range(0.5, 1.3);
      c.distance = r.range(3000, 8500);
      c.weight = 0.3;
    } else {
      c.bearing = r.next() * TAU;
      c.distance = r.range(1200, 8000);
      c.weight = 0.15;
    }
    c.life = r.range(60, 200);
  }

  trigger(opts?: { distance?: number; bearing?: number; cloudToGround?: boolean }): void {
    const r = this.rng;
    const bearing = opts?.bearing ?? this.stormBearing + r.gauss() * 0.6;
    const distance = THREE.MathUtils.clamp(opts?.distance ?? r.range(800, 9000), 300, 12000);
    const cg = opts?.cloudToGround ?? r.next() < 0.35;
    this.spawn(distance, bearing, cg);
  }

  private spawn(distance: number, bearing: number, cg: boolean): void {
    const r = this.rng;
    // Pick a free flash slot (or steal the one nearest its end).
    let f = this.flashes[0];
    let best = -Infinity;
    for (let i = 0; i < this.flashes.length; i++) {
      const g = this.flashes[i];
      const score = g.live ? g.t - g.end : 1e9;
      if (score > best) { best = score; f = g; }
    }
    if (f.live && f.bolt) { f.bolt.release(); f.bolt = null; }
    f.live = true;
    f.t = 0;
    f.cg = cg;
    f.distance = distance;
    f.bearing = bearing;
    f.emitted = false;
    const gx = this.camPos.x + Math.cos(bearing) * distance;
    const gz = this.camPos.z + Math.sin(bearing) * distance;
    const near = 800 / Math.max(distance, 300);

    if (cg) {
      f.strength = THREE.MathUtils.clamp(Math.exp(r.gauss() * 0.3), 0.55, 1.6);
      // Strokes: 2-5 typical (occasionally a single stroke), 30-100 ms apart.
      const n = r.next() < 0.1 ? 1 : 2 + Math.floor(r.next() * 4);
      f.nStrokes = n;
      f.leaderDur = r.range(0.06, 0.24);
      f.leaderAmp = r.range(0.02, 0.06);
      let t = f.leaderDur;
      for (let k = 0; k < n; k++) {
        f.sT[k] = t;
        f.sA[k] = k === 0 ? 1 : THREE.MathUtils.clamp(r.range(0.3, 0.95) + (r.next() < 0.12 ? 0.4 : 0), 0.2, 1.3);
        f.sTau[k] = r.range(0.04, 0.11);
        t += r.range(0.03, 0.1);
      }
      if (r.next() < 0.45) {
        const k = Math.floor(r.next() * n);
        f.ccT = f.sT[k] + 0.004;
        f.ccDur = r.range(0.08, 0.3);
        f.ccAmp = r.range(0.1, 0.28);
      } else {
        f.ccDur = 0;
      }
      f.end = Math.max(f.sT[n - 1], f.ccDur > 0 ? f.ccT + f.ccDur : 0) + 0.7;
      f.emitT = f.sT[0];
      f.peak = 25 * Math.pow(near, 0.85) * f.strength; // ~+1.2 EV over the old 11; Post's metered dip follows
      // Broad cloud-deck illumination falls off quickly: a distant strike lights its own horizon
      // (via flashColor/flashPos in the sky shader) far more than the deck overhead.
      f.skyGain = Math.min(3.4, 3.6 * Math.pow(near, 0.9) * Math.sqrt(f.strength));
      // Channel radiance: far above anything else in the frame, so the core clips flat white and its
      // real flux drives the bloom, halation and wet-film streak (scene lighting is flashColor/flashSky).
      // (~9x the old 450: 18000 drowned a 2 km channel in a 250 px bloom blob with the current Post.)
      f.corePeak = 4000 * f.strength;
      f.intensity = THREE.MathUtils.clamp(f.strength / 1.6, 0, 1);
      // Channel top inside the cloud, slanted relative to the ground point.
      const sa = r.next() * TAU;
      const sr = Math.abs(r.gauss()) * 180;
      const tx = gx + Math.cos(sa) * sr;
      const tz = gz + Math.sin(sa) * sr;
      f.cloud.set(tx, CLOUD_BASE, tz);
      // Luminous centroid of the channel plus the lit cloud base, not a point near the sea:
      // ~13-15 deg up at 2.6 km, so wave faces get soft modelling, not grazing stripes.
      f.src.set(0.55 * gx + 0.25 * tx + 0.2 * this.camPos.x, 0.55 * CLOUD_BASE, 0.55 * gz + 0.25 * tz + 0.2 * this.camPos.z);
      const fd = Math.min(distance / 9000, 1);
      f.color.setRGB(0.8 + 0.06 * fd, 0.84 + 0.03 * fd, 1.0);
      // Visible bolt.
      let bolt = this.bolts[0];
      let oldest = -1;
      for (let i = 0; i < this.bolts.length; i++) {
        const b = this.bolts[i];
        const s = b.owner ? b.age : 1e9;
        if (s > oldest) { oldest = s; bolt = b; }
      }
      if (bolt.owner) bolt.owner.bolt = null;
      bolt.owner = f;
      f.bolt = bolt;
      bolt.build(r, tx, CLOUD_BASE + r.range(80, 180), tz, gx, gz, f.strength);
    } else {
      f.strength = THREE.MathUtils.clamp(Math.exp(r.gauss() * 0.35), 0.5, 1.5);
      const n = 3 + Math.floor(r.next() * 7);
      const span = r.range(0.2, 1.0);
      f.nStrokes = Math.min(n, MAX_STROKES);
      for (let k = 0; k < f.nStrokes; k++) {
        f.sT[k] = k === 0 ? 0 : r.next() * span;
        f.sA[k] = r.range(0.25, 0.8);
        f.sRise[k] = r.range(0.006, 0.03);
        f.sTau[k] = r.range(0.05, 0.2);
      }
      f.leaderDur = 0;
      f.ccDur = 0;
      f.ccAmp = r.next();
      f.end = span + 1.0;
      f.emitT = 0.02;
      f.peak = 11 * 0.28 * Math.pow(near, 0.85) * f.strength;
      f.skyGain = Math.min(1.5, 1.3 * Math.pow(near, 0.8) * f.strength);
      f.corePeak = 0;
      f.intensity = THREE.MathUtils.clamp((f.strength / 1.5) * 0.6, 0, 1);
      const ox = r.gauss() * 500, oz = r.gauss() * 500;
      f.cloud.set(gx + ox, CLOUD_BASE, gz + oz);
      f.src.set(gx + ox, CLOUD_BASE + r.range(0, 300), gz + oz);
      f.color.setRGB(0.76, 0.8, 1.0);
      f.bolt = null;
    }
  }

  private schedule(dt: number): void {
    const r = this.rng;
    dt = Math.max(dt, 0);
    for (let i = 0; i < this.cells.length; i++) {
      const c = this.cells[i];
      c.life -= dt;
      c.bearing += r.gauss() * 0.004 * Math.sqrt(dt * 60);
      c.distance = THREE.MathUtils.clamp(c.distance + r.gauss() * 6 * Math.sqrt(dt * 60), 1000, 8800);
      if (c.life <= 0) this.respawnCell(c, i);
    }
    if (!this.auto) return;
    this.nextIn -= dt * this.activity;
    if (this.nextIn > 0) return;
    // Clustering: bursts from the same cell, otherwise pick a cell by weight.
    const burst = r.next() < 0.4;
    let ci = this.lastCell;
    if (!burst) {
      let x = r.next() * (this.cells[0].weight + this.cells[1].weight + this.cells[2].weight);
      for (ci = 0; ci < 2; ci++) {
        x -= this.cells[ci].weight;
        if (x <= 0) break;
      }
    }
    this.lastCell = ci;
    const c = this.cells[ci];
    const dist = THREE.MathUtils.clamp(c.distance + r.gauss() * 900, 800, 9000);
    const bearing = c.bearing + (r.gauss() * 700) / dist;
    this.spawn(dist, bearing, r.next() < 0.35);
    this.nextIn = burst ? r.range(3, 5.5) : r.range(5, 14);
  }

  update(dt: number, cameraPos: THREE.Vector3): void {
    this.camPos.copy(cameraPos);
    this.clock += dt;
    this.strikes.length = 0;
    this.schedule(dt);

    const col = this.accColor.setRGB(0, 0, 0);
    const dir = this.dirAcc.set(0, 0, 0);
    let sky = 0;
    let bestW = 0;
    let spikeW = 0;
    let lightW = 0;
    let bestSpike = 0;
    let ev = 0;
    for (let fi = 0; fi < this.flashes.length; fi++) {
      const f = this.flashes[fi];
      if (!f.live) continue;
      const t0 = f.t;
      f.t += dt;
      f.evaluate(t0, f.t);
      if (!f.emitted && f.t >= f.emitT) {
        f.emitted = true;
        const e = this.eventPool[ev++ % this.eventPool.length];
        e.distance = f.distance;
        e.bearing = f.bearing;
        e.intensity = f.intensity;
        e.cloudToGround = f.cg;
        this.strikes.push(e);
      }
      const w = f.peak * f.light;
      lightW += w;
      spikeW += f.peak * f.spike;
      if (f.peak * f.spike > bestSpike) {
        bestSpike = f.peak * f.spike;
        flashState.strokePhase = f.spikePhase;
      }
      col.r += f.color.r * w;
      col.g += f.color.g * w;
      col.b += f.color.b * w;
      const s = f.skyGain * f.sky;
      sky += s;
      this.tmp.copy(f.src).sub(cameraPos).normalize();
      dir.addScaledVector(this.tmp, w + s * 4);
      if (w + s * 4 > bestW) {
        bestW = w + s * 4;
        lighting.flashPos.value.copy(f.cloud);
      }
      if (f.bolt) {
        f.bolt.age += dt;
        f.bolt.setLeader(f.leaderLevel, f.leaderTip);
        f.bolt.setLevels(f.main, f.branch, f.corePeak);
      }
      if (f.t > f.end) {
        f.live = false;
        if (f.bolt) { f.bolt.release(); f.bolt = null; }
      }
    }
    lighting.flashColor.value.copy(col);
    lighting.flashSky.value = Math.min(sky, 3.4);
    flashState.strokeFrac = lightW > 1e-6 ? Math.min(spikeW / lightW, 1) : 0;
    if (dir.lengthSq() > 1e-8) lighting.flashDir.value.copy(dir.normalize());

    // flashColor is irradiance at normal incidence (lighting.ts convention); three.js
    // directional-light intensity is the same quantity, so Lambert gives albedo*E*NdotL/PI.
    this.light.color.copy(col);
    this.light.intensity = 1;
    this.light.position.copy(cameraPos).addScaledVector(lighting.flashDir.value, 100);
    this.light.target.position.copy(cameraPos);
    this.light.target.updateMatrixWorld();

    const lum = 0.2126 * col.r + 0.7152 * col.g + 0.0722 * col.b;
    this.flashLevel = Math.max(lum / 68, (lighting.flashSky.value / 3.4) * 0.5); // same 0..~1 scale as before
  }
}
