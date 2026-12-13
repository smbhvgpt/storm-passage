/**
 * GLSL for the GPU spray particle system (Spray.ts).
 *
 * State (256x256 float textures, ping-pong, written together via MRT):
 *   tPos  : xyz world position (m), w = age (s); w < 0 marks a dead particle.
 *   tVel  : xyz world velocity (m/s), w = water surface height under the particle (m),
 *           or -1000 when the particle sits on the deck (disables the water soft-fade).
 *   tInfo : x = kind, y = base size (m, sprite radius), z = lifetime (s), w = drag time constant tau (s).
 *
 * Kinds: 0 droplet (motion-blurred streak), 1 sheet blob (atomises into mist), 2 mist / spindrift,
 *        3 green water (dense white water that lands on and runs off the deck),
 *        4 hull water (aerated sheets hugging the topsides: bow wash, run-up, shedding, freeing ports).
 *        Emitter type 7 ('drip') sheds K_DROP strings off the roof edge, gantry and rails.
 *
 * Index space: ids [0, SPIN) self-spawn spindrift on breaking crests around the camera.
 * ids [SPIN, COUNT) are a ring buffer fed by CPU emitters: each frame the ring slots
 * [cursor, cursor + total) are (re)spawned, so counts are exact and the oldest die first.
 */

export const SIM_TEX = 256;
export const SPIN_ROWS = 144;
export const MAX_EMITTERS = 64;

const DEFS = /* glsl */ `
#define TEXN ${SIM_TEX}
#define SPIN ${SPIN_ROWS * SIM_TEX}
#define POOL ${SIM_TEX * SIM_TEX - SPIN_ROWS * SIM_TEX}
#define MAX_EM ${MAX_EMITTERS}
#define K_DROP 0
#define K_BLOB 1
#define K_MIST 2
#define K_GREEN 3
#define K_HULL 4
`;

export const SIM_VS = /* glsl */ `
in vec3 position;
void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

export const SIM_FS = /* glsl */ `
precision highp float;
precision highp int;
precision highp sampler2D;
${DEFS}
uniform sampler2D tPos;
uniform sampler2D tVel;
uniform sampler2D tInfo;
uniform sampler2D disp0;
uniform sampler2D disp1;
uniform sampler2D deriv0;
uniform sampler2D deriv1;
uniform vec3 tiles;          // cascade0 size, cascade1 size, half texel
uniform float dt;
uniform float simTime;
uniform int frameIdx;
uniform int resetAll;
uniform vec3 camPos;
uniform vec3 camFwd;
uniform vec2 windDirS;
uniform float windSpeedS;
uniform mat4 boatM;
uniform mat4 boatInv;
uniform vec3 boatVel;
uniform vec4 deckDims;       // deckY, half length, half beam, bulwark height
uniform int emCount;
uniform vec4 emPos[MAX_EM];  // xyz, type (0 slam, 1 bow, 2 green, 3 wake, 4 run-up, 5 shedding, 6 freeing port, 7 drip, 8 rain impacts)
uniform vec4 emVel[MAX_EM];  // xyz, strength
uniform vec4 emRange[MAX_EM];// ring start, count, side bias (-1 starboard .. +1 port), spread axis (boat-local yaw, rad)
uniform int ringCursor;
uniform int ringTotal;
uniform float spinAttempt;   // per-frame probability that a dead spindrift particle looks for a crest
uniform float spinRadius;
uniform float breakJ;
uniform float killRadius;
uniform float camHalfFov;    // horizontal half field of view (rad)
uniform float spinBoatFrac;  // share of spindrift attempts made on crests around the boat (in its lights)

layout(location = 0) out vec4 oPos;
layout(location = 1) out vec4 oVel;
layout(location = 2) out vec4 oInfo;

const float GRAV = 9.81;

uint pcg(uint v) {
  uint state = v * 747796405u + 2891336453u;
  uint word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}
float rnd(inout uint s) {
  s = pcg(s);
  return float(s >> 8u) * (1.0 / 16777216.0);
}

vec3 dispAt(vec2 rest) {
  vec3 d = textureLod(disp0, rest / tiles.x + tiles.z, 0.0).xyz;
  d += textureLod(disp1, rest / tiles.y + tiles.z, 0.0).xyz;
  return d;
}
// Height of the displaced surface above world point xz (fixed-point inversion of the choppy map).
float oceanHeight(vec2 xz) {
  vec2 r = xz;
  vec3 d = dispAt(r);
  r = xz - d.xz;
  d = dispAt(r);
  r = xz - d.xz;
  d = dispAt(r);
  return d.y;
}

// Log wind profile over a rough storm sea (z0 ~ 2 mm): ~0.55 U10 at 0.2 m, ~0.8 U10 at 2 m.
float windProfile(float z) {
  return clamp(log(max(z, 0.03) / 0.002) / 8.517, 0.3, 1.12);
}

float gustAt(vec3 p) {
  vec2 wd = windDirS;
  float a = dot(p.xz, wd);
  float b = dot(p.xz, vec2(-wd.y, wd.x));
  float g = 0.16 * sin(a * 0.021 - simTime * 0.55 + 1.7 * sin(b * 0.013 + simTime * 0.11));
  g += 0.09 * sin(a * 0.057 - simTime * 1.4 + 2.0 * sin(b * 0.041 - simTime * 0.3));
  return 1.0 + g;
}

// Frozen turbulence advected with the wind (values roughly in [-1, 1]).
vec3 turbField(vec3 p) {
  vec2 wd = windDirS;
  vec3 q = (p - vec3(wd.x, 0.0, wd.y) * windSpeedS * 0.75 * simTime) * 0.42;
  vec3 a = vec3(
    sin(q.y * 1.31 + 1.7 * cos(q.z * 0.93 + 0.4)),
    sin(q.z * 1.13 + 1.3 * cos(q.x * 0.81 + 1.9)),
    sin(q.x * 1.21 + 1.5 * cos(q.y * 1.07 + 2.6)));
  q = q * 2.37 + vec3(4.1, 1.3, 7.7);
  a += 0.55 * vec3(
    sin(q.y * 1.31 + 1.7 * cos(q.z * 0.93 + simTime * 0.7)),
    sin(q.z * 1.13 + 1.3 * cos(q.x * 0.81 - simTime * 0.5)),
    sin(q.x * 1.21 + 1.5 * cos(q.y * 1.07 + simTime * 0.9)));
  return a * 0.65;
}

float deckHalfBeamAt(float lz) {
  float hl = deckDims.y;
  float t = clamp((lz - 0.35 * hl) / (0.65 * hl), 0.0, 1.0);
  return deckDims.z * (1.0 - 0.82 * t * t);
}

