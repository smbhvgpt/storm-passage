import * as THREE from 'three';
import { LIGHTING_GLSL, lighting } from '../render/lighting';

/** Value noise helpers shared by the sky and Post's structured fog. */
export const SKY_NOISE_GLSL = /* glsl */ `
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash12(i);
  float b = hash12(i + vec2(1.0, 0.0));
  float c = hash12(i + vec2(0.0, 1.0));
  float d = hash12(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
float fbm5(vec2 p) {
  float s = 0.0;
  float a = 0.5;
  mat2 r = mat2(0.8, -0.6, 0.6, 0.8);
  for (int i = 0; i < 5; i++) {
    s += a * vnoise(p);
    p = r * p * 2.03 + 17.1;
    a *= 0.5;
  }
  return s;
}
`;

/**
 * Rain curtains hanging under the cloud deck around the current strike, lit from inside by the
 * channel and the glowing cloud base. Needs LIGHTING_GLSL and SKY_NOISE_GLSL. `d` = unit view
 * direction, `eye` = viewer position. Returns radiance in-scattered along d by the curtains, without
 * any horizon fade: the sky adds it above the horizon, and Post adds it (times the fog fraction) to
 * geometry, so the distant sea and the sky meet with no seam.
 */
export const FLASH_CURTAIN_GLSL = /* glsl */ `
// Rain-veil density factor (0.6..1.4) along d: soft, wind-slanted veils ~100-250 m wide at the strike
// range, patchy in height and slowly shifting. Shared by the curtains and the flash-lit horizon haze
// (stormSky, Post's murk), so dark curtains cut across the lit horizon. Faded to 1 over the lowest
// ~2 degrees, so the far sea (applyFog) and the sky still meet with no seam.
float flashVeil(vec3 d, vec3 eye) {
  vec3 toF = flashPos - eye;
  float hd = max(length(toF.xz), 50.0);
  vec2 fdir = toF.xz / hd;
  float yc = max(d.y, 0.0);
  vec2 h = normalize(d.xz + 1e-5);
  float sa = h.x * fdir.y - h.y * fdir.x;
  float u = sa * hd + yc * hd * 0.35;
  float veil = vnoise(vec2(u / 240.0, yc * 12.0 + time * 0.03)) * 0.55 + vnoise(vec2(u / 85.0 + 3.7, yc * 28.0 - time * 0.05)) * 0.45;
  return veil;
}
// Flash light scattered by the low murk itself (rain, spume, spindrift), lit from above by the whole
// glowing cloud deck, not only along the strike's azimuth (flashInscatter covers that lobe). An
// optically thick, nearly conservative layer under a glowing deck takes on a good fraction of the
// deck's mean radiance, so a line of sight that ends in the murk (the far sea, the lowest sky) is not
// darker than the deck just above it: without this the distant sea converged on a dark, almost
// flash-free fog colour and the far swell stood as a dark ridge line under a bright sky.
vec3 flashMurk(vec3 d) {
  float fw = saturate1(dot(normalize(d.xz + 1e-5), normalize(flashDir.xz + 1e-5)));
  return vec3(0.55, 0.6, 0.75) * flashSky * (0.075 + 0.06 * fw);
}
float flashVeilHaze(vec3 d, vec3 eye) {
  float r = mix(0.6, 1.4, smoothstep(0.2, 0.8, flashVeil(d, eye)));
  return mix(1.0, r, smoothstep(0.004, 0.035, d.y));
}
vec3 flashCurtain(vec3 d, vec3 eye) {
  if (flashSky + flashColor.g < 1e-4) return vec3(0.0);
  vec3 toF = flashPos - eye;
  float hd = max(length(toF.xz), 50.0);
  vec2 fdir = toF.xz / hd;
  // Elevation of the cloud base above the strike: the curtains fill the sky up to it (most of a
  // level long-lens frame for a close strike, only the lowest degrees for a distant one).
  float elevF = clamp(toF.y / hd, 0.02, 1.2);
  float yc = max(d.y, 0.0);
  vec2 h = normalize(d.xz + 1e-5);
  float ca = dot(h, fdir);
  float da = 1.0 - ca;                              // ~ half the squared offset
  float under = 1.0 - smoothstep(0.5 * elevF, 1.3 * elevF, yc);
  // Curtain field across ~1.4 km, and the rain shaft right around the channel (~300 m wide).
  float aw = clamp(1400.0 / hd, 0.2, 1.4);
  float cw = clamp(170.0 / hd, 0.02, 0.2);
  float curtain = exp(-2.0 * da / (aw * aw)) * step(0.0, ca);
  float shaft = exp(-2.0 * da / (cw * cw)) * step(0.0, ca);
  // Rain falls in soft, wind-slanted veils ~100-250 m wide at the strike range, patchy in height
  // and slowly shifting (low contrast: a curtain is a gradient of density, not a column).
  float veil = flashVeil(d, eye);
  float rain = mix(0.6, 1.4, smoothstep(0.2, 0.8, veil));
  float top = 1.0 - smoothstep(0.25 * elevF, 1.2 * elevF, yc + (veil - 0.5) * 0.3 * elevF);
  return (flashColor * (0.09 * curtain + 0.22 * shaft) + vec3(0.55, 0.6, 0.78) * flashSky * 0.25 * curtain) * rain * top * under
       + vec3(0.55, 0.6, 0.75) * flashSky * 0.05 * (0.25 + 0.75 * max(ca, 0.0) * max(ca, 0.0)) * exp(-yc * 6.0);
}
`;

