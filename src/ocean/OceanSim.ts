import * as THREE from 'three';
import { G, WIND_DIR } from '../config';
import { cropSpectrum, type CascadeSpectrum } from './spectrum';
import { GATE_CG, GATE_GLSL, gateCells } from './whitecapGate';

const QUAD_VS = /* glsl */ `
in vec3 position;
void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

const EVOLVE_FS = (N: number): string => /* glsl */ `
precision highp float;
precision highp sampler2D;
precision highp int;
uniform sampler2D h0Tex;
uniform float time;
uniform float tileSize;
layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;
const float PI = 3.141592653589793;
vec2 cmul(vec2 a, vec2 b) { return vec2(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x); }
vec2 mulI(vec2 a) { return vec2(-a.y, a.x); }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  int n = ${N};
  float sx = float(p.x < n / 2 ? p.x : p.x - n);
  float sz = float(p.y < n / 2 ? p.y : p.y - n);
  vec2 k = vec2(sx, sz) * (2.0 * PI / tileSize);
  float kl = length(k);
  vec4 h0 = texelFetch(h0Tex, p, 0);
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

const FFT_FS = (N: number): string => /* glsl */ `
precision highp float;
precision highp sampler2D;
precision highp int;
uniform sampler2D src0;
uniform sampler2D src1;
uniform int subSize;
uniform int horizontal;
layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;
const float PI = 3.141592653589793;
vec2 cmul(vec2 a, vec2 b) { return vec2(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x); }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  int idx = horizontal == 1 ? p.x : p.y;
  int half_ = subSize / 2;
  int even = (idx / subSize) * half_ + (idx % half_);
  int odd = even + ${N / 2};
  ivec2 pe = horizontal == 1 ? ivec2(even, p.y) : ivec2(p.x, even);
  ivec2 po = horizontal == 1 ? ivec2(odd, p.y) : ivec2(p.x, odd);
  float a = 2.0 * PI * float(idx) / float(subSize);
  vec2 tw = vec2(cos(a), sin(a));
  vec4 e0 = texelFetch(src0, pe, 0);
  vec4 d0 = texelFetch(src0, po, 0);
  vec4 e1 = texelFetch(src1, pe, 0);
  vec4 d1 = texelFetch(src1, po, 0);
  o0 = vec4(e0.xy + cmul(tw, d0.xy), e0.zw + cmul(tw, d0.zw));
  o1 = vec4(e1.xy + cmul(tw, d1.xy), e1.zw + cmul(tw, d1.zw));
}
`;

