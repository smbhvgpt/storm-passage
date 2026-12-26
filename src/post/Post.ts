import * as THREE from 'three';
import { lighting } from '../render/lighting';
import { GlowPass } from './GlowPass';
import { LensDrops, fullscreenTriangle } from './LensDrops';
import {
  ADAPT_FRAG, AVG_FRAG, BACKDROP_FRAG, COMPOSITE_FRAG, COMPOSITE_VERT, DOF_GATHER_FRAG, DOF_PREP_FRAG, DOF_RESOLVE_FRAG, DOF_TILE_FRAG,
  DOWNSAMPLE_FRAG, FOG_FRAG, FS_VERT, FXAA_FRAG, GHOST_FRAG, LAMP_GLARE_FRAG, LUM_FRAG, MOTION_BLUR_FRAG, STAR_FRAG, UPSAMPLE_FRAG,
} from './shaders';

/**
 * Camera layer for depth-less participating media (rain, spray, lamp halos, the lightning channel).
 * With the split render (`Post.renderPre` + `Post.backdrop`) they are drawn after motion blur, the
 * structured murk and depth of field, depth-tested against the opaque depth: they carry their own
 * shutter streaks and defocus, so they must not be smeared or defocused as if they sat at the
 * opaque depth behind them.
 */
export const FX_LAYER = 2;

const BLOOM_LEVELS = 6;
const LUM_SIZE = 64;

export interface PostRenderOptions {
  /**
   * Current lightning flash level (0..~1.5). The scene radiance carries the flash; this only gates
   * the auto-exposure (flash rejection) so a close strike clips instead of being metered away.
   */
  flash: number;
  /** Unit vector the wind blows toward (world). */
  windDir: THREE.Vector3;
  /** Rain intensity 0..1 (lens rain spots). */
  rain: number;
  /**
   * Optional world matrix of the object the camera follows (the boat). Pixels inside its
   * ellipsoid (`Post.anchorCenter/anchorHalf`, anchor-local) get that object's rigid motion
   * instead of being treated as static world, so the tracked boat is not smeared by the
   * camera's follow motion but blurs correctly with its own pitch/roll.
   */
  anchor?: THREE.Matrix4;
  /**
   * Optional focus distance (m) for the depth of field (lens to the subject). Without it the depth
   * of field pass is skipped.
   */
  focus?: number;
}

export interface PostSettings {
  bloom: boolean;
  /** Post edge anti-aliasing after tone mapping (cheap; used instead of MSAA below Ultra). */
  fxaa: boolean;
  /**
   * Broad, low-contrast storm haze: energy-conserving mix toward a wide bloom level (0 = off).
   * Softens the air and lifts the deepest shadows gently without noise.
   */
  hazeMix: number;
  motionBlur: boolean;
  drops: boolean;
  autoExposure: boolean;
  grain: boolean;
  chromaticAberration: boolean;
  vignette: boolean;
  grade: boolean;
  halation: boolean;
  rollingShutter: boolean;
  /**
   * Line glare around lamps that clip by a wide margin: 6-blade iris spikes when stopped down to
   * f/5.6 or beyond (focal / aperture), otherwise (wide open, the night case) only a single soft
   * streak thrown by the water film once the front element is wet.
   */
  starburst: boolean;
  /** Lens ghosts (inter-reflections) of very bright sources. */
  ghosts: boolean;
  /**
   * Veiling glare of the searchlight, deck lantern and mast work flood computed from the flux they put on the lens
   * (their rendered faces are capped far below real radiance), spread by the lens scatter PSF over
   * everything in front of them. Gain; 0 = off.
   */
  lampGlare: number;
  /** Depth of field from the depth buffer (needs `opts.focus`). */
  dof: boolean;
  /**
   * Structured murk: rain bands and spindrift sheets drifting with the wind modulate the scene's
   * uniform fog (0 = off, 1 = full).
   */
  fogStructure: number;
  /** Lightning-lit rain curtains in-scattered by the fog (matches the sky's curtains). */
  flashCurtains: boolean;
  /** Bloom mix ratio (no threshold). */
  bloomStrength: number;
  /** Veiling glare: fraction of the very wide glow added on top. */
  veil: number;
  halationStrength: number;
  /** Starburst gain and threshold (exposed units; ~1 = display white). */
  starStrength: number;
  starThreshold: number;
  /** Wet-film streak gain relative to starStrength (applied in full once the lens is wet). */
  smearStrength: number;
  /** Focal length (m) for the f-number (aperture is the entrance pupil diameter). */
  focalLength: number;
  /** Ghost gain and threshold (exposed units). */
  ghostStrength: number;
  ghostThreshold: number;
  /** Global veiling glare: fraction of the frame-average radiance added everywhere (dry lens). */
  veilGlobal: number;
  /**
   * Aperture diameter (m) for the depth of field: 75 mm at f/3. Keep equal to Rain's uAperture so
   * the rain bokeh and the scene defocus match.
   */
  aperture: number;
  /** Max depth-of-field blur radius (full-res pixels). */
  maxCoc: number;
  /**
   * Exposure time in seconds (fixed, like a video camera: 1/50 s = 25p at 180 degrees). The blur
   * covers this much of the motion regardless of the display frame rate. <= 0 uses shutterAngle.
   */
  exposureTime: number;
  /** Shutter angle in degrees, used only when exposureTime <= 0. */
  shutterAngle: number;
  /** Max motion blur length in screen-height units. */
  maxBlur: number;
  /** Exposure multiplier used when autoExposure is off. */
  manualExposure: number;
  /**
   * Centre of the auto-exposure range (exposure multiplier). Auto exposure may only trim within
   * +-autoRangeEV of it, so it never pumps the image (comfort).
   */
  baseExposure: number;
  autoRangeEV: number;
  /** Seconds (time constant) to adapt toward a brighter / darker scene. */
  adaptUp: number;
  adaptDown: number;
  /** Clamp on the exposure multiplier (sensor gain range). */
  minExposure: number;
  maxExposure: number;
  /** Lateral CA strength (per-channel magnification). */
  chromatic: number;
  /**
   * Extra static luma dither in display codes on top of the +-1 code anti-banding dither (0 = none).
   * There is no time-varying or chroma grain any more (it made the image boil).
   */
  grainStrength: number;
  vignetteStrength: number;
  dropRefraction: number;
  /** Unused (kept for settings compatibility). */
  grainSize: number;
  /** Camera white balance gains (linear RGB): a fixed ~4300 K setting under 6500 K-referenced scene colours. */
  whiteBalance: THREE.Vector3;
  /** Sensor black pedestal (display-linear; 0.0022 ~ 7 sRGB codes). */
  blackLevel: number;
  /** Seconds the auto-exposure stays frozen after a lightning flash. */
  flashHold: number;
  /**
   * Camcorder gain-loop reaction to a strike: latency (s) before the gain starts to come down, the
   * deepest dip (EV, <= 0; 0 = off) and its time constant (s). The dip is metered: after the latency
   * the gain comes down by flashDipGain x (the EV the meter sees over the night exposure, less
   * flashDipHeadroom). The first stroke is recorded at the night exposure (it clips); only the later
   * strokes and the frames after are under-exposed, by about as much as the flash overshoots.
   */
  flashLatency: number;
  flashDipEV: number;
  flashDipTau: number;
  flashDipGain: number;
  flashDipHeadroom: number;
  /**
   * Dense spume/spindrift layer over the sea (0..1): extra extinction in the lowest ~10 m on top of
   * the scene's applyFog (total sigma = fogDensity * (1 + 7 exp(-h / 9 m))), toward the same
   * far-field colour, so distant swells melt into the murk instead of standing as a ridge line.
   */
  lowHaze: number;
}