void spawnEmitter(int ei, int localIdx, inout uint s, out vec3 p, out vec3 v, out vec4 info) {
  vec4 ep = emPos[ei];
  vec4 ev = emVel[ei];
  vec4 er = emRange[ei];
  int type = int(ep.w + 0.5);
  float strength = max(ev.w, 0.0);
  float sp = sqrt(strength);
  float fr = (float(localIdx) + 0.5) / max(er.y, 1.0);
  mat3 R = mat3(boatM);
  vec3 bx = normalize(R[0]);
  vec3 by = normalize(R[1]);
  vec3 bz = normalize(R[2]);
  float side = rnd(s) < 0.5 + 0.48 * er.z ? 1.0 : -1.0;
  float r1 = rnd(s), r2 = rnd(s), r3 = rnd(s), r4 = rnd(s), r5 = rnd(s), r6 = rnd(s);
  vec3 jit = vec3(rnd(s), rnd(s), rnd(s)) - 0.5;
  float kind = float(K_DROP);
  float size = 0.02;
  float life = 2.0;
  float tau = 0.3;
  vec3 dirL;
  float speed;
  if (type == 0) {
    // Bow slam: a curtain thrown up and out from the flare on the struck side: torn white sheets
    // (blobs that atomise) and a cloud of distinct droplets; little fine mist.
    kind = fr < 0.18 ? float(K_BLOB) : (fr < 0.22 ? float(K_MIST) : float(K_DROP));
    dirL = vec3(side * (0.25 + 1.05 * r1), 0.55 + 1.15 * r2, -0.15 + 0.75 * r3);
    // Heavy-tailed launch speeds: a dense core and a sparse, ragged fringe, never a crisp shell.
    if (kind == float(K_DROP)) {
      speed = (3.0 + 20.0 * r4 * r4) * sp;
      size = 0.014 + 0.035 * r5 * r5;
      tau = 0.12 + 0.75 * r6 * r6;
      life = 1.4 + 2.0 * r5;
    } else if (kind == float(K_BLOB)) {
      speed = (3.5 + 11.0 * r4 * r4) * sp;
      size = 0.07 + 0.16 * r5;
      tau = 2.2;
      life = 0.6 + 0.7 * r6;
    } else {
      speed = (4.0 + 9.0 * r4) * sp;
      size = 0.12 + 0.25 * r5;
      tau = 0.35 + 0.35 * r6;
      life = 1.2 + 1.6 * r6;
    }
    p = ep.xyz + bx * side * (0.3 + 0.5 * r6) + bz * jit.z * 2.6 + jit * 0.7;
    v = ev.xyz + normalize(R * dirL) * speed;
  } else if (type == 1) {
    // Bow wave / hull wash: an aerated white collar hugging the flare and curling aft, drops thrown
    // sideways and up off the stem, and a sheet torn off the flare that the gale carries aft over
    // the wheelhouse (short drag time: the wind takes it within a few tenths of a second).
    kind = fr < 0.35 ? float(K_HULL) : (fr < 0.42 ? float(K_MIST) : float(K_DROP));
    if (kind == float(K_DROP)) {
      bool windborne = fr < 0.62;
      if (windborne) {
        // Thrown up several metres by the flare (drag time ~ terminal speed / g for 2-4 mm drops),
        // then the gale takes it aft over the house and through the deck flood's cone.
        dirL = vec3(side * (0.15 + 0.45 * r1), 1.0 + 1.0 * r2, 0.05 + 0.3 * r3);
        speed = (11.0 + 10.0 * r4) * min(sp, 1.2);
        size = 0.008 + 0.02 * r5 * r5;
        tau = 0.55 + 0.45 * r6;
        life = 1.6 + 1.6 * r5;
      } else {
        dirL = vec3(side * (0.45 + 0.9 * r1), 0.35 + 1.0 * r2, -0.1 + 0.5 * r3);
        speed = (2.0 + 7.0 * r4) * sp;
        size = 0.01 + 0.022 * r5 * r5;
        tau = 0.1 + 0.5 * r6 * r6;
        life = 1.0 + 1.6 * r5;
      }
      p = ep.xyz + jit * 0.6;
      v = ev.xyz * 0.5 + normalize(R * dirL) * speed;
    } else if (kind == float(K_MIST)) {
      // Spume torn off the sheet: lit by the deck lights as it streams aft.
      speed = (8.0 + 8.0 * r4) * min(sp, 1.2);
      size = 0.12 + 0.22 * r5;
      tau = 0.5 + 0.3 * r6;
      life = 1.2 + 1.4 * r6;
      dirL = vec3(side * (0.3 + 0.5 * r1), 1.0 + 1.0 * r2, 0.2 * r3);
      p = ep.xyz + jit * 0.8;
      v = ev.xyz * 0.5 + normalize(R * dirL) * speed;
    } else {
      size = 0.06 + 0.09 * r5;
      tau = 1.2;
      life = 0.4 + 0.4 * r6;
      // Relative to the hull: mostly aft and outboard, only a little upward.
      vec3 rel = vec3(side * (0.6 + 1.2 * r1), 0.5 + 1.0 * r2, -(1.0 + 2.0 * r3)) * sp;
      p = ep.xyz + bx * side * 0.12 + bz * jit.z * 0.8 + by * jit.y * 0.3;
      v = ev.xyz * 0.85 + R * rel;
    }
    // The flare point is usually under the crest it is driving into: everything leaves from the
    // water surface there (spawned below it, drops would die on their first step).
    p.y = max(p.y, oceanHeight(p.xz) + 0.05 + 0.25 * r2);
  } else if (type == 2) {
    // Green water: a solid lump of white water coming over the bulwark, moving inboard and aft.
    kind = fr < 0.9 ? float(K_GREEN) : (fr < 0.94 ? float(K_MIST) : float(K_DROP));
    dirL = vec3(-side * (0.25 + 0.9 * r1), 0.15 + 0.75 * r2, -(0.25 + 0.9 * r3));
    if (kind == float(K_GREEN)) {
      speed = (1.5 + 4.0 * r4) * sp;
      size = 0.14 + 0.24 * r5;
      tau = 5.0;
      // Solid water drains through the freeing ports within a few seconds.
      life = 2.0 + 2.0 * r6;
    } else if (kind == float(K_MIST)) {
      speed = (2.0 + 5.0 * r4) * sp;
      size = 0.2 + 0.3 * r5;
      tau = 0.4;
      life = 2.0 + 2.0 * r6;
    } else {
      speed = (3.0 + 7.0 * r4) * sp;
      size = 0.012 + 0.025 * r5 * r5;
      tau = 0.2 + 0.6 * r6;
      life = 1.2 + 1.5 * r5;
    }
    p = ep.xyz + bz * jit.z * 3.2 + bx * jit.x * 1.2 + by * (abs(jit.y) * 1.0 + 0.1);
    v = ev.xyz + normalize(R * dirL) * speed;
  } else if (type == 8) {
    // Rain impacts on the boat's upward-facing surfaces: each drop bursts into a few tiny droplets
    // that jump a few centimetres and fall back (they only show where a lamp lights them).
    // Emitter position = boat origin; the point is picked on boat-local patches by area.
    kind = float(K_DROP);
    vec3 lpI;
    float a = r1 * 50.0;
    if (a < 15.8) {
      lpI = vec3((r2 - 0.5) * 3.5, 4.13, -0.95 + 4.4 * r3);          // wheelhouse roof
    } else if (a < 41.0) {
      lpI = vec3((r2 - 0.5) * 4.2, 1.0, -6.7 + 5.9 * r3);            // aft work deck
    } else if (a < 47.5) {
      lpI = vec3((r2 - 0.5) * 2.8, 2.05, 3.6 + 2.6 * r3);            // fo'c'sle deck
    } else {
      float sdI = r2 < 0.5 ? 1.0 : -1.0;
      lpI = vec3(sdI * deckHalfBeamAt(-6.8 + 13.0 * r3) * 1.04, deckDims.x + deckDims.w * 0.9, -6.8 + 13.0 * r3); // cap rails
    }
    p = (boatM * vec4(lpI, 1.0)).xyz + by * 0.01;
    float ang = r4 * 6.2831853;
    v = ev.xyz + by * (1.0 + 1.5 * r5) + (bx * cos(ang) + bz * sin(ang)) * (0.3 + 1.2 * r6);
    size = 0.004 + 0.006 * r6;
    tau = 0.08;
    life = 0.05 + 0.07 * r5;
  } else if (type == 7) {
    // Drips and pouring strings off an edge (roof, gantry, rail): spread along the edge, released
    // with the edge's own velocity; the gale then bends them aft.
    kind = float(K_DROP);
    vec3 axL = vec3(cos(er.w), 0.0, sin(er.w));
    vec3 ax = R * axL;
    p = ep.xyz + ax * (r1 - 0.5) * 0.9 + by * (-0.02 - 0.03 * r4);
    v = ev.xyz + by * (-0.4 * r2) + bz * (r3 - 0.5) * 0.3 + bx * (r4 - 0.5) * 0.2;
    size = 0.006 + 0.012 * r5;
    tau = 0.25 + 0.35 * r6;
    life = 1.0 + 0.6 * r6;
  } else if (type >= 4) {
    // Water working the hull. Emitter position is on the topsides at the water line; side comes
    // from the emitter's boat-local x (er.z), so it is exact for these.
    float sd = er.z >= 0.0 ? 1.0 : -1.0;
    vec3 lpE = (boatInv * vec4(ep.xyz, 1.0)).xyz;
    // Keep spawns outside the simulated deck footprint (so they are not snapped onto the deck).
    float outX = max(0.1, deckHalfBeamAt(lpE.z) + 0.08 - abs(lpE.x));
    vec3 outW = bx * sd;
    if (type == 4) {
      // Run-up: a wave climbing the topsides as an aerated sheet, then falling back.
      kind = fr < 0.7 ? float(K_HULL) : float(K_DROP);
      float up = (2.0 + 3.5 * strength) * (0.7 + 0.6 * r1);
      // Gentle baseline wash (low strength) is a collar hugging the waterline, not a fountain.
      up *= 0.4 + 0.6 * min(strength, 1.0);
      // Spread along the hull to cover the gap to the next waterline point (1.65 m apart), so the
      // collar is continuous rather than a row of puffs.
      p = ep.xyz + outW * outX + bz * jit.z * 2.3 + by * abs(jit.y) * 0.3;
      v = ev.xyz + by * up + outW * (0.3 + 0.5 * r2) + bz * (r3 - 0.5) * 0.8;
      if (er.w > 0.5) {
        // Stem: the sheet the bow drives into the sea bursts outboard into a V, not a column.
        p = ep.xyz + outW * outX + bz * jit.z * 0.6 + by * abs(jit.y) * 0.3;
        v = ev.xyz + by * up * (0.6 + 0.4 * r4) + outW * (0.3 + 0.5 * r2) * (1.0 + 1.5 * r2) * (1.0 + 0.6 * sp) + bz * (r3 - 0.3) * 0.8;
      }
      if (kind == float(K_HULL)) {
        size = 0.1 + 0.14 * r5;
        tau = 1.5;
        life = 0.5 + 0.5 * r6;
      } else {
        v += outW * r4 * 1.5 + by * r4;
        size = 0.012 + 0.025 * r5 * r5;
        tau = 0.15 + 0.5 * r6;
        life = 0.8 + 1.0 * r6;
      }
    } else if (type == 5) {
      // Shedding: the film left on a hull that is lifting out pours off as a falling curtain.
      kind = fr < 0.65 ? float(K_HULL) : float(K_DROP);
      p = ep.xyz + outW * outX + bz * jit.z * 1.4 + by * r1 * (0.3 + 0.9 * sp);
      v = ev.xyz * 0.9 + outW * (0.2 + 0.6 * r2) - by * 0.5 * r3;
      if (kind == float(K_HULL)) {
        size = 0.07 + 0.09 * r5;
        tau = 1.5;
        life = 0.5 + 0.6 * r6;
      } else {
        size = 0.012 + 0.02 * r5 * r5;
        tau = 0.2 + 0.5 * r6;
        life = 0.8 + 0.8 * r6;
      }
    } else {
      // Freeing port: a jet of deck water spouting outboard.
      kind = fr < 0.75 ? float(K_HULL) : float(K_DROP);
      p = ep.xyz + outW * 0.12 + bz * jit.z * 0.4 + by * jit.y * 0.15;
      v = ev.xyz + outW * (1.0 + 1.2 * r1) * (0.6 + 0.4 * sp) + by * (0.2 * r2 - 0.3);
      size = kind == float(K_HULL) ? 0.06 + 0.07 * r5 : 0.012 + 0.02 * r5;
      tau = kind == float(K_HULL) ? 1.5 : 0.3;
      life = 0.5 + 0.5 * r6;
    }
  } else {
    // Stern / wake churn: low spray kicked up by broken water.
    kind = fr < 0.15 ? float(K_MIST) : float(K_DROP);
    vec3 d = normalize(vec3(jit.x * 1.6, 0.6 + r1, jit.z * 1.6));
    speed = (1.0 + 3.0 * r2) * sp;
    size = kind == float(K_MIST) ? 0.25 + 0.45 * r5 : 0.01 + 0.015 * r5;
    tau = kind == float(K_MIST) ? 0.3 : 0.15 + 0.3 * r6;
    life = kind == float(K_MIST) ? 1.5 + 2.0 * r6 : 0.8 + 1.0 * r6;
    p = ep.xyz + jit * 1.5;
    v = ev.xyz * 0.3 + d * speed;
  }
  info = vec4(kind, size, life, tau);
}

