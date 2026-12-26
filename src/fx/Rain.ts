import * as THREE from 'three';
import { LIGHTING_GLSL, lighting } from '../render/lighting';
import { SEED, WIND_DIR, WIND_SPEED } from '../config';
import type { OceanSim } from '../ocean/OceanSim';

/**
 * Heavy wind-driven night rain.
 *
 * - Drops: ~23k motion-blurred streaks in three nested camera-centred wrapping boxes (12 / 30 / 70 m),
 *   (comfort: ~1 drop/m^3 near the lens, faded in from 1.5-4 m so no defocused discs cross it), plus a 16 m box anchored in the deck flood's cone so the
 *   boat's lights always show hatching rain around it, however far the camera is. Positions are a pure function of per-instance seeds,
 *   the rain clock and the integrated wind drift (uniforms), so no buffers are touched per frame.
 *   Each streak is the drop's path during a 1/50 s shutter relative to the moving camera, expanded
 *   in screen space with sub-pixel energy conservation and a thin-lens defocus for near drops.
 *   Lighting: per-drop single scattering of the lantern, searchlight, lightning and sky through a
 *   water-drop phase function (strong forward lobe + rainbow-angle glint).
 *   Lamp light (lantern, searchlight) only resolves into streaks on the nearest and boat-anchored
 *   layers; farther drops hand that energy to the volumetric beam and the lamp halos. (No stroke-freeze
 *   dots: they strobed with the lightning.)
 * - Curtains: a dozen huge ragged veils 0.25-2.5 km out, drifting with the wind. They absorb and
 *   scatter (premultiplied "over"): in ambient light they only dim the brighter horizon behind them;
 *   lightning lights them up.
 * - Searchlight beam glow: a cone following lighting.spotPos/spotDir/spotCos, ray-marched in-scattering
 *   of the searchlight by a gusty, wind-streaked rain/spume medium with extinction along both legs,
 *   ending on the real wave surface (call setOcean(sim) once). Set `beamScatter = 0` to disable.
 */

const SHUTTER = 1 / 50;
const LAYERS = [
  // Comfort: the near box was ~10 drops/m^3 (25x a calm reference) and filled the lens with streaks.
  // ~1.2/m^3 near the lens now; the sense of rain comes from the mid/far layers and the curtains.
  { box: 12, count: 2000, anchored: false, beam: false },
  { box: 30, count: 5000, anchored: false, beam: false },
  { box: 70, count: 6500, anchored: false, beam: false },
  // Boat-anchored layer: drops in the deck lantern's cone, wherever the camera is (box centred on uAnchor).
  // Larger than the lit cone and faded radially, so the lit rain thins out instead of ending in a box face.
  { box: 16, count: 2500, anchored: true, beam: false },
  // Flood volume: the mast work flood lights rain (and torn spume flecks) through a ~25 m cone down to
  // the sea, so lit drops sit at every depth around the boat, not in one block. Only drops inside the
  // cone are drawn (box > 30 m marks this layer; centred on uAnchor2).
  { box: 46, count: 5000, anchored: true, beam: false },
];
/** Share of the flood-volume layer that are torn spume flecks (flat, fast, low over the sea). */
const FLECK_SHARE = 0.035;
/**
 * Beam-anchored layer: drops (and torn spume flecks) in an oriented box along the first ~34 m of the
 * searchlight beam, so the near beam is full of resolved streaks whatever the camera distance.
 * Only drops inside the cone are drawn (the rest are culled in the vertex shader).
 */
const BEAM_COUNT = 2200;
const BEAM_HALF = { x: 4.2, y: 4.2, z: 17 };
const BEAM_START = 1.0;
LAYERS.push({ box: 0, count: BEAM_COUNT, anchored: false, beam: true });
const SHEETS = 14;
const SHEET_BOX = 5200;
const SHEET_H = 950;

