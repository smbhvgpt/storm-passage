import * as THREE from 'three';
import { G, WIND_DIR } from '../config';
import { cropSpectrum, type CascadeSpectrum } from './spectrum';
import { GATE_CG, GATE_GLSL, gateCells } from './whitecapGate';

const QUAD_VS = /* glsl */ `
in vec3 position;
void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

// The cascades sit side by side in one atlas (cascades * N by N), so each step of the transform is one
// draw for all of them. Intermediate values are half floats, scaled up by FFT_SCALE so that the small
// coefficients keep their precision.
const FFT_SCALE = 64;

// The grid size is a uniform (gridN), so a resolution change never recompiles these. C = cascades.
const EVOLVE_FS = (C: number): string => /* glsl */ `
precision highp float;
precision highp sampler2D;
precision highp int;
uniform sampler2D h0Tex;
uniform int gridN;
uniform float time;
uniform float tileSizes[${C}];
layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;
const float PI = 3.141592653589793;
vec2 cmul(vec2 a, vec2 b) { return vec2(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x); }
vec2 mulI(vec2 a) { return vec2(-a.y, a.x); }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 h0 = texelFetch(h0Tex, p, 0);
  if (h0 == vec4(0.0)) { o0 = vec4(0.0); o1 = vec4(0.0); return; }
  int n = gridN;
  float tileSize = tileSizes[p.x / n];
  p.x %= n;
  float sx = float(p.x < n / 2 ? p.x : p.x - n);
  float sz = float(p.y < n / 2 ? p.y : p.y - n);
  vec2 k = vec2(sx, sz) * (2.0 * PI / tileSize);
  float kl = length(k);
  h0 *= ${FFT_SCALE}.0;
  float w = sqrt(${G.toFixed(4)} * kl);
  // e^{-iwt}: with the e^{+ik.x} synthesis this makes each wave travel along +k (with the wind).
  vec2 e = vec2(cos(w * time), -sin(w * time));
  vec2 h = cmul(h0.xy, e) + cmul(h0.zw, vec2(e.x, -e.y));
  float inv = kl > 1e-6 ? 1.0 / kl : 0.0;
  vec2 ih = mulI(h);
  vec2 dx = ih * k.x * inv;          // D = i k^ h  (crest sharpening)
  vec2 dz = ih * k.y * inv;
  vec2 dydx = ih * k.x;
  vec2 dydz = ih * k.y;
  vec2 dxdx = -h * k.x * k.x * inv;
  vec2 dzdz = -h * k.y * k.y * inv;
  vec2 dxdz = -h * k.x * k.y * inv;
  o0 = vec4(dx + mulI(dz), h + mulI(dxdz));
  o1 = vec4(dydx + mulI(dydz), dxdx + mulI(dzdz));
}
`;

// One Stockham step for every cascade: radix 4 (two radix-2 steps in one pass), or radix 2 for the last
// step when log2(N) is odd. rowBand: rows beyond +-rowBand hold no waves in that cascade (its spectrum
// is band-limited), so the horizontal steps can skip them.
const FFT_FS = (C: number): string => /* glsl */ `
precision highp float;
precision highp sampler2D;
precision highp int;
uniform sampler2D src0;
uniform sampler2D src1;
uniform int gridN;
uniform int subSize;
uniform int radix;
uniform int horizontal;
uniform int rowBand[${C}];
layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;
const float PI = 3.141592653589793;
vec4 cmul2(vec2 w, vec4 b) { return vec4(w.x * b.x - w.y * b.y, w.x * b.y + w.y * b.x, w.x * b.z - w.y * b.w, w.x * b.w + w.y * b.z); }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  int c = p.x / gridN;
  int x0 = c * gridN;
  if (horizontal == 1 && min(p.y, gridN - p.y) > rowBand[c]) { o0 = vec4(0.0); o1 = vec4(0.0); return; }
  int idx = horizontal == 1 ? p.x - x0 : p.y;
  int q = subSize / radix;
  int base = (idx / subSize) * q + idx % q;
  ivec2 b = horizontal == 1 ? ivec2(x0 + base, p.y) : ivec2(p.x, base);
  ivec2 st = (horizontal == 1 ? ivec2(1, 0) : ivec2(0, 1)) * (gridN / radix);
  float a = 2.0 * PI * float(idx % subSize) / float(subSize);
  vec2 w1 = vec2(cos(a), sin(a));
  o0 = texelFetch(src0, b, 0) + cmul2(w1, texelFetch(src0, b + st, 0));
  o1 = texelFetch(src1, b, 0) + cmul2(w1, texelFetch(src1, b + st, 0));
  if (radix == 4) {
    vec2 w2 = vec2(w1.x * w1.x - w1.y * w1.y, 2.0 * w1.x * w1.y);
    vec2 w3 = vec2(w2.x * w1.x - w2.y * w1.y, w2.x * w1.y + w2.y * w1.x);
    o0 += cmul2(w2, texelFetch(src0, b + 2 * st, 0)) + cmul2(w3, texelFetch(src0, b + 3 * st, 0));
    o1 += cmul2(w2, texelFetch(src1, b + 2 * st, 0)) + cmul2(w3, texelFetch(src1, b + 3 * st, 0));
  }
}
`;

const MERGE_FS = /* glsl */ `
precision highp float;
precision highp sampler2D;
precision highp int;
uniform sampler2D src0;
uniform sampler2D src1;
uniform sampler2D prevDisp;
uniform int atlasX; // this cascade's first column in src0 / src1
uniform int gridN;
uniform int prevN; // grid size of prevDisp: differs from gridN only in the pass after a resolution change
uniform float choppy;
uniform float dt;
uniform float foamThreshold;
uniform float foamGain;
uniform float foamDecay;
uniform float tileSize;
uniform float cellSize; // tileSize / gridN
uniform float time;
uniform vec2 windDir;
uniform vec4 gateCellsU;
uniform float gateCg;
uniform float segGain;
layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;
${GATE_GLSL}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 a = texelFetch(src0, p + ivec2(atlasX, 0), 0) * ${1 / FFT_SCALE};
  vec4 b = texelFetch(src1, p + ivec2(atlasX, 0), 0) * ${1 / FFT_SCALE};
  float Dx = a.x, Dz = a.y, Dy = a.z, dxdz = a.w;
  float dydx = b.x, dydz = b.y, dxdx = b.z, dzdz = b.w;
  float jxx = 1.0 + choppy * dxdx;
  float jzz = 1.0 + choppy * dzdz;
  float jxz = choppy * dxdz;
  float J = jxx * jzz - jxz * jxz;
  // Texel i sits at rest position i * cellSize, so after a resolution change the old map is read
  // there (bilinear, base level): the foam history carries over instead of restarting.
  float prev = prevN == gridN
    ? texelFetch(prevDisp, p, 0).w
    : textureLod(prevDisp, vec2(p) / float(gridN) + 0.5 / float(prevN), 0.0).w;
  float foam = prev * exp(-foamDecay * dt);
  // Breaking (and so new foam) only inside the drifting whitecap patches: crests break in
  // segments for a few seconds, not along their whole length. The gate passes ~3/4 of the crest
  // length; 1.4 lifts total production a little (a Force 10 sea is heavily white-streaked).
  float segW = 1.0;
  if (segGain > 0.0) {
    float segN = whitecapGate(vec2(p) * cellSize, tileSize, gateCellsU, gateCg, time);
    segW = mix(1.0, 1.4 * smoothstep(GATE_LO, GATE_HI, segN), segGain);
  }
  foam += clamp(foamThreshold - J, 0.0, 1.0) * foamGain * dt * segW;
  foam = clamp(foam, 0.0, 4.0);
  o0 = vec4(choppy * Dx, Dy, choppy * Dz, foam);
  // Slopes of the displaced surface, Jacobian, and the slope second moment (LEAN mapping:
  // the mip chain then averages E[s^2], so filtered texels keep the variance they lose in xy).
  float sx = dydx / max(jxx, 0.15);
  float sz = dydz / max(jzz, 0.15);
  o1 = vec4(sx, sz, J, sx * sx + sz * sz);
}
`;

export interface CascadeGPU {
  size: number;
  choppy: number;
  /** RGBA16F: displacement xyz, persistent foam w. Mipmapped, repeat-wrapped. */
  disp: THREE.Texture;
  /** RGBA16F: surface slopes dh/dx, dh/dz, Jacobian, slope second moment (dh/dx^2 + dh/dz^2). Mipmapped, repeat-wrapped. */
  deriv: THREE.Texture;
}

interface CascadeState {
  spectrum: CascadeSpectrum;
  out: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget];
  cur: number;
  /** Map (and its grid size) from before a resolution change: the next step takes its foam from it. */
  carry: { disp: THREE.Texture; n: number } | null;
}

export class OceanSim {
  readonly cascades: CascadeGPU[] = [];
  /**
   * Current FFT resolution per cascade (texels per tile side). Texture lookups for rest position p
   * use `uv = p / size + 0.5 / sim.n`; consumers should re-read it (setResolution can change it).
   */
  n: number;
  private log2n: number;
  private states: CascadeState[] = [];
  /** Spectra of all cascades side by side (same layout as ping / pong). */
  private h0!: THREE.DataTexture;
  private ping!: THREE.WebGLRenderTarget;
  private pong!: THREE.WebGLRenderTarget;
  private scene = new THREE.Scene();
  private camera = new THREE.Camera();
  private quad: THREE.Mesh;
  private evolveMat: THREE.RawShaderMaterial;
  private fftMat: THREE.RawShaderMaterial;
  private mergeMat: THREE.RawShaderMaterial;
  /** Full-resolution spectra (as built); cropped when running at a lower resolution. */
  private readonly spectra: CascadeSpectrum[];
  private readonly specN: number;
  /** Time of the last step (null before the first). */
  private lastTime: number | null = null;
  /** Steps of the start-up prewarm done so far (prewarmStep). */
  private warmed = 0;
  /** Foam tuning per cascade: [threshold, gain, decay]. */
  /** Whitecap segmentation strength per cascade (0 = breaking along the whole crest). */
  segGain = [1.0, 0.5, 0.0];
  private gateCellsByCascade: THREE.Vector4[] = [];
  foamParams: [number, number, number][] = [
    [0.83, 8.0, 0.1], // patchy residual foam: bare water where nothing broke recently
    [0.74, 6.0, 0.35], // chop foam: short-lived local flecks, not a blanket
    [0.72, 4.0, 1.0],
  ];

  /**
   * @param fftSize GPU FFT resolution (power of two, <= the spectra's resolution). A lower size keeps
   *   every wave whose index fits (all of cascades 0 and 1; cascade 2 loses only the finest capillary
   *   chop), so the big waves still match the CPU twin exactly.
   */
  constructor(private renderer: THREE.WebGLRenderer, spectra: CascadeSpectrum[], fftSize?: number) {
    this.spectra = spectra;
    this.specN = Math.round(Math.sqrt(spectra[0].data.length / 4));
    this.n = this.clampN(fftSize ?? this.specN);
    this.log2n = Math.log2(this.n);
    const mat = (fs: string, uniforms: Record<string, THREE.IUniform>): THREE.RawShaderMaterial =>
      new THREE.RawShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: QUAD_VS,
        fragmentShader: fs,
        uniforms,
        depthTest: false,
        depthWrite: false,
      });
    const C = spectra.length;
    this.evolveMat = mat(EVOLVE_FS(C), {
      h0Tex: { value: null }, gridN: { value: this.n }, time: { value: 0 }, tileSizes: { value: spectra.map((sp) => sp.def.size) },
    });
    this.fftMat = mat(FFT_FS(C), {
      src0: { value: null }, src1: { value: null }, gridN: { value: this.n }, subSize: { value: 4 }, radix: { value: 4 }, horizontal: { value: 1 },
      rowBand: { value: spectra.map(() => this.n) },
    });
    this.mergeMat = mat(MERGE_FS, {
      src0: { value: null },
      src1: { value: null },
      atlasX: { value: 0 },
      prevDisp: { value: null },
      gridN: { value: this.n },
      prevN: { value: this.n },
      choppy: { value: 1 },
      dt: { value: 0 },
      foamThreshold: { value: 0.5 },
      foamGain: { value: 1 },
      foamDecay: { value: 0.3 },
      tileSize: { value: 1 },
      cellSize: { value: 1 },
      time: { value: 0 },
      windDir: { value: new THREE.Vector2(WIND_DIR.x, WIND_DIR.z) },
      gateCellsU: { value: new THREE.Vector4() },
      gateCg: { value: 0 },
      segGain: { value: 0 },
    });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    this.quad = new THREE.Mesh(geo, this.evolveMat);
    this.quad.frustumCulled = false;
    this.scene.add(this.quad);
    for (const spectrum of spectra) this.gateCellsByCascade.push(new THREE.Vector4(...gateCells(spectrum.def.size)));
    this.build();
  }

  private clampN(n: number): number {
    const p = 2 ** Math.round(Math.log2(Math.max(16, n)));
    return Math.min(p, this.specN);
  }

  /** (Re)creates the render targets and spectrum textures for the current `n`. */
  private build(): void {
    const N = this.n;
    const C = this.spectra.length;
    const fftOpts = {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
      count: 2,
    };
    this.ping = new THREE.WebGLRenderTarget(C * N, N, fftOpts);
    this.pong = new THREE.WebGLRenderTarget(C * N, N, fftOpts);
    const atlas = new Float32Array(C * N * N * 4);
    const rowBand = this.fftMat.uniforms.rowBand.value as number[];
    const outOpts = {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearMipmapLinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.RepeatWrapping,
      wrapT: THREE.RepeatWrapping,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: true,
      anisotropy: 8,
      count: 2,
    };
    const first = this.cascades.length === 0;
    this.states = [];
    this.spectra.forEach((full, ci) => {
      const spectrum = N === this.specN ? full : cropSpectrum(full, N);
      rowBand[ci] = 0;
      for (let y = 0; y < N; y++) {
        const row = spectrum.data.subarray(y * N * 4, (y + 1) * N * 4);
        atlas.set(row, (y * C + ci) * N * 4);
        if (row.some((v) => v !== 0)) rowBand[ci] = Math.max(rowBand[ci], Math.min(y, N - y));
      }
      const a = new THREE.WebGLRenderTarget(N, N, outOpts);
      const b = new THREE.WebGLRenderTarget(N, N, outOpts);
      for (const rt of [a, b]) {
        for (const t of rt.textures) {
          t.wrapS = t.wrapT = THREE.RepeatWrapping;
          t.minFilter = THREE.LinearMipmapLinearFilter;
          t.magFilter = THREE.LinearFilter;
          t.generateMipmaps = true;
          t.anisotropy = 8;
        }
      }
      this.states.push({ spectrum, out: [a, b], cur: 0, carry: null });
      if (first) {
        this.cascades.push({ size: full.def.size, choppy: full.def.choppy, disp: a.textures[0], deriv: a.textures[1] });
      } else {
        this.cascades[ci].disp = a.textures[0];
        this.cascades[ci].deriv = a.textures[1];
      }
    });
    this.h0 = new THREE.DataTexture(atlas, C * N, N, THREE.RGBAFormat, THREE.FloatType);
    this.h0.minFilter = THREE.NearestFilter;
    this.h0.magFilter = THREE.NearestFilter;
    this.h0.needsUpdate = true;
  }

  /**
   * Changes the FFT resolution live (quality setting). Rebuilds the targets and re-runs the last step
   * at the new size with the foam read from the old maps, so the foam carries on, the maps are valid
   * on return and no prewarm() is needed. Returns false if nothing changed.
   */
  setResolution(n: number): boolean {
    const N = this.clampN(n);
    if (N === this.n) return false;
    const old = this.states;
    const oldN = this.n;
    this.h0.dispose();
    this.ping.dispose();
    this.pong.dispose();
    this.n = N;
    this.log2n = Math.log2(N);
    for (const m of [this.evolveMat, this.fftMat, this.mergeMat]) m.uniforms.gridN.value = N;
    this.build();
    if (this.lastTime !== null) {
      this.states.forEach((st, ci) => {
        st.carry = { disp: old[ci].out[old[ci].cur].textures[0], n: oldN };
      });
      this.step(this.lastTime, 0, true);
    }
    for (const st of old) {
      st.out[0].dispose();
      st.out[1].dispose();
    }
    return true;
  }

  /** Runs the simulation over the `steps * dt` seconds before `time` so foam history is mid-storm. */
  prewarm(time: number, steps = 60, dt = 0.25): void {
    for (let i = 0; i < steps; i++) this.step(time - (steps - i) * dt, dt, i === steps - 1);
  }

  /**
   * One step of the start-up prewarm (the same steps, in the same order, as prewarm(time)), so it can
   * be spread over frames. Returns true once all are done; further calls do nothing. Each step leaves
   * the maps at a past time, and only the last builds their mips: call it before the frame's update().
   */
  prewarmStep(time = 40, steps = 60, dt = 0.25): boolean {
    if (this.warmed < steps) {
      this.step(time - (steps - this.warmed) * dt, dt, this.warmed === steps - 1);
      this.warmed++;
    }
    return this.warmed >= steps;
  }

  private pass(mat: THREE.RawShaderMaterial, target: THREE.WebGLRenderTarget): void {
    this.quad.material = mat;
    this.renderer.setRenderTarget(target);
    this.renderer.clear(true, false, false); // overwritten completely: no load on tile-based GPUs
    this.renderer.render(this.scene, this.camera);
  }

  update(time: number, dt: number): void {
    this.step(time, dt, true);
  }

  /** @param mips Rebuild the output mip chains (only drawing needs them; the next step reads the base level). */
  private step(time: number, dt: number, mips: boolean): void {
    this.lastTime = time;
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const prevAutoClear = r.autoClear;
    r.autoClear = false;
    const ev = this.evolveMat.uniforms;
    ev.h0Tex.value = this.h0;
    ev.time.value = time;
    this.pass(this.evolveMat, this.ping);
    let src = this.ping;
    let dst = this.pong;
    const u = this.fftMat.uniforms;
    for (let dir = 1; dir >= 0; dir--) {
      for (let s = 0; s < this.log2n; ) {
        const bits = this.log2n - s >= 2 ? 2 : 1;
        s += bits;
        u.src0.value = src.textures[0];
        u.src1.value = src.textures[1];
        u.subSize.value = 1 << s;
        u.radix.value = 1 << bits;
        u.horizontal.value = dir;
        this.pass(this.fftMat, dst);
        const t = src;
        src = dst;
        dst = t;
      }
    }
    this.states.forEach((st, ci) => {
      const next = 1 - st.cur;
      const mu = this.mergeMat.uniforms;
      const fp = this.foamParams[ci] ?? this.foamParams[this.foamParams.length - 1];
      mu.src0.value = src.textures[0];
      mu.src1.value = src.textures[1];
      mu.atlasX.value = ci * this.n;
      mu.prevDisp.value = st.carry ? st.carry.disp : st.out[st.cur].textures[0];
      mu.prevN.value = st.carry ? st.carry.n : this.n;
      mu.choppy.value = st.spectrum.def.choppy;
      mu.dt.value = dt;
      mu.foamThreshold.value = fp[0];
      mu.foamGain.value = fp[1];
      mu.foamDecay.value = fp[2];
      mu.tileSize.value = st.spectrum.def.size;
      mu.cellSize.value = st.spectrum.def.size / this.n;
      mu.time.value = time;
      (mu.gateCellsU.value as THREE.Vector4).copy(this.gateCellsByCascade[ci]);
      mu.gateCg.value = GATE_CG[ci] ?? 0;
      mu.segGain.value = this.segGain[ci] ?? 0;
      const out = st.out[next];
      if (!mips) {
        // three.js allocates the mip chain when it first sets a target up: do that before switching
        // mips off, or the texture would be incomplete and read as zero.
        r.initRenderTarget(out);
        for (const t of out.textures) t.generateMipmaps = false;
      }
      this.pass(this.mergeMat, out);
      if (!mips) for (const t of out.textures) t.generateMipmaps = true;
      st.carry = null;
      st.cur = next;
      this.cascades[ci].disp = st.out[next].textures[0];
      this.cascades[ci].deriv = st.out[next].textures[1];
    });
    r.setRenderTarget(prevTarget);
    r.autoClear = prevAutoClear;
  }
}