bool spawnSpindrift(int id, inout uint s, out vec3 p, out vec3 v, out vec4 info) {
  if (rnd(s) >= spinAttempt) return false;
  float yaw = atan(camFwd.z, camFwd.x);
  vec2 rest;
  if (rnd(s) < spinBoatFrac) {
    // Crests around the boat: what its lamps light and backlight (and what a long lens sees).
    if (rnd(s) < 0.4) {
      // The sight line: crests between the camera and the boat, which silhouette against its floods.
      float u = 0.3 + 0.65 * rnd(s);
      rest = mix(camPos.xz, boatM[3].xz, u) + (vec2(rnd(s), rnd(s)) - 0.5) * 10.0;
    } else {
      float ab = rnd(s) * 6.2831853;
      float rb = 2.5 + 42.0 * sqrt(rnd(s));
      rest = boatM[3].xz + rb * vec2(cos(ab), sin(ab));
    }
  } else {
    // Mostly inside the camera's horizontal field of view (a long lens sees a narrow wedge).
    float ang = rnd(s) < 0.85 ? yaw + (rnd(s) - 0.5) * 2.0 * (camHalfFov * 1.2 + 0.04) : rnd(s) * 6.2831853;
    float u = rnd(s);
    float r = 4.0 + spinRadius * u;
    rest = camPos.xz + r * vec2(cos(ang), sin(ang));
  }
  float J0 = textureLod(deriv0, rest / tiles.x + tiles.z, 0.0).z;
  float J1 = textureLod(deriv1, rest / tiles.y + tiles.z, 0.0).z;
  float J = J0 + (J1 - 1.0) * 0.8;
  float chance = clamp((breakJ - J) / 0.25, 0.0, 1.0);
  vec3 d = dispAt(rest);
  // The wind tears spindrift off the tops of the big breaking crests, not off every folding ripple:
  // concentrate it there, so it streams off each crest as a plume instead of hazing the whole sea.
  float crest = smoothstep(0.2, 1.6, d.y);
  chance *= mix(0.12, 1.0, crest) * mix(1.0, 0.5, smoothstep(breakJ - 0.3, breakJ, J0));
  // A 25 m/s gale strips spume off every tall, steep crest top, breaking or not: the lip of each big
  // crest smokes downwind (crests ~0.3-0.55 Hs above mean level, on a steep face).
  vec2 sl = textureLod(deriv0, rest / tiles.x + tiles.z, 0.0).xy;
  float lee = smoothstep(0.12, 0.35, length(sl));
  float tall = smoothstep(1.6, 3.4, d.y);
  float lip = 0.45 * tall * lee;
  bool lipOnly = lip > chance;
  chance = max(chance, lip);
  if (rnd(s) >= chance) return false;
  float r1 = rnd(s), r2 = rnd(s), r3 = rnd(s), r4 = rnd(s);
  vec3 w = vec3(windDirS.x, 0.0, windDirS.y) * windSpeedS;
  // Torn off the crest by the wind: launched nearly horizontal from the lip, most of it hugging the
  // sea, some kicked up a metre or two as the crest throws it into the gale.
  p = vec3(rest.x + d.x, d.y + 0.05 + 0.3 * r1 * r1, rest.y + d.z);
  v = w * (0.3 + 0.3 * r2) + vec3(0.0, 0.15 + 1.6 * r3 * r3 * r3, 0.0);
  if (lipOnly) {
    // Lip spume: a thin smoking fringe hugging the crest, streaming downwind (little lift).
    p.y = d.y + 0.02 + 0.15 * r1 * r1;
    v = w * (0.35 + 0.3 * r2) + vec3(0.0, 0.1 + 0.7 * r3 * r3 * r3, 0.0);
  }
  if (r4 < (lipOnly ? 0.75 : 0.6)) {
    info = vec4(float(K_MIST), 0.07 + 0.2 * r2 * r2, 0.8 + 1.8 * r1, 0.12);
  } else {
    info = vec4(float(K_DROP), 0.006 + 0.012 * r2, 0.4 + 0.9 * r1, 0.06 + 0.25 * r3);
  }
  return true;
}