const DROP_VERT = /* glsl */ `
${LIGHTING_GLSL}
in vec4 aSeed; // xyz: position in the unit box, w: random
in vec4 aDrop; // x: box size (m; negative = boat-anchored layer), y: fall speed (m/s), z: diameter (m), w: wind response
uniform vec3 uCam;
uniform vec3 uAnchor;   // centre of the boat-anchored layer (in the deck lantern's cone)
uniform vec3 uAnchor2;  // centre of the flood-volume layer (in the mast flood's cone)
uniform float uLampGain;
uniform float uFloodGain; // gain on mast-flood light scattered by resolved streaks
uniform vec3 uNearPos;  // the camera boat's own deck light (lights only the drops near the lens)
uniform vec3 uNearCol;
uniform vec3 uCamVel;
uniform vec2 uDrift;
uniform vec2 uWind;
uniform float uClock;
uniform float uShutter;
uniform vec2 uVp;
uniform float uFocus;
uniform float uAperture;
uniform float uGain;
uniform float uAmbient;
uniform float uLampCap;
uniform vec3 uBeamCtr;   // centre of the beam-anchored box
uniform mat3 uBeamAx;    // its axes (columns: right, up, along the beam)
uniform vec3 uBeamHalf;  // its half extents (m)
uniform float uBeamGain; // gain on searchlight light scattered by the beam layer
out float vSide;
out float vAlong;
out float vLen;
out float vHw;
out vec3 vRad;
out float vSeedR;

uint pcgR(uint v) {
  uint state = v * 747796405u + 2891336453u;
  uint word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}
float u01(inout uint s) {
  s = pcgR(s);
  return float(s >> 8u) * (1.0 / 16777216.0);
}
float h31R(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}
float vn3R(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(h31R(i), h31R(i + vec3(1, 0, 0)), f.x), mix(h31R(i + vec3(0, 1, 0)), h31R(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(h31R(i + vec3(0, 0, 1)), h31R(i + vec3(1, 0, 1)), f.x), mix(h31R(i + vec3(0, 1, 1)), h31R(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
// Correlated gust/eddy field (values roughly in [-1, 1]), frozen into the air and advected with it,
// so neighbouring drops share their deflection: the rain shows sheets and swirls at a different
// slant, not every streak at the same angle with independent jitter.
vec3 gustField(vec3 x) {
  vec3 q = (x - vec3(uDrift.x, 0.0, uDrift.y)) * 0.23;
  vec3 a = vec3(
    sin(q.y * 1.31 + 1.7 * cos(q.z * 0.93 + 0.4 + uClock * 0.35)),
    sin(q.z * 1.13 + 1.3 * cos(q.x * 0.81 + 1.9 - uClock * 0.3)),
    sin(q.x * 1.21 + 1.5 * cos(q.y * 1.07 + 2.6 + uClock * 0.4)));
  q = q * 2.71 + vec3(4.1, 1.3, 7.7);
  a += 0.55 * vec3(
    sin(q.y * 1.31 + 1.7 * cos(q.z * 0.93 + uClock * 0.9)),
    sin(q.z * 1.13 + 1.3 * cos(q.x * 0.81 - uClock * 0.7)),
    sin(q.x * 1.21 + 1.5 * cos(q.y * 1.07 + uClock * 1.1)));
  return a * 0.65;
}
float hg(float c, float g) {
  float d = 1.0 + g * g - 2.0 * g * c;
  return (1.0 - g * g) / (4.0 * PI * d * sqrt(d));
}
// Water-drop phase function: strong forward lobe (refraction + diffraction), isotropic part,
// and the primary rainbow / glint peak near 138 degrees.
float dropPhase(float c) {
  float rb = exp(-pow((c + 0.743) / 0.05, 2.0));
  return 0.62 * hg(c, 0.8) + 0.3 / (4.0 * PI) + 0.08 * rb + 0.05 * hg(c, -0.6);
}

void main() {
  bool beamL = aDrop.x < -500.0;
  bool anchored = aDrop.x < 0.0 && !beamL;
  float box = abs(aDrop.x);
  bool floodL = anchored && box > 30.0;
  // Spume flecks: big (2.5-7.5 mm), barely falling, carried flat at full wind speed.
  bool fleck = aDrop.z > 0.0024 && aDrop.y < 3.2;
  vec3 p = aSeed.xyz * (beamL ? 2.0 * uBeamHalf : vec3(box));
  p.xz += uDrift * aDrop.w;
  p.y -= aDrop.y * uClock;
  // Small turbulent sway per drop.
  float ph = aSeed.w * 6.2831853;
  p.x += 0.18 * sin(uClock * 2.1 + ph * 3.0);
  p.z += 0.18 * sin(uClock * 1.7 + ph * 5.0);
  vec3 wpos;
  float fade;
  if (beamL) {
    // Wrap in the beam's own frame (the box is long along the beam and thin across it).
    vec3 bs = 2.0 * uBeamHalf;
    vec3 lr = transpose(uBeamAx) * (p - uBeamCtr);
    lr = mod(lr + uBeamHalf, bs) - uBeamHalf;
    wpos = uBeamCtr + uBeamAx * lr;
    vec3 eb = abs(lr) / uBeamHalf;
    fade = 1.0 - smoothstep(0.75, 1.0, eb.z);
    // Outside the cone nothing lights these drops: skip them before any other work.
    vec3 Lt;
    if (dot(spotLight(wpos, Lt), vec3(1.0)) < 1e-7 || fade <= 0.0) {
      gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
      return;
    }
  } else {
    vec3 ctr = anchored ? (floodL ? uAnchor2 : uAnchor) : uCam;
    vec3 rel = mod(p - ctr + 0.5 * box, box) - 0.5 * box;
    wpos = ctr + rel;
    vec3 e = abs(rel) / (0.5 * box);
    fade = 1.0 - smoothstep(0.7, 1.0, max(e.x, max(e.y, e.z)));
    if (floodL && fleck) {
      // Flecks fly in the lowest few metres over the sea (0.3-7 m), fading in and out at the ends.
      float fy = fract(p.y / box * 3.0);
      wpos.y = 0.3 + 6.7 * fy * fy;
      fade *= smoothstep(0.0, 0.12, fy) * (1.0 - smoothstep(0.85, 1.0, fy));
    }
  }
  if (floodL) {
    // Only the mast flood's cone lights this layer: skip everything outside it (unless a flash
    // lights the whole sky, when the drops around the boat show for a moment anyway).
    vec3 Lt;
    if ((dot(floodLight(wpos, Lt), vec3(1.0)) < 1e-6 && flashSky < 0.05) || fade <= 0.0) {
      gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
      return;
    }
  }
  if (anchored && !floodL) {
    vec3 rel = wpos - uAnchor;
    // Radial fade (no box faces or corners in the lit cone), slightly ragged so the lit volume has
    // no clean outline either.
    float rr = length(rel) / (0.5 * box) + 0.25 * (vn3R(wpos * 0.35 + vec3(0.0, uClock * 0.3, 0.0)) - 0.5);
    fade = 1.0 - smoothstep(0.35, 0.95, rr);
  }
  if (anchored) {
    // Hand over to the camera's own near layer (12 m box) where the two overlap, so density never doubles.
    vec3 en = abs(wpos - uCam) / 6.0;
    fade *= smoothstep(0.7, 1.0, max(en.x, max(en.y, en.z)));
  }
  // Comfort: nothing closer than ~1.5 m, fading in to full by 4 m. Drops right at the lens were
  // drawn as huge defocused discs sweeping across the view.
  fade *= smoothstep(1.5, 4.0, length(wpos - cameraPosition));

  // Per-drop randomness: turbulent velocity (gusts and eddies smaller than the wind field), a
  // heavy-tailed brightness (drop size, oscillation, glints near the rainbow and glory angles)
  // and patchy density (rain falls in gusty bands, not as an even fill).
  uint rs = pcgR(uint(gl_InstanceID) * 2654435761u + 12345u);
  float g1 = u01(rs), g2 = u01(rs), g3 = u01(rs), g4 = u01(rs), g5 = u01(rs);
  float gn = sqrt(-2.0 * log(max(g1, 1e-6))) * cos(6.2831853 * g2);
  // Mildly varied brightness (lognormal, sigma 0.55, unit mean). Comfort: sigma 1.2 made a few
  // drops glint hard against the dark sea, a constant sparkle the eye kept chasing.
  float bv = exp(0.55 * gn - 0.15125);
  float wsp = length(uWind);
  // Velocity: the correlated gust/eddy field shared by neighbouring drops, plus a little per-drop
  // scatter (drop size, wake shedding).
  // Per-drop scatter is wide: big drops cut through gusts, small ones and flecks are flung about.
  float scat = fleck ? 0.45 : 0.28;
  vec3 turbV = gustField(wpos) * wsp * vec3(0.5, 0.3, 0.5) * (fleck ? 1.4 : 1.0)
             + vec3(g3 - 0.5, (g4 - 0.5) * 0.6, g5 - 0.5) * wsp * scat;
  // Rain falls in gusty sheets: patches of dense rain several metres across sweeping through with
  // the wind, gaps between them, on top of the larger bands.
  vec3 dq = wpos - vec3(uDrift.x, 0.0, uDrift.y) * 0.95;
  float band = vn3R(dq * vec3(0.12, 0.06, 0.12) + vec3(0.0, uClock * 0.05, 0.0));
  float sheet = vn3R(dq * vec3(0.33, 0.16, 0.33) + vec3(5.2, uClock * 0.12, 1.7));
  fade *= mix(0.3, 1.55, smoothstep(0.2, 0.8, band + 0.35 * (g5 - 0.5)));
  fade *= mix(0.12, 1.9, smoothstep(0.3, 0.75, sheet + 0.2 * (g4 - 0.5)));
  vec3 vel = vec3(uWind.x * aDrop.w, -aDrop.y, uWind.y * aDrop.w) + turbV;
  vec3 vrel = vel - uCamVel;
  vec3 tail = wpos - vrel * uShutter;

  vec3 hv = (viewMatrix * vec4(wpos, 1.0)).xyz;
  vec3 tv = (viewMatrix * vec4(tail, 1.0)).xyz;
  const float NZ = 0.3;
  if ((hv.z > -NZ && tv.z > -NZ) || fade <= 0.0) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    return;
  }
  if (hv.z > -NZ) hv = tv + (hv - tv) * ((-NZ - tv.z) / (hv.z - tv.z));
  if (tv.z > -NZ) tv = hv + (tv - hv) * ((-NZ - hv.z) / (tv.z - hv.z));

  // ---- Lighting (single scattering by one drop) ----
  vec3 V = normalize(cameraPosition - wpos);
  vec3 L;
  // Deck-flood light gets the lamp gain (see lampK); the searchlight is bright enough as it is.
  vec3 Ls;
  vec3 El;
  if (beamL) {
    // The beam layer carries searchlight light only (the other layers already scatter the rest).
    El = spotLight(wpos, Ls) * dropPhase(dot(-Ls, V)) * uBeamGain;
  } else {
    El = lanternLight(wpos, L) * dropPhase(dot(-L, V)) * uLampGain;
    El += spotLight(wpos, Ls) * dropPhase(dot(-Ls, V));
    vec3 Lf;
    vec3 Efl = floodLight(wpos, Lf);
    // A spume fleck is a lump of foam: a broad, mostly diffuse scatterer, not a lens-like drop.
    El += Efl * (fleck ? 0.6 / (4.0 * PI) + 0.3 * hg(dot(-Lf, V), 0.5) : dropPhase(dot(-Lf, V))) * uFloodGain;
    if (box < 13.0) {
      // The camera boat's own deck light (above and behind the lens) catches the nearest drops:
      // big soft out-of-focus streaks crossing the frame, as on any real night shoot from a boat.
      vec3 dn = uNearPos - wpos;
      float r2n = dot(dn, dn);
      El += uNearCol * dropPhase(dot(-dn * inversesqrt(r2n), V)) / (r2n + 1.0);
    }
  }
  // Drops seen against the searchlight (camera in the beam, looking up it) catch its forward lobe:
  // those few may sparkle well above the per-streak cap.
  float fw = smoothstep(0.92, 0.995, dot(-Ls, V)) * step(0.001, dot(spotColor, vec3(1.0)));
  // Lightning reaches the rain mostly as broad light from the cloud base, so its forward lobe is soft.
  float cf = dot(-flashDir, V);
  vec3 Ef = flashColor * (0.3 * hg(cf, 0.45) + 0.7 / (4.0 * PI)) * 0.5;
  // Diffuse sky + cloud glow (roughly isotropic phase average over the upper hemisphere).
  vec3 Ea = (ambientSky(vec3(0.0, 1.0, 0.0)) * uAmbient + vec3(0.55, 0.6, 0.78) * flashSky * 0.06) * 0.5;
  float D = aDrop.z;
  float Lw = max(length(vrel) * uShutter, D);
  // Streak radiance = E * sigma * p / (D * L): the drop's scattered intensity smeared along its path.
  // Each rendered streak stands in for many real drops (real heavy rain holds ~10^3 drops/m^3);
  // outer layers are sparser, so their streaks carry proportionally more of the diffuse light.
  // Lamp light is different: only drops within a few metres of the lens resolve in a beam; the
  // rest is the beam's milky glow (Rain beam pass), so far layers keep only a faint shimmer.
  float rep = (anchored || beamL) ? 1.0 : pow(box / 12.0, 0.7);
  float kS = 1.5708 * D / Lw * uGain;
  if (fleck) kS *= 1.6 / uGain; // a spume fleck is one object, not a stand-in for many drops
  // Lamp light resolves into streaks only on the near and boat-anchored layers. Deck floods are far
  // brighter against the night than their 45 cd suggest once the eye (camera) adapts to them.
  // Looking up the searchlight, the forward lobe is so strong that mid-distance drops near the lamp
  // resolve too: real footage shows them sparkling all the way up the beam.
  float lampK = (box < 13.0 || anchored || beamL) ? 1.0 : mix(0.12, 0.8, fw);
  vec3 rad = beamL ? vec3(0.0) : Ea * kS * rep * bv;
  vec3 radLamp = El * kS * lampK * bv;
  // Lightning lights the drops as ordinary (streaked) light. Comfort: the return-stroke 'freeze into
  // dots' toggled every drop's shape at the stroke rate, a whole-frame strobe; removed.
  rad += beamL ? vec3(0.0) : Ef * kS * rep;

  // ---- Screen-space streak ----
  vec4 ch = projectionMatrix * vec4(hv, 1.0);
  vec4 ct = projectionMatrix * vec4(tv, 1.0);
  vec2 sh = ch.xy / ch.w * 0.5 * uVp;
  vec2 st = ct.xy / ct.w * 0.5 * uVp;
  vec2 d = sh - st;
  float lpx = length(d);
  vec2 dir = lpx > 1e-3 ? d / lpx : vec2(0.0, 1.0);
  vec2 nrm = vec2(-dir.y, dir.x);
  float depth = 0.5 * (-hv.z - tv.z);
  float focalPx = projectionMatrix[1][1] * 0.5 * uVp.y;
  float dpx = D * focalPx / depth;
  float coc = uAperture * focalPx * abs(1.0 / depth - 1.0 / uFocus);
  float wpx = sqrt(max(dpx, 1.0) * max(dpx, 1.0) + coc * coc);
  float hw = 0.5 * wpx;
  // Sub-pixel drop width and lengthwise defocus spread the same energy over a wider/longer streak.
  float sub = dpx / max(dpx, 1.0);
  float defoc = max(dpx, 1.0) / wpx * lpx / (lpx + coc * 0.5 + 1e-3);
  float att = fade * exp(-length(wpos - cameraPosition) * fogDensity);
  float scr = sub * defoc * att;
  rad *= scr;
  radLamp *= sub * att;
  // No single streak may outshine the beam around it by much (hard white needles = starfield).
  // The cap applies to the drop as if in focus; defocus then spreads that energy into a dim disc.
  float mL = max(radLamp.r, max(radLamp.g, radLamp.b));
  // Only reasonably sharp drops sparkle. Each streak stands in for many drops (uGain); out of focus
  // near the lens those merge into the smooth veil the beam pass already draws, so they fade.
  float sharp = smoothstep(0.1, 0.5, max(dpx, 1.0) / wpx);
  // Soft saturation instead of a hard clip, so the 1/r^2 gradient toward the lamp survives; the
  // brightest drops (bv tail) may sparkle a little above the cap.
  // (Comfort: the in-beam boost was 12x, which made needle-bright sparkles up the searchlight.)
  float capL = uLampCap * (1.0 + 3.0 * fw * sharp) * max(1.0, bv * 0.6);
  radLamp *= 1.0 / (1.0 + mL / capL) * defoc * mix(0.15 + 0.6 * fw, 1.0, sharp);
  rad += radLamp;

  float along = position.x;
  vec4 c = mix(ct, ch, along);
  vec2 off = nrm * position.y * hw + dir * (along * 2.0 - 1.0) * hw;
  c.xy += off / (0.5 * uVp) * c.w;
  gl_Position = c;
  vSide = position.y;
  vAlong = mix(-hw, lpx + hw, along);
  vLen = lpx;
  vHw = hw;
  vRad = rad;
  vSeedR = g4;
}`;