/** Shared GLSL: storm cloud deck lit from inside by lightning. */
export const SKY_GLSL = /* glsl */ `
${SKY_NOISE_GLSL}
${FLASH_CURTAIN_GLSL}
// Band-limited fbm: octaves finer than the pixel footprint fw (noise units per pixel) fade to their
// mean, so the deck does not shimmer near the horizon where the projection compresses it.
float fbm5L(vec2 p, float fw) {
  float s = 0.0;
  float a = 0.5;
  mat2 r = mat2(0.8, -0.6, 0.6, 0.8);
  for (int i = 0; i < 5; i++) {
    float k = 1.0 - smoothstep(0.2, 0.6, fw);
    // All finer octaves are at their mean too: they add 0.5 * (a + a/2 + ... + 1/32).
    if (k <= 0.0) return s + a - 0.015625;
    s += a * mix(0.5, vnoise(p), k);
    p = r * p * 2.03 + 17.1;
    fw *= 2.03;
    a *= 0.5;
  }
  return s;
}

// Returns sky radiance looking along unit direction d from near sea level.
// The branches skip only terms whose weight is exactly 0 there, so the picture is the same as
// evaluating everything; all screen derivatives are taken before the first one.
vec3 stormSky(vec3 d) {
  float y = d.y;
  float yc = max(y, 0.0);
  bool flash = flashSky + flashColor.g > 0.0;
  // Cloud deck at 900 m; parallax gives depth to the overcast.
  float t = 900.0 / max(yc, 0.035);
  vec2 p = d.xz * t + cameraPosition.xz; // world position on the deck
  vec2 drift = windDir * time * 9.0;
  vec2 q = (p - drift) * 0.00045;
  // Low, fast scud racing under the deck (300 m), see below.
  float t2 = 300.0 / max(yc, 0.04);
  vec2 q2 = (d.xz * t2 + cameraPosition.xz - windDir * time * 21.0) * 0.0016;
  // Pixel footprints in noise units (screen derivatives; also fine in the env capture).
  float fq = max(length(dFdx(q)), length(dFdy(q))) + 1e-5;
  float fq2 = max(length(dFdx(q2)), length(dFdy(q2))) + 1e-5;
  // Below the horizon: what the sea reflects of distant haze (used by env capture), exactly the
  // far-field colour of applyFog() (see the murk at the end).
  if (y < 0.0) return fogColor + flashInscatter(d) + flashMurk(d) + flashCurtain(vec3(d.x, 0.0, d.z), cameraPosition);
  vec3 base = mix(skyHorizon, skyZenith, pow(yc, 0.45));
  // The deck's contrast is faded out below here, except where a flash lights it.
  float big = 0.5;
  if (yc > 0.04 || flash) big = fbm5L(q, fq);
  // Fine detail fades out toward the horizon, where the projection would make it shimmer (and where
  // the 700 m murk hides it anyway).
  float detK = smoothstep(0.04, 0.12, yc);
  float det = 0.5;
  if (detK > 0.0) det = mix(0.5, fbm5L(q * 4.3 + big * 1.7 + time * 0.01, fq * 4.3), detK);
  // Contrast-stretched so the underside reads as distinct thick and thin masses (about +-1 stop).
  float densRaw = smoothstep(0.36, 0.84, big * 0.75 + det * 0.45);
  // Near the horizon the deck is foreshortened into thin stripes; real overcast there blends into
  // an even murk, so fade the cloud contrast over the lowest ~11 degrees.
  float dens = mix(0.5, densRaw, smoothstep(0.05, 0.20, yc));
  // Lit by a flash, the km-scale cloud masses keep their structure much lower (they are lit from
  // inside, so they do not stripe like the faint ambient texture): own, much lower fade.
  float densL = mix(0.5, densRaw, smoothstep(0.012, 0.06, yc));
  // Underside: darker where thick, faint light where thinner.
  vec3 cloud = base * mix(1.9, 0.28, dens);
  // Scud under the deck, darker and ragged. Only where it is at most ~1:8 foreshortened (above
  // ~2 deg); lower down it would draw stripes that the murk hides in reality.
  float scud = 0.0;
  if (yc > 0.03) {
    q2 += vec2(fbm5L(q2 * 0.5 + 3.0, fq2 * 0.5), fbm5L(q2 * 0.5 + 7.0, fq2 * 0.5)) * 1.2;
    scud = smoothstep(0.45, 0.85, fbm5L(q2, fq2)) * smoothstep(0.03, 0.10, yc);
    cloud = mix(cloud, base * 0.38, scud * 0.75);
  }
  // Low sun behind the overcast (~12 deg up, lighting.sunDir): a broad, soft, slightly warm brighter
  // band under the deck toward it (about +25-40%, ~35 deg wide), strongest where the cloud is thin,
  // so the sky has a lighter break instead of a flat grey. No disc, no hard rays.
  float sAz = sunAzim(d);
  float sy = max(sunDir.y, 0.05);
  float sE = max(yc - sy, 0.0) / 0.22;
  float sEl = yc < sy ? 0.7 + 0.3 * smoothstep(0.0, sy, yc) : exp(-sE * sE);
  cloud += sunColor * sAz * sEl * mix(1.25, 0.5, dens) * (1.0 - 0.6 * scud);
  // The cloud masses gently lit from the sun's side: where the deck thins toward the sun, the
  // sun-facing flank catches a little more light (and the far flank a little less).
  if (yc > 0.05) {
    vec2 sh = normalize(sunDir.xz + 1e-5) * 0.08;
    float bigS = fbm5L(q + sh, fq);
    float sideLit = clamp((big - bigS) * 6.0, -1.0, 1.0);
    cloud += sunColor * sideLit * 0.25 * (0.35 + 0.65 * sAz) * smoothstep(0.05, 0.2, yc);
  }
  cloud = max(cloud, vec3(0.0)); // the far-flank darkening must never push a thick, dark mass below 0
  // Lightning lighting the cloud deck from inside: strongest near the strike, and the whole deck
  // brighter toward it than away from it.
  if (flash) {
    // Azimuthal alignment with the strike (same as flashInscatter in lighting.ts).
    float fw = saturate1(dot(normalize(d.xz + 1e-5), normalize(flashDir.xz + 1e-5)));
    vec2 fp = flashPos.xz;
    float dist = length(p - fp);
    float scatter = exp(-dist / 1800.0) * (0.35 + 1.4 * densL * densL);
    // The deck far from the strike gets much less (the flash is a point source in the cloud, not an
    // overcast sky): the frame keeps a gradient toward the strike instead of an even grey wash.
    // Comfort: the broad lift is narrower in azimuth and weaker (with flashSky now capped at 0.75, at
    // most ~+1.5 EV toward the strike and well under +1 EV elsewhere); the brightness sits in the
    // localised glow around the strike (the flashColor scatter term) rather than the whole sky.
    float wide = (0.45 + 0.9 * densL) * mix(0.6, 1.0, det) * (0.25 + 0.75 * pow(fw, 6.0)) * mix(0.35, 1.0, exp(-dist / 3000.0));
    vec3 lit = flashColor * scatter * 1.2 + vec3(0.55, 0.6, 0.78) * flashSky * wide * 1.0;
    // Scud is backlit by lightning in the deck above: dark silhouettes with bright rims.
    lit *= mix(1.0, 0.35, scud);
    // The lit underside is seen right down to the murk (a level long lens only sees the lowest ~8 deg).
    cloud += lit * smoothstep(-0.005, 0.015, yc);
  }
  // Murk toward the horizon (rain curtains + spray, ~700 m visibility, and a dense spume layer in the
  // lowest ~10 m): ~63% at 2 deg, ~20% at 7 deg. The low layer is thin, so grazing lines of sight are
  // drowned while the haze falls off quickly above them. At the horizon it is exactly the far-field
  // colour of applyFog() in lighting.ts (fog colour plus the lightning in-scatter in this direction),
  // so the distant sea fades into the sky with no seam, in ambient light and in flashes.
  float haze = exp(-yc * 18.0);
  // Dark and dense rain veils cut across the flash-lit horizon (faded out at the horizon itself).
  // The sun's haze is kept out of the veil factor: the veil pattern follows the current strike and
  // would make the sun's break jump at every flash.
  vec3 hzV = fogColor + sunInscatter(d);
  if (flash) hzV += (flashInscatterOnly(d) + flashMurk(d)) * flashVeilHaze(d, cameraPosition);
  vec3 col = mix(cloud, hzV, haze);
  // Rain curtains under the deck around the strike, lit from inside: the brightest thing in the
  // low sky, brighter than the sea they light (Post adds the same term to the fogged sea).
  col += flashCurtain(d, cameraPosition);
  return col;
}
`;