void main() {
  ivec2 ij = ivec2(gl_FragCoord.xy);
  int id = ij.y * TEXN + ij.x;
  if (resetAll == 1) {
    oPos = vec4(0.0, -1000.0, 0.0, -1.0);
    oVel = vec4(0.0);
    oInfo = vec4(0.0);
    return;
  }
  vec4 P = texelFetch(tPos, ij, 0);
  vec4 V = texelFetch(tVel, ij, 0);
  vec4 I = texelFetch(tInfo, ij, 0);
  uint s = pcg(uint(id) * 1664525u + pcg(uint(frameIdx) + 0x9E3779B9u));

  // ---- spawning ----
  if (id >= SPIN) {
    int o = (id - SPIN - ringCursor + POOL) % POOL;
    if (o < ringTotal) {
      for (int i = 0; i < MAX_EM; i++) {
        if (i >= emCount) break;
        int st = int(emRange[i].x + 0.5);
        int ct = int(emRange[i].y + 0.5);
        if (o >= st && o < st + ct) {
          vec3 p; vec3 v; vec4 info;
          spawnEmitter(i, o - st, s, p, v, info);
          oPos = vec4(p, 0.0);
          oVel = vec4(v, oceanHeight(p.xz));
          oInfo = info;
          return;
        }
      }
    }
  } else if (P.w < 0.0) {
    vec3 p; vec3 v; vec4 info;
    if (spawnSpindrift(id, s, p, v, info)) {
      oPos = vec4(p, 0.0);
      oVel = vec4(v, p.y - 0.3);
      oInfo = info;
      return;
    }
  }
  if (P.w < 0.0) {
    oPos = P;
    oVel = V;
    oInfo = I;
    return;
  }

  // ---- integration ----
  int kind = int(I.x + 0.5);
  float life = I.z;
  float tau0 = I.w;
  float age = P.w + dt;
  vec3 p = P.xyz;
  vec3 v = V.xyz;
  float hS = oceanHeight(p.xz);
  float z = p.y - hS;

  float tau = tau0;
  if (kind == K_BLOB) tau = mix(tau0, 0.22, smoothstep(0.15, 1.4, age));
  if (kind == K_MIST) tau = mix(tau0, 0.05, smoothstep(0.0, 0.8, age));

  vec3 wind = vec3(windDirS.x, 0.0, windDirS.y) * windSpeedS * gustAt(p) * windProfile(z);
  float turbAmp = kind == K_MIST ? 0.2 : (kind == K_DROP ? 0.1 : 0.04);
  vec3 turb = turbField(p) * windSpeedS * turbAmp * vec3(1.0, 0.6, 1.0);
  // Small droplets and mist are carried up by turbulent eddies near the surface.
  // Spindrift (self-spawned ids) stays in a thin layer over the crests: much weaker lift.
  bool spinP = id < SPIN;
  float lift = kind == K_MIST ? windSpeedS * (spinP ? 0.011 : 0.022) * exp(-max(z, 0.0) / (spinP ? 1.1 : 1.8)) : 0.0;
  vec3 target = wind + turb + vec3(0.0, lift - GRAV * tau, 0.0);
  v = target + (v - target) * exp(-dt / tau);
  vec3 prevP = p;
  p += v * dt;

  // ---- deck collision (boat frame) ----
  bool onDeck = false;
  vec3 lp = (boatInv * vec4(p, 1.0)).xyz;
  vec3 lpPrev = (boatInv * vec4(prevP, 1.0)).xyz;
  float deckY = deckDims.x;
  float hb = deckHalfBeamAt(lp.z);
  bool inFoot = abs(lp.x) < hb && abs(lp.z) < deckDims.y;
  mat3 R = mat3(boatM);
  vec3 nrm = normalize(R[1]);
  // Only particles arriving from above land on the deck (water climbing the topsides stays outside).
  if (kind != K_MIST && inFoot && lp.y < deckY && lp.y > deckY - 1.2 && lpPrev.y > deckY - 0.25) {
    lp.y = deckY;
    p = (boatM * vec4(lp, 1.0)).xyz;
    vec3 vr = v - boatVel;
    float vn = dot(vr, nrm);
    if (vn < 0.0) vr -= nrm * vn * (kind == K_DROP ? 1.2 : 1.0);
    vec3 vt = vr - nrm * dot(vr, nrm);
    float fric = kind == K_GREEN || kind == K_HULL ? 0.7 : (kind == K_MIST ? 0.0 : 3.0);
    vr += vt * (exp(-dt * fric) - 1.0);
    v = boatVel + vr;
    onDeck = true;
  } else if (!inFoot && abs(lp.z) < deckDims.y && lpPrev.y > deckY - 0.3 && lp.y < deckY + deckDims.w
             && abs(lpPrev.x) < deckHalfBeamAt(lpPrev.z) && (kind == K_GREEN || kind == K_DROP || kind == K_HULL)) {
    // Bulwark: hold most of the water on deck; a growing share escapes through the freeing ports.
    float keep = fract(float(id) * 0.7548776662) > age / max(life, 0.1) * 1.4 ? 1.0 : 0.0;
    if (keep > 0.5) {
      lp.x = sign(lp.x) * hb * 0.97;
      lp.y = max(lp.y, deckY);
      p = (boatM * vec4(lp, 1.0)).xyz;
      vec3 vr = v - boatVel;
      vec3 bxw = normalize(R[0]);
      float vx = dot(vr, bxw);
      if (vx * sign(lp.x) > 0.0) vr -= bxw * vx * 1.3;
      v = boatVel + vr;
      onDeck = true;
    }
  }

  // ---- death ----
  bool dead = age > life;
  if (!onDeck) {
    if (kind == K_MIST) {
      if (z < 0.05) { p.y = hS + 0.05; v.y = max(v.y, 0.0); }
    } else if (kind == K_GREEN || kind == K_HULL) {
      if (z < -0.25 && !inFoot) dead = true;
    } else if (z < 0.0) {
      dead = true;
    }
  }
  if (length(p.xz - camPos.xz) > killRadius) dead = true;
  if (dead) {
    oPos = vec4(p, -1.0);
    oVel = vec4(0.0);
    oInfo = I;
    return;
  }
  oPos = vec4(p, age);
  oVel = vec4(v, onDeck ? -1000.0 : hS);
  oInfo = I;
}
`;

export const RENDER_VS = /* glsl */ `
precision highp sampler2D;
${DEFS}
uniform sampler2D tPos;
uniform sampler2D tVel;
uniform sampler2D tInfo;
uniform vec2 resolution;
uniform float shutter;
uniform vec3 camVel;
uniform float mistOpacity;
uniform float spinOpacity;
uniform float dropOpacity;
uniform mat4 boatInvR;
uniform vec4 deckDimsR;      // deckY, half length, half beam, keel depth below deck
uniform vec3 houseMin;
uniform vec3 houseMax;
uniform vec2 windR;          // wind direction (xz)
uniform float focusDist;     // thin-lens focus distance (m)
uniform float aperture;      // entrance pupil diameter (m)
out vec2 vLocal;
out vec3 vShape;
out vec3 vWorld;
out vec3 vOff;
flat out vec4 vParam;
flat out float vRadW;
flat out float vAge;
flat out float vSpin;