const DROP_FRAG = /* glsl */ `
in float vSide;
in float vAlong;
in float vLen;
in float vHw;
in vec3 vRad;
in float vSeedR;
layout(location = 0) out vec4 outColor;
void main() {
  float across = 1.5 * (1.0 - vSide * vSide);
  float ends = smoothstep(-vHw, vHw, vAlong) * smoothstep(-vHw, vHw, vLen - vAlong);
  // A falling drop oscillates and tumbles: its streak brightens and dims along its length.
  float ph = vAlong / max(vLen + vHw, 1.0);
  ends *= 1.0 + 0.35 * sin(6.2831853 * (ph * (1.0 + 2.0 * vSeedR) + vSeedR * 4.0));
  vec3 col = vRad * ends;
  outColor = vec4(col * across, 1.0);
}`;

const SHEET_VERT = /* glsl */ `
in vec4 aSheet; // xy: position in the unit box, z: width (m), w: seed
uniform vec3 uCam;
uniform vec2 uDrift;
uniform vec2 uWindN;
out vec2 vUV;    // x: metres across the sheet, y: height (m)
out float vFade;
out float vSeed;
out vec3 vWorld;
out float vEdge;
const float BOX = ${SHEET_BOX.toFixed(1)};
const float SH = ${SHEET_H.toFixed(1)};
void main() {
  vec2 p = aSheet.xy * BOX + uDrift;
  vec2 rel = mod(p - uCam.xz + 0.5 * BOX, BOX) - 0.5 * BOX;
  float dist = max(length(rel), 1.0);
  vec2 toCam = -rel / dist;
  vec2 right = vec2(-toCam.y, toCam.x);
  float w = aSheet.z;
  float y = position.y * SH - 8.0;
  // Wind shear grows toward the surface: the shaft's foot trails downwind of its top as a curve.
  float hy = (SH - y) / SH;
  vec2 lean = uWindN * SH * 0.6 * hy * hy;
  vec2 xz = uCam.xz + rel + right * position.x * w + lean;
  vec3 wp = vec3(xz.x, y, xz.y);
  vec2 er = abs(rel) / (0.5 * BOX);
  // Fade by the distance of this vertex (the sheared foot can trail hundreds of metres from the top).
  float vd = length(xz - uCam.xz);
  vFade = smoothstep(220.0, 600.0, min(dist, vd)) * (1.0 - smoothstep(0.6, 0.95, max(er.x, er.y)));
  vUV = vec2(position.x * w + aSheet.w * 1000.0, y);
  vEdge = position.x * 2.0;
  vSeed = aSheet.w;
  vWorld = wp;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}`;