type RT = THREE.WebGLRenderTarget;

/**
 * Camera-footage post chain. Scene -> `hdr` (HalfFloat, 4x MSAA, depth+stencil with a sampleable
 * DepthStencil depth texture) -> motion blur -> depth of field (half-res gather) -> [half-res lamp
 * glow (GlowPass), added in the first bloom level and the composite] -> bloom mip chain
 * -> metering/adaptation -> starburst, lens ghosts, frame average (global veiling glare), lamp glare
 * sources (searchlight / lantern / mast flood flux at the lens x visible fraction of the lamp face, 3x1) -> lens
 * drops -> composite (exposure, ACES, sRGB, CA, vignette, noise, sensor flare, lamp veiling glare
 * PSF) to the screen.
 */
export class Post {
  readonly hdr: THREE.WebGLRenderTarget;
  readonly lens: LensDrops;
  /** Half-resolution lamp glow: add the halo and beam meshes to `glow.scene`; `glow.enabled = false` = full resolution. */
  readonly glow: GlowPass;
  /** Exposure compensation in EV stops (applied on top of auto/manual exposure). */
  exposureCompensation = 0;
  // Comfort-first defaults: a calm, clean image. No grain, chromatic aberration, rolling-shutter
  // tear, ghosts or starburst; a mild vignette, near-neutral white balance, slow narrow
  // auto-exposure, no post-flash black-out. Motion blur / DOF are only switched on by Ultra
  // (Quality.ts), with a short shutter and small CoC.
  readonly settings: PostSettings = {
    bloom: true,
    fxaa: true,
    hazeMix: 0.08,
    motionBlur: false,
    drops: true,
    autoExposure: true,
    grain: false,
    chromaticAberration: false,
    vignette: true,
    grade: true,
    halation: true,
    rollingShutter: false,
    starburst: false,
    ghosts: false,
    lampGlare: 0.3,
    dof: false,
    fogStructure: 0.5,
    flashCurtains: true,
    bloomStrength: 0.07,
    veil: 0.02,
    halationStrength: 0.02,
    starStrength: 0.035,
    starThreshold: 20,
    smearStrength: 1.0,
    focalLength: 0.072,
    ghostStrength: 0,
    ghostThreshold: 25,
    veilGlobal: 0.008,
    aperture: 0.025,
    maxCoc: 4,
    // At most half a display frame of motion (capped again in stageScene), short smear only.
    exposureTime: 1 / 120,
    shutterAngle: 180,
    maxBlur: 0.02,
    manualExposure: 0.75,
    // ~0.9 puts the open sea near sRGB 55-70 and the horizon near 140-150 (5 pm overcast target).
    baseExposure: 0.75,
    autoRangeEV: 0.6,
    adaptUp: 6.0,
    adaptDown: 7.0,
    minExposure: 0.04,
    maxExposure: 2.5,
    chromatic: 0,
    grainStrength: 0,
    vignetteStrength: 1,
    dropRefraction: 0.12,
    grainSize: 1.6,
    whiteBalance: new THREE.Vector3(0.96, 1.0, 1.04),
    blackLevel: 0,
    flashHold: 0.35,
    flashLatency: 0.15,
    // Comfort: no post-flash gain dip (it blacked the frame out after every strike). If re-enabled,
    // keep it >= -0.35 EV; it recovers over ~0.4 s (ADAPT_FRAG).
    flashDipEV: 0,
    flashDipTau: 0.25,
    flashDipGain: 0.6,
    flashDipHeadroom: 1.0,
    lowHaze: 1,
  };
  /** Boat ellipsoid (anchor-local) for the anchored motion blur region. */
  readonly anchorCenter = new THREE.Vector3(0, 3.6, 0);
  readonly anchorHalf = new THREE.Vector3(3.6, 7.2, 9.2);

  private readonly renderer: THREE.WebGLRenderer;
  /** Render size of the scene and every internal target (output size x internal scale). */
  private width = 1;
  private height = 1;
  /** Size of the canvas the last pass writes to. */
  private outWidth = 1;
  private outHeight = 1;
  private internalScale = 1;
  private readonly mbRT: RT;
  private readonly fogRT: RT;
  private readonly down: RT[] = [];
  private readonly up: RT[] = [];
  private readonly lumRT: RT;
  private readonly starRT: RT;
  private readonly ghostRT: RT;
  private readonly avgRT: RT;
  private readonly lampRT: RT;
  private readonly dofPrepRT: RT;
  private readonly dofTileRT: RT;
  private readonly dofHalfRT: RT;
  /** Full-res result of motion blur + murk + depth of field (split render: the backdrop source). */
  private readonly preRT: RT;
  /** Tone-mapped LDR composite (sRGB-encoded, luma in A) for the FXAA pass. */
  private readonly ldrRT: RT;
  private readonly fxaaMat: THREE.ShaderMaterial;
  private flashTimer = 0;
  /** Seconds since the current flash rose (gain-loop latency). */
  private flashAge = 1e9;
  /** renderPre() ran for this frame: render() starts from the FX-composited hdr. */
  private preDone = false;
  private readonly adapt: RT[];
  private adaptIdx = 0;
  private frame = 0;
  private hasPrev = false;
  /** Motion-blur history is valid (cleared on resize: the projection changed). */
  private mbHistory = false;

