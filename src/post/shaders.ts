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
  float jit = ign(gl_FragCoord.xy + frameIndex * 5.588238) - 0.5;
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
  vec4 w = invViewProj * vec4(vUv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
  bool skyPx = d >= 0.999999;
  vec3 dir = normalize(w.xyz / w.w - camPos);
  float dist = skyPx ? 1e5 : length(w.xyz / w.w - camPos);
  // Same rain-veil modulation of the flash-lit murk as the sky's horizon haze (Sky.ts); 1 at and
  // below the horizon, so geometry fogged by applyFog() still converges on it.
  // flashMurk (Sky.ts): the murk's own glow under the lit deck, part of the sky's horizon haze.
  vec3 murk = flashMurk(dir);
  vec3 fc = fogColor + (flashInscatter(dir) + murk) * flashVeilHaze(dir, camPos);
  // The lightning-lit rain curtains (Sky.ts flashCurtain) are part of the murk's far-field colour.
  // The sky carries them already, and the water shader converges its far field on the sky's horizon
  // (env map), so the distant sea has them too; here they only set what denser murk tends toward.
  if (curtainOn > 0.5) fc += flashCurtain(vec3(dir.x, max(dir.y, 0.0), dir.z), camPos);
  // applyFog() (lighting.ts) fogs geometry toward fogColor + flashInscatter only. The water shader
  // takes its far field (fog fraction 0.2 -> 0.6) from the sky's horizon, which carries flashMurk;
  // add the murk glow for the part applyFog's fraction leaves out, so the sea brightens steadily into
  // the horizon haze under a flash instead of dipping into a dark band before it.
  if (!skyPx && flashSky > 1e-4) {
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
  if (!skyPx && lowHaze > 0.0) {
    vec3 wp = w.xyz / w.w;
    float hAvg = max(0.5 * (wp.y + camPos.y), 0.0);
    float extra = max(7.0 * exp(-hAvg / 9.0) - 2.5 * exp(-hAvg / 6.0), 0.0);
    float Tl = exp(-max(dist - 80.0, 0.0) * fogDensity * extra * lowHaze);
    col = max(fc + (col - fc) * Tl, vec3(0.0));
  }
  if (fogStruct > 0.0 && dist > 20.0) {
    // March from 20 m to the surface (geometry) or through ~700 m of murk (sky, where the deck
    // hides behind it anyway).
    float t0 = 20.0;
    float t1 = skyPx ? 700.0 : min(dist, 2500.0);
    float dt = (t1 - t0) / 5.0;
    float j = ignF(gl_FragCoord.xy + frameIndex * 5.588238);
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
    // Clear gaps may lift the murk on nearby geometry, but must not sharpen the distant swell back
    // out of it (that is what draws the far crests as a ridge line).
    T = skyPx ? clamp(T, 0.5, 1.3) : clamp(T, 0.3, mix(1.5, 1.0, smoothstep(150.0, 400.0, dist)));
    col = max(fc + (col - fc) * T, vec3(0.0));
  }
  outColor = vec4(col, 1.0);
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
in vec2 vUv;
layout(location = 0) out vec4 outColor;
${COMMON}
vec3 tap(vec2 o) { return min(texture(tSrc, vUv + o * srcTexel).rgb, vec3(65000.0)); }
float kw(vec3 c) { return 1.0 / (1.0 + lumOf(c)); }
void main() {
  vec3 a = tap(vec2(-2.0, 2.0)), b = tap(vec2(0.0, 2.0)), c = tap(vec2(2.0, 2.0));
  vec3 d = tap(vec2(-2.0, 0.0)), e = tap(vec2(0.0, 0.0)), f = tap(vec2(2.0, 0.0));
  vec3 g = tap(vec2(-2.0, -2.0)), h = tap(vec2(0.0, -2.0)), i = tap(vec2(2.0, -2.0));
  vec3 j = tap(vec2(-1.0, 1.0)), k = tap(vec2(1.0, 1.0));
  vec3 l = tap(vec2(-1.0, -1.0)), m = tap(vec2(1.0, -1.0));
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
  float w = 0.35 + exp(-dot(d, d) * 5.0); // centre-weighted average metering
  // Expose for the lit subject: lit surfaces (deck under the flood, lamp-lit spray) count extra, so a
  // small boat in a wide shot still drives the meter instead of the empty murk around it.
  w *= 1.0 + 3.0 * smoothstep(log(0.08), log(2.0), log(L));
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
  // Night-camera key: a camera at night exposes for the lit subject and lets the ambient fall
  // toward the noise floor; the mid-grey target sinks steeply for dark scenes, and gain is capped
  // like a sensor's maximum ISO.
  // The key sinks with the scene (exponent 0.65): the ambient murk sits ~2.5 stops under mid-grey
  // instead of being gained up to a flat grey where sky equals sea.
  float key = clamp(0.18 * pow(L / 0.6, 0.65), 0.009, 0.18);
  float dip = prev.a;
  if (dipMax < 0.0 && manualExposure <= 0.0) {
    float overEV = (measured - a) * 1.442695;
    float goal = dipArm > 0.5 ? clamp(-dipGain * (overEV - dipHeadroom), dipMax, 0.0) : 0.0;
    if (goal < dip) dip += (goal - dip) * (1.0 - exp(-dt / max(dipTau, 1e-3)));
    else if (dipHold < 0.5) dip *= exp(-dt / 0.7);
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
// Final composite: lens drops -> lateral CA -> bloom/veil/halation/starburst -> exposure ->
// vignette -> photon noise -> white balance + per-channel soft clip -> ACES (Hill fit) ->
// black pedestal + read noise -> sRGB -> dither.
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
uniform sampler2D tGhost;   // lens ghosts (quarter res, scene units)
uniform sampler2D tAvg;     // 1x1 frame-average radiance
uniform float ghostAmount;
uniform float veilGlobal;
uniform sampler2D tAdapt;   // 1x1 exposure state
uniform sampler2D tAdaptPrev; // previous frame's exposure state (rolling shutter)
uniform vec2 dropTexel;
uniform sampler2D tDrops;   // RG = drop surface gradient, B = drop mask, A = mist
uniform vec2 resolution;
uniform float bloomStrength;
uniform float veil;
uniform float halation;
uniform float starAmount;
uniform float caAmount;
uniform float vignetteAmount;
uniform float grainAmount;
uniform float grainSize;    // grain cell size in render pixels
uniform float gradeAmount;
uniform vec3 whiteBalance;  // camera WB gains (linear), applied when gradeAmount > 0
uniform float blackLevel;   // sensor black pedestal (display-linear)
uniform float dropsOn;
uniform float dropRefraction;
uniform float frameIndex;
uniform float rsOn;
uniform float rsBand;
uniform float wetness;
uniform sampler2D tLampGlare; // 3x1: lamp irradiance at the lens * visibility (searchlight, lantern, mast flood)
uniform vec4 lampUv;          // xy searchlight, zw lantern (screen uv)
uniform vec4 lampAux;         // xy mast work flood (screen uv)
uniform float lampGlare;      // gain on the lamp scatter PSF (0 = off)
uniform float radPerUv;       // radians per uv unit vertically (2 tan(fov/2))
in vec2 vUv;
layout(location = 0) out vec4 outColor;
${COMMON}
${DOF_COMMON}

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
  float p = 0.012 * psfPoisson(th2, 0.0016) + (0.028 + 0.08 * wetness) * psfPoisson(th2, 0.03)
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

// Sensor grain: ~1.6 px cells (demosaicing + the camera's own noise reduction leave noise that is
// a little coarser than a pixel), bilinearly blended and renormalised to unit variance; the cell
// lattice moves every frame. x = luma (approx. gaussian), y/z = decorrelated red / blue chroma.
vec3 cellNoise(ivec2 c, uint f) {
  uint h1 = hashU(uint(c.x) * 1973u + hashU(uint(c.y) * 9277u + f * 26699u));
  uint h2 = hashU(h1 ^ 0x9e3779b9u);
  float a = float(h1 & 0xffffu) * (1.0 / 65536.0);
  float b = float(h1 >> 16u) * (1.0 / 65536.0);
  float r = float(h2 & 0xffffu) * (1.0 / 65536.0);
  float q = float(h2 >> 16u) * (1.0 / 65536.0);
  return vec3((a + b - 1.0) * 2.449, (r - 0.5) * 3.464, (q - 0.5) * 3.464);
}
vec3 grain(vec2 px) {
  uint f = uint(frameIndex);
  vec2 jit = vec2(float(hashU(f * 3u + 1u) & 1023u), float(hashU(f * 7u + 5u) & 1023u)) / 1024.0;
  vec2 g = px / grainSize + jit * 8.0;
  vec2 i = floor(g);
  vec2 t = g - i;
  t = t * t * (3.0 - 2.0 * t);
  ivec2 c = ivec2(i);
  vec4 w = vec4((1.0 - t.x) * (1.0 - t.y), t.x * (1.0 - t.y), (1.0 - t.x) * t.y, t.x * t.y);
  vec3 n = cellNoise(c, f) * w.x + cellNoise(c + ivec2(1, 0), f) * w.y
         + cellNoise(c + ivec2(0, 1), f) * w.z + cellNoise(c + ivec2(1, 1), f) * w.w;
  return n * inversesqrt(max(dot(w, w), 1e-4));
}

void main() {
  vec2 uv = vUv;
  float aspect = resolution.x / resolution.y;
  vec4 st = texture(tAdapt, vec2(0.5));
  float expo = st.g;

  vec3 col = sceneCA(uv);
  // Depth of field: the half-res gather replaces the sharp image where the CoC exceeds ~1 px.
  if (dofOn > 0.5) {
    vec4 db = texture(tDof, uv);
    float a = max(smoothstep(0.6, 1.5, abs(cocOf(texture(tDepth, uv).r))), db.a);
    col = mix(col, db.rgb, a);
  }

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
      vec3 inner = mix(texture(tScene, ruv).rgb, texture(tSoft, ruv).rgb, 0.65);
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
    col = mix(col, texture(tSoft, uv).rgb * 0.8 + texture(tWide, uv).rgb * 0.2, mz * 0.75);
    glowBoost += mz;
  }

  // ---- optical glare (wet salt film on the front element makes it much stronger) ----
  vec3 bloom = texture(tBloom, uv).rgb;
  vec3 wide = texture(tWide, uv).rgb;
  // The wet film's extra scatter is kept modest and capped: a lens never mixes more than ~12% of the
  // local glow into a pixel, or a bright (flash-lit) frame gets a milky veil that lifts every black.
  // The wet front element's real cost is the broad lamp veil (lampVeil, flux based) instead.
  float bs = min(bloomStrength * (1.0 + 0.6 * wetness) * (1.0 + 0.4 * clamp(glowBoost, 0.0, 1.0)), 0.12);
  col = mix(col, bloom, bs);
  col += wide * veil * (1.0 + 1.0 * wetness);
  col += texture(tStar, uv).rgb * starAmount * (1.0 + 1.5 * wetness);
  // Global veiling glare: a fraction of all incoming light, spread evenly (3-5x through a wet,
  // salty front element), and the lens ghosts of very bright sources.
  col += texture(tAvg, vec2(0.5)).rgb * veilGlobal * (1.0 + 1.0 * wetness);
  col += texture(tGhost, uv).rgb * ghostAmount * (1.0 + 2.0 * wetness);
  // Veiling glare of the lamps themselves, from the flux that reaches the lens (not from the capped
  // rendered lamp face): added over everything, so a crest or rail in front of the lamp is washed
  // over instead of cutting a hard line through the glow.
  if (lampGlare > 0.0) {
    vec4 g0 = texelFetch(tLampGlare, ivec2(0, 0), 0);
    vec4 g1 = texelFetch(tLampGlare, ivec2(1, 0), 0);
    vec4 g2 = texelFetch(tLampGlare, ivec2(2, 0), 0);
    col += (lampVeil(uv, lampUv.xy, g0.rgb, aspect) + lampVeil(uv, lampUv.zw, g1.rgb, aspect)
          + lampVeil(uv, lampAux.xy, g2.rgb, aspect)) * lampGlare;
  }

  // ---- exposure ----
  col *= expo;

  // Sensor-stack flare (a digital camera: no film halation layer, so no red shift): light spilling
  // beyond blown highlights (soft > local) keeps the source's own colour, flat bright areas get none.
  vec3 soft = texture(tSoft, uv).rgb * expo;
  float sl = lumOf(soft);
  vec3 hc = soft / max(sl, 1e-4) * vec3(1.0, 0.98, 0.96);
  col += halation * hc * clamp(sl - max(lumOf(col), 1.0), 0.0, 2.0);

  // Rolling shutter: on a large inter-frame brightness jump (lightning), rows read out before the
  // change keep the previous frame's exposure level. Sensor reads top to bottom.
  if (rsOn > 0.5) {
    float jump = texture(tAdaptPrev, vec2(0.5)).b - st.b; // log(prev / cur) of the metered level
    if (abs(jump) > 0.8) {
      float topSide = smoothstep(rsBand - 0.04, rsBand + 0.04, uv.y);
      col *= mix(1.0, exp(clamp(jump, -4.0, 2.5)), topSide);
    }
  }

  // Natural vignetting (cos^4-like falloff) in scene-linear.
  vec2 vd = (uv - 0.5) * vec2(aspect, 1.0);
  float r2 = dot(vd, vd);
  col *= mix(1.0, 1.0 / pow(1.0 + 0.55 * r2, 2.0), vignetteAmount);

  // Photon shot noise in the linear signal (sqrt of signal), mostly luma with some chroma.
  vec3 gn = grainAmount > 0.0 ? grain(gl_FragCoord.xy) : vec3(0.0);
  if (grainAmount > 0.0) {
    float sig = lumOf(max(col, vec3(0.0)));
    float sShot = grainAmount * sqrt(0.0012 * sig);
    col = max(col + vec3(gn.x + gn.y * 0.45, gn.x, gn.x + gn.z * 0.6) * sShot, vec3(0.0));
  }

  // Camera white balance (fixed ~4300 K: tungsten lamps go amber, sky light and sea go blue), then
  // the sensor's full-well clip, per channel and before the tone curve: a halogen face clips red and
  // green first (yellow) and goes white at the core; anything exposed past SAT is a flat plateau at
  // exactly display white (a true 255, not an endless roll-off toward off-white). The curve is
  // renormalised so saturation lands on 1.0 (acesFitted(6) ~ 0.974: mid-tones move < 3%).
  col *= mix(vec3(1.0), whiteBalance, gradeAmount);
  const float SAT = 6.0;
  col = min(col, vec3(SAT));
  col = min(acesFitted(col) * (1.0 / acesFitted(vec3(SAT)).g), vec3(1.0));

  // Sensor black pedestal and read noise after the tone curve: a real camera never outputs digital
  // zero; the shadows sit on a noisy floor with blotchy chroma (gamma lifts it in sRGB). The read
  // noise is on a coarser lattice than the shot noise (~2.5 px cells: the camera's chroma noise
  // reduction), chroma-heavy, and strong enough that pure-pedestal blacks carry about as much grain
  // (~3-4 codes) as the murk above them (5-6) instead of sitting dead flat.
  // A channel at full well is a flat plateau: the read noise sits before the ADC clip in a real
  // camera, so a clipped channel carries none (and no dither).
  vec3 unclipped = step(col, vec3(0.9995));
  if (grainAmount > 0.0) {
    float sRead = grainAmount * 0.0014;
    vec3 gr = grain(gl_FragCoord.xy * (1.0 / 1.6) + 37.0);
    col += blackLevel + vec3(gr.x * 0.6 + gr.y * 1.1, gr.x * 0.6 - (gr.y + gr.z) * 0.35, gr.x * 0.6 + gr.z * 1.2) * sRead * unclipped;
  } else {
    col += blackLevel;
  }

  col = toSRGB(clamp(col, 0.0, 1.0));
  // Triangular dither, +-1 LSB, kills banding in the dark gradients.
  float dz = ign(gl_FragCoord.xy + frameIndex * 7.13) + ign(gl_FragCoord.yx * 1.37 + frameIndex * 3.1) - 1.0;
  col += dz / 255.0 * unclipped;
  outColor = vec4(col, 1.0);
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
  float rot = ign(gl_FragCoord.xy + frameIndex * 5.588238) * 6.2831853;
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