// Rain shafts are a veil that absorbs and scatters: premultiplied "over" (src One, dst 1 - a).
// In ambient light their in-scatter is the dim light reaching them from the cloud deck, so they
// read as slightly darker, hazier patches against the brighter horizon; lightning lights them.
const SHEET_FRAG = /* glsl */ `
${LIGHTING_GLSL}
uniform float uAmount;
uniform float uClock;
in vec2 vUV;
in float vFade;
in float vSeed;
in vec3 vWorld;
in float vEdge;
layout(location = 0) out vec4 outColor;
float h12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float vn(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(h12(i), h12(i + vec2(1.0, 0.0)), u.x), mix(h12(i + vec2(0.0, 1.0)), h12(i + vec2(1.0, 1.0)), u.x), u.y);
}
void main() {
  if (vFade <= 0.0) discard;
  float x = vUV.x;
  float y = vUV.y;
  // Fall streaks: stretched vertically, slowly descending, broken up along their length.
  vec2 q = vec2(x * 0.0045, y * 0.0022 + uClock * 0.05 + vSeed * 7.0);
  float n = vn(q) * 0.5 + vn(q * vec2(2.3, 2.1) + 3.1) * 0.3 + vn(q * vec2(5.1, 4.3) + 7.7) * 0.2;
  float fine = vn(vec2(x * 0.025, y * 0.006 + uClock * 0.35));
  float dens = smoothstep(0.3, 0.85, n) * (0.75 + 0.5 * fine);
  // Ragged sides: the edge wanders with height.
  float ex = vEdge + 0.45 * (vn(vec2(y * 0.004, vSeed * 9.0)) - 0.5) + 0.2 * (vn(vec2(y * 0.013 + 4.0, vSeed * 17.0)) - 0.5);
  float edge = exp(-ex * ex * 1.6) * (1.0 - min(ex * ex, 1.0));
  // Hangs raggedly from the cloud base (250-900 m) and is densest low down.
  float base = 250.0 + 650.0 * vn(vec2(x * 0.004, vSeed * 3.0));
  float vert = smoothstep(-8.0, 30.0, y) * (1.0 - smoothstep(base * 0.55, base, y));
  vert *= mix(1.0, 0.45, smoothstep(0.0, 450.0, y)) * (0.6 + 0.4 * vn(vec2(x * 0.01, y * 0.01)));
  // Some shafts are virga: they evaporate before reaching the sea.
  float vb = fract(vSeed * 13.7) < 0.3 ? 60.0 + 260.0 * fract(vSeed * 31.3) : -100.0;
  vert *= smoothstep(vb, vb + 160.0, y + 80.0 * (vn(vec2(x * 0.006, vSeed)) - 0.5));
  dens *= edge * vert;
  vec3 V = normalize(cameraPosition - vWorld);
  float fwd = pow(saturate1(dot(-flashDir, V) * 0.5 + 0.5), 4.0);
  // Ambient: light from the dark cloud deck above and the horizon around.
  vec3 inscatter = 0.5 * (skyZenith + skyHorizon)
    + vec3(0.55, 0.6, 0.78) * flashSky * 0.9 + flashColor * (0.04 + 0.12 * fwd);
  float dist = length(vWorld - cameraPosition);
  float T = exp(-dist * fogDensity * 0.25);
  float a = (1.0 - exp(-1.5 * dens)) * min(uAmount, 1.0) * vFade * T;
  outColor = vec4(inscatter * a, a);
}`;

const BEAM_VERT = /* glsl */ `
out vec3 vWorld;
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  vWorld = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}`;