export class Sky {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;

  constructor() {
    this.material = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: lighting as unknown as Record<string, THREE.IUniform>,
      vertexShader: /* glsl */ `
        out vec3 vDir;
        void main() {
          vDir = position;
          vec4 p = projectionMatrix * mat4(mat3(viewMatrix)) * vec4(position, 1.0);
          gl_Position = p.xyww;
        }`,
      fragmentShader: /* glsl */ `
        ${LIGHTING_GLSL}
        ${SKY_GLSL}
        in vec3 vDir;
        layout(location = 0) out vec4 outColor;
        void main() {
          outColor = vec4(stormSky(normalize(vDir)), 1.0);
        }`,
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: true,
    });
    this.mesh = new THREE.Mesh(new THREE.SphereGeometry(10, 48, 24), this.material);
    this.mesh.frustumCulled = false;
    // Last of the opaque world, just after the sea (20): it lies on the far plane and is depth-tested,
    // so whatever the boat, the land and the sea cover is not shaded at all.
    this.mesh.renderOrder = 21;
  }
}

/** Cube face size the reflection texture is laid out for, at every quality level (see prefilter()). */
const REFLECT_SIZE = 128;
/** Refresh interval while lightning lights the clouds (ms). */
const FLASH_MS = 50;
/** A job counts as due this much early (ms), so frame-time jitter never costs it a whole frame. */
const SLACK_MS = 6;
/** Camera jump (m) between refreshes that counts as a cut (new passage, teleport). */
const CUT_M = 50;