  private readonly scene = new THREE.Scene();
  private readonly cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly quad: THREE.Mesh;
  private readonly mbMat: THREE.ShaderMaterial;
  private readonly fogMat: THREE.ShaderMaterial;
  private readonly downMat: THREE.ShaderMaterial;
  private readonly upMat: THREE.ShaderMaterial;
  private readonly lumMat: THREE.ShaderMaterial;
  private readonly adaptMat: THREE.ShaderMaterial;
  private readonly compMat: THREE.ShaderMaterial;
  private readonly starMat: THREE.ShaderMaterial;
  private readonly ghostMat: THREE.ShaderMaterial;
  private readonly avgMat: THREE.ShaderMaterial;
  private readonly lampMat: THREE.ShaderMaterial;
  private readonly dofPrepMat: THREE.ShaderMaterial;
  private readonly dofTileMat: THREE.ShaderMaterial;
  private readonly dofGatherMat: THREE.ShaderMaterial;
  private readonly dofResolveMat: THREE.ShaderMaterial;
  private readonly backdropMat: THREE.ShaderMaterial;
  /**
   * Split render: a full-screen triangle on FX_LAYER (add it to the scene once) that writes the
   * motion-blurred, murk-modulated, depth-of-field image back into `hdr` before the FX layer is drawn
   * over it with the opaque depth intact. See renderPre().
   */
  readonly backdrop: THREE.Mesh;

  private readonly viewProj = new THREE.Matrix4();
  private readonly prevViewProj = new THREE.Matrix4();
  private readonly invViewProj = new THREE.Matrix4();
  private readonly prevAnchor = new THREE.Matrix4();
  private readonly anchorInv = new THREE.Matrix4();
  private readonly anchorDelta = new THREE.Matrix4();
  private hadAnchor = false;
  private readonly readBuf = new Float32Array(4);
  private readonly tmpV = new THREE.Vector3();
  private readonly lampUv = new THREE.Vector4();
  private readonly lampInfo = new THREE.Vector4();
  /** Mast work flood: screen uv (xy), view depth (z), face radius (w). */
  private readonly lampAux = new THREE.Vector4();