const BEAM_FRAG = /* glsl */ `
${LIGHTING_GLSL}
uniform float uSigma;   // scattering coefficient of the rain/spray medium (1/m)
uniform float uExt;     // extinction coefficient along the lamp->x and x->camera legs (1/m)
uniform float uInside;  // 1 when the camera is inside the cone
uniform float uLen;     // beam length (m)
uniform float uTanO;    // tan of the cone mesh half-angle (covers the stray-light skirt)
uniform float uCosSkirt;// cos of the skirt half-angle
uniform sampler2D uDisp0;
uniform sampler2D uDeriv0;
uniform vec2 uTile0;    // cascade 0 tile size (m), half texel; x = 0 when no ocean is bound
uniform float uSpume;   // density of spume torn off breaking crests, relative to the rain medium
in vec3 vWorld;
layout(location = 0) out vec4 outColor;
float hgB(float c, float g) {
  float d = 1.0 + g * g - 2.0 * g * c;
  return (1.0 - g * g) / (4.0 * PI * d * sqrt(d));
}
float h31(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}
float vn3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(h31(i), h31(i + vec3(1, 0, 0)), f.x), mix(h31(i + vec3(0, 1, 0)), h31(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(h31(i + vec3(0, 0, 1)), h31(i + vec3(1, 0, 1)), f.x), mix(h31(i + vec3(0, 1, 1)), h31(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
// Height of the big waves (cascade 0) under world xz: fixed-point inversion of the choppy map.
// Also returns where in the cascade that is, for seaBreak.
float seaH(vec2 xz, out vec2 uv) {
  uv = vec2(0.0);
  if (uTile0.x <= 0.0) return 0.0;
  vec2 r = xz;
  vec3 d = textureLod(uDisp0, r / uTile0.x + uTile0.y, 0.0).xyz;
  r = xz - d.xz;
  uv = r / uTile0.x + uTile0.y;
  d = textureLod(uDisp0, uv, 0.0).xyz;
  return d.y;
}
// How strongly the crest at seaH's uv is breaking (0..1, from the Jacobian of cascade 0).
float seaBreak(vec2 uv) {
  if (uTile0.x <= 0.0) return 0.0;
  // Breaking crests: the folding (low Jacobian) part of the wave and the lee just downwind of it,
  // where the torn spume is carried. Sample slightly upwind so the plume trails the crest.
  float J = textureLod(uDeriv0, uv - windDir * (6.0 / uTile0.x), 0.0).z;
  return smoothstep(0.85, 0.5, J);
}
void main() {
  if (uInside > 0.5 ? gl_FrontFacing : !gl_FrontFacing) discard;
  vec3 ro = cameraPosition;
  vec3 rd = normalize(vWorld - ro);
  float t0 = uInside > 0.5 ? 0.0 : length(vWorld - ro);
  // Length of the chord through the cone, estimated from the local radius and the ray/axis angle.
  float z = max(dot(ro + rd * t0 - spotPos, spotDir), 0.5);
  float sinA = length(cross(rd, spotDir));
  float span = uInside > 0.5 ? uLen : min(2.2 * z * uTanO / max(sinA, 0.04), uLen);
  // Never below the deepest troughs; the wave surface itself ends the march below.
  if (rd.y < -1e-4) span = min(span, max((ro.y + rd.y * t0 + 4.5) / -rd.y, 0.0));
  // Comfort: fixed spatial jitter (no time term). Re-rolling it at 60 Hz made the brightest thing on
  // screen boil with per-pixel noise.
  float n = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  const int STEPS = 32;
  float dt = span / float(STEPS);
  // Inside the cone the integrand is dominated by the 1/r^2 of the lamp and by the forward lobe
  // toward it: sample equiangularly about the lamp (Kulla & Fajardo 2012) so the near-lens part of
  // the beam is resolved instead of a few noisy uniform steps.
  bool equi = uInside > 0.5;
  float tcE = dot(spotPos - ro, rd);
  float bE = max(length(ro + rd * tcE - spotPos), 0.05);
  float thA = atan((t0 - tcE) / bE);
  float thB = atan((t0 + span - tcE) / bE);
  vec3 wd3 = vec3(windDir.x, 0.0, windDir.y);
  vec3 cr3 = vec3(-windDir.y, 0.0, windDir.x);
  // Finite aperture: the shaft leaves a 0.25 m lens, so the cone angle is measured from a virtual
  // apex behind it and the near-field irradiance stays bounded (no blown point at the lamp).
  float r0 = 0.125 / max(tan(acos(spotCos.y)), 0.02);
  vec3 apex = spotPos - spotDir * r0;
  vec3 acc = vec3(0.0);
  for (int i = 0; i < STEPS; i++) {
    float t;
    float w;
    if (equi) {
      float th = mix(thA, thB, (float(i) + n) / float(STEPS));
      float ct = cos(th);
      t = tcE + bE * tan(th);
      w = bE / (ct * ct) * (thB - thA) / float(STEPS);
    } else {
      t = t0 + (float(i) + n) * dt;
      w = dt;
    }
    vec3 x = ro + rd * t;
    float ax = dot(x - spotPos, spotDir);
    if (ax < 0.0 || ax > uLen) continue;
    float c = dot(normalize(x - apex), spotDir);
    // Reflector beam: a flat-topped core with a narrow penumbra (a defined shaft, not a jet), plus
    // a faint stray-light skirt.
    float pc = smoothstep(spotCos.y, spotCos.x, c);
    float prof = pc * pc * (3.0 - 2.0 * pc) + 0.08 * smoothstep(uCosSkirt, spotCos.y, c);
    // Outside the lit cone a sample adds nothing. A ray looking down must still find the wave that
    // ends it there (or the beam beyond would show through the crest); one looking up need not.
    if (prof <= 0.0 && rd.y >= 0.0) continue;
    vec2 seaUv;
    float h = seaH(x.xz, seaUv);
    float above = x.y - h;
    if (above < 0.0) {
      if (rd.y < 0.0) break;
      continue;
    }
    if (prof <= 0.0) continue;
    float brk = seaBreak(seaUv);
    vec3 dl = x - spotPos;
    float dist2 = dot(dl, dl);
    float dLamp = sqrt(dist2);
    vec3 L = -dl / dLamp;
    vec3 E = spotColor * prof / ((dLamp + r0) * (dLamp + r0));
    float cs = dot(L, rd);
    // Rain and spume: a very narrow diffraction core (drops are ~1000 wavelengths across), a broader
    // refraction lobe, some back-scatter (so the beam still reads from astern) and an isotropic floor.
    float ph = 0.5 * hgB(cs, 0.985) + 0.12 * hgB(cs, 0.75) + 0.1 * hgB(cs, -0.3) + 0.15 / (4.0 * PI);
    // Gusty, wind-streaked medium: bands of spindrift and rain stretched along the wind, with gaps.
    vec3 xp = x - wd3 * windSpeed * time;
    vec3 sq = vec3(dot(xp, wd3) * 0.06, xp.y * 0.25, dot(xp, cr3) * 0.35);
    float m = vn3(sq) * 0.6 + vn3(sq * 3.1 + 7.3) * 0.4;
    float med = 0.18 + 2.6 * m * m * m;
    // Fine structure: gust filaments and wisps of spindrift a metre or two across, streaming
    // through the beam at wind speed and evolving as they go (a beam in a gale flickers with
    // passing sheets of rain and spray, it is not a smooth cone of fog).
    vec3 sf = vec3(dot(xp, wd3) * 0.42, xp.y * 0.95 + time * 0.9, dot(xp, cr3) * 1.15);
    float m2 = vn3(sf) * 0.62 + vn3(sf * vec3(2.3, 2.1, 2.6) + 3.1) * 0.38;
    // (Comfort: amplitude halved; these filaments stream through at wind speed and read as flicker.)
    med *= mix(0.75, 1.25, smoothstep(0.3, 0.72, m2));
    // Dense spume / spindrift layer hugging the sea surface; over breaking crests the wind tears
    // it into a thick, ragged plume several metres high (a beam hitting a crest lights the spume
    // and spray above it as a soft glowing cloud, not just a line on the water).
    float plumeH = 1.2 + 4.0 * brk;
    float rag = vn3(vec3(dot(xp, wd3) * 0.55, xp.y * 1.1, dot(xp, cr3) * 0.8) + 11.0);
    med *= 1.0 + (4.0 + uSpume * brk * (0.3 + 1.4 * rag * rag)) * exp(-above / plumeH);
    // Fade toward the mesh end so extinction, not the geometry, ends the beam.
    float endF = 1.0 - smoothstep(uLen * 0.7, uLen, ax);
    acc += E * ph * med * endF * exp(-(dLamp + length(x - ro)) * uExt) * w;
  }
  vec3 col = acc * uSigma;
  // Looking up the beam the forward peak clips like the lamp itself (the bloom makes the glare).
  outColor = vec4(min(col, vec3(equi ? 200.0 : 12.0)), 1.0);
}`;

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
}