const due = (now: number, at: number, period: number): boolean => now < at || now - at >= period - SLACK_MS;

/**
 * The sky as reflections: a small cubemap (lighting.envMap, for the sea and other custom shaders) and
 * its prefiltered version (reflectionTexture, for the boat's and landmarks' standard materials).
 *
 * step() spreads the work so no frame carries more than one job: a few cube faces drawn into a hidden
 * second cube (swapped in whole, so the sea never sees a half-new sky), or one prefilter. Lightning is
 * the exception: the frame a flash starts gets everything at once, so sky, sea and boat light up
 * together, and during it each cube is drawn whole (faces from different moments would show edges).
 */
export class EnvCapture {
  readonly scene = new THREE.Scene();
  /**
   * Prefiltered reflections for MeshStandard/PhysicalMaterial.envMap. One texture for good, already in
   * three.js' CubeUV layout: given the cubemap itself, the renderer would prefilter it in the middle
   * of the main pass, on the frame that happens to draw the boat.
   */
  readonly reflectionTexture: THREE.Texture;
  /** Time between cubemap refreshes (ms; quality). */
  cubeMs = 50;
  /** Time between prefilters (ms). The overcast drifts slowly: a step in 200 ms is far below notice. */
  filterMs = 200;

  /** The complete cube everything reads, and the one being drawn. */
  private front: THREE.WebGLCubeRenderTarget;
  private back: THREE.WebGLCubeRenderTarget;
  private readonly camera: THREE.CubeCamera;
  private readonly reflection: THREE.WebGLRenderTarget;
  private pmrem: THREE.PMREMGenerator | null = null;
  private size: number;
  /** Next face to draw into `back` (0 = no cube in progress). */
  private face = 0;
  private cubeAt = 0;
  private filterAt = 0;
  /** `front` is newer than the reflection texture / must be prefiltered on the next step. */
  private unfiltered = false;
  private filterNext = false;
  private lit = false;
  /** Nothing valid drawn yet (start, lost context): the next step does everything. */
  private stale = true;

