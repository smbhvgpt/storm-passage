// GLSL 3.00 sources for the post-processing chain (see Post.ts for the pass order).
// All passes work on linear HDR radiance until the final composite, which encodes sRGB.
import { LIGHTING_GLSL } from '../render/lighting';
import { FLASH_CURTAIN_GLSL, SKY_NOISE_GLSL } from '../sky/Sky';

/** Full-screen triangle vertex shader. The geometry supplies clip-space xy and uv. */
export const FS_VERT = /* glsl */ `
out vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const COMMON = /* glsl */ `
float lumOf(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
// Interleaved gradient noise (Jimenez 2014): cheap per-pixel jitter.
float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
uint hashU(uint x) {
  x ^= x >> 16; x *= 0x7feb352dU;
  x ^= x >> 15; x *= 0x846ca68bU;
  x ^= x >> 16; return x;
}
float rnd3(uvec3 p) { return float(hashU(p.x + hashU(p.y + hashU(p.z)))) * (1.0 / 4294967296.0); }
`;

const DOF_COMMON = /* glsl */ `
uniform float cameraNear;
uniform float cameraFar;
uniform float cocScale;   // 0.5 * aperture * focalPx (full-res px * m)
uniform float focusDist;
uniform float maxCoc;     // full-res px
float linDepthD(float d) {
  float z = d * 2.0 - 1.0;
  return 2.0 * cameraNear * cameraFar / (cameraFar + cameraNear - z * (cameraFar - cameraNear));
}
float cocOf(float d) {
  float z = linDepthD(d);
  return clamp(cocScale * (1.0 / focusDist - 1.0 / z), -maxCoc, maxCoc);
}
`;

// ---------------------------------------------------------------------------------------------
// Camera / rigid-object motion blur. Velocity is reconstructed per pixel from depth:
// world = invViewProj * ndc, previous position = prevViewProj * world (pixels inside the
// anchor ellipsoid, i.e. the boat, are moved by the anchor's rigid transform first).
// Gathering follows McGuire et al. 2012 (foreground/background soft depth classification),
// with the per-sample velocity re-derived from that sample's own depth.
export const MOTION_BLUR_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tColor;
uniform sampler2D tDepth;
uniform mat4 invViewProj;
uniform mat4 prevViewProj;
uniform mat4 anchorInv;     // world -> anchor local (current)
uniform mat4 anchorDelta;   // prevAnchor * inverse(curAnchor)
uniform vec3 anchorCenter;  // ellipsoid centre in anchor local space
uniform vec3 anchorHalf;    // ellipsoid half extents
uniform float anchorOn;
uniform float shutter;      // shutter angle / 360
uniform float maxBlur;      // max blur length in screen-height units
uniform vec2 resolution;
uniform float cameraNear;
uniform float cameraFar;
uniform float frameIndex;
in vec2 vUv;
layout(location = 0) out vec4 outColor;
${COMMON}
const int TAPS = 10;

float linDepth(float d) {
  float z = d * 2.0 - 1.0;
  return 2.0 * cameraNear * cameraFar / (cameraFar + cameraNear - z * (cameraFar - cameraNear));
}

// Blur vector in uv units (already scaled by the shutter and clamped).
vec2 blurVec(vec2 uv, float d) {
  vec4 wp = invViewProj * vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
  vec3 w = wp.xyz / wp.w;
  if (anchorOn > 0.5) {
    vec3 l = (anchorInv * vec4(w, 1.0)).xyz;
    vec3 q = (l - anchorCenter) / anchorHalf;
    float k = 1.0 - smoothstep(0.85, 1.15, dot(q, q));
    w = mix(w, (anchorDelta * vec4(w, 1.0)).xyz, k);
  }
  vec4 pc = prevViewProj * vec4(w, 1.0);
  if (pc.w <= 1e-4) return vec2(0.0);
  vec2 prevUv = pc.xy / pc.w * 0.5 + 0.5;
  vec2 v = (uv - prevUv) * shutter;
  float aspect = resolution.x / resolution.y;
  vec2 vh = v * vec2(aspect, 1.0);
  float len = length(vh);
  if (len > maxBlur) v *= maxBlur / len;
  return v;
}

float cone(float dist, float len) { return clamp(1.0 - dist / max(len, 1e-3), 0.0, 1.0); }
float cylinder(float dist, float len) { return 1.0 - smoothstep(0.95 * len, 1.05 * len + 0.5, dist); }
// 1 when za is in front of zb.
float softFront(float za, float zb, float ext) { return clamp(1.0 - (za - zb) / ext, 0.0, 1.0); }

void main() {
  float dc = texture(tDepth, vUv).r;
  vec2 vc = blurVec(vUv, dc);
  float lc = length(vc * resolution); // blur length in pixels
  vec4 cc = texture(tColor, vUv);
  if (lc < 0.6) { outColor = cc; return; }
  float zc = linDepth(dc);
  float ext = 0.04 * zc + 0.05;
  float wsum = 1.0 / lc;
  vec3 acc = cc.rgb * wsum;
  // Comfort: a fixed per-pixel pattern (no frameIndex term), so the blur never "boils" frame to frame.
  float jit = ign(gl_FragCoord.xy) - 0.5;
  for (int i = 0; i < TAPS; i++) {
    float t = (float(i) + 0.5 + jit) / float(TAPS) - 0.5; // -0.5 .. 0.5 along the blur
    vec2 suv = vUv + vc * t;
    float ds = texture(tDepth, suv).r;
    float zs = linDepth(ds);
    float ls = length(blurVec(suv, ds) * resolution);
    float dist = abs(t) * lc;
    float fg = softFront(zs, zc, ext); // sample in front of the centre
    float bg = softFront(zc, zs, ext); // sample behind the centre
    float w = fg * cone(dist, ls * 0.5) + bg * cone(dist, lc * 0.5)
            + cylinder(dist, ls * 0.5) * cylinder(dist, lc * 0.5) * 2.0;
    acc += texture(tColor, suv).rgb * w;
    wsum += w;
  }
  outColor = vec4(acc / wsum, cc.a);
}
`;

// ---------------------------------------------------------------------------------------------
// Structured atmosphere (screen space, depth aware). The scene shaders apply a uniform exponential
// fog (applyFog in lighting.ts); real storm murk is anything but uniform: rain bands a few hundred
// metres across drift through at near wind speed, and sheets of spindrift stream along the sea in
// the lowest few metres. Per pixel, march the view ray (5 jittered taps) through a density field
// advected with the wind and turn the excess (or deficit) optical depth into more (or less) murk:
//   col' = fc + (col - fc) * exp(-tauExtra)
// where fc is the fog's own far-field colour (fog colour + lightning in-scatter + the lit rain
// curtains toward a strike). A deficit thins the murk, so the field brings out the scene in gaps
// instead of only greying it; during a flash the denser bands glow toward the strike.
export const FOG_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tColor;
uniform sampler2D tDepth;
uniform mat4 invViewProj;
uniform vec3 camPos;
uniform float fogStruct;    // 0 = off, 1 = full structure
uniform float lowHaze;      // 0..1: dense spume layer in the lowest ~10 m (extra over applyFog)
uniform float curtainOn;
uniform float frameIndex;
in vec2 vUv;
layout(location = 0) out vec4 outColor;
${LIGHTING_GLSL}
${SKY_NOISE_GLSL}
${FLASH_CURTAIN_GLSL}
float ignF(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
void main() {
  vec3 col = texture(tColor, vUv).rgb;
  float d = texture(tDepth, vUv).r;
  // The sky carries its own haze, curtains and clouds (Sky.ts): nothing below applies to it.
  if (d >= 0.999999) { outColor = vec4(col, 1.0); return; }
  vec4 w = invViewProj * vec4(vUv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
  vec3 dir = normalize(w.xyz / w.w - camPos);
  float dist = length(w.xyz / w.w - camPos);
  // Same rain-veil modulation of the flash-lit murk as the sky's horizon haze (Sky.ts); 1 at and
  // below the horizon, so geometry fogged by applyFog() still converges on it.
  // flashMurk (Sky.ts): the murk's own glow under the lit deck, part of the sky's horizon haze.
  vec3 murk = vec3(0.0);
  // The low sun's haze stays outside the veil factor (as in Sky.ts), so it does not jump per strike.
  vec3 fc = fogColor + sunInscatter(dir);
  // Every flash term scales with these two: without a flash there is nothing to veil.
  if (flashSky > 0.0 || dot(flashColor, vec3(1.0)) > 0.0) {
    murk = flashMurk(dir);
    fc += (flashInscatterOnly(dir) + murk) * flashVeilHaze(dir, camPos);
  }
  // The lightning-lit rain curtains (Sky.ts flashCurtain) are part of the murk's far-field colour.
  // The sky carries them already, and the water shader converges its far field on the sky's horizon
  // (env map), so the distant sea has them too; here they only set what denser murk tends toward.
  if (curtainOn > 0.5) fc += flashCurtain(vec3(dir.x, max(dir.y, 0.0), dir.z), camPos);
  // applyFog() (lighting.ts) fogs geometry toward fogColor + flashInscatter only. The water shader
  // takes its far field (fog fraction 0.2 -> 0.6) from the sky's horizon, which carries flashMurk;
  // add the murk glow for the part applyFog's fraction leaves out, so the sea brightens steadily into
  // the horizon haze under a flash instead of dipping into a dark band before it.
  if (flashSky > 1e-4) {
    vec3 wq = w.xyz / w.w;
    float hA = max(0.5 * (wq.y + camPos.y), 0.0);
    float fA = 1.0 - exp(-dist * fogDensity * (1.0 + 2.5 * exp(-hA / 6.0)));
    col += murk * fA * (1.0 - smoothstep(0.2, 0.6, fA));
  }
  // Dense spume and spindrift layer over a Force 10 sea: total sigma = fogDensity * (1 + 7 e^(-h/9m))
  // where applyFog() has (1 + 2.5 e^(-h/6m)); the difference is extinguished here, toward the same
  // far-field colour (with the flash veils and curtains), on the same mean-height path law. Grazing
  // lines of sight (the distant swell) lose most of their contrast and melt into the lit murk
  // instead of standing against the sky as a ridge line; steeper ones (the boat from above) barely
  // change. The sky itself has its own matching horizon haze (Sky.ts). The excess only counts beyond
  // ~80 m: the subject on a long lens keeps its punch (the eye reads near murk from the rain and
  // spray drawn in front of it), while the swell a few hundred metres off dissolves.
  if (lowHaze > 0.0) {
    vec3 wp = w.xyz / w.w;
    float hAvg = max(0.5 * (wp.y + camPos.y), 0.0);
    float extra = max(7.0 * exp(-hAvg / 9.0) - 2.5 * exp(-hAvg / 6.0), 0.0);
    float Tl = exp(-max(dist - 80.0, 0.0) * fogDensity * extra * lowHaze);
    col = max(fc + (col - fc) * Tl, vec3(0.0));
  }
  // Comfort: the structure is skipped on sky pixels (the sky has its own clouds; a per-pixel march
  // there read as noise over the brightest part of the frame) and faded out toward the horizon so the
  // far sea meets the plain sky without a seam.
  float structFade = 1.0 - smoothstep(1000.0, 2500.0, dist);
  if (fogStruct > 0.0 && dist > 20.0 && structFade > 0.0) {
    // March from 20 m to the surface.
    float t0 = 20.0;
    float t1 = min(dist, 2500.0);
    float dt = (t1 - t0) / 5.0;
    // Spatially stable jitter (no frameIndex term): the pattern does not re-randomise every frame.
    float j = ignF(gl_FragCoord.xy);
    vec2 wd = normalize(windDir + 1e-5);
    vec2 wp = vec2(-wd.y, wd.x);
    float tauX = 0.0;
    for (int i = 0; i < 5; i++) {
      float t = t0 + (float(i) + j) * dt;
      vec3 s = camPos + dir * t;
      float hh = max(s.y, 0.0);
      // Rain bands: ~250 m along the wind x ~140 m across, drifting at 0.8x the wind.
      vec2 q = s.xz - windDir * time * windSpeed * 0.8;
      vec2 r = vec2(dot(q, wd), dot(q, wp));
      float band = vnoise(r / vec2(260.0, 140.0)) * 0.65 + vnoise(r / vec2(90.0, 55.0) + 7.3) * 0.35;
      float mRain = mix(0.35, 2.0, smoothstep(0.3, 0.75, band));
      // Spindrift sheets in the lowest few metres: long streamers along the wind at full speed.
      float mSheet = 1.0;
      if (hh < 14.0) {
        vec2 q2 = s.xz - windDir * time * windSpeed;
        vec2 r2 = vec2(dot(q2, wd), dot(q2, wp));
        float sh = vnoise(r2 / vec2(48.0, 13.0)) * 0.6 + vnoise(r2 / vec2(17.0, 5.0) + vec2(time * 0.4, 2.1)) * 0.4;
        mSheet = mix(0.15, 2.6, smoothstep(0.35, 0.75, sh));
      }
      tauX += fogDensity * ((mRain - 1.0) + 4.0 * exp(-hh / 9.0) * (mSheet - 1.0)) * dt;
    }
    float T = exp(-tauX * fogStruct);
    // Comfort: a narrow range (0.75-1.25) so the bands only shade the murk gently instead of
    // punching high-contrast blotches; clear gaps must not sharpen the distant swell back out of it.
    T = clamp(T, 0.75, mix(1.25, 1.0, smoothstep(150.0, 400.0, dist)));
    T = mix(1.0, T, structFade);
    col = max(fc + (col - fc) * T, vec3(0.0));
  }
  outColor = vec4(col, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Half-resolution lamp glow (GlowPass.ts): the halos and the searchlight beam are smooth except where
// the opaque scene cuts them off, so they are drawn at half size with the inverse view depth (1/m) of
// the surface behind each texel in alpha, and depth tells the blur and the upsample which texels
// belong to the same surface. A texel covers 2x2 pixels, which at an edge show two surfaces: the glow
// is kept in two layers, up to the farthest of the four and, only where that is another surface, up to
// the nearest. So a rail one or two pixels wide cuts the glow the same way wherever it falls on the grid.
const GLOW_COMMON = /* glsl */ `
// How far the surfaces at inverse depths z agree with one at iz: 1 on the same surface, falling fast
// once they are more than ~3% apart. (Inverse depth is linear across the screen on a plane, so the
// sea at a grazing angle still counts as one surface.) Smooth, so nothing pops as edges move, and
// never 0: where nothing agrees (a sliver between two other surfaces) the closest one counts.
vec4 glowAgree(vec4 z, float iz) {
  vec4 x = (z - iz) / (0.03 * iz + 0.0003);
  x *= x;
  return 1.0 / (1.0 + x * x);
}
// How far texels with nearest and farthest inverse depths n and f show an edge: 0 = one surface (the
// near layer is empty there), 1 = two that no longer agree.
vec4 glowEdge(vec4 n, vec4 f) {
  return smoothstep(0.8, 1.6, (n - f) / (0.03 * f + 0.0003));
}
`;

// Pass 1: depth of the matching 2x2 pixels, into the glow target's own depth buffer (for the depth
// test) and its alpha. Far layer: the farthest, so a thin wire cannot punch crawling holes in the glow
// around it. Near layer: the nearest at an edge; elsewhere depth 0, which no glow passes (so the lamps
// are only shaded again along edges), and alpha 0.
export const GLOW_DEPTH_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tDepth;
uniform vec2 invDepth;   // 1 / view depth = x + y * depth buffer value
uniform float nearLayer; // 0 = far layer, 1 = near layer
layout(location = 0) out vec4 outColor;
${GLOW_COMMON}
void main() {
  ivec2 sz = textureSize(tDepth, 0);
  ivec2 p = 2 * ivec2(gl_FragCoord.xy);
  // Two by two pixels. An odd size leaves one over, so there the texels are three wide and overlap: a
  // wire in a column that no texel covers would flash as it crosses it.
  ivec2 e = min(p + 1 + (sz & 1), sz - 1);
  float d = 0.0;
  float dN = 1.0;
  for (int y = p.y; y <= e.y; y++) {
    for (int x = p.x; x <= e.x; x++) {
      float q = texelFetch(tDepth, ivec2(x, y), 0).r;
      d = max(d, q);
      dN = min(dN, q);
    }
  }
  float iz = invDepth.x + invDepth.y * d;
  if (nearLayer > 0.5) {
    float izN = invDepth.x + invDepth.y * dN;
    bool edge = glowEdge(vec4(izN), vec4(iz)).x > 0.0;
    d = edge ? dN : 0.0;
    iz = edge ? izN : 0.0;
  }
  gl_FragDepth = d;
  outColor = vec4(0.0, 0.0, 0.0, iz);
}
`;

// Pass 2 (after the glow itself): depth-aware 3x3 tent. It removes the ray march's fixed grain, which
// at half res would otherwise show twice as coarse. Alpha keeps the texel's own depth.
export const GLOW_BLUR_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tGlow;
layout(location = 0) out vec4 outColor;
${GLOW_COMMON}
ivec2 px, hi;
vec4 at(int x, int y) { return texelFetch(tGlow, clamp(px + ivec2(x, y), ivec2(0), hi), 0); }
void main() {
  px = ivec2(gl_FragCoord.xy);
  hi = textureSize(tGlow, 0) - 1;
  vec4 c = at(0, 0);
  vec4 e0 = at(-1, 0), e1 = at(1, 0), e2 = at(0, -1), e3 = at(0, 1);
  vec4 d0 = at(-1, -1), d1 = at(1, -1), d2 = at(-1, 1), d3 = at(1, 1);
  vec4 we = glowAgree(vec4(e0.a, e1.a, e2.a, e3.a), c.a) * 0.5;
  vec4 wd = glowAgree(vec4(d0.a, d1.a, d2.a, d3.a), c.a) * 0.25;
  vec3 s = c.rgb + e0.rgb * we.x + e1.rgb * we.y + e2.rgb * we.z + e3.rgb * we.w
         + d0.rgb * wd.x + d1.rgb * wd.y + d2.rgb * wd.z + d3.rgb * wd.w;
  outColor = vec4(s / (1.0 + dot(we + wd, vec4(1.0))), c.a);
}
`;

// Pass 2 of the near layer: the same tent over the texels of both layers that show the centre's surface.
export const GLOW_BLUR_NEAR_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tGlow;     // the near layer as drawn
uniform sampler2D tGlowFar;  // the finished far layer
layout(location = 0) out vec4 outColor;
${GLOW_COMMON}
void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  ivec2 hi = textureSize(tGlow, 0) - 1;
  vec4 c = texelFetch(tGlow, px, 0);
  if (c.a <= 0.0) { // not an edge: empty
    outColor = vec4(0.0);
    return;
  }
  vec3 s = c.rgb;
  float sw = 1.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      if (x == 0 && y == 0) continue;
      ivec2 p = clamp(px + ivec2(x, y), ivec2(0), hi);
      vec4 a = texelFetch(tGlow, p, 0);
      vec4 b = texelFetch(tGlowFar, p, 0);
      vec2 w = glowAgree(vec4(a.a, b.a, 0.0, 0.0), c.a).xy * (x == 0 || y == 0 ? 0.5 : 0.25);
      s += a.rgb * w.x + b.rgb * w.y;
      sw += w.x + w.y;
    }
  }
  outColor = vec4(s / sw, c.a);
}
`;

// ---------------------------------------------------------------------------------------------
// Bloom: 13-tap downsample (Jimenez, "Next Generation Post Processing in Call of Duty: AW").
// The first pass uses a Karis (luma-weighted) average per 2x2 block to stop fireflies.
export const DOWNSAMPLE_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tSrc;
uniform vec2 srcTexel;
uniform float karis;
uniform sampler2D tGlow;  // half-res lamp glow, not yet in the scene (first level only)
uniform float glowOn;
in vec2 vUv;
layout(location = 0) out vec4 outColor;
${COMMON}
vec3 tap(vec2 o) { return min(texture(tSrc, vUv + o * srcTexel).rgb, vec3(65000.0)); }
vec3 gtap(vec2 o) { return texture(tGlow, vUv + o * srcTexel).rgb; }
float kw(vec3 c) { return 1.0 / (1.0 + lumOf(c)); }
void main() {
  vec3 a = tap(vec2(-2.0, 2.0)), b = tap(vec2(0.0, 2.0)), c = tap(vec2(2.0, 2.0));
  vec3 d = tap(vec2(-2.0, 0.0)), e = tap(vec2(0.0, 0.0)), f = tap(vec2(2.0, 0.0));
  vec3 g = tap(vec2(-2.0, -2.0)), h = tap(vec2(0.0, -2.0)), i = tap(vec2(2.0, -2.0));
  vec3 j = tap(vec2(-1.0, 1.0)), k = tap(vec2(1.0, 1.0));
  vec3 l = tap(vec2(-1.0, -1.0)), m = tap(vec2(1.0, -1.0));
  if (glowOn > 0.5) {
    // Added per tap, so the Karis weights see the same radiance as if it were in the scene. The glow
    // has this pass's own resolution: nine taps are its texels, the inner four lie between them.
    vec3 ga = gtap(vec2(-2.0, 2.0)), gb = gtap(vec2(0.0, 2.0)), gc = gtap(vec2(2.0, 2.0));
    vec3 gd = gtap(vec2(-2.0, 0.0)), ge = gtap(vec2(0.0, 0.0)), gf = gtap(vec2(2.0, 0.0));
    vec3 gg = gtap(vec2(-2.0, -2.0)), gh = gtap(vec2(0.0, -2.0)), gi = gtap(vec2(2.0, -2.0));
    a += ga; b += gb; c += gc; d += gd; e += ge; f += gf; g += gg; h += gh; i += gi;
    j += (ga + gb + gd + ge) * 0.25;
    k += (gb + gc + ge + gf) * 0.25;
    l += (gd + ge + gg + gh) * 0.25;
    m += (ge + gf + gh + gi) * 0.25;
  }
  vec3 r;
  if (karis > 0.5) {
    vec3 g0 = (a + b + d + e) * 0.25, g1 = (b + c + e + f) * 0.25;
    vec3 g2 = (d + e + g + h) * 0.25, g3 = (e + f + h + i) * 0.25;
    vec3 g4 = (j + k + l + m) * 0.25;
    float w0 = kw(g0) * 0.125, w1 = kw(g1) * 0.125, w2 = kw(g2) * 0.125, w3 = kw(g3) * 0.125, w4 = kw(g4) * 0.5;
    r = (g0 * w0 + g1 * w1 + g2 * w2 + g3 * w3 + g4 * w4) / (w0 + w1 + w2 + w3 + w4);
  } else {
    r = e * 0.125 + (a + c + g + i) * 0.03125 + (b + d + f + h) * 0.0625 + (j + k + l + m) * 0.125;
  }
  outColor = vec4(max(r, vec3(0.0)), 1.0);
}
`;

// 3x3 tent upsample of the coarser level, blended (energy conserving) with the current level.
export const UPSAMPLE_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tLow;   // coarser, already-upsampled level
uniform sampler2D tCur;   // this level's downsample
uniform vec2 lowTexel;
uniform float radius;
uniform float scatter;
in vec2 vUv;
layout(location = 0) out vec4 outColor;
void main() {
  vec2 o = lowTexel * radius;
  vec3 s = texture(tLow, vUv).rgb * 4.0;
  s += (texture(tLow, vUv + vec2(-o.x, 0.0)).rgb + texture(tLow, vUv + vec2(o.x, 0.0)).rgb
      + texture(tLow, vUv + vec2(0.0, -o.y)).rgb + texture(tLow, vUv + vec2(0.0, o.y)).rgb) * 2.0;
  s += texture(tLow, vUv + vec2(-o.x, -o.y)).rgb + texture(tLow, vUv + vec2(o.x, -o.y)).rgb
     + texture(tLow, vUv + vec2(-o.x, o.y)).rgb + texture(tLow, vUv + vec2(o.x, o.y)).rgb;
  s *= 1.0 / 16.0;
  outColor = vec4(mix(texture(tCur, vUv).rgb, s, scatter), 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Metering: centre-weighted log luminance into a small mip-mapped target (R = w*log L, G = w).
export const LUM_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tSrc;
uniform vec2 srcTexel;
in vec2 vUv;
layout(location = 0) out vec4 outColor;
${COMMON}
void main() {
  vec3 c = texture(tSrc, vUv + vec2(-0.5, -0.5) * srcTexel).rgb + texture(tSrc, vUv + vec2(0.5, -0.5) * srcTexel).rgb
         + texture(tSrc, vUv + vec2(-0.5, 0.5) * srcTexel).rgb + texture(tSrc, vUv + vec2(0.5, 0.5) * srcTexel).rgb;
  float L = clamp(lumOf(c * 0.25), 1e-4, 1e4);
  if (isnan(L) || isinf(L)) L = 1e-4; // never let a bad pixel wreck the metering
  vec2 d = (vUv - 0.5) * vec2(1.6, 1.0);
  // Mild centre weighting only. Comfort: no extra weight for lamp-lit pixels; that pulled the
  // exposure down whenever a lamp came into view and crushed the sea around it.
  float w = 0.6 + 0.4 * exp(-dot(d, d) * 4.0);
  outColor = vec4(log(L) * w, w, 0.0, 1.0);
}
`;

// Exposure adaptation in a 1x1 ping-pong target.
// R = adapted log luminance, G = exposure multiplier, B = measured log lum (this frame),
// A = flash gain dip (EV, <= 0; see below).
export const ADAPT_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tLum;
uniform sampler2D tPrev;
uniform float dt;
uniform float tauUp;
uniform float tauDown;
uniform float minLogLum;
uniform float maxLogLum;
uniform float minExposure;
uniform float maxExposure;
uniform float compensation;  // EV
uniform float manualExposure; // > 0 disables auto exposure
uniform float reset;
uniform float gate;           // > 0.5 while a lightning flash is (or just was) lighting the scene
// Camcorder gain loop reacting to a strike. The adapted level stays frozen (flash rejection: the
// first return stroke is recorded at the night exposure and clips), but once the loop's latency has
// passed (dipArm) the gain comes down by a fraction of what the meter actually sees over the night
// exposure: dip -> -dipGain * (overshoot EV - dipHeadroom), at most dipMax EV, time constant dipTau.
// It holds while the strike lasts (dipHold) and recovers over ~0.7 s after. Metered, so later strokes
// land a little under-exposed whatever the flash radiance is.
uniform float dipArm;
uniform float dipHold;
uniform float dipMax;         // EV, <= 0 (0 = off)
uniform float dipTau;
uniform float dipGain;
uniform float dipHeadroom;    // EV over the night key the loop tolerates
in vec2 vUv;
layout(location = 0) out vec4 outColor;
void main() {
  vec4 m = textureLod(tLum, vec2(0.5), 12.0);
  float measured = m.r / max(m.g, 1e-6);
  float target = clamp(measured, minLogLum, maxLogLum);
  vec4 prev = texture(tPrev, vec2(0.5));
  if (isnan(prev.r) || isinf(prev.r)) prev.r = target;
  if (isnan(prev.a) || isinf(prev.a) || reset > 0.5) prev.a = 0.0;
  float a;
  if (reset > 0.5) {
    a = target;
  } else if (gate > 0.5 || measured - prev.b > 1.0) {
    // Flash rejection: a camcorder's AE ignores sub-second spikes (lightning), so the flash clips
    // and the frame snaps back to dark afterwards with the exposure untouched.
    a = prev.r;
  } else {
    float tau = target > prev.r ? tauUp : tauDown;
    a = prev.r + (target - prev.r) * (1.0 - exp(-dt / tau));
  }
  float L = exp(a);
  // Comfort: a fixed mid-grey key (no night-camera key that sinks with the scene). Together with the
  // narrow exposure clamp (minExposure/maxExposure = base exposure +-0.6 EV, set in Post.ts) the
  // auto-exposure only trims a well-exposed image instead of pumping it.
  const float key = 0.16;
  float dip = prev.a;
  if (dipMax < 0.0 && manualExposure <= 0.0) {
    float overEV = (measured - a) * 1.442695;
    float goal = dipArm > 0.5 ? clamp(-dipGain * (overEV - dipHeadroom), dipMax, 0.0) : 0.0;
    if (goal < dip) dip += (goal - dip) * (1.0 - exp(-dt / max(dipTau, 1e-3)));
    else if (dipHold < 0.5) dip *= exp(-dt / 0.4); // comfort: quick, gentle recovery (~0.4 s)
  } else {
    dip = 0.0;
  }
  float e = clamp(key / L, minExposure, maxExposure) * exp2(compensation + dip);
  if (manualExposure > 0.0) e = manualExposure * exp2(compensation);
  outColor = vec4(a, e, measured, dip);
}
`;

// ---------------------------------------------------------------------------------------------
// Line glare around very bright sources (searchlight lens, lantern up close). Source = half-res
// downsample, thresholded against the current exposure so only lamps that clip by a wide margin
// glare. Two uses:
//  - stopped down (f/5.6 and beyond): diffraction spikes of a 6-blade iris, three lines through each
//    source (0, 60, 120 degrees) = six spikes;
//  - wide open (f/2.8, the normal case at night): no iris spikes (the aperture is round), but a
//    water film / runnels on the front element diffract light into a single soft streak across the
//    runnels (nDirs = 1, longer decay).
// Each line is a one-sided decay in both directions.
export const STAR_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tSrc;
uniform sampler2D tAdapt;
uniform vec2 srcTexel;
uniform float threshold;   // in exposed units (1 ~ display white before the shoulder)
uniform float aspect;
uniform float rot;         // iris / streak rotation (rad)
uniform float nDirs;       // lines through each source (3 = six spikes, 1 = one streak)
uniform float stepPx;      // tap spacing (source texels)
uniform float decayK;      // exponential falloff per tap
uniform float decayR;      // 1/r falloff per tap
uniform float taps;        // taps per side (<= 32)
in vec2 vUv;
layout(location = 0) out vec4 outColor;
${COMMON}
float expo;
vec3 bright(vec2 uv) {
  vec3 c = texture(tSrc, uv).rgb * expo;
  float l = lumOf(c);
  // Soft knee: only the energy above the threshold, back in scene units.
  float k = max(l - threshold, 0.0) / max(l, 1e-4);
  return c * k / max(expo, 1e-4);
}
void main() {
  expo = texture(tAdapt, vec2(0.5)).g;
  vec3 acc = vec3(0.0);
  for (int d = 0; d < 3; d++) {
    if (float(d) >= nDirs) break;
    float ang = rot + float(d) * 1.0471976;
    vec2 dir = vec2(cos(ang) / aspect, sin(ang)) * srcTexel.y * stepPx;
    for (int i = 1; i <= 32; i++) {
      float fi = float(i);
      if (fi > taps) break;
      // Diffraction falls off roughly as 1/r, with a soft end.
      float w = exp(-fi * decayK) / (1.0 + decayR * fi);
      vec2 o = dir * fi;
      acc += (bright(vUv + o) + bright(vUv - o)) * w;
    }
  }
  outColor = vec4(acc * 0.05, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Final composite: lens drops -> lateral CA -> bloom/veil/halation/starburst -> broad haze glow ->
// exposure -> vignette -> white balance + per-channel soft clip -> ACES (Hill fit) -> sRGB ->
// static luma dither. Comfort: no film grain, sensor noise or rolling-shutter tear (they made the
// image "boil" and flicker); the only noise is a fixed +-1 code luma dither against banding.
// A = display luma (for the FXAA pass) when lumaAlpha > 0.5.

// The 1x1 and 3x1 state textures are read once per vertex instead of once per pixel.
export const COMPOSITE_VERT = /* glsl */ `
uniform sampler2D tAdapt;     // 1x1 exposure state
uniform sampler2D tAvg;       // 1x1 frame-average radiance
uniform sampler2D tLampGlare; // 3x1: lamp irradiance at the lens * visibility (searchlight, lantern, mast flood)
out vec2 vUv;
flat out float vExpo;
flat out vec3 vAvg;
flat out vec3 vLamp0;
flat out vec3 vLamp1;
flat out vec3 vLamp2;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
  vExpo = texelFetch(tAdapt, ivec2(0, 0), 0).g;
  vAvg = texelFetch(tAvg, ivec2(0, 0), 0).rgb;
  vLamp0 = texelFetch(tLampGlare, ivec2(0, 0), 0).rgb;
  vLamp1 = texelFetch(tLampGlare, ivec2(1, 0), 0).rgb;
  vLamp2 = texelFetch(tLampGlare, ivec2(2, 0), 0).rgb;
}
`;

export const COMPOSITE_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tScene;
uniform sampler2D tBloom;   // energy-conserving bloom (half res)
uniform sampler2D tSoft;    // quarter-res downsample (slight blur, for drops and halation)
uniform sampler2D tWide;    // very wide glow (1/32 res upsample) for veiling glare
uniform sampler2D tStar;    // starburst spikes (half res, scene units)
uniform sampler2D tDof;     // half-res depth-of-field gather (A = foreground coverage)
uniform sampler2D tDepth;
uniform float dofOn;
uniform sampler2D tGlow;    // half-res lamp glow, A = inverse view depth (GlowPass)
uniform sampler2D tGlowNear; // the same up to the nearer surface at edges, A = 0 elsewhere
uniform float glowOn;
uniform vec2 invDepth;      // 1 / view depth = x + y * depth buffer value
uniform sampler2D tGhost;   // lens ghosts (quarter res, scene units)
uniform float ghostAmount;
uniform float veilGlobal;
uniform sampler2D tHaze;    // wide bloom level (1/16 res upsample): soft storm haze
uniform float hazeMix;      // energy-conserving mix toward tHaze (0 = off)
uniform float lumaAlpha;    // 1: write display luma to A (FXAA follows), 0: A = 1
uniform vec2 dropTexel;
uniform sampler2D tDrops;   // RG = drop surface gradient, B = drop mask, A = mist
uniform vec2 resolution;
uniform float bloomStrength;
uniform float veil;
uniform float halation;
uniform float starAmount;
uniform float caAmount;
uniform float vignetteAmount;
uniform float grainAmount;  // extra static luma dither (codes); 0 = dither only
uniform float gradeAmount;
uniform vec3 whiteBalance;  // camera WB gains (linear), applied when gradeAmount > 0
uniform float blackLevel;   // black pedestal (display-linear; 0 = none)
uniform float dropsOn;
uniform float dropRefraction;
uniform float wetness;
uniform vec4 lampUv;          // xy searchlight, zw lantern (screen uv)
uniform vec4 lampAux;         // xy mast work flood (screen uv)
uniform float lampGlare;      // gain on the lamp scatter PSF (0 = off)
uniform float radPerUv;       // radians per uv unit vertically (2 tan(fov/2))
in vec2 vUv;
flat in float vExpo;          // exposure multiplier (COMPOSITE_VERT)
flat in vec3 vAvg;            // frame-average radiance
flat in vec3 vLamp0;          // lamp irradiance at the lens: searchlight, lantern, mast flood
flat in vec3 vLamp1;
flat in vec3 vLamp2;
layout(location = 0) out vec4 outColor;
${COMMON}
${DOF_COMMON}
${GLOW_COMMON}

// Lens scatter PSF (per steradian) of a point source, normalised to integrate to 1 over the plane:
// p(theta) = t0 / (2 pi (theta^2 + t0^2)^1.5). Two scales: a tight aureole around the image of
// the lamp (coating and surface scatter) and a broad veil (barrel, salt film); tails ~1/theta^3.
float psfPoisson(float th2, float t0) {
  float q = th2 + t0 * t0;
  return t0 / (6.2831853 * q * sqrt(q));
}
vec3 lampVeil(vec2 uv, vec2 luv, vec3 E, float aspect) {
  vec2 d = (uv - luv) * vec2(aspect, 1.0) * radPerUv;
  float th2 = dot(d, d);
  // Fractions of the flux in each lobe (dry lens); a wet, salty front element scatters far more
  // into the broad veil.
  // (Dry fractions ~5% in all: a long zoom behind a salt-crusted front element in driving rain.)
  // Comfort: the wet-lens increase is capped at 1.2x (was ~4x): lamps must not veil the frame.
  float p = 0.012 * psfPoisson(th2, 0.0016) + 0.028 * (1.0 + 0.2 * wetness) * psfPoisson(th2, 0.03)
          + 0.012 * psfPoisson(th2, 0.1);
  return E * p;
}

// ACES fitted (Stephen Hill): sRGB -> AP1-ish input matrix, RRT+ODT rational fit, output matrix.
const mat3 ACES_IN = mat3(
  0.59719, 0.07600, 0.02840,
  0.35458, 0.90834, 0.13383,
  0.04823, 0.01566, 0.83777);
const mat3 ACES_OUT = mat3(
  1.60475, -0.10208, -0.00327,
  -0.53108, 1.10813, -0.07276,
  -0.07367, -0.00605, 1.07602);
vec3 rrtOdt(vec3 v) {
  vec3 a = v * (v + 0.0245786) - 0.000090537;
  vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return a / b;
}
vec3 acesFitted(vec3 c) {
  c = ACES_IN * (c / 0.6);
  c = rrtOdt(c);
  return clamp(ACES_OUT * c, 0.0, 1.0);
}
vec3 toSRGB(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

// Lateral chromatic aberration: per-channel magnification about the optical centre.
vec3 sceneCA(vec2 uv) {
  if (caAmount <= 0.0) return texture(tScene, uv).rgb;
  vec2 d = uv - 0.5;
  vec2 dr = d * caAmount;
  // The shift is sub-pixel over most of the frame, so red and blue come from bilinear blends of
  // neighbouring pixels. Green gets a matching blend (two taps straddling uv): sampled at the exact
  // pixel centre it would keep the full per-pixel noise of the volumetrics while red and blue are
  // smoothed, and after the concave tone curve that difference reads as a magenta cast over noisy
  // bright glow (the lilac halo around the searchlight).
  vec4 a = texture(tScene, uv + dr);
  vec4 b = texture(tScene, uv - dr);
  return vec3(a.r, 0.5 * (a.g + b.g), b.b);
}

// The half-res glow at full res: bilinear, but only between texels (of either layer) on the same surface
// as this pixel, so the glow behind the wheelhouse or a rail does not bleed over it. Explicit LOD: safe
// in any branch.
vec3 glowAt(vec2 uv) {
  float iz = invDepth.x + invDepth.y * textureLod(tDepth, uv, 0.0).r;
  ivec2 sz = textureSize(tGlow, 0);
  ivec2 hi = sz - 1;
  vec2 p = uv * vec2(sz) - 0.5;
  ivec2 i = ivec2(floor(p));
  vec2 f = fract(p);
  ivec2 p00 = clamp(i, ivec2(0), hi), p10 = clamp(i + ivec2(1, 0), ivec2(0), hi);
  ivec2 p01 = clamp(i + ivec2(0, 1), ivec2(0), hi), p11 = clamp(i + ivec2(1, 1), ivec2(0), hi);
  vec4 a = texelFetch(tGlow, p00, 0), b = texelFetch(tGlow, p10, 0);
  vec4 c = texelFetch(tGlow, p01, 0), d = texelFetch(tGlow, p11, 0);
  vec4 an = texelFetch(tGlowNear, p00, 0), bn = texelFetch(tGlowNear, p10, 0);
  vec4 cn = texelFetch(tGlowNear, p01, 0), dn = texelFetch(tGlowNear, p11, 0);
  vec4 w = vec4((1.0 - f.x) * (1.0 - f.y), f.x * (1.0 - f.y), (1.0 - f.x) * f.y, f.x * f.y);
  vec4 z = vec4(a.a, b.a, c.a, d.a), zn = vec4(an.a, bn.a, cn.a, dn.a);
  vec4 wn = w * glowEdge(zn, z) * glowAgree(zn, iz);
  w *= glowAgree(z, iz);
  return (a.rgb * w.x + b.rgb * w.y + c.rgb * w.z + d.rgb * w.w
        + an.rgb * wn.x + bn.rgb * wn.y + cn.rgb * wn.z + dn.rgb * wn.w) / dot(w + wn, vec4(1.0));
}

void main() {
  vec2 uv = vUv;
  float aspect = resolution.x / resolution.y;
  float expo = vExpo;

  vec3 col = sceneCA(uv);
  // Depth of field: the half-res gather replaces the sharp image where the CoC exceeds ~1 px.
  if (dofOn > 0.5) {
    vec4 db = texture(tDof, uv);
    float a = max(smoothstep(0.6, 1.5, abs(cocOf(texture(tDepth, uv).r))), db.a);
    col = mix(col, db.rgb, a);
  }
  // The lamp halos and the searchlight beam belong to the scene: added before anything the lens does.
  if (glowOn > 0.5) col += glowAt(uv);

  // ---- water drops on the front element ----
  // Drops only redirect light (refraction, total internal reflection at steep rims); they never add
  // any. Over a dark, featureless sky a drop is nearly invisible; near lights it catches them.
  float glowBoost = 0.0;
  if (dropsOn > 0.5) {
    // Defocus: the drops sit on the front element of a long lens focused tens of metres away, far
    // from the focal plane -> soft edges (9-tap disc, ~2 drop texels).
    vec2 dt = dropTexel * 2.0;
    vec2 dq = dt * 0.7071;
    vec4 dr = texture(tDrops, uv) * 0.2
            + (texture(tDrops, uv + vec2(dt.x, 0.0)) + texture(tDrops, uv - vec2(dt.x, 0.0))
             + texture(tDrops, uv + vec2(0.0, dt.y)) + texture(tDrops, uv - vec2(0.0, dt.y))
             + texture(tDrops, uv + dq) + texture(tDrops, uv - dq)
             + texture(tDrops, uv + vec2(dq.x, -dq.y)) + texture(tDrops, uv + vec2(-dq.x, dq.y))) * 0.1;
    vec2 g = dr.xy;            // surface slope (height units per screen-height)
    float mask = dr.z;
    float mist = dr.w;
    if (mask > 0.002) {
      float slope = length(g);
      // A drop is a small, strongly curved lens: it shows a flipped, defocused image of the scene
      // around it, sampled from further away the steeper the surface.
      vec2 off = g * dropRefraction;
      off.x /= aspect;
      vec2 ruv = clamp(uv + off, vec2(0.001), vec2(0.999));
      vec3 seen = texture(tScene, ruv).rgb;
      if (glowOn > 0.5) seen += glowAt(ruv);
      vec3 inner = mix(seen, texture(tSoft, ruv).rgb, 0.65);
      // Steep rims: total internal reflection and strong refraction send light out of the aperture.
      float rim = smoothstep(0.3, 1.8, slope);
      // The curved surface also gathers light from a wide cone, so a lamp anywhere near shows up
      // as a bright crescent: replace (not add to) part of the image with that wide view.
      vec2 huv = clamp(uv - g * 0.22 * vec2(1.0 / aspect, 1.0), vec2(0.0), vec2(1.0));
      vec3 hl = texture(tWide, huv).rgb;
      inner = mix(inner, max(inner, hl), 0.35 * smoothstep(0.1, 0.9, slope));
      inner *= 1.0 - 0.6 * rim;
      col = mix(col, inner, mask);
      glowBoost += mask;
    }
    // Mist of tiny droplets: lowers contrast and spreads light locally (energy-conserving blur).
    float mz = clamp(mist, 0.0, 1.0);
    // Comfort: at most half the pixel is replaced by the mist blur (was 0.75), so the view stays readable.
    col = mix(col, texture(tSoft, uv).rgb * 0.8 + texture(tWide, uv).rgb * 0.2, mz * 0.5);
    glowBoost += mz;
  }

  // ---- optical glare (wet salt film on the front element makes it much stronger) ----
  vec3 bloom = texture(tBloom, uv).rgb;
  vec3 wide = texture(tWide, uv).rgb;
  // The wet film's extra scatter is kept modest and capped: a lens never mixes more than ~12% of the
  // local glow into a pixel, or a bright (flash-lit) frame gets a milky veil that lifts every black.
  // The wet front element's real cost is the broad lamp veil (lampVeil, flux based) instead.
  // Comfort: every wet-lens multiplier is capped at ~1.2x (they were 1.5-3x and stacked glare
  // around the lamps whenever the lens got wet).
  float wetK = 1.0 + 0.2 * wetness;
  float bs = min(bloomStrength * wetK * (1.0 + 0.2 * clamp(glowBoost, 0.0, 1.0)), 0.12);
  col = mix(col, bloom, bs);
  col += wide * veil * wetK;
  if (starAmount > 0.0) col += texture(tStar, uv).rgb * starAmount * wetK;
  // Global veiling glare: a fraction of all incoming light, spread evenly, and the lens ghosts of
  // very bright sources (both off by default).
  col += vAvg * veilGlobal * wetK;
  if (ghostAmount > 0.0) col += texture(tGhost, uv).rgb * ghostAmount * wetK;
  // Storm haze: a broad, low-contrast, energy-conserving glow from the wide bloom levels. It gives
  // the wet air its softness and lifts the deepest shadows gently (instead of noise), without
  // crushing anything. The source is capped near display white so a lamp or a lightning bolt
  // cannot flood the frame through it.
  if (hazeMix > 0.0) {
    vec3 hz = texture(tHaze, uv).rgb;
    float hl = lumOf(hz) * expo;
    hz *= min(1.0, 0.8 / max(hl, 1e-4));
    col = mix(col, hz, hazeMix);
  }
  // Veiling glare of the lamps themselves, from the flux that reaches the lens (not from the capped
  // rendered lamp face): added over everything, so a crest or rail in front of the lamp is washed
  // over instead of cutting a hard line through the glow.
  if (lampGlare > 0.0) {
    col += (lampVeil(uv, lampUv.xy, vLamp0, aspect) + lampVeil(uv, lampUv.zw, vLamp1, aspect)
          + lampVeil(uv, lampAux.xy, vLamp2, aspect)) * lampGlare;
  }

  // ---- exposure ----
  col *= expo;

  // Sensor-stack flare (a digital camera: no film halation layer, so no red shift): light spilling
  // beyond blown highlights (soft > local) keeps the source's own colour, flat bright areas get none.
  vec3 soft = texture(tSoft, uv).rgb * expo;
  float sl = lumOf(soft);
  vec3 hc = soft / max(sl, 1e-4) * vec3(1.0, 0.98, 0.96);
  col += halation * hc * clamp(sl - max(lumOf(col), 1.0), 0.0, 2.0);

  // Mild vignette in frame-normalised units (elliptical): ~0.88 at the edge midpoints and ~0.72 in
  // the corners at any aspect. Comfort: the old falloff took the sides to 0.49 and the corners to
  // 0.40 and buried the sea near the frame edges.
  vec2 vd = (uv - 0.5) * 2.0;
  float r2 = dot(vd, vd);
  col *= mix(1.0, 1.0 - 0.12 * pow(r2, 1.25), vignetteAmount);

  // Camera white balance (near neutral by default), then
  // the sensor's full-well clip, per channel and before the tone curve: a halogen face clips red and
  // green first (yellow) and goes white at the core; anything exposed past SAT is a flat plateau at
  // exactly display white (a true 255, not an endless roll-off toward off-white). The curve is
  // renormalised so saturation lands on 1.0 (acesFitted(6) ~ 0.974: mid-tones move < 3%).
  col *= mix(vec3(1.0), whiteBalance, gradeAmount);
  const float SAT = 6.0;
  col = min(col, vec3(SAT));
  col = min(acesFitted(col) * (1.0 / acesFitted(vec3(SAT)).g), vec3(1.0));

  // A clipped channel is a flat plateau (no dither on it).
  vec3 unclipped = step(col, vec3(0.9995));
  col += blackLevel;

  col = toSRGB(clamp(col, 0.0, 1.0));
  // Triangular luma dither, +-1 code (plus the optional grainAmount codes), in display space. It is
  // a fixed screen pattern (no time term) and identical in R, G and B: it only breaks up banding in
  // the dark gradients, it never shimmers or adds colour noise.
  float dz = ign(gl_FragCoord.xy) + ign(gl_FragCoord.yx * 1.37 + 17.0) - 1.0;
  col += dz * (1.0 + max(grainAmount, 0.0)) / 255.0 * unclipped;
  col = clamp(col, 0.0, 1.0);
  float outA = lumaAlpha > 0.5 ? dot(col, vec3(0.299, 0.587, 0.114)) : 1.0;
  outColor = vec4(col, outA);
}
`;

// ---------------------------------------------------------------------------------------------
// Lens drops: each drop is splatted additively as a smooth kernel into a field target
// (R = sum kernel*amp, G = sum kernel*amp*radius, B = mist). The normal pass thresholds the
// field (metaballs: touching drops merge with a neck) and derives the surface slope.
export const DROP_FIELD_VERT = /* glsl */ `
in vec4 iDrop;  // x, y (screen-height units, y up), radius, amplitude
in vec3 iVel;   // vx, vy (screen-height units / s), z = mist flag * 2 + per-drop seed [0,1)
uniform float aspect;
out vec2 vQ;
out vec3 vInfo; // amp, radius, mist
out vec2 vShape; // seed, contact-line irregularity
void main() {
  vec2 c = position.xy;
  float sp = length(iVel.xy);
  vec2 dir = sp > 1e-5 ? iVel.xy / sp : vec2(0.0, -1.0);
  vec2 perp = vec2(-dir.y, dir.x);
  float st = clamp(sp * 4.0, 0.0, 0.5);
  float R = iDrop.z * 1.56; // kernel radius such that the thresholded footprint ~= radius
  float along = c.y < 0.0 ? 1.0 + st * 0.35 : 1.0 + st * 1.4; // heavy head, long tail
  // Back-to-front: c.y > 0 is the tail side (opposite the motion).
  vec2 local = perp * c.x * R * (1.0 - 0.22 * st) - dir * c.y * R * along;
  vQ = c;
  vInfo = vec3(iDrop.w, iDrop.z, iVel.z >= 2.0 ? 1.0 : 0.0);
  // Pinned drops are not circles: the contact line catches on salt and dirt. Sliding drops are
  // shaped by their motion instead.
  vShape = vec2(fract(iVel.z), 0.24 * (1.0 - st * 1.6));
  vec2 p = iDrop.xy + local;
  gl_Position = vec4(p.x / aspect * 2.0 - 1.0, p.y * 2.0 - 1.0, 0.0, 1.0);
}
`;

export const DROP_FIELD_FRAG = /* glsl */ `
precision highp float;
in vec2 vQ;
in vec3 vInfo;
in vec2 vShape;
layout(location = 0) out vec4 outColor;
void main() {
  float d2 = dot(vQ, vQ);
  float th = atan(vQ.y, vQ.x);
  float sd = vShape.x * 6.2831853;
  float wob = 0.55 * cos(2.0 * th + sd) + 0.32 * cos(3.0 * th + sd * 2.7 + 1.3) + 0.18 * cos(5.0 * th + sd * 5.1 + 0.4);
  d2 *= 1.0 + vShape.y * wob;
  float k = max(1.0 - d2, 0.0);
  k *= k;
  if (vInfo.z > 0.5) {
    outColor = vec4(0.0, 0.0, k * vInfo.x, 0.0);
  } else {
    outColor = vec4(k * vInfo.x, k * vInfo.x * vInfo.y, 0.0, 0.0);
  }
}
`;

export const DROP_NORMAL_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tField;
uniform vec2 texel;
uniform float aspect;
uniform float threshold;
in vec2 vUv;
layout(location = 0) out vec4 outColor;
float height(vec2 uv) {
  vec4 f = texture(tField, uv);
  float F = f.r;
  float rr = f.g / max(F, 1e-5);       // weighted drop radius
  // Spherical-cap-like profile: excess field above threshold, scaled by radius
  // (contact angle ~ 70 deg -> height ~ 0.7 r).
  float e = max(F - threshold, 0.0) / (1.0 - threshold);
  return sqrt(e) * rr * 0.7;
}
void main() {
  // Slightly wide differences: the drops sit far out of the focal plane, so their edges are soft.
  vec2 dx = vec2(texel.x * 1.5, 0.0), dy = vec2(0.0, texel.y * 1.5);
  float hx = (height(vUv + dx) - height(vUv - dx)) / (2.0 * dx.x * aspect);
  float hy = (height(vUv + dy) - height(vUv - dy)) / (2.0 * dy.y);
  vec4 f = texture(tField, vUv);
  float mask = smoothstep(0.0, 0.12, f.r - threshold);
  float mist = (f.b * 2.0 + texture(tField, vUv + dx * 1.5).b + texture(tField, vUv - dx * 1.5).b
              + texture(tField, vUv + dy * 1.5).b + texture(tField, vUv - dy * 1.5).b) / 6.0;
  outColor = vec4(hx, hy, mask, mist * (1.0 - mask));
}
`;

// ---------------------------------------------------------------------------------------------
// Depth of field (thin lens, same aperture as the rain's defocus in Rain.ts). CoC radius in
// full-res pixels: r = 0.5 * A * focalPx * |1/z - 1/s|, signed + behind the focal plane.
// Pass 1 (half res): colour (2x2 box) + signed CoC of the nearest of the 4 depths.
// Pass 2 (1/16 res tiles): max foreground CoC over the tile and its neighbours (dilation), so a
// blurred foreground spills over sharp content behind it.
// Pass 3 (half res): scatter-as-gather (Gustafsson 2018 style) over a Vogel disc: a tap counts if
// its own CoC reaches this pixel; taps behind the centre are clamped to the centre's CoC so a
// blurred background never bleeds onto a sharp subject.
// Pass 4 (in COMPOSITE_FRAG, full res): blend the half-res result back where the full-res CoC
// (or the foreground coverage) exceeds ~1 px.

export const DOF_PREP_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tColor;
uniform sampler2D tDepth;
uniform vec2 srcTexel;    // full-res texel
in vec2 vUv;
layout(location = 0) out vec4 outColor;
${DOF_COMMON}
void main() {
  vec3 c = texture(tColor, vUv).rgb; // bilinear at the 2x2 block centre = box average
  vec2 h = srcTexel * 0.5;
  float d = min(min(texture(tDepth, vUv + vec2(-h.x, -h.y)).r, texture(tDepth, vUv + vec2(h.x, -h.y)).r),
                min(texture(tDepth, vUv + vec2(-h.x, h.y)).r, texture(tDepth, vUv + vec2(h.x, h.y)).r));
  outColor = vec4(min(c, vec3(65000.0)), cocOf(d));
}
`;

export const DOF_TILE_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tPrep;  // half res, A = signed CoC
uniform vec2 prepTexel;
in vec2 vUv;
layout(location = 0) out vec4 outColor;
void main() {
  // This tile (8x8 half-res px) and its neighbours: 24x24 half-res px, every 3rd px.
  float m = 0.0;
  for (int j = 0; j < 8; j++) {
    for (int i = 0; i < 8; i++) {
      vec2 o = (vec2(float(i), float(j)) - 3.5) * 3.0;
      float c = texture(tPrep, vUv + o * prepTexel).a;
      m = max(m, -c); // foreground (negative) CoC only
    }
  }
  outColor = vec4(m, 0.0, 0.0, 1.0);
}
`;

export const DOF_GATHER_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tPrep;
uniform sampler2D tTile;
uniform vec2 fullTexel;   // full-res texel (CoC units are full-res px)
uniform float frameIndex;
in vec2 vUv;
layout(location = 0) out vec4 outColor;
${COMMON}
const int TAPS = 24;
void main() {
  vec4 c0 = texture(tPrep, vUv);
  float coc0 = c0.a;
  float r0 = abs(coc0);
  float R = max(r0, texture(tTile, vUv).r);
  if (R < 0.6) { outColor = vec4(c0.rgb, 0.0); return; }
  vec3 col = c0.rgb;
  float tot = 1.0;
  float fg = 0.0;
  // Comfort: fixed per-pixel rotation (no frameIndex term), so the defocus does not shimmer.
  float rot = ign(gl_FragCoord.xy) * 6.2831853;
  for (int i = 0; i < TAPS; i++) {
    float fi = float(i) + 0.5;
    float rr = R * sqrt(fi / float(TAPS));
    float th = fi * 2.3999632 + rot;
    vec2 o = vec2(cos(th), sin(th)) * rr;
    vec4 s = texture(tPrep, vUv + o * fullTexel);
    float rs = abs(s.a);
    bool behind = s.a > coc0;
    float re = behind ? min(rs, r0) : rs;
    float m = smoothstep(rr - 0.75, rr + 0.75, re);
    col += mix(col / tot, s.rgb, m);
    tot += 1.0;
    if (!behind) fg = max(fg, m * smoothstep(0.6, 1.5, rs));
  }
  outColor = vec4(col / tot, fg);
}
`;


// ---------------------------------------------------------------------------------------------
// Lens ghosts: reflections between lens surfaces image every very bright source again, mirrored
// through the optical centre at different scales, defocused into soft iris-shaped blobs with the
// tint of the coatings. Source = 1/8-res downsample, thresholded against the current exposure.
export const GHOST_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tSrc;
uniform sampler2D tAdapt;
uniform vec2 srcTexel;
uniform float threshold;
uniform float aspect;
uniform float rot;
in vec2 vUv;
layout(location = 0) out vec4 outColor;
${COMMON}
float expo;
vec3 bright(vec2 uv) {
  vec3 c = texture(tSrc, uv).rgb * expo;
  float l = lumOf(c);
  float k = max(l - threshold, 0.0) / max(l, 1e-4);
  // Only the part of the frame the glass actually sees.
  vec2 e = abs(uv - 0.5);
  k *= step(e.x, 0.5) * step(e.y, 0.5);
  return c * k / max(expo, 1e-4);
}
// Defocused image of the mirrored source: at f/2.8 the iris is wide open and nearly round, so a
// point source ghosts as a defined, evenly filled disc (16-tap Vogel disc over the 1/8-res
// source, whose own footprint fills the gaps between taps).
vec3 ghost(float s, float rad, vec3 tint) {
  vec2 g = 0.5 + (vUv - 0.5) * s;
  vec3 a = vec3(0.0);
  for (int i = 0; i < 16; i++) {
    float fi = float(i) + 0.5;
    float rr = rad * sqrt(fi / 16.0);
    float an = rot + fi * 2.3999632;
    a += bright(g + vec2(cos(an) / aspect, sin(an)) * rr);
  }
  a *= 1.0 / 16.0;
  // Ghosts vignette off toward the edge of the image circle.
  float edge = smoothstep(0.62, 0.35, length((vUv - 0.5) * vec2(aspect, 1.0)) * mix(1.0, abs(s), 0.5));
  return a * tint * edge;
}
void main() {
  expo = texture(tAdapt, vec2(0.5)).g;
  // Weights = fraction of the source's flux in each ghost (two reflections off coated surfaces,
  // ~1e-4 each for a multi-element zoom) divided by the ghost's area magnification 1/s^2.
  // Disc radii (screen height) grow with the ghost's defocus. The disc spreads the same flux over a
  // larger area, so the weights already account for the dilution through the averaging.
  vec3 acc = ghost(-0.45, 0.02, vec3(0.6, 1.0, 0.75)) * (4e-4 / 0.2025)
           + ghost(-0.9, 0.03, vec3(1.0, 0.65, 0.9)) * (3e-4 / 0.81)
           + ghost(-1.6, 0.05, vec3(0.75, 0.85, 1.0)) * (3e-4 / 2.56)
           + ghost(0.4, 0.02, vec3(1.0, 0.9, 0.65)) * (2e-4 / 0.16)
           + ghost(0.75, 0.03, vec3(0.65, 1.0, 1.0)) * (2e-4 / 0.5625);
  outColor = vec4(acc, 1.0);
}
`;

// Lamp glare sources (3x1): the irradiance each very bright lamp (x = 0 searchlight, x = 1 deck
// lantern, x = 2 mast work floods) puts on the front element, times the fraction of its face the lens actually sees.
// The rendered lamp face is capped far below its real radiance (a searchlight looking down the
// lens is ~1e5x the murk), so the scene's own bloom cannot carry its veiling glare; the composite
// spreads this flux with the lens' scatter PSF instead, on top of everything (foreground occluders
// included), the way a real lens veils a frame aimed into a lamp.
// Visibility: a Vogel disc of depth taps over the lamp's projected face (a crest, spray or the
// wheelhouse in front of it hides it smoothly). RGB = irradiance * visibility, A = visibility.
export const LAMP_GLARE_FRAG = /* glsl */ `
precision highp float;
${LIGHTING_GLSL}
uniform sampler2D tDepth;
uniform vec3 camPos;
uniform vec4 lampUv;      // xy searchlight, zw lantern (screen uv)
uniform float lowHaze;    // spume layer gain (FOG_FRAG)
uniform vec4 lampInfo;    // x/y: view depth of the searchlight / lantern (m, <= 0 = behind the camera), z/w: face radius (uv, y units)
uniform vec4 lampAux;     // mast work flood: xy screen uv, z view depth, w face radius (both heads)
uniform float aspect;
uniform float cameraNear;
uniform float cameraFar;
layout(location = 0) out vec4 outColor;
float linDepthG(float d) {
  float z = d * 2.0 - 1.0;
  return 2.0 * cameraNear * cameraFar / (cameraFar + cameraNear - z * (cameraFar - cameraNear));
}
float faceVis(vec2 uv, float z, float rad) {
  if (z <= 0.0) return 0.0;
  // Off-frame sources still veil the frame, but their visibility is unknown: use the nearest edge
  // of the frame and fade out over ~15% of the frame.
  vec2 cuv = clamp(uv, vec2(0.002), vec2(0.998));
  float outside = length((uv - cuv) * vec2(aspect, 1.0));
  float fade = 1.0 - smoothstep(0.0, 0.15, outside);
  if (fade <= 0.0) return 0.0;
  float v = 0.0;
  for (int i = 0; i < 12; i++) {
    float fi = float(i) + 0.5;
    float r = rad * sqrt(fi / 12.0);
    float an = fi * 2.3999632;
    vec2 q = clamp(cuv + vec2(cos(an) / aspect, sin(an)) * r, vec2(0.0), vec2(1.0));
    // Visible where the depth buffer reaches the lamp (its own housing sits within ~0.6 m).
    v += step(z - 0.6, linDepthG(texture(tDepth, q).r));
  }
  return v / 12.0 * fade;
}
void main() {
  int i = int(gl_FragCoord.x);
  vec3 L;
  vec3 E;
  float vis;
  vec3 lp;
  if (i == 0) {
    E = spotLight(camPos, L);
    vis = faceVis(lampUv.xy, lampInfo.x, lampInfo.z);
    lp = spotPos;
  } else if (i == 1) {
    E = lanternLight(camPos, L);
    vis = faceVis(lampUv.zw, lampInfo.y, lampInfo.w);
    lp = lanternPos;
  } else {
    // Mast work floods (the pair under the yard, mirrored into lighting.flood* at their midpoint):
    // blinding only from inside their wide cone (floodLight returns 0 outside it).
    E = floodLight(camPos, L);
    vis = faceVis(lampAux.xy, lampAux.z, lampAux.w);
    lp = floodPos;
  }
  // Extinction along the path to the lens (applyFog's law plus the spume layer of FOG_FRAG).
  float dist = length(lp - camPos);
  float hAvg = max(0.5 * (lp.y + camPos.y), 0.0);
  float extra = max(7.0 * exp(-hAvg / 9.0) - 2.5 * exp(-hAvg / 6.0), 0.0) * lowHaze;
  E *= exp(-fogDensity * (dist * (1.0 + 2.5 * exp(-hAvg / 6.0)) + max(dist - 80.0, 0.0) * extra));
  outColor = vec4(E * vis, vis);
}
`;

// Split render: depth-of-field blend at full res (the half-res gather back where the CoC exceeds
// ~1 px), written to a full-res target that the backdrop copies back into hdr under the FX layer.
export const DOF_RESOLVE_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tColor;
uniform sampler2D tDof;
uniform sampler2D tDepth;
uniform float dofOn;
in vec2 vUv;
layout(location = 0) out vec4 outColor;
${DOF_COMMON}
void main() {
  vec3 col = texture(tColor, vUv).rgb;
  if (dofOn > 0.5) {
    vec4 db = texture(tDof, vUv);
    float a = max(smoothstep(0.6, 1.5, abs(cocOf(texture(tDepth, vUv).r))), db.a);
    col = mix(col, db.rgb, a);
  }
  outColor = vec4(col, 1.0);
}
`;

// Split render backdrop: full-screen copy of the pre-FX image into hdr (drawn first in the FX pass).
export const BACKDROP_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tSrc;
in vec2 vUv;
layout(location = 0) out vec4 outColor;
void main() {
  outColor = vec4(texelFetch(tSrc, ivec2(gl_FragCoord.xy), 0).rgb, 1.0);
}
`;

// Frame-average radiance (1x1) for the global veiling glare: barrel and coating scatter spread a
// fraction of all the light entering the lens evenly over the image.
export const AVG_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tSrc;
layout(location = 0) out vec4 outColor;
void main() {
  ivec2 sz = textureSize(tSrc, 0);
  vec3 s = vec3(0.0);
  for (int y = 0; y < 64; y++) {
    if (y >= sz.y) break;
    for (int x = 0; x < 64; x++) {
      if (x >= sz.x) break;
      s += texelFetch(tSrc, ivec2(x, y), 0).rgb;
    }
  }
  outColor = vec4(s / float(max(sz.x * sz.y, 1)), 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Edge anti-aliasing after tone mapping (display-referred sRGB in, luma in A from the composite).
// A cheap luma-contrast edge filter: find pixels whose 4-neighbourhood spans a visible luma step,
// estimate the edge tangent from the diagonal luma differences and average a few taps along it
// (two near, two far); the far average is used only if it stays inside the local luma range, so
// thin bright features (rigging, foam lines) are smoothed but not smeared. Cheaper than MSAA here
// and it also softens single-pixel specular crawl on the water.
export const FXAA_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tSrc;
uniform vec2 texel;
in vec2 vUv;
layout(location = 0) out vec4 outColor;
float lumA(vec2 uv) { return texture(tSrc, uv).a; }
void main() {
  vec4 cM = texture(tSrc, vUv);
  float lM = cM.a;
  float lN = lumA(vUv + vec2(0.0, texel.y));
  float lS = lumA(vUv - vec2(0.0, texel.y));
  float lE = lumA(vUv + vec2(texel.x, 0.0));
  float lW = lumA(vUv - vec2(texel.x, 0.0));
  float lMin = min(lM, min(min(lN, lS), min(lE, lW)));
  float lMax = max(lM, max(max(lN, lS), max(lE, lW)));
  // Skip flat areas (and the faint dither): only visible steps get filtered.
  if (lMax - lMin < max(0.04, lMax * 0.15)) { outColor = vec4(cM.rgb, 1.0); return; }
  float lNE = lumA(vUv + texel);
  float lNW = lumA(vUv + vec2(-texel.x, texel.y));
  float lSE = lumA(vUv + vec2(texel.x, -texel.y));
  float lSW = lumA(vUv - texel);
  // Gradient across the edge, rotated 90 degrees = direction along it.
  vec2 dir = vec2((lSW + lSE) - (lNW + lNE), (lNW + lSW) - (lNE + lSE));
  float bias = max((lNW + lNE + lSW + lSE) * 0.03, 1.0 / 128.0);
  float scale = 1.0 / (min(abs(dir.x), abs(dir.y)) + bias);
  dir = clamp(dir * scale, vec2(-6.0), vec2(6.0)) * texel;
  vec3 cNear = 0.5 * (texture(tSrc, vUv - dir * (1.0 / 6.0)).rgb + texture(tSrc, vUv + dir * (1.0 / 6.0)).rgb);
  vec3 cFar = 0.5 * cNear + 0.25 * (texture(tSrc, vUv - dir * 0.5).rgb + texture(tSrc, vUv + dir * 0.5).rgb);
  float lF = dot(cFar, vec3(0.299, 0.587, 0.114));
  vec3 col = (lF < lMin || lF > lMax) ? cNear : cFar;
  outColor = vec4(col, 1.0);
}
`;