export class Rain {
  readonly object: THREE.Object3D;
  /** 0..1: scales the number of drops and the curtain density. */
  intensity = 1;
  /** Focus distance (m) for the near-drop defocus. */
  focusDistance = 18;
  /** Fraction of WIND_SPEED felt by the drops near the surface. */
  windFactor = 0.8;
  /**
   * Quality: share of the drop population drawn (1 = all). Layers are interleaved, so any share is
   * an even mix of near and far drops.
   */
  density = 1;

  private readonly drops: THREE.Mesh;
  private readonly dropGeo: THREE.InstancedBufferGeometry;
  private readonly dropMat: THREE.ShaderMaterial;
  private readonly sheets: THREE.Mesh;
  private readonly sheetGeo: THREE.InstancedBufferGeometry;
  private readonly sheetMat: THREE.ShaderMaterial;
  /**
   * Searchlight beam glow. Drawn with the rest of the rain, or at half resolution if it is moved into
   * `post.glow.scene` (it updates itself either way; purely additive, alpha untouched).
   */
  readonly beam: THREE.Mesh;
  private readonly beamMat: THREE.ShaderMaterial;
  private readonly q = new THREE.Quaternion();
  private readonly zAxis = new THREE.Vector3(0, 0, 1);
  /**
   * Single-scattering albedo of the rain/spume medium for the searchlight beam glow (0 disables it).
   * The scattering coefficient is derived from beamExtinction, so the shaft can never again be far
   * fainter than the light it removes from what it lights.
   */
  beamScatter = 0.9;
  /** Spume density over breaking crests in the beam, relative to the mean rain medium. */
  beamSpume = 40;
  /** Extinction (1/m) of rain + spume (visibility ~400-500 m) along the beam and back to the lens. */
  beamExtinction = 0.008;
  /** Length (m) over which the searchlight beam glow is integrated (extinction fades it well before). */
  beamLength = 260;
  /** Per-streak cap on lamp-lit rain radiance (linear), so near drops in the beam stay a texture. */
  lampStreakCap = 1.0; // comfort: was 3.0 (lamp-lit near streaks glinted hard)
  /** Gain on lamp light scattered by resolved streaks (near and boat-anchored layers). */
  lampGain = 6;
  /** Gain on mast-flood light scattered by resolved streaks (flood-volume and near layers). */
  floodGain = 1.5;
  /**
   * The camera boat's own deck light (cd), ~3 m above and 2 m behind the lens: it lights only the
   * drops within a few metres of the camera (soft out-of-focus streaks), nothing in the scene.
   */
  cameraBoatLight = 20; // comfort: was 60 (bright soft streaks crossing right in front of the lens)
  /** Gain on searchlight light scattered by the beam-anchored drop layer (0 hides it). */
  beamDropGain = 0.5;
  private sim: OceanSim | null = null;
  private readonly total: number;
  private clock = 0;
  private gustT = 0;
  private readonly drift = new THREE.Vector2();
  private readonly sheetDrift = new THREE.Vector2();
  private sheetClock = 0;
  private readonly wind = new THREE.Vector2();
  private readonly camVel = new THREE.Vector3();
  private readonly lastCam = new THREE.Vector3();
  private readonly tmp = new THREE.Vector3();
  private readonly bx = new THREE.Vector3();
  private readonly by = new THREE.Vector3();
  private hasLast = false;