  constructor(size = 128) {
    this.size = size;
    const cube = (): THREE.WebGLCubeRenderTarget =>
      new THREE.WebGLCubeRenderTarget(size, {
        type: THREE.HalfFloatType,
        generateMipmaps: true,
        minFilter: THREE.LinearMipmapLinearFilter,
        depthBuffer: false, // one sky dome per face: nothing to sort
      });
    this.front = cube();
    this.back = cube();
    this.camera = new THREE.CubeCamera(1, 100, this.front);
    const sky = new Sky();
    this.scene.add(sky.mesh);
    lighting.envMap.value = this.front.texture;
    // As PMREMGenerator allocates its own output for a REFLECT_SIZE cube.
    this.reflection = new THREE.WebGLRenderTarget(3 * Math.max(REFLECT_SIZE, 16 * 7), 4 * REFLECT_SIZE, {
      magFilter: THREE.LinearFilter,
      minFilter: THREE.LinearFilter,
      generateMipmaps: false,
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      colorSpace: THREE.LinearSRGBColorSpace,
      depthBuffer: false,
    });
    this.reflectionTexture = this.reflection.texture;
    this.reflectionTexture.mapping = THREE.CubeUVReflectionMapping;
    this.reflectionTexture.name = 'env.reflection';
  }

  /** Cube face size (quality). The current cube stays in use until one of the new size is complete. */
  setSize(size: number): void {
    if (size === this.size) return;
    this.size = size;
    this.face = 0;
  }

  /** Everything must be redrawn on the next step (WebGL context restored). */
  invalidate(): void {
    this.stale = true;
  }