  constructor(renderer: THREE.WebGLRenderer, w: number, h: number) {
    this.renderer = renderer;
    const depthTexture = new THREE.DepthTexture(w, h);
    depthTexture.format = THREE.DepthStencilFormat;
    depthTexture.type = THREE.UnsignedInt248Type;
    depthTexture.minFilter = THREE.NearestFilter;
    depthTexture.magFilter = THREE.NearestFilter;
    this.hdr = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      samples: 4,
      depthBuffer: true,
      stencilBuffer: true,
      depthTexture,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      generateMipmaps: false,
    });

    const colorOpts = {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    };
    this.mbRT = new THREE.WebGLRenderTarget(w, h, colorOpts);
    this.preRT = new THREE.WebGLRenderTarget(w, h, colorOpts);
    this.ldrRT = new THREE.WebGLRenderTarget(w, h, { ...colorOpts, type: THREE.UnsignedByteType });
    this.fogRT = new THREE.WebGLRenderTarget(w, h, colorOpts);
    for (let i = 0; i < BLOOM_LEVELS; i++) {
      this.down.push(new THREE.WebGLRenderTarget(1, 1, colorOpts));
      this.up.push(new THREE.WebGLRenderTarget(1, 1, colorOpts));
    }
    this.starRT = new THREE.WebGLRenderTarget(1, 1, colorOpts);
    this.ghostRT = new THREE.WebGLRenderTarget(1, 1, colorOpts);
    this.avgRT = new THREE.WebGLRenderTarget(1, 1, { ...colorOpts, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    this.dofPrepRT = new THREE.WebGLRenderTarget(1, 1, colorOpts);
    this.lampRT = new THREE.WebGLRenderTarget(3, 1, {
      ...colorOpts, type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
    });
    this.dofTileRT = new THREE.WebGLRenderTarget(1, 1, colorOpts);
    this.dofHalfRT = new THREE.WebGLRenderTarget(1, 1, colorOpts);
    this.lumRT = new THREE.WebGLRenderTarget(LUM_SIZE, LUM_SIZE, {
      ...colorOpts,
      minFilter: THREE.LinearMipmapLinearFilter,
      generateMipmaps: true,
    });
    const adaptOpts = {
      type: THREE.FloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    };
    this.adapt = [new THREE.WebGLRenderTarget(1, 1, adaptOpts), new THREE.WebGLRenderTarget(1, 1, adaptOpts)];

    this.glow = new GlowPass(depthTexture, FX_LAYER);

    const mk = (frag: string, uniforms: Record<string, THREE.IUniform>, vert = FS_VERT): THREE.ShaderMaterial =>
      new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        uniforms,
        vertexShader: vert,
        fragmentShader: frag,
        depthTest: false,
        depthWrite: false,
        blending: THREE.NoBlending,
      });

    this.mbMat = mk(MOTION_BLUR_FRAG, {
      tColor: { value: this.hdr.texture },
      tDepth: { value: depthTexture },
      invViewProj: { value: this.invViewProj },
      prevViewProj: { value: this.prevViewProj },
      anchorInv: { value: this.anchorInv },
      anchorDelta: { value: this.anchorDelta },
      anchorCenter: { value: this.anchorCenter },
      anchorHalf: { value: this.anchorHalf },
      anchorOn: { value: 0 },
      shutter: { value: 0.5 },
      maxBlur: { value: 0.045 },
      resolution: { value: new THREE.Vector2(w, h) },
      cameraNear: { value: 0.1 },
      cameraFar: { value: 1000 },
      frameIndex: { value: 0 },
    });
    this.fogMat = mk(FOG_FRAG, {
      // Live lighting values (shared uniform objects): fog colour/density, wind, time, lightning.
      ...(lighting as unknown as Record<string, THREE.IUniform>),
      tColor: { value: null },
      tDepth: { value: depthTexture },
      invViewProj: { value: this.invViewProj },
      camPos: { value: new THREE.Vector3() },
      fogStruct: { value: 1 },
      lowHaze: { value: 1 },
      curtainOn: { value: 1 },
      frameIndex: { value: 0 },
    });
    this.downMat = mk(DOWNSAMPLE_FRAG, {
      tSrc: { value: null },
      srcTexel: { value: new THREE.Vector2() },
      karis: { value: 0 },
      tGlow: { value: this.glow.texture },
      glowOn: { value: 0 },
    });
    this.upMat = mk(UPSAMPLE_FRAG, {
      tLow: { value: null },
      tCur: { value: null },
      lowTexel: { value: new THREE.Vector2() },
      radius: { value: 1 },
      scatter: { value: 0.62 },
    });
    this.lumMat = mk(LUM_FRAG, {
      tSrc: { value: null },
      srcTexel: { value: new THREE.Vector2() },
    });
    this.adaptMat = mk(ADAPT_FRAG, {
      tLum: { value: this.lumRT.texture },
      tPrev: { value: null },
      dt: { value: 0.016 },
      tauUp: { value: 0.3 },
      tauDown: { value: 2 },
      minLogLum: { value: Math.log(0.002) },
      maxLogLum: { value: Math.log(20) },
      minExposure: { value: 0.04 },
      maxExposure: { value: 7 },
      compensation: { value: 0 },
      manualExposure: { value: 0 },
      reset: { value: 1 },
      gate: { value: 0 },
      dipArm: { value: 0 },
      dipHold: { value: 0 },
      dipMax: { value: 0 },
      dipTau: { value: 0.25 },
      dipGain: { value: 0.6 },
      dipHeadroom: { value: 1 },
    });
    this.starMat = mk(STAR_FRAG, {
      tSrc: { value: null },
      tAdapt: { value: null },
      srcTexel: { value: new THREE.Vector2() },
      threshold: { value: 6 },
      aspect: { value: w / Math.max(h, 1) },
      rot: { value: 0.2 },
      nDirs: { value: 3 },
      stepPx: { value: 2 },
      decayK: { value: 0.1 },
      decayR: { value: 0.35 },
      taps: { value: 24 },
    });
    this.ghostMat = mk(GHOST_FRAG, {
      tSrc: { value: null },
      tAdapt: { value: null },
      srcTexel: { value: new THREE.Vector2() },
      threshold: { value: 3 },
      aspect: { value: w / Math.max(h, 1) },
      rot: { value: 0.2 },
    });
    this.avgMat = mk(AVG_FRAG, { tSrc: { value: null } });
    this.lampMat = mk(LAMP_GLARE_FRAG, {
      ...(lighting as unknown as Record<string, THREE.IUniform>),
      tDepth: { value: depthTexture },
      camPos: { value: new THREE.Vector3() },
      lowHaze: { value: 1 },
      lampUv: { value: this.lampUv },
      lampInfo: { value: this.lampInfo },
      lampAux: { value: this.lampAux },
      aspect: { value: w / Math.max(h, 1) },
      cameraNear: { value: 0.1 },
      cameraFar: { value: 1000 },
    });
    const dofCommon = (): Record<string, THREE.IUniform> => ({
      cameraNear: { value: 0.1 },
      cameraFar: { value: 1000 },
      cocScale: { value: 1 },
      focusDist: { value: 50 },
      maxCoc: { value: 12 },
    });
    this.dofPrepMat = mk(DOF_PREP_FRAG, {
      ...dofCommon(),
      tColor: { value: null },
      tDepth: { value: depthTexture },
      srcTexel: { value: new THREE.Vector2() },
    });
    this.dofTileMat = mk(DOF_TILE_FRAG, {
      tPrep: { value: this.dofPrepRT.texture },
      prepTexel: { value: new THREE.Vector2() },
    });
    this.dofGatherMat = mk(DOF_GATHER_FRAG, {
      tPrep: { value: this.dofPrepRT.texture },
      tTile: { value: this.dofTileRT.texture },
      fullTexel: { value: new THREE.Vector2() },
      frameIndex: { value: 0 },
    });
    this.dofResolveMat = mk(DOF_RESOLVE_FRAG, {
      ...dofCommon(),
      tColor: { value: null },
      tDof: { value: this.dofHalfRT.texture },
      tDepth: { value: depthTexture },
      dofOn: { value: 0 },
    });
    this.backdropMat = mk(BACKDROP_FRAG, { tSrc: { value: this.preRT.texture } });
    this.backdrop = new THREE.Mesh(fullscreenTriangle(), this.backdropMat);
    this.backdrop.frustumCulled = false;
    this.backdrop.renderOrder = -1e9;
    this.backdrop.layers.set(FX_LAYER);
    this.backdrop.name = 'PostBackdrop';
    this.backdrop.add(this.glow.fullRes);
    this.compMat = mk(COMPOSITE_FRAG, {
      tScene: { value: this.hdr.texture },
      tBloom: { value: null },
      tSoft: { value: null },
      tWide: { value: null },
      tStar: { value: this.starRT.texture },
      ...dofCommon(),
      tDof: { value: this.dofHalfRT.texture },
      tDepth: { value: depthTexture },
      dofOn: { value: 0 },
      tGlow: { value: this.glow.texture },
      glowOn: { value: 0 },
      tGlowNear: { value: this.glow.nearTexture },
      invDepth: { value: this.glow.invDepth },
      tGhost: { value: this.ghostRT.texture },
      tAvg: { value: this.avgRT.texture },
      ghostAmount: { value: 0 },
      veilGlobal: { value: 0 },
      tAdapt: { value: null },
      tHaze: { value: null },
      hazeMix: { value: 0 },
      lumaAlpha: { value: 0 },
      tDrops: { value: null },
      dropTexel: { value: new THREE.Vector2(1, 1) },
      resolution: { value: new THREE.Vector2(w, h) },
      bloomStrength: { value: 0.045 },
      veil: { value: 0.012 },
      halation: { value: 0.05 },
      starAmount: { value: 0 },
      caAmount: { value: 0.0028 },
      vignetteAmount: { value: 1 },
      grainAmount: { value: 0 },
      gradeAmount: { value: 1 },
      whiteBalance: { value: new THREE.Vector3(1, 1, 1) },
      blackLevel: { value: 0 },
      dropsOn: { value: 1 },
      dropRefraction: { value: 0.12 },
      wetness: { value: 0 },
      tLampGlare: { value: this.lampRT.texture },
      lampUv: { value: this.lampUv },
      lampAux: { value: this.lampAux },
      lampGlare: { value: 1 },
      radPerUv: { value: 0.28 },
    }, COMPOSITE_VERT);

    this.fxaaMat = mk(FXAA_FRAG, {
      tSrc: { value: this.ldrRT.texture },
      texel: { value: new THREE.Vector2(1 / w, 1 / h) },
    });

    this.quad = new THREE.Mesh(fullscreenTriangle(), this.compMat);
    this.quad.frustumCulled = false;
    this.scene.add(this.quad);

    this.lens = new LensDrops();
    this.setSize(w, h);
  }

  /** Output (canvas) size. The scene is rendered at this size times the internal scale. */
  setSize(w: number, h: number): void {
    this.outWidth = Math.max(1, Math.floor(w));
    this.outHeight = Math.max(1, Math.floor(h));
    this.resizeTargets();
  }

  /**
   * Renders the scene and every internal pass at `s` (0.25..1) times the output size; the last pass
   * scales it up, so the canvas never changes size. Re-allocates the targets: change it rarely.
   */
  setInternalScale(s: number): void {
    s = Math.min(1, Math.max(0.25, s));
    if (s === this.internalScale) return;
    this.internalScale = s;
    this.resizeTargets();
  }

  /** Width and height the scene is actually rendered at (pixels), for effects sized in pixels. */
  get renderWidth(): number {
    return this.width;
  }

  get renderHeight(): number {
    return this.height;
  }

  private resizeTargets(): void {
    this.mbHistory = false;
    const w = Math.max(1, Math.round(this.outWidth * this.internalScale));
    const h = Math.max(1, Math.round(this.outHeight * this.internalScale));
    this.width = w;
    this.height = h;
    this.hdr.setSize(w, h);
    const dt = this.hdr.depthTexture;
    if (dt) {
      dt.image.width = w;
      dt.image.height = h;
    }
    this.mbRT.setSize(w, h);
    this.preRT.setSize(w, h);
    this.ldrRT.setSize(w, h);
    (this.fxaaMat.uniforms.texel.value as THREE.Vector2).set(1 / w, 1 / h);
    this.fogRT.setSize(w, h);
    let lw = w;
    let lh = h;
    for (let i = 0; i < BLOOM_LEVELS; i++) {
      lw = Math.max(1, lw >> 1);
      lh = Math.max(1, lh >> 1);
      this.down[i].setSize(lw, lh);
      this.up[i].setSize(lw, lh);
    }
    this.starRT.setSize(this.down[0].width, this.down[0].height);
    this.ghostRT.setSize(this.down[1].width, this.down[1].height);
    this.starMat.uniforms.aspect.value = w / h;
    this.ghostMat.uniforms.aspect.value = w / h;
    this.lampMat.uniforms.aspect.value = w / h;
    const hw = Math.max(1, Math.ceil(w / 2));
    const hh = Math.max(1, Math.ceil(h / 2));
    this.dofPrepRT.setSize(hw, hh);
    this.dofHalfRT.setSize(hw, hh);
    this.dofTileRT.setSize(Math.max(1, Math.ceil(hw / 8)), Math.max(1, Math.ceil(hh / 8)));
    (this.dofPrepMat.uniforms.srcTexel.value as THREE.Vector2).set(1 / w, 1 / h);
    (this.dofTileMat.uniforms.prepTexel.value as THREE.Vector2).set(1 / hw, 1 / hh);
    (this.dofGatherMat.uniforms.fullTexel.value as THREE.Vector2).set(1 / w, 1 / h);
    (this.mbMat.uniforms.resolution.value as THREE.Vector2).set(w, h);
    (this.compMat.uniforms.resolution.value as THREE.Vector2).set(w, h);
    this.lens.setSize(w, h);
    this.glow.setSize(w, h);
  }

  /**
   * Split render, step 1 of 2. Call after the opaque world (camera layer 0) has been rendered into
   * `hdr`: runs motion blur, the structured murk and depth of field on it and leaves the result in
   * an internal target that `backdrop` draws. Then render the FX layer into `hdr` (camera layers =
   * FX_LAYER, no clear: the backdrop overwrites the colour first, the opaque depth stays for the
   * depth test) and call render(), which picks up from there (bloom, metering, lens, composite).
   * Without renderPre(), render() runs the whole chain on `hdr` as before.
   */
  renderPre(dt: number, camera: THREE.PerspectiveCamera, opts: PostRenderOptions): void {
    const r = this.renderer;
    const prevAutoClear = r.autoClear;
    r.autoClear = false;
    this.frame = (this.frame + 1) % 65536;
    const src = this.stageScene(dt, camera, opts);
    if (this.dofActive || src === this.hdr.texture) {
      const u = this.dofResolveMat.uniforms;
      u.tColor.value = src;
      u.dofOn.value = this.dofActive ? 1 : 0;
      this.pass(this.dofResolveMat, this.preRT);
      this.backdropMat.uniforms.tSrc.value = this.preRT.texture;
    } else {
      // Without depth of field the resolve is a plain copy: the backdrop reads the stage's own target.
      // (Never hdr itself, which the backdrop is drawn into: that case takes the copy above.)
      this.backdropMat.uniforms.tSrc.value = src;
    }
    this.preDone = true;
    r.autoClear = prevAutoClear;
  }

  /**
   * Renders the full chain from `hdr` to the screen (render target null).
   * Call after the scene has been rendered into `hdr` with `camera` (or after renderPre() and the
   * FX layer pass).
   */
  render(dt: number, camera: THREE.PerspectiveCamera, opts: PostRenderOptions): void {
    const r = this.renderer;
    const s = this.settings;
    const prevAutoClear = r.autoClear;
    r.autoClear = false;
    let src: THREE.Texture;
    let dofOn: boolean;
    if (this.preDone) {
      // Motion blur, murk and depth of field are already in hdr (under the FX layer).
      src = this.hdr.texture;
      dofOn = false;
    } else {
      this.frame = (this.frame + 1) % 65536;
      src = this.stageScene(dt, camera, opts);
      dofOn = this.dofActive;
    }
    this.preDone = false;
    const anchor = opts.anchor;

    // ---- 1c. half-res lamp glow (nothing below draws into hdr, so its depth is free to read) ----
    if (!this.glow.ready) this.glow.render(r, camera);
    const glowOn = this.glow.ready;
    this.glow.ready = false;

    // ---- 2. bloom downsample chain ----
    const dm = this.downMat.uniforms;
    let srcW = this.width;
    let srcH = this.height;
    for (let i = 0; i < BLOOM_LEVELS; i++) {
      dm.tSrc.value = i === 0 ? src : this.down[i - 1].texture;
      (dm.srcTexel.value as THREE.Vector2).set(1 / srcW, 1 / srcH);
      // No Karis firefly weighting during a flash: it would throw away most of the bolt core's
      // energy (a 2-3 px line of extreme radiance) before the bloom spreads it into its halo.
      dm.karis.value = i === 0 && opts.flash < 0.02 ? 1 : 0;
      dm.glowOn.value = i === 0 && glowOn ? 1 : 0;
      this.pass(this.downMat, this.down[i]);
      srcW = this.down[i].width;
      srcH = this.down[i].height;
    }
    // ---- 3. upsample (energy conserving: each level = mix(down_i, tent(up_i+1))) ----
    const um = this.upMat.uniforms;
    const last = BLOOM_LEVELS - 1;
    for (let i = last - 1; i >= 0; i--) {
      const low = i === last - 1 ? this.down[last] : this.up[i + 1];
      um.tLow.value = low.texture;
      um.tCur.value = this.down[i].texture;
      (um.lowTexel.value as THREE.Vector2).set(1 / low.width, 1 / low.height);
      this.pass(this.upMat, this.up[i]);
    }

    // ---- 4. metering + adaptation ----
    const meterSrc = this.down[2];
    this.lumMat.uniforms.tSrc.value = meterSrc.texture;
    (this.lumMat.uniforms.srcTexel.value as THREE.Vector2).set(1 / meterSrc.width, 1 / meterSrc.height);
    this.pass(this.lumMat, this.lumRT); // three regenerates the mip chain after rendering
    const prev = this.adapt[this.adaptIdx];
    this.adaptIdx ^= 1;
    const cur = this.adapt[this.adaptIdx];
    const am = this.adaptMat.uniforms;
    am.tPrev.value = prev.texture;
    am.dt.value = Math.min(Math.max(dt, 0), 0.1);
    am.tauUp.value = s.adaptUp;
    am.tauDown.value = s.adaptDown;
    // Comfort: auto exposure only trims within +-autoRangeEV of the base exposure (no pumping).
    const range = Math.pow(2, Math.max(s.autoRangeEV, 0));
    am.minExposure.value = Math.max(s.minExposure, s.baseExposure / range);
    am.maxExposure.value = Math.min(s.maxExposure, s.baseExposure * range);
    {
      // The gain loop reacts to a strike only after its latency (a few frames): the first return
      // stroke is recorded at the frozen night exposure and clips; the metered dip (ADAPT_FRAG) then
      // builds over ~0.25 s (later strokes and the frames after come out under-exposed) and recovers
      // over ~0.7 s once the strike is over.
      const dtc = Math.min(Math.max(dt, 0), 0.1);
      if (opts.flash > 0.08 && this.flashAge > 1e8) this.flashAge = 0;
      else if (this.flashAge < 1e8) this.flashAge += dtc;
      // A new strike can re-trigger the latency once the previous one has fully released.
      if (this.flashTimer <= 0 && opts.flash < 0.02 && this.flashAge > s.flashLatency) this.flashAge = 1e9;
      am.dipArm.value = this.flashAge < 1e8 && this.flashAge > s.flashLatency ? 1 : 0;
      // Comfort: never deeper than -0.35 EV.
    am.dipMax.value = s.autoExposure ? Math.min(Math.max(s.flashDipEV, -0.35), 0) : 0;
      am.dipTau.value = s.flashDipTau;
      am.dipGain.value = s.flashDipGain;
      am.dipHeadroom.value = s.flashDipHeadroom;
    }
    am.compensation.value = this.exposureCompensation;
    am.manualExposure.value = s.autoExposure ? 0 : s.manualExposure;
    am.reset.value = this.hasPrev ? 0 : 1;
    // Flash rejection: freeze the exposure while lightning lights the scene and briefly after.
    if (opts.flash > 0.02) this.flashTimer = s.flashHold;
    else this.flashTimer = Math.max(0, this.flashTimer - Math.max(dt, 0));
    am.gate.value = this.flashTimer > 0 ? 1 : 0;
    am.dipHold.value = this.flashTimer > 0 ? 1 : 0;
    this.pass(this.adaptMat, cur);

    // ---- 4b. line glare (needs this frame's exposure): iris spikes stopped down, else a wet-film streak ----
    const fNum = s.focalLength / Math.max(s.aperture, 1e-4);
    const spikes = fNum >= 5.6;
    const wetK = this.lens.enabled && s.drops ? smoothstep(0.03, 0.25, this.lens.wetness) : 0;
    const starGain = spikes ? s.starStrength : s.starStrength * s.smearStrength * wetK;
    const starOn = s.bloom && s.starburst && starGain > 1e-5;
    if (starOn) {
      const sm = this.starMat.uniforms;
      sm.tSrc.value = this.down[0].texture;
      sm.tAdapt.value = cur.texture;
      (sm.srcTexel.value as THREE.Vector2).set(1 / this.down[0].width, 1 / this.down[0].height);
      sm.threshold.value = s.starThreshold;
      if (spikes) {
        sm.nDirs.value = 3;
        sm.rot.value = 0.2;
        sm.stepPx.value = 2;
        sm.decayK.value = 0.1;
        sm.decayR.value = 0.35;
        sm.taps.value = 24;
      } else {
        sm.nDirs.value = 1;
        sm.rot.value = this.lens.streakAngle;
        sm.stepPx.value = 3;
        sm.decayK.value = 0.04;
        sm.decayR.value = 0.15;
        sm.taps.value = 32;
      }
      this.pass(this.starMat, this.starRT);
    }

    // ---- 4c. lens ghosts + frame average for the global veiling glare ----
    const ghostsOn = s.bloom && s.ghosts && s.ghostStrength > 0;
    if (ghostsOn) {
      const gm = this.ghostMat.uniforms;
      gm.tSrc.value = this.down[2].texture;
      gm.tAdapt.value = cur.texture;
      (gm.srcTexel.value as THREE.Vector2).set(1 / this.down[2].width, 1 / this.down[2].height);
      gm.threshold.value = s.ghostThreshold;
      this.pass(this.ghostMat, this.ghostRT);
    }
    const veilOn = s.bloom && s.veilGlobal > 0;
    if (veilOn) {
      this.avgMat.uniforms.tSrc.value = this.down[5].texture;
      this.pass(this.avgMat, this.avgRT);
    }

    // ---- 4d. lamp veiling glare sources (flux at the lens x visible fraction of the lamp face) ----
    const lampOn = s.bloom && s.lampGlare > 0;
    if (lampOn) {
      const focalPx = camera.projectionMatrix.elements[5] * 0.5; // uv (y) units per unit tan
      this.projectLamp(camera, lighting.spotPos.value, 0, 0.22 * focalPx);
      this.projectLamp(camera, lighting.lanternPos.value, 1, 0.12 * focalPx);
      // The two flood heads sit 1.6 m apart around floodPos: a face disc spanning both.
      this.projectLamp(camera, lighting.floodPos.value, 2, 0.85 * focalPx);
      const lm = this.lampMat.uniforms;
      (lm.camPos.value as THREE.Vector3).setFromMatrixPosition(camera.matrixWorld);
      lm.lowHaze.value = s.lowHaze;
      lm.cameraNear.value = camera.near;
      lm.cameraFar.value = camera.far;
      this.pass(this.lampMat, this.lampRT);
    }

    // ---- 5. lens drops ----
    const dropsOn = s.drops && this.lens.enabled;
    // A dry lens has nothing to draw or refract; `dropsOn` still drives the wetness.
    let dropTaps = false;
    if (dropsOn) {
      this.lens.update(dt, camera, opts.windDir, opts.rain);
      dropTaps = !this.lens.dry;
      if (dropTaps) this.lens.render(r);
    }

    // ---- 6. composite to screen ----
    const cm = this.compMat.uniforms;
    cm.tScene.value = src;
    cm.tBloom.value = this.up[0].texture;
    cm.tSoft.value = this.down[1].texture;
    cm.tWide.value = this.up[4].texture;
    cm.tAdapt.value = cur.texture;
    cm.tHaze.value = this.up[3].texture;
    cm.hazeMix.value = s.bloom ? Math.min(Math.max(s.hazeMix, 0), 0.3) : 0;
    cm.tDrops.value = this.lens.target.texture;
    (cm.dropTexel.value as THREE.Vector2).set(1 / this.lens.target.width, 1 / this.lens.target.height);
    cm.bloomStrength.value = s.bloom ? s.bloomStrength : 0;
    cm.veil.value = s.bloom ? s.veil : 0;
    cm.halation.value = s.halation ? s.halationStrength : 0;
    cm.starAmount.value = starOn ? starGain : 0;
    cm.dofOn.value = dofOn ? 1 : 0;
    cm.glowOn.value = glowOn ? 1 : 0;
    cm.ghostAmount.value = ghostsOn ? s.ghostStrength : 0;
    cm.veilGlobal.value = veilOn ? s.veilGlobal : 0;
    cm.caAmount.value = s.chromaticAberration ? s.chromatic : 0;
    cm.vignetteAmount.value = s.vignette ? s.vignetteStrength : 0;
    cm.grainAmount.value = s.grain ? Math.min(s.grainStrength, 1) : 0;
    cm.gradeAmount.value = s.grade ? 1 : 0;
    (cm.whiteBalance.value as THREE.Vector3).copy(s.whiteBalance);
    cm.blackLevel.value = s.blackLevel;
    cm.dropsOn.value = dropTaps ? 1 : 0;
    cm.dropRefraction.value = s.dropRefraction;
    // (Rolling-shutter tear removed for comfort: s.rollingShutter is ignored.)
    cm.wetness.value = dropsOn ? this.lens.wetness : 0;
    cm.lampGlare.value = lampOn ? s.lampGlare : 0;
    cm.radPerUv.value = 2 / camera.projectionMatrix.elements[5];
    if (s.fxaa) {
      // Composite into an LDR target (luma in A), then edge AA to the screen.
      cm.lumaAlpha.value = 1;
      this.pass(this.compMat, this.ldrRT);
      this.pass(this.fxaaMat, null);
    } else {
      cm.lumaAlpha.value = 0;
      this.pass(this.compMat, null);
    }

    // ---- history ----
    this.prevViewProj.copy(this.viewProj);
    if (anchor) this.prevAnchor.copy(anchor);
    this.hadAnchor = !!anchor;
    this.hasPrev = true;
    this.mbHistory = true;
    r.autoClear = prevAutoClear;
  }

  private dofActive = false;

  /** Velocity matrices, motion blur, structured murk and depth of field (gather only). */
  private stageScene(dt: number, camera: THREE.PerspectiveCamera, opts: PostRenderOptions): THREE.Texture {
    const s = this.settings;
    // ---- matrices for velocity reconstruction ----
    camera.updateMatrixWorld();
    this.viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.invViewProj.copy(this.viewProj).invert();
    if (!this.hasPrev || !this.mbHistory) this.prevViewProj.copy(this.viewProj);
    const anchor = opts.anchor;
    if (anchor) {
      if (!this.hadAnchor) this.prevAnchor.copy(anchor);
      this.anchorInv.copy(anchor).invert();
      this.anchorDelta.multiplyMatrices(this.prevAnchor, this.anchorInv);
    }

    // ---- 1. motion blur ----
    let src: THREE.Texture = this.hdr.texture;
    if (s.motionBlur && dt > 0 && this.hasPrev) {
      const u = this.mbMat.uniforms;
      u.anchorOn.value = anchor ? 1 : 0;
      // Fraction of the frame-to-frame motion the shutter is open for. Comfort: never more than half
      // a display frame (was up to 1.5 frames), and a short maximum length, so camera motion does not
      // smear the whole frame.
      const shutter = s.exposureTime > 0 ? s.exposureTime / Math.max(dt, 1e-3) : s.shutterAngle / 360;
      u.shutter.value = Math.min(shutter, 0.5);
      u.maxBlur.value = Math.min(s.maxBlur, 0.02);
      u.cameraNear.value = camera.near;
      u.cameraFar.value = camera.far;
      u.frameIndex.value = this.frame;
      this.pass(this.mbMat, this.mbRT);
      src = this.mbRT.texture;
    }

    // ---- 1a. structured murk, spume layer + lightning-lit rain curtains (before the lens) ----
    if (s.fogStructure > 0 || s.flashCurtains || s.lowHaze > 0) {
      const u = this.fogMat.uniforms;
      u.tColor.value = src;
      (u.camPos.value as THREE.Vector3).setFromMatrixPosition(camera.matrixWorld);
      u.fogStruct.value = s.fogStructure;
      u.lowHaze.value = s.lowHaze;
      u.curtainOn.value = s.flashCurtains ? 1 : 0;
      u.frameIndex.value = this.frame;
      this.pass(this.fogMat, this.fogRT);
      src = this.fogRT.texture;
    }

    const dofOn = s.dof && opts.focus !== undefined && s.aperture > 0;
    this.dofActive = dofOn;
    // ---- 1b. depth of field (thin lens; same aperture as the rain's defocus) ----
    if (dofOn) {
      // CoC radius (full-res px) = 0.5 * A * focalPx * |1/z - 1/s|.
      const focalPx = camera.projectionMatrix.elements[5] * 0.5 * this.height;
      const focus = Math.max(opts.focus ?? 50, 1);
      for (let k = 0; k < 3; k++) {
        const u = (k === 0 ? this.dofPrepMat : k === 1 ? this.compMat : this.dofResolveMat).uniforms;
        u.cameraNear.value = camera.near;
        u.cameraFar.value = camera.far;
        u.cocScale.value = 0.5 * s.aperture * focalPx;
        u.focusDist.value = focus;
        u.maxCoc.value = Math.min(s.maxCoc, 4); // comfort: small defocus only
      }
      this.dofPrepMat.uniforms.tColor.value = src;
      this.pass(this.dofPrepMat, this.dofPrepRT);
      this.pass(this.dofTileMat, this.dofTileRT);
      this.dofGatherMat.uniforms.frameIndex.value = this.frame;
      this.pass(this.dofGatherMat, this.dofHalfRT);
      // Blended back at full res (composite, or the split render's resolve pass).
    }
    return src;
  }

  /** MSAA samples of the HDR scene target (quality). */
  get samples(): number {
    return this.hdr.samples;
  }

  /**
   * Changes the HDR target's MSAA sample count live (0 = off; quality). The target and its depth
   * texture are re-allocated on the next render.
   */
  setSamples(n: number): void {
    n = Math.max(0, Math.round(n));
    if (n === this.hdr.samples) return;
    this.hdr.samples = n;
    this.hdr.dispose(); // three re-creates the framebuffers (and the depth texture) lazily
    this.mbHistory = false;
  }

  /**
   * The chain's full-screen materials on throw-away meshes, for the shader warm-up. `first`: what every
   * frame draws into a target; `screen`: what draws to the canvas (three.js compiles that differently);
   * `later`: what a wet lens or the Ultra level adds. (Starburst and ghosts are off on every level.)
   */
  warmScenes(): { first: THREE.Scene; screen: THREE.Scene; later: THREE.Scene } {
    const make = (mats: THREE.Material[]): THREE.Scene => {
      const s = new THREE.Scene();
      for (const m of mats) s.add(new THREE.Mesh(this.quad.geometry, m));
      return s;
    };
    return {
      first: make([
        this.fogMat, this.downMat, this.upMat, this.lumMat, this.adaptMat, this.avgMat, this.lampMat, this.compMat,
        ...this.glow.materials,
      ]),
      screen: make([this.fxaaMat]),
      later: make([
        this.mbMat, this.dofPrepMat, this.dofTileMat, this.dofGatherMat, this.dofResolveMat, ...this.lens.materials,
      ]),
    };
  }

  /** Forget history (camera cut / teleport): no blur this frame, exposure snaps to the scene. */
  reset(): void {
    this.hasPrev = false;
  }

  /**
   * Debug only (GPU readback, stalls the pipeline): current adapted state.
   * Returns [adapted log luminance, exposure multiplier, measured log luminance, flash gain dip (EV)].
   */
  readExposure(): Float32Array {
    this.renderer.readRenderTargetPixels(this.adapt[this.adaptIdx], 0, 0, 1, 1, this.readBuf);
    return this.readBuf;
  }

  dispose(): void {
    this.hdr.depthTexture?.dispose();
    this.hdr.dispose();
    this.mbRT.dispose();
    this.fogRT.dispose();
    for (const t of this.down) t.dispose();
    for (const t of this.up) t.dispose();
    this.lumRT.dispose();
    this.starRT.dispose();
    for (const t of [this.ldrRT, this.ghostRT, this.avgRT, this.lampRT, this.preRT, this.dofPrepRT, this.dofTileRT, this.dofHalfRT]) t.dispose();
    for (const t of this.adapt) t.dispose();
    this.lens.dispose();
    this.glow.dispose();
    this.quad.geometry.dispose();
    for (const m of [this.mbMat, this.fogMat, this.downMat, this.upMat, this.lumMat, this.adaptMat, this.compMat, this.starMat, this.ghostMat, this.avgMat, this.lampMat,
      this.dofPrepMat, this.dofTileMat, this.dofGatherMat, this.dofResolveMat, this.backdropMat, this.fxaaMat]) m.dispose();
    this.backdrop.geometry.dispose();
  }

  /**
   * Screen uv and view depth of a lamp for the glare pass; `faceR` = face radius * focal (uv units
   * at 1 m). Depth <= 0 marks a lamp behind the camera.
   */
  private projectLamp(camera: THREE.PerspectiveCamera, p: THREE.Vector3, slot: 0 | 1 | 2, faceR: number): void {
    const v = this.tmpV.copy(p).applyMatrix4(camera.matrixWorldInverse);
    const z = -v.z;
    const uvs = this.lampUv;
    const info = this.lampInfo;
    const aux = this.lampAux;
    if (z <= camera.near) {
      if (slot === 0) { info.x = 0; uvs.x = -9; uvs.y = -9; } else if (slot === 1) { info.y = 0; uvs.z = -9; uvs.w = -9; } else { aux.set(-9, -9, 0, 0); }
      return;
    }
    v.applyMatrix4(camera.projectionMatrix);
    const u = v.x * 0.5 + 0.5;
    const w = v.y * 0.5 + 0.5;
    // At least ~1.5 px so the depth taps straddle the lamp's own pixels.
    const r = Math.max(faceR / z, 1.5 / this.height);
    if (slot === 0) { uvs.x = u; uvs.y = w; info.x = z; info.z = r; } else if (slot === 1) { uvs.z = u; uvs.w = w; info.y = z; info.w = r; } else { aux.set(u, w, z, r); }
  }

  private pass(mat: THREE.ShaderMaterial, target: RT | null): void {
    this.quad.material = mat;
    this.renderer.setRenderTarget(target);
    // Every pass here overwrites its whole target (NoBlending), so the old contents are never needed:
    // a full clear lets tile-based GPUs start from an empty tile instead of reading them back.
    this.renderer.clear(true, false, false);
    this.renderer.render(this.scene, this.cam);
  }
}

function smoothstep(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}