const MERGE_FS = (N: number): string => /* glsl */ `
precision highp float;
precision highp sampler2D;
uniform sampler2D src0;
uniform sampler2D src1;
uniform sampler2D prevDisp;
uniform float choppy;
uniform float dt;
uniform float foamThreshold;
uniform float foamGain;
uniform float foamDecay;
uniform float tileSize;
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
  vec4 a = texelFetch(src0, p, 0);
  vec4 b = texelFetch(src1, p, 0);
  float Dx = a.x, Dz = a.y, Dy = a.z, dxdz = a.w;
  float dydx = b.x, dydz = b.y, dxdx = b.z, dzdz = b.w;
  float jxx = 1.0 + choppy * dxdx;
  float jzz = 1.0 + choppy * dzdz;
  float jxz = choppy * dxdz;
  float J = jxx * jzz - jxz * jxz;
  float prev = texelFetch(prevDisp, p, 0).w;
  float foam = prev * exp(-foamDecay * dt);
  // Breaking (and so new foam) only inside the drifting whitecap patches: crests break in
  // segments for a few seconds, not along their whole length. The gate passes ~3/4 of the crest
  // length; 1.4 lifts total production a little (a Force 10 sea is heavily white-streaked).
  float segW = 1.0;
  if (segGain > 0.0) {
    float segN = whitecapGate(vec2(p) * (tileSize / ${N}.0), tileSize, gateCellsU, gateCg, time);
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
  h0: THREE.DataTexture;
  out: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget];
  cur: number;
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
    this.evolveMat = mat(EVOLVE_FS(this.n), { h0Tex: { value: null }, time: { value: 0 }, tileSize: { value: 1 } });
    this.fftMat = mat(FFT_FS(this.n), { src0: { value: null }, src1: { value: null }, subSize: { value: 2 }, horizontal: { value: 1 } });
    this.mergeMat = mat(MERGE_FS(this.n), {
      src0: { value: null },
      src1: { value: null },
      prevDisp: { value: null },
      choppy: { value: 1 },
      dt: { value: 0 },
      foamThreshold: { value: 0.5 },
      foamGain: { value: 1 },
      foamDecay: { value: 0.3 },
      tileSize: { value: 1 },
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
    const fftOpts = {
      type: THREE.FloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
      count: 2,
    };
    this.ping = new THREE.WebGLRenderTarget(N, N, fftOpts);
    this.pong = new THREE.WebGLRenderTarget(N, N, fftOpts);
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
      const h0 = new THREE.DataTexture(spectrum.data, N, N, THREE.RGBAFormat, THREE.FloatType);
      h0.minFilter = THREE.NearestFilter;
      h0.magFilter = THREE.NearestFilter;
      h0.needsUpdate = true;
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
      this.states.push({ spectrum, h0, out: [a, b], cur: 0 });
      if (first) {
        this.cascades.push({ size: full.def.size, choppy: full.def.choppy, disp: a.textures[0], deriv: a.textures[1] });
      } else {
        this.cascades[ci].disp = a.textures[0];
        this.cascades[ci].deriv = a.textures[1];
      }
    });
  }

  /**
   * Changes the FFT resolution live (quality setting). Rebuilds the targets and shaders; the
   * persistent foam restarts, so call prewarm() afterwards. Returns false if nothing changed.
   */
  setResolution(n: number): boolean {
    const N = this.clampN(n);
    if (N === this.n) return false;
    for (const st of this.states) {
      st.h0.dispose();
      st.out[0].dispose();
      st.out[1].dispose();
    }
    this.ping.dispose();
    this.pong.dispose();
    this.n = N;
    this.log2n = Math.log2(N);
    this.evolveMat.fragmentShader = EVOLVE_FS(N);
    this.fftMat.fragmentShader = FFT_FS(N);
    this.mergeMat.fragmentShader = MERGE_FS(N);
    for (const m of [this.evolveMat, this.fftMat, this.mergeMat]) m.needsUpdate = true;
    this.build();
    return true;
  }

  /** Runs the simulation over the `steps * dt` seconds before `time` so foam history is mid-storm. */
  prewarm(time: number, steps = 60, dt = 0.25): void {
    for (let i = 0; i < steps; i++) this.update(time - (steps - i) * dt, dt);
  }

  private pass(mat: THREE.RawShaderMaterial, target: THREE.WebGLRenderTarget): void {
    this.quad.material = mat;
    this.renderer.setRenderTarget(target);
    this.renderer.render(this.scene, this.camera);
  }

  update(time: number, dt: number): void {
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const prevAutoClear = r.autoClear;
    r.autoClear = false;
    this.states.forEach((st, ci) => {
      const ev = this.evolveMat.uniforms;
      ev.h0Tex.value = st.h0;
      ev.time.value = time;
      ev.tileSize.value = st.spectrum.def.size;
      this.pass(this.evolveMat, this.ping);
      let src = this.ping;
      let dst = this.pong;
      for (let dir = 1; dir >= 0; dir--) {
        for (let s = 1; s <= this.log2n; s++) {
          const u = this.fftMat.uniforms;
          u.src0.value = src.textures[0];
          u.src1.value = src.textures[1];
          u.subSize.value = 1 << s;
          u.horizontal.value = dir;
          this.pass(this.fftMat, dst);
          const t = src;
          src = dst;
          dst = t;
        }
      }
      const next = 1 - st.cur;
      const mu = this.mergeMat.uniforms;
      const fp = this.foamParams[ci] ?? this.foamParams[this.foamParams.length - 1];
      mu.src0.value = src.textures[0];
      mu.src1.value = src.textures[1];
      mu.prevDisp.value = st.out[st.cur].textures[0];
      mu.choppy.value = st.spectrum.def.choppy;
      mu.dt.value = dt;
      mu.foamThreshold.value = fp[0];
      mu.foamGain.value = fp[1];
      mu.foamDecay.value = fp[2];
      mu.tileSize.value = st.spectrum.def.size;
      mu.time.value = time;
      (mu.gateCellsU.value as THREE.Vector4).copy(this.gateCellsByCascade[ci]);
      mu.gateCg.value = GATE_CG[ci] ?? 0;
      mu.segGain.value = this.segGain[ci] ?? 0;
      this.pass(this.mergeMat, st.out[next]);
      st.cur = next;
      this.cascades[ci].disp = st.out[next].textures[0];
      this.cascades[ci].deriv = st.out[next].textures[1];
    });
    r.setRenderTarget(prevTarget);
    r.autoClear = prevAutoClear;
  }
}