  /**
   * Call once per drawn frame, after lighting and the camera are final and before the main HDR target
   * is bound. nowMs: the frame's clock; flashLevel: brightness of the current flash (0 = none).
   */
  step(renderer: THREE.WebGLRenderer, nowMs: number, cameraPos: THREE.Vector3, flashLevel: number): void {
    const lit = Math.max(flashLevel, lighting.flashSky.value) > 1e-3;
    const started = lit && !this.lit;
    const ended = this.lit && !lit;
    this.lit = lit;
    const cut = cameraPos.distanceToSquared(this.camera.position) > CUT_M * CUT_M;
    if (this.stale || started || cut) {
      this.stale = false;
      this.drawCube(renderer, nowMs, cameraPos);
      this.prefilter(renderer, nowMs);
    } else if (ended) {
      // Once more when it is over, so the reflections do not keep a lit sky.
      this.drawCube(renderer, nowMs, cameraPos);
      this.filterNext = true;
    } else if (this.filterNext || (!lit && this.unfiltered && due(nowMs, this.filterAt, this.filterMs))) {
      this.prefilter(renderer, nowMs);
    } else if (lit) {
      if (!due(nowMs, this.cubeAt, FLASH_MS)) return;
      this.drawCube(renderer, nowMs, cameraPos);
      this.filterNext = true;
    } else {
      if (this.face === 0) {
        if (!due(nowMs, this.cubeAt, this.cubeMs)) return;
        this.begin(renderer, nowMs, cameraPos);
      }
      this.drawFaces(renderer, this.cubeMs > 60 ? 2 : 3);
    }
  }

  /** A whole cube now (drops a partly drawn one). */
  private drawCube(renderer: THREE.WebGLRenderer, nowMs: number, at: THREE.Vector3): void {
    this.begin(renderer, nowMs, at);
    this.drawFaces(renderer, 6);
  }

  /** Starts a cube: all its faces are drawn from here, whichever frame they fall in. */
  private begin(renderer: THREE.WebGLRenderer, nowMs: number, at: THREE.Vector3): void {
    const { back, camera, size } = this;
    if (back.width !== size) {
      for (const f of back.texture.image as { width: number; height: number }[]) { f.width = size; f.height = size; }
      back.setSize(size, size);
    }
    if (camera.coordinateSystem !== renderer.coordinateSystem) {
      camera.coordinateSystem = renderer.coordinateSystem;
      camera.updateCoordinateSystem();
    }
    camera.position.copy(at);
    camera.updateMatrixWorld();
    this.face = 0;
    this.cubeAt = nowMs;
  }

  /** The next n faces of the cube in progress (as CubeCamera.update); the last one swaps it in. */
  private drawFaces(renderer: THREE.WebGLRenderer, n: number): void {
    const back = this.back;
    const target = renderer.getRenderTarget();
    const targetFace = renderer.getActiveCubeFace();
    const targetMip = renderer.getActiveMipmapLevel();
    for (let k = 0; k < n && this.face < 6; k++) {
      const i = this.face++;
      back.texture.generateMipmaps = i === 5; // built by the renderer once the last face is in
      renderer.setRenderTarget(back, i);
      renderer.render(this.scene, this.camera.children[i] as THREE.PerspectiveCamera);
    }
    renderer.setRenderTarget(target, targetFace, targetMip);
    if (this.face < 6) return;
    this.back = this.front;
    this.front = back;
    lighting.envMap.value = back.texture;
    this.face = 0;
    this.unfiltered = true;
  }

  /** Refreshes the reflection texture from the current cube. */
  private prefilter(renderer: THREE.WebGLRenderer, nowMs: number): void {
    const cube = this.front.texture;
    // The generator reads the size to work at from the cube's image record (the pixels are on the GPU).
    // It is held at REFLECT_SIZE: another size means another texture layout, which is compiled into
    // every lit material, so a quality change would recompile them all.
    const image = (cube.image as { width: number }[])[0];
    const w = image.width;
    image.width = REFLECT_SIZE;
    if (!this.pmrem) {
      this.pmrem = new THREE.PMREMGenerator(renderer);
      // Its passes are only set up by a call that allocates its own output.
      this.pmrem.fromCubemap(cube).dispose();
    }
    this.pmrem.fromCubemap(cube, this.reflection);
    image.width = w;
    this.filterAt = nowMs;
    this.unfiltered = false;
    this.filterNext = false;
  }
}