void main() {
  int id = gl_InstanceID;
  ivec2 ij = ivec2(id % TEXN, id / TEXN);
  vec4 P = texelFetch(tPos, ij, 0);
  if (P.w < 0.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  vec4 V = texelFetch(tVel, ij, 0);
  vec4 I = texelFetch(tInfo, ij, 0);
  int kind = int(I.x + 0.5);
  float age = P.w;
  float life = I.z;
  float size0 = I.y;
  float seed = fract(float(id) * 0.6180339887);
  // Spindrift mist (self-spawned on crests): wind-torn streaks lying along the wind, not puffs.
  bool spin = id < SPIN && kind == K_MIST;
  vSpin = spin ? 1.0 : 0.0;

  float rad;
  float opa;
  float aspectMax = 1.0;
  if (kind == K_DROP) {
    // Each sprite is a clump of drops: it disperses (and its finest drops evaporate) as it flies,
    // so a slam cloud thins out within a second instead of hanging as a solid shape.
    rad = size0 * (1.0 + 0.6 * age);
    opa = dropOpacity / (1.0 + 2.0 * age * age);
  } else if (kind == K_BLOB) {
    // Torn sheet: the gale shreds it downwind into a long translucent streak that thins out within
    // a few tenths of a second (it atomises into drops too fine to see), never a round puff.
    rad = size0 * (1.0 + 1.1 * age);
    opa = 0.5 * exp(-age / 0.3);
    aspectMax = mix(2.4, 6.0, smoothstep(0.05, 0.6, age));
  } else if (kind == K_MIST && spin) {
    rad = size0 * (1.1 + 0.9 * age);
    // Dense as it leaves the crest, thinning fast as it spreads downwind.
    opa = spinOpacity * exp(-age / 0.8);
    aspectMax = 6.0 + 5.0 * seed;
  } else if (kind == K_MIST) {
    // Spray mist is wind-shredded: it stretches along its (wind-borne) motion as it ages.
    rad = size0 * (1.0 + 0.7 * age);
    opa = mistOpacity / (1.0 + 0.8 * age + 1.5 * age * age);
    aspectMax = 1.3 + 3.2 * smoothstep(0.1, 0.9, age);
  } else if (kind == K_HULL) {
    rad = size0 * (1.0 + 0.4 * age);
    opa = 0.55;
    aspectMax = 1.8;
  } else {
    // Green water: a translucent sheet; most of it is dark water, not white.
    rad = size0 * (1.0 + 0.25 * age);
    opa = 0.4;
    aspectMax = 2.6;
  }
  // Keep big soft sprites from slicing through the hull/deck (no scene depth for soft particles):
  // a camera-facing disc never crosses a surface farther away than its radius. Above the deck the
  // sprite is lifted to rest on it; beside the hull it is shrunk.
  vec3 P3 = P.xyz;
  if (kind != K_DROP) {
    vec3 lp = (boatInvR * vec4(P3, 1.0)).xyz;
    float keel = deckDimsR.w;
    vec3 bc = vec3(0.0, deckDimsR.x - 0.5 * keel, 0.0);
    vec3 dd = abs(lp - bc) - vec3(deckDimsR.z, 0.5 * keel, deckDimsR.y);
    float dist = length(max(dd, 0.0)) + min(max(dd.x, max(dd.y, dd.z)), 0.0);
    bool overDeck = dd.x < 0.0 && dd.z < 0.0 && lp.y > deckDimsR.x - 0.3;
    if (overDeck) {
      P3.y += max(rad * 0.5 - max(dist, 0.0), 0.0);
    } else if (dist < rad && kind != K_HULL) {
      // (Hull water lives on the topsides, inside this coarse box, and is small enough not to slice.)
      // Faint mist only shrinks a little: shrinking it to nothing carves a dark hole in flash-lit
      // spume around the hull, which reads far worse than a soft puff overlapping the topsides.
      rad = kind == K_MIST ? max(dist, 0.6 * rad) : max(dist, 0.05);
    }
    // Superstructure (wheelhouse) box, boat-local.
    vec3 hc = 0.5 * (houseMin + houseMax);
    vec3 hd = abs(lp - hc) - 0.5 * (houseMax - houseMin);
    float hdist = length(max(hd, 0.0)) + min(max(hd.x, max(hd.y, hd.z)), 0.0);
    if (hdist < rad) {
      opa *= smoothstep(-0.05, 0.15, hdist);
      rad = max(hdist, 0.05);
    }
  }
  float fin = smoothstep(0.0, kind == K_MIST ? 0.25 : 0.04, age);
  float fout = 1.0 - smoothstep(0.55 * life, life, age);
  opa *= fin * fout;

  vec3 c = (viewMatrix * vec4(P3, 1.0)).xyz;
  float depth = -c.z;
  if (depth < 0.12) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  float Ps = projectionMatrix[1][1] * resolution.y * 0.5;
  mat3 VR = mat3(viewMatrix);
  vec3 vrel = V.xyz - camVel;
  float spd = length(vrel);

  // Screen-space motion during the exposure.
  vec3 b = c - VR * (vrel * shutter);
  float bd = max(-b.z, 0.05);
  vec2 s0 = c.xy / depth * Ps;
  vec2 s1 = b.xy / bd * Ps;
  vec2 delta = s0 - s1;
  float L = length(delta);
  // Screen direction of motion (robust even when the blur is tiny).
  vec3 mdir = spin ? vec3(windR.x, 0.0, windR.y) : vrel / max(spd, 1e-3);
  vec3 b2 = c - VR * mdir * (0.03 * depth);
  vec2 dir2 = s0 - b2.xy / max(-b2.z, 0.05) * Ps;
  float dirLen = length(dir2);
  vec2 axis = dirLen > 1e-4 ? dir2 / dirLen : vec2(1.0, 0.0);
  float screenFrac = clamp(dirLen / (0.03 * Ps), 0.0, 1.0);

  float rpx = rad * Ps / depth;
  // Thin-lens defocus (the post DOF only knows the opaque depth behind these sprites): spread the
  // same energy over the circle of confusion.
  float coc = aperture * Ps * abs(1.0 / depth - 1.0 / focusDist);
  float rEff = max(sqrt(rpx * rpx + 0.25 * coc * coc), 0.7);
  opa *= (rpx * rpx) / (rEff * rEff);          // sub-pixel droplets: keep energy, not size
  rpx = rEff;
  float rMax = resolution.y * 0.16;
  opa *= 1.0 - smoothstep(0.06, 0.16, rpx / resolution.y);
  // Puffs right at the lens are mostly overdraw (and read as fog on the lens): fade them out;
  // spray that actually hits the lens is handled by the lens-droplet layer.
  if (kind != K_DROP) opa *= smoothstep(0.8, 3.5, depth);
  if (opa < 0.002) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  rpx = min(rpx, rMax);
  opa *= kind == K_DROP ? smoothstep(0.25, 1.4, depth) : (kind == K_MIST ? smoothstep(6.0, 26.0, depth) : smoothstep(0.6, 5.0, depth));
  opa *= (2.0 * rpx) / (2.0 * rpx + L);        // motion blur spreads the same light over the streak

  float aspect = spin ? mix(1.0, aspectMax, screenFrac) : 1.0 + (aspectMax - 1.0) * screenFrac * clamp(spd / 8.0, 0.0, 1.0);
  float segHalf = 0.5 * L + rpx * (aspect - 1.0);
  float H = segHalf + rpx;
  vec2 perp = vec2(-axis.y, axis.x);
  vec2 corner = position.xy;
  vec2 off = axis * (corner.x * H) + perp * (corner.y * rpx);
  vec2 center = s0 - 0.5 * delta - axis * rpx * (aspect - 1.0) * 0.6;
  vec2 pix = center + off;
  vec3 cv = vec3(pix * (depth / Ps), c.z);
  gl_Position = projectionMatrix * vec4(cv, 1.0);
  vec3 tv = viewMatrix[3].xyz;
  vWorld = transpose(VR) * (cv - tv);
  vOff = transpose(VR) * vec3(axis * corner.x + perp * corner.y, 0.0);
  vLocal = vec2(corner.x * H, corner.y * rpx);
  vShape = vec3(segHalf, rpx, H);
  vParam = vec4(float(kind), opa, seed, V.w);
  vRadW = rad;
  vAge = age;
}
`;

export const RENDER_FS = /* glsl */ `
precision highp float;
${DEFS}
in vec2 vLocal;
in vec3 vShape;
in vec3 vWorld;
in vec3 vOff;
flat in vec4 vParam;
flat in float vRadW;
flat in float vAge;
flat in float vSpin;
uniform mat4 boatInvR;
// Navigation lamps (world): position, colour x cd, sector axis (xyz) + cos half-angle (w).
uniform vec4 navPos[4];
uniform vec3 navCol[4];
uniform vec4 navDir[4];
layout(location = 0) out vec4 outColor;

float hgPhase(float c, float g) {
  float g2 = g * g;
  return (1.0 - g2) / pow(max(1.0 + g2 - 2.0 * g * c, 1e-4), 1.5);
}
float hashS(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float vnoiseS(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hashS(i), hashS(i + vec2(1.0, 0.0)), u.x), mix(hashS(i + vec2(0.0, 1.0)), hashS(i + vec2(1.0, 1.0)), u.x), u.y);
}