  constructor(scene: THREE.Scene) {
    const rng = new Rng(SEED * 31 + 5);
    this.object = new THREE.Group();
    this.object.name = 'Rain';

    // ---------------- Drops ----------------
    this.total = LAYERS.reduce((s, l) => s + l.count, 0);
    const seeds = new Float32Array(this.total * 4);
    const drops = new Float32Array(this.total * 4);
    // Interleave layers so that any prefix (instanceCount) is an even mix of all three.
    const left = LAYERS.map((l) => l.count);
    let li = 0;
    for (let i = 0; i < this.total; i++) {
      while (left[li % LAYERS.length] === 0) li++;
      const L = LAYERS[li % LAYERS.length];
      left[li % LAYERS.length]--;
      li++;
      seeds[i * 4] = rng.next();
      seeds[i * 4 + 1] = rng.next();
      seeds[i * 4 + 2] = rng.next();
      seeds[i * 4 + 3] = rng.next();
      // Drop size distribution skewed to small drops; terminal velocity from size (Atlas et al.).
      // Wide spread (0.5-5 mm, Marshall-Palmer-like tail): slow faint threads to fast heavy streaks.
      const dmm = 0.5 + 4.5 * Math.pow(rng.next(), 2.6);
      const vt = 9.65 - 10.3 * Math.exp(-0.6 * dmm);
      drops[i * 4] = L.beam ? -1000 : L.anchored ? -L.box : L.box;
      drops[i * 4 + 1] = vt;
      drops[i * 4 + 2] = dmm * 0.001;
      // Wind response: small drops follow the gusts, big ones lag them (wide spread of slants).
      drops[i * 4 + 3] = 0.68 + 0.42 * rng.next() - 0.05 * (dmm - 1);
      if ((L.beam && rng.next() < 0.06) || (L.anchored && L.box > 30 && rng.next() < FLECK_SHARE)) {
        // Torn spume flecks: blobs of foam and spray carried flat at full wind speed, barely falling.
        const f = rng.next();
        drops[i * 4 + 1] = 0.6 + 2.2 * f;
        drops[i * 4 + 2] = 0.0025 + 0.005 * rng.next();
        drops[i * 4 + 3] = 1.0 + 0.12 * rng.next();
      }
    }
    this.dropGeo = new THREE.InstancedBufferGeometry();
    this.dropGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, -1, 0, 1, -1, 0, 0, 1, 0, 1, 1, 0]), 3));
    this.dropGeo.setIndex([0, 1, 2, 2, 1, 3]);
    this.dropGeo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 4));
    this.dropGeo.setAttribute('aDrop', new THREE.InstancedBufferAttribute(drops, 4));
    this.dropGeo.instanceCount = this.total;
    this.dropGeo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);

    this.dropMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: {
        ...(lighting as unknown as Record<string, THREE.IUniform>),
        uCam: { value: new THREE.Vector3() },
        uAnchor: { value: new THREE.Vector3(0, -1e4, 0) },
        uAnchor2: { value: new THREE.Vector3(0, -1e4, 0) },
        uLampGain: { value: 6 },
        uFloodGain: { value: 1 },
        uNearPos: { value: new THREE.Vector3() },
        uNearCol: { value: new THREE.Color(0, 0, 0) },
        uCamVel: { value: this.camVel },
        uDrift: { value: this.drift },
        uWind: { value: this.wind },
        uClock: { value: 0 },
        uShutter: { value: SHUTTER },
        uVp: { value: new THREE.Vector2(1920, 1080) },
        uFocus: { value: 18 },
        // Entrance pupil (m): ~f/2.2 at 55 mm, so drops near the lens are soft discs, not hairlines.
        uAperture: { value: 0.025 },
        // Comfort: was 13; a typical streak now adds only a few percent over the background.
        uGain: { value: 6 },
        uAmbient: { value: 1 },
        uLampCap: { value: 1.0 },
        uBeamCtr: { value: new THREE.Vector3(0, -1e4, 0) },
        uBeamAx: { value: new THREE.Matrix3() },
        uBeamHalf: { value: new THREE.Vector3(BEAM_HALF.x, BEAM_HALF.y, BEAM_HALF.z) },
        uBeamGain: { value: 1 },
      },
      vertexShader: DROP_VERT,
      fragmentShader: DROP_FRAG,
      blending: THREE.AdditiveBlending,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      forceSinglePass: true, // one draw, not a back-face pass + front-face pass every frame
    });
    this.drops = new THREE.Mesh(this.dropGeo, this.dropMat);
    this.drops.frustumCulled = false;
    this.drops.renderOrder = 35;
    this.drops.matrixAutoUpdate = false;
    const vpTmp = new THREE.Vector4();
    this.drops.onBeforeRender = (renderer: THREE.WebGLRenderer) => {
      renderer.getCurrentViewport(vpTmp);
      (this.dropMat.uniforms.uVp.value as THREE.Vector2).set(vpTmp.z, vpTmp.w);
    };

    // ---------------- Curtains ----------------
    const sheetData = new Float32Array(SHEETS * 4);
    for (let i = 0; i < SHEETS; i++) {
      sheetData[i * 4] = rng.next();
      sheetData[i * 4 + 1] = rng.next();
      sheetData[i * 4 + 2] = 300 + 700 * rng.next();
      sheetData[i * 4 + 3] = rng.next();
    }
    this.sheetGeo = new THREE.InstancedBufferGeometry();
    const sg = new THREE.PlaneGeometry(1, 1, 1, 8);
    sg.translate(0, 0.5, 0);
    this.sheetGeo.setAttribute('position', sg.getAttribute('position'));
    this.sheetGeo.setIndex(sg.getIndex());
    this.sheetGeo.setAttribute('aSheet', new THREE.InstancedBufferAttribute(sheetData, 4));
    this.sheetGeo.instanceCount = SHEETS;
    this.sheetGeo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
    this.sheetMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: {
        ...(lighting as unknown as Record<string, THREE.IUniform>),
        uCam: this.dropMat.uniforms.uCam,
        uDrift: { value: new THREE.Vector2() },
        uWindN: { value: new THREE.Vector2(WIND_DIR.x, WIND_DIR.z) },
        uAmount: { value: 1 },
        uClock: { value: 0 }, // own unwrapped clock: the drop clock's wrap would jump the curtains
      },
      vertexShader: SHEET_VERT,
      fragmentShader: SHEET_FRAG,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneFactor,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      forceSinglePass: true, // one draw, not a back-face pass + front-face pass every frame
    });
    this.sheets = new THREE.Mesh(this.sheetGeo, this.sheetMat);
    this.sheets.frustumCulled = false;
    this.sheets.renderOrder = 34;
    this.sheets.matrixAutoUpdate = false;

    // ---------------- Searchlight beam glow (in-scattering by the rain/spray medium) ----------------
    const coneGeo = new THREE.ConeGeometry(1, 1, 32, 1, true);
    coneGeo.translate(0, -0.5, 0);
    coneGeo.rotateX(-Math.PI / 2); // apex at origin, opening along +Z, unit length, unit radius
    this.beamMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: {
        ...(lighting as unknown as Record<string, THREE.IUniform>),
        uSigma: { value: 0.006 },
        uExt: { value: 0.008 },
        uInside: { value: 0 },
        uLen: { value: 260 },
        uTanO: { value: 0.2 },
        uCosSkirt: { value: 0.97 },
        uDisp0: { value: null },
        uDeriv0: { value: null },
        uSpume: { value: 40 },
        uTile0: { value: new THREE.Vector2(0, 0.5 / 256) },
      },
      vertexShader: BEAM_VERT,
      fragmentShader: BEAM_FRAG,
      // Additive colour that leaves alpha alone: the glow target keeps its depth there (GlowPass).
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneFactor,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      forceSinglePass: true, // one draw, not a back-face pass + front-face pass every frame
    });
    this.beam = new THREE.Mesh(coneGeo, this.beamMat);
    this.beam.frustumCulled = false;
    this.beam.renderOrder = 45; // additive in-scatter in front of the spray, so backlit spray never cuts dark holes in it
    this.beam.matrixAutoUpdate = false;
    this.object.add(this.beam);

    this.object.add(this.sheets);
    this.object.add(this.drops);
    scene.add(this.object);
  }

  /** Lets the searchlight beam end on the real wave surface (call once with the ocean simulation). */
  setOcean(sim: OceanSim): void {
    this.sim = sim;
  }

  update(dt: number, camera: THREE.PerspectiveCamera): void {
    const cam = camera.position;
    // Camera velocity (smoothed) for relative motion blur.
    if (this.hasLast && dt > 0) {
      this.tmp.copy(cam).sub(this.lastCam).divideScalar(dt);
      if (this.tmp.lengthSq() > 60 * 60) this.tmp.set(0, 0, 0); // teleport / cut
      this.camVel.lerp(this.tmp, 1 - Math.exp(-dt / 0.05));
    }
    this.lastCam.copy(cam);
    this.hasLast = true;

    // Gusting near-surface wind.
    this.gustT += dt;
    const t = this.gustT;
    const gust = 1 + 0.16 * Math.sin(t * 0.37) + 0.11 * Math.sin(t * 1.13 + 1.3) + 0.07 * Math.sin(t * 2.9 + 0.4) + 0.04 * Math.sin(t * 5.3 + 2.2);
    const veer = 0.07 * Math.sin(t * 0.23) + 0.05 * Math.sin(t * 0.71 + 2.0);
    const base = Math.atan2(WIND_DIR.z, WIND_DIR.x) + veer;
    const sp = WIND_SPEED * this.windFactor * gust;
    this.wind.set(Math.cos(base) * sp, Math.sin(base) * sp);
    this.drift.addScaledVector(this.wind, dt);
    this.clock += dt;
    // Wrap the clocks: drops simply reshuffle, which is invisible in heavy rain.
    if (this.clock > 1500) this.clock -= 1500;
    if (Math.abs(this.drift.x) > 2e4 || Math.abs(this.drift.y) > 2e4) this.drift.set(0, 0);

    const u = this.dropMat.uniforms;
    (u.uCam.value as THREE.Vector3).copy(cam);
    u.uLampCap.value = this.lampStreakCap;
    u.uLampGain.value = this.lampGain;
    // Boat-anchored layer: centred in the deck flood's cone, a few metres down and aft of the lamp.
    (u.uAnchor.value as THREE.Vector3).copy(lighting.lanternPos.value).addScaledVector(lighting.lanternDir.value, 3.5);
    // Flood-volume layer: centred in the mast flood's cone, about half way down to the sea.
    (u.uAnchor2.value as THREE.Vector3).copy(lighting.floodPos.value).addScaledVector(lighting.floodDir.value, 6.0);
    u.uFloodGain.value = this.floodGain;
    // Camera boat light: above and behind the lens (camera space +y up, +z back).
    this.tmp.set(0.8, 3.0, 2.0).applyQuaternion(camera.quaternion).add(cam);
    (u.uNearPos.value as THREE.Vector3).copy(this.tmp);
    (u.uNearCol.value as THREE.Color).setRGB(1.0, 0.9, 0.75).multiplyScalar(this.cameraBoatLight);
    // Beam-anchored layer: an oriented box along the first ~34 m of the searchlight beam.
    {
      const sd = lighting.spotDir.value;
      this.bx.set(0, 1, 0).cross(sd);
      if (this.bx.lengthSq() < 1e-6) this.bx.set(1, 0, 0);
      this.bx.normalize();
      this.by.copy(sd).cross(this.bx).normalize();
      (u.uBeamAx.value as THREE.Matrix3).set(
        this.bx.x, this.by.x, sd.x,
        this.bx.y, this.by.y, sd.y,
        this.bx.z, this.by.z, sd.z,
      );
      (u.uBeamCtr.value as THREE.Vector3).copy(lighting.spotPos.value).addScaledVector(sd, BEAM_START + BEAM_HALF.z);
      u.uBeamGain.value = this.beamDropGain;
    }
    u.uClock.value = this.clock;
    u.uFocus.value = this.focusDistance;
    const k = THREE.MathUtils.clamp(this.intensity, 0, 1);
    this.dropGeo.instanceCount = Math.round(this.total * k * THREE.MathUtils.clamp(this.density, 0, 1));
    this.drops.visible = k > 0.001;
    // Curtains drift with the wind aloft (a little faster than the surface wind).
    // Curtains keep their own drift, wrapped exactly by the curtain box so it never jumps.
    this.sheetDrift.addScaledVector(this.wind, (dt * 1.15) / this.windFactor);
    this.sheetDrift.x = ((this.sheetDrift.x % SHEET_BOX) + SHEET_BOX) % SHEET_BOX;
    this.sheetDrift.y = ((this.sheetDrift.y % SHEET_BOX) + SHEET_BOX) % SHEET_BOX;
    this.sheetClock += dt;
    (this.sheetMat.uniforms.uDrift.value as THREE.Vector2).copy(this.sheetDrift);
    this.sheetMat.uniforms.uClock.value = this.sheetClock;
    this.sheetMat.uniforms.uAmount.value = k * 1.0;
    this.sheets.visible = k > 0.001;

    // Beam glow follows the shared searchlight uniforms.
    const sc = lighting.spotColor.value;
    // sigma * <med> = albedo * extinction, with <med> ~ 0.57 the mean of the gusty medium term.
    const sigma = ((this.beamScatter * this.beamExtinction) / 0.57) * (0.35 + 0.65 * k);
    this.beam.visible = sigma > 0 && sc.r + sc.g + sc.b > 1e-3;
    if (this.beam.visible) {
      const outer = Math.acos(THREE.MathUtils.clamp(lighting.spotCos.value.y, -1, 1));
      // The mesh covers twice the cone angle so the stray-light skirt is not clipped.
      const skirt = Math.min(outer * 2, 1.3);
      const tanO = Math.tan(skirt) * 1.08;
      const len = this.beamLength;
      this.beam.position.copy(lighting.spotPos.value);
      this.q.setFromUnitVectors(this.zAxis, lighting.spotDir.value);
      this.beam.quaternion.copy(this.q);
      this.beam.scale.set(len * tanO, len * tanO, len);
      this.beam.updateMatrix();
      this.tmp.copy(cam).sub(lighting.spotPos.value);
      const ax = this.tmp.dot(lighting.spotDir.value);
      const inside = ax > 0 && ax < len && this.tmp.length() * Math.cos(skirt) * 0.98 < ax;
      const bu = this.beamMat.uniforms;
      bu.uExt.value = this.beamExtinction;
      bu.uCosSkirt.value = Math.cos(skirt);
      if (this.sim) {
        const c0 = this.sim.cascades[0];
        bu.uDisp0.value = c0.disp; // ping-pong: re-read every frame
        bu.uDeriv0.value = c0.deriv;
        (bu.uTile0.value as THREE.Vector2).set(c0.size, 0.5 / this.sim.n);
      }
      bu.uInside.value = inside || this.tmp.lengthSq() < 1 ? 1 : 0;
      bu.uSigma.value = sigma;
      bu.uSpume.value = this.beamSpume;
      bu.uLen.value = len;
      bu.uTanO.value = tanO;
    }
  }
}