void main() {
  int kind = int(vParam.x + 0.5);
  float opa = vParam.y;
  float seed = vParam.z;
  float segHalf = vShape.x;
  float rpx = vShape.y;
  vec2 q = vLocal;
  float a;
  float bright = 1.0;
  float nG = 0.5;
  if (kind == K_MIST || kind == K_BLOB) {
    vec2 e = vec2(q.x / vShape.z, q.y / rpx);
    float d = length(e);
    if (d > 1.0) discard;
    float body = 1.0 - d * d;
    body *= body;
    if (vSpin > 0.5) {
      // Spindrift: fibrous filaments along the wind, broken along their length.
      vec2 nq = vec2(e.x * 0.45, e.y * 2.6) + seed * 57.0;
      float n = vnoiseS(nq * 1.6) * 0.5 + vnoiseS(nq * vec2(2.4, 6.0) + 3.7) * 0.3 + vnoiseS(nq * vec2(5.0, 16.0) + 9.1) * 0.2;
      a = body * smoothstep(0.45, 0.8, n + 0.1 * body) * 1.5;
    } else if (kind == K_BLOB) {
      // Torn sheet: ragged, streaked along its flight, with holes where it is breaking up.
      vec2 nq = vec2(e.x * 1.2, e.y * 2.4) + seed * 57.0;
      float n = vnoiseS(nq * 1.8) * 0.5 + vnoiseS(nq * 4.6 + 3.7) * 0.3 + vnoiseS(nq * 12.0 + 9.1) * 0.2;
      a = body * smoothstep(0.32, 0.7, n + 0.25 * body) * 1.4;
    } else {
      // Granular clumps, nearly isotropic: real spray breaks into lumps of drops, not fibres
      // (any streaking comes from the shutter term).
      vec2 nq = vec2(e.x * 1.1, e.y * 1.3) + seed * 57.0;
      float n = vnoiseS(nq * 1.6) * 0.5 + vnoiseS(nq * 4.8 + 3.7) * 0.3 + vnoiseS(nq * 14.4 + 9.1) * 0.2;
      a = body * mix(0.25, 1.0, smoothstep(0.3, 0.85, n + 0.2 * body)) * 1.3;
    }
  } else if (kind == K_DROP) {
    float d = length(vec2(max(abs(q.x) - segHalf, 0.0), q.y)) / rpx;
    a = exp(-2.6 * d * d);
    // Drop clumps differ a lot in size and in how they catch the light (a few glint hard).
    float sb = fract(seed * 7.31 + 0.17);
    bright = 0.3 + 2.2 * sb * sb * sb;
  } else {
    // Aerated white water: ragged, streaked along the flow, with bubbly holes.
    vec2 e = vec2(q.x / vShape.z, q.y / rpx);
    float d = length(e);
    if (d > 1.0) discard;
    vec2 nq = vec2(e.x * 1.4, e.y * 3.0) + seed * 91.0;
    float n = vnoiseS(nq * 1.8) * 0.5 + vnoiseS(nq * 4.6 + 2.1) * 0.3 + vnoiseS(nq * 11.0 + 5.3) * 0.2;
    float body = 1.0 - smoothstep(0.2, 1.0, d);
    // Hull water is lacier than green water: torn sheets with holes, never a round puff.
    a = kind == K_GREEN ? body * smoothstep(0.3, 0.75, n + 0.25 * body) * 0.9
                        : body * smoothstep(0.42, 0.78, n + 0.12 * body) * 1.5;
    bright = 0.7 + 0.5 * n;
    nG = n;
  }
  a *= opa;
  // Soft contact with the sea surface.
  if (vParam.w > -500.0 && kind != K_GREEN) {
    // (Hull water keeps the soft contact: it emerges from the sea at the water line.)
    a *= smoothstep(-0.05, max(0.12, 0.7 * vRadW), vWorld.y - vParam.w);
  }
  if (a < 1e-4) discard;

  vec3 Vc = normalize(cameraPosition - vWorld);
  vec3 Ll;
  vec3 radL = lanternLight(vWorld, Ll);
  vec3 Ls;
  vec3 radS = spotLight(vWorld, Ls);
  vec3 Lf;
  vec3 radF = floodLight(vWorld, Lf);
  // Stray light from the searchlight's reflector rim and lens (a few cd, falling off to ~60 deg):
  // spray around the bow lights up even outside the beam. (Near field softened: the source is a
  // 0.25 m aperture behind a shaded rim, not a point.)
  {
    vec3 dS = spotPos - vWorld;
    float cS = dot(-normalize(dS), spotDir);
    float sk = smoothstep(0.45, spotCos.y, cS);
    radS += spotColor * 0.0006 * sk * sk * (1.0 - smoothstep(spotCos.y, spotCos.x, cS)) / (dot(dS, dS) + 4.0);
  }
  // Navigation lamps (sector-screened): red/green/white glow in spray right around the boat.
  vec3 navE[4];
  vec3 navL[4];
  for (int i = 0; i < 4; i++) {
    vec3 dN = navPos[i].xyz - vWorld;
    float r2 = dot(dN, dN);
    vec3 Ln = dN * inversesqrt(r2 + 1e-6);
    float sec = smoothstep(navDir[i].w - 0.1, navDir[i].w + 0.05, dot(-Ln, navDir[i].xyz));
    // Nav-light lenses throw their light near the horizontal (vertical divergence ~ +-20 deg).
    sec *= mix(0.08, 1.0, 1.0 - smoothstep(0.3, 0.65, abs(Ln.y)));
    navE[i] = navCol[i] * sec / (r2 + 0.05);
    navL[i] = Ln;
  }
  vec3 col;
  if (kind != K_GREEN && kind != K_HULL) {
    // Mie scattering. Drops and spume have a very strong, narrow forward peak (diffraction) on top
    // of a broad lobe: spray backlit by a lamp blazes white, seen side-on it stays dim.
    float g = kind == K_DROP ? 0.6 : 0.66;
    float iso = kind == K_DROP ? 0.35 : 0.25;
    // The flash is an extended source (the lit cloud deck and channel): a broad lobe only, and
    // capped for mist so a cluster of spindrift never saturates into an opaque white ball.
    float pf = iso + (1.0 - iso) * hgPhase(dot(-flashDir, Vc), 0.45);
    // Discrete drops get the full diffraction spike (they glint like sparks in a beam); soft mist and
    // sheet sprites stand for many drops at mixed angles and get a broader peak, so a cloud of them
    // backlit by a lamp glows without fusing into a flat white ball.
    bool drop = kind == K_DROP;
    float g1 = drop ? 0.92 : 0.8;
    float w1 = drop ? 0.55 : 0.45;
    float cl = dot(-Ll, Vc);
    float cs = dot(-Ls, Vc);
    float pl = 0.25 + w1 * hgPhase(cl, g1) + 0.2 * hgPhase(cl, g);
    float ps = 0.25 + w1 * hgPhase(cs, g1) + 0.2 * hgPhase(cs, g);
    float cf = dot(-Lf, Vc);
    float pfl = 0.25 + w1 * hgPhase(cf, g1) + 0.2 * hgPhase(cf, g);
    vec3 navS = vec3(0.0);
    for (int i = 0; i < 4; i++) {
      float cn = dot(-navL[i], Vc);
      navS += navE[i] * (0.25 + w1 * hgPhase(cn, g1) + 0.2 * hgPhase(cn, g));
    }
    float fk = kind == K_MIST ? 0.12 : 0.25;
    col = ambientSky(vec3(0.0, 1.0, 0.0)) * 2.0 + flashColor * pf * fk + radL * pl * 0.24 + radS * ps * (drop ? 1.0 : 0.5) + radF * pfl * (drop ? 0.5 : 0.2) + navS * 0.4;
    col *= 0.9 * bright;
    // A sprite's optical depth is finite: a thin puff right in front of a lamp saturates (it cannot
    // scatter more than the light crossing it), so its faint edges stay faint instead of clipping
    // into a hard-edged white ball.
    float cap = drop ? 8.0 : 2.0;
    col = col / (1.0 + max(max(col.r, col.g), col.b) / cap);
  } else if (kind == K_GREEN) {
    // Green water: dark, translucent sea water. White aeration only while it is fresh (it clears
    // within about a second), and sharp glints of the deck lamps off the moving sheet.
    vec3 o = vOff;
    float o2 = min(dot(o, o), 1.0);
    vec3 N = normalize(o + Vc * sqrt(1.0 - o2) + 1e-4);
    float foam = clamp(exp(-vAge / 0.7) * (0.5 + 0.9 * nG), 0.08, 1.0);
    vec3 body = vec3(0.012, 0.03, 0.026) * (ambientSky(N) * 1.6 + flashColor * 0.15 + radL * 0.1 + radS * 0.1 + radF * 0.1);
    float tl = hgPhase(dot(-Ll, Vc), 0.5);
    float ts = hgPhase(dot(-Ls, Vc), 0.5);
    float tfl = hgPhase(dot(-Lf, Vc), 0.5);
    vec3 whiteCol = (ambientSky(N) * 1.6
        + (flashColor * (0.25 + 0.55 * saturate1(dot(N, flashDir)))
        + radL * (0.25 + 0.6 * saturate1(dot(N, Ll)) + 0.25 * tl)
        + radS * (0.25 + 0.6 * saturate1(dot(N, Ls)) + 0.25 * ts)
        + radF * (0.25 + 0.6 * saturate1(dot(N, Lf)) + 0.25 * tfl)) * (1.3 / PI)) * vec3(0.82, 0.87, 0.88) * bright;
    // A sheet: on deck it lies along the deck plane (boat up axis); in the air it is a rippled film.
    vec3 bUp = normalize(vec3(boatInvR[0][1], boatInvR[1][1], boatInvR[2][1]));
    vec3 Ns = vParam.w < -500.0 ? bUp : normalize(mix(N, bUp, 0.5));
    Ns = normalize(Ns + (vec3(nG, 0.0, fract(nG * 7.3)) - 0.5) * 0.18);
    vec3 spec = ggxSpec(Ns, Vc, Ll, 0.08, radL, 0.02) + ggxSpec(Ns, Vc, Ls, 0.08, radS, 0.02)
              + ggxSpec(Ns, Vc, Lf, 0.08, radF, 0.02) + ggxSpec(Ns, Vc, flashDir, 0.12, flashColor, 0.02);
    // Light from a lamp or flash behind the sheet transmits through it (green-tinted forward glow),
    // so backlit water never turns into a black cut-out.
    float tf2 = hgPhase(dot(-flashDir, Vc), 0.6);
    vec3 trans = vec3(0.05, 0.16, 0.13) * (radS * ts + radL * tl + radF * tfl + flashColor * tf2) * (0.35 / PI);
    vec3 navD = vec3(0.0);
    for (int i = 0; i < 4; i++) navD += navE[i] * (0.25 + 0.6 * saturate1(dot(N, navL[i])));
    whiteCol += navD * (1.3 / PI) * vec3(0.82, 0.87, 0.88) * bright;
    col = mix(body + trans, whiteCol, foam) + spec * (1.0 - foam);
    // Finite optical depth (see the spray branch): a lump of white water right in front of the
    // searchlight glows, but its translucent fringes stay translucent.
    col = col / (1.0 + max(max(col.r, col.g), col.b) / 2.0);
    // Dark sea water is translucent; only the white aeration is opaque.
    a *= 0.3 + 0.7 * foam;
  } else {
    // Hull water: like green water, a sheet of dark translucent sea water that is white only while
    // it is freshly aerated (clears within a few tenths of a second), with lamp glints on the film.
    vec3 o = vOff;
    float o2 = min(dot(o, o), 1.0);
    vec3 N = normalize(o + Vc * sqrt(1.0 - o2) + 1e-4);
    float foam = clamp(exp(-vAge / 0.35) * (0.35 + 0.9 * nG), 0.08, 1.0);
    float tf = hgPhase(dot(-flashDir, Vc), 0.5);
    float tl = hgPhase(dot(-Ll, Vc), 0.5);
    float ts = hgPhase(dot(-Ls, Vc), 0.5);
    float tfl = hgPhase(dot(-Lf, Vc), 0.5);
    // White water is a rough diffuse surface (albedo applied below): Lambert radiance = E*cos/PI,
    // plus some light transmitted through thin sheets.
    vec3 whiteCol = ambientSky(N) * 1.6
        + (flashColor * (0.25 + 0.55 * saturate1(dot(N, flashDir)) + 0.25 * tf)
        + radL * (0.25 + 0.6 * saturate1(dot(N, Ll)) + 0.25 * tl)
        + radS * (0.25 + 0.6 * saturate1(dot(N, Ls)) + 0.25 * ts)
        + radF * (0.25 + 0.6 * saturate1(dot(N, Lf)) + 0.25 * tfl)) * (1.3 / PI);
    for (int i = 0; i < 4; i++) whiteCol += navE[i] * (0.25 + 0.6 * saturate1(dot(N, navL[i]))) * (1.3 / PI);
    whiteCol *= vec3(0.82, 0.87, 0.88) * bright;
    vec3 body = vec3(0.012, 0.03, 0.026) * (ambientSky(N) * 1.6 + flashColor * 0.15 + radL * 0.1 + radS * 0.1 + radF * 0.1);
    vec3 Ns = normalize(N + (vec3(nG, 0.0, fract(nG * 7.3)) - 0.5) * 0.25);
    vec3 spec = ggxSpec(Ns, Vc, Ll, 0.08, radL, 0.02) + ggxSpec(Ns, Vc, Ls, 0.08, radS, 0.02) + ggxSpec(Ns, Vc, Lf, 0.08, radF, 0.02)
              + ggxSpec(Ns, Vc, flashDir, 0.12, flashColor, 0.02);
    col = mix(body + spec, whiteCol, foam);
    col = col / (1.0 + max(max(col.r, col.g), col.b) / 2.0);
    a *= 0.3 + 0.7 * foam;
  }
  col = applyFog(col, vWorld, cameraPosition);
  // Drops scatter far more light than they block (a 2 mm drop refracts what is behind it rather
  // than hiding it), so a cloud of them glows without cutting a dark silhouette.
  outColor = vec4(col * a, kind == K_DROP ? a * 0.5 : a);
}
`;
