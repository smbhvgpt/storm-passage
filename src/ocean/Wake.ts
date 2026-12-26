import * as THREE from 'three';

const RES = 512;
const SIZE = 200; // metres covered by the map
const TEXEL = SIZE / RES;
const MAX_SLAMS = 8;

const VS = /* glsl */ `
in vec3 position;
void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

const FS = /* glsl */ `
precision highp float;
precision highp sampler2D;
precision highp int;
#define RES ${RES}
#define MAX_SLAMS ${MAX_SLAMS}
uniform sampler2D prevTex;
uniform ivec2 shiftTex;
uniform vec2 center;
uniform float texel;
uniform float dt;
uniform float time;
uniform vec2 boatPos;
uniform vec2 boatFwd;
uniform float speed;
uniform float flowDist; // integral of (speed + 1.2) dt: distance the water has streamed past the hull (m)
uniform float hullLen;
uniform float hullBeam;
uniform float decayRate;
uniform float diffK;
uniform int slamCount;
uniform vec3 pound; // hull/water relative vertical speed at bow, midships, stern (0..~1.5)
uniform vec3 immerse; // signed: > 0 while the water rises against the hull (hull plunging), < 0 lifting
uniform vec4 slams[MAX_SLAMS]; // x, z, radius, amount
uniform float prop; // propeller load: immersion x max(0, throttle) (0..1)
uniform float propImm; // propeller immersion (1 = fully under, 0 = out of the water)
layout(location = 0) out vec4 o;

vec4 prevAt(ivec2 p) {
  if (p.x < 0 || p.y < 0 || p.x >= RES || p.y >= RES) return vec4(0.0);
  return texelFetch(prevTex, p, 0);
}
// Mean of the 2x2 texels around texel corner q (one bilinear tap); texels outside the map count as 0.
vec4 prevQuad(vec2 q) {
  vec2 w = clamp(min(q, float(RES) - q) + 0.5, 0.0, 1.0);
  return textureLod(prevTex, q / float(RES), 0.0) * (w.x * w.y);
}
float hashW(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float vnoiseW(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hashW(i), hashW(i + vec2(1, 0)), u.x), mix(hashW(i + vec2(0, 1)), hashW(i + vec2(1, 1)), u.x), u.y);
}

void main() {
  ivec2 pix = ivec2(gl_FragCoord.xy);
  ivec2 src = pix + shiftTex;
  vec4 c = prevAt(src);
  // Tent filter (the four corners of the texel): the same spread as the mean of the 4 neighbours, but
  // that one overshoots once diffK > 0.5 (below ~42 fps) and flips the finest detail every frame.
  vec2 cq = vec2(src);
  vec4 avg = 0.25 * (prevQuad(cq) + prevQuad(cq + vec2(1.0, 0.0)) + prevQuad(cq + vec2(0.0, 1.0)) + prevQuad(cq + 1.0));
  c = mix(c, avg, diffK);
  // Foam slowly bursts: exponential plus a small linear floor so it fully clears.
  c.r = max(c.r * exp(-dt * decayRate) - dt * 0.004, 0.0);
  c.g = c.g * exp(-dt * 1.2);

  vec2 wp = center + (vec2(pix) + 0.5 - float(RES) * 0.5) * texel;
  vec2 d = wp - boatPos;
  float lz = dot(d, boatFwd);
  float lx = dot(d, vec2(boatFwd.y, -boatFwd.x));
  float hl = hullLen * 0.5;
  float hbMax = hullBeam * 0.5;
  float zn = lz / hl;
  float taper = clamp((zn - 0.15) / 0.85, 0.0, 1.0);
  float hb = hbMax * sqrt(max(1.0 - taper * taper, 0.0)) * (zn < -0.85 ? 0.92 : 1.0);
  float sp = clamp(speed / 5.0, 0.0, 1.6);

  // Broken-up, world-anchored turbulence so the stamp never reads as a clean shape.
  float n1 = vnoiseW(wp * 0.55 + vec2(time * 0.35, -time * 0.21)) * 0.6 + vnoiseW(wp * 1.6 - time * 0.8) * 0.4;
  float n2 = vnoiseW(wp * 0.18 + 7.3 + time * 0.05);
  float breakup = smoothstep(0.22, 0.78, n1) * (0.55 + 0.9 * n2);

  // Target foam cover for each source; foam is pulled up toward it (never accumulates past it).
  float target = 0.0;
  float targetG = 0.0;
  float side = abs(lx) - hb;
  // Bow, midships and stern stations (heave/pitch pumping, water climbing the topsides).
  vec3 st = vec3(hl * 0.65, 0.0, -hl * 0.7);
  vec3 wsta = exp(-pow((vec3(lz) - st) / 3.2, vec3(2.0)));
  bool alongHull = abs(lz) < hl + 0.6;

  // Hull/water height offset (m), rebuilt every frame (no memory): the sea heaps into a cushion
  // at the bow, sags along the midbody at speed, and climbs the topsides when the hull plunges.
  // The raise is held flat 1.5 m into the hull, where the plating and the deck mask hide it: the sea
  // mesh has 0.4-1 m cells there, and a vertex just inside the side that read 0 pulled the waterline
  // down as the hull moved over the grid (jitter). Narrow again at the stern, so that the open water
  // behind the transom is left alone; the band closes by itself at the stem.
  float hgt = 0.0;
  float ringT = 0.0;
  float inset = mix(1.5, 0.4, smoothstep(hl - 1.0, hl, -lz));
  if (side > -inset && abs(lz) < hl + 3.0) {
    float ring = exp(-pow(max(side, 0.0) / 1.2, 2.0));
    ringT = exp(-pow(max(side, 0.0) / 0.7, 2.0));
    float spc = min(sp, 1.3);
    hgt += 0.45 * spc * spc * exp(-pow((lz - hl * 0.75) / 2.0, 2.0)) * ring;
    hgt -= 0.18 * spc * exp(-pow(lz / 4.0, 2.0)) * ring;
    // A plunge buries the boot-top and the lower topsides; as the hull lifts, the water only
    // sags a little after it (it drains off the plating rather than leaving a hole).
    vec3 imm = clamp(immerse, -0.6, 1.3);
    hgt += dot(wsta, 0.7 * max(imm, 0.0) + 0.3 * min(imm, 0.0)) * exp(-pow(max(side, 0.0) / 0.9, 2.0));
    // Run-up tongues: the sea surges up the plating in sheets 3-4 m long that stream aft with the
    // flow past the hull, so the contact line is never straight and the boot-top is wet in places.
    // (Each side gets its own pattern; a working hull throws run-up even when hove-to.)
    // (Integrated on the CPU: time * speed would jump whenever the speed changes.)
    float flowT = flowDist;
    float sideK = lx > 0.0 ? 0.0 : 31.7;
    float ru = vnoiseW(vec2((lz + flowT) * 0.3, time * 0.7) + 23.1 + sideK) * 0.65
             + vnoiseW(vec2((lz + flowT) * 0.8, time * 1.6) + 41.7 + sideK) * 0.35;
    hgt += (ru - 0.45) * ringT * (0.5 + 0.25 * spc + 0.6 * dot(wsta, abs(immerse)));
    // Small-scale turbulence on top.
    hgt += 0.06 * (n1 - 0.45) * ring;
  }
  // Water streaming past the hull carries old foam aft and away, so the band against the
  // topsides is swept dark between bursts instead of holding a permanent ribbon.
  if (alongHull) c.r *= exp(-dt * 2.0 * exp(-pow(max(side, 0.0) / 1.2, 2.0)));
  // Hull side wash: intermittent. Clumps 2-3 m long that are carried aft with the flow past the
  // hull and reshuffle every ~1.5 s, fullest at the bow shoulder and the quarter, dark stretches
  // between them; boiling where the hull pounds. Only the fresh churn (G) is opaque; the residual
  // it leaves (R) is a third of it, so the collar never paints a constant-width ribbon.
  if (alongHull) {
    float shoulder = exp(-pow((lz - hl * 0.55) / 2.5, 2.0)) + 0.8 * exp(-pow((lz + hl * 0.8) / 2.0, 2.0));
    float flowC = lz + flowDist;
    float alongN = vnoiseW(vec2(flowC * 0.42, time * 0.65) + 5.1) * 0.7 + vnoiseW(vec2(flowC * 1.2, time * 1.4) + 17.3) * 0.3;
    float clump = smoothstep(0.42, 0.7, alongN);
    float wid = (0.5 + 0.5 * sp) * (0.6 + 0.9 * n1) + 0.8 * shoulder;
    float collar = exp(-pow(max(side, -0.3) / wid, 2.0));
    // Floor: water streaming past working plating is never clean, but the floor is itself torn
    // by the turbulence below (rag), so it reads as broken lace, not a uniform skirt.
    // In a Force 10 the sea itself (orbital speeds ~3 m/s) works against the plating even when
    // the boat is barely making way, so the collar does not depend on speed alone.
    float pumped = dot(wsta, clamp(pound, 0.0, 1.3));
    float cAmt = collar * (0.38 + 0.3 * min(sp, 1.2) + 0.4 * pumped) * (1.0 + 0.6 * shoulder) * max(clump, 0.35);
    target = max(target, cAmt * 0.35);
    targetG = max(targetG, cAmt * 1.5);
    float pw = 0.9 * pumped * exp(-pow(max(side, -0.3) / (0.7 + 0.5 * pumped), 2.0));
    target = max(target, pw);
    targetG = max(targetG, pw);
  }
  // Bow wave: breaking crest peeling off the stem, spreading outward toward the shoulder. Driven
  // mostly by the bow plunging into the sea (white water bursts out at the stem on each plunge and
  // drains back to lace), only weakly by speed; clumped along its length and ragged across it.
  if (lz > hl - 7.0 && lz < hl + 1.5) {
    float sideB = lx > 0.0 ? 0.0 : 17.0;
    float aft = max(hl - lz, 0.0);
    float spread = hb + 0.5 + aft * 0.3 + (n1 - 0.5) * 1.2;
    float bwW = 1.2 + aft * 0.08;
    float bw = exp(-pow((abs(lx) - spread) / bwW, 2.0)) * smoothstep(hl + 1.5, hl - 0.5, lz);
    float plungeB = clamp(max(immerse.x, 0.0) + pound.x, 0.0, 1.3);
    float clumpB = smoothstep(0.35, 0.7, vnoiseW(vec2((lz + flowDist) * 0.5, time * 0.9) + 61.0 + sideB));
    float bwAmt = bw * (0.35 * pow(min(sp, 1.3), 1.5) + 1.1 * plungeB) * mix(0.25, 1.0, clumpB);
    target = max(target, bwAmt * 0.4);
    targetG = max(targetG, bwAmt * 1.2);
  }
  // Stern: the propeller boil and the quarter waves breaking behind the transom. A working prop
  // throws up a gold-white boil 3-5 m wide right behind the transom that trails 15-20 m and tears
  // into lace; it follows the prop load (throttle x immersion), plus a little from the hull itself
  // pumping in the sea. Applied after the turbulence rag below, with a milder breakup of its own,
  // so the boil next to the transom stays mostly closed.
  float sternG = 0.0, sternR = 0.0;
  float behind = -hl - lz;
  if (behind > -1.5 && behind < 28.0) {
    float w = hullBeam * 0.25 + behind * 0.10;
    float core = exp(-pow(lx / w, 2.0));
    float quarter = exp(-pow((abs(lx) - hbMax * 0.85 - behind * 0.12) / 0.8, 2.0));
    float along = smoothstep(-1.5, 0.5, behind) * (1.0 - smoothstep(6.0, 28.0, behind));
    float wash = 0.3 + 0.9 * prop + 0.4 * min(sp, 1.3) + 0.3 * clamp(pound.z, 0.0, 1.3);
    sternG = along * max(core * wash * (1.0 - smoothstep(4.0, 20.0, behind)), quarter * 0.6 * sp) * 1.3;
    sternR = along * core * wash * 0.7;
    // A prop breaking the surface (stern lifting on a sea) ventilates: it thrashes air and water
    // into a burst of solid white right at the transom.
    sternG += 1.2 * (1.0 - propImm) * prop * exp(-pow(max(behind, 0.0) / 3.0, 2.0)) * core;
  }
  // Water that has climbed the plating drains back down it as fresh white churn, not clean water.
  // (Only in the band at the side: foam stamped further inside would be left astern as a wider wake.)
  float drain = side > -0.4 ? smoothstep(0.12, 0.35, hgt) * ringT : 0.0;
  target = max(target, drain * 0.5);
  targetG = max(targetG, drain * 0.8);
  // Torn up by the turbulence right out to the hull.
  // (Against the plating too: the band right at the hull breaks up, never a solid ribbon.)
  float rag = mix(0.35 + 0.65 * breakup, breakup, smoothstep(0.0, 1.0, side));
  target *= rag;
  targetG *= rag;
  float sternBreak = 0.6 + 0.4 * breakup;
  target = max(target, sternR * sternBreak);
  targetG = max(targetG, sternG * sternBreak);
  if (target > c.r) c.r = mix(c.r, target, 1.0 - exp(-dt * 3.0));
  if (targetG > c.g) c.g = mix(c.g, targetG, 1.0 - exp(-dt * 6.0));
  float add = 0.0;
  for (int i = 0; i < MAX_SLAMS; i++) {
    if (i >= slamCount) break;
    vec4 s = slams[i];
    float dd = length(wp - s.xy) / s.z;
    float n3 = vnoiseW(wp * 0.9 + float(i) * 13.1 + time);
    add += s.w * exp(-dd * dd * 1.5) * smoothstep(0.15, 0.65, n3 * (1.2 - 0.3 * dd));
  }
  // A slam reads white while its churn (G, ~1 s) lasts, then leaves a lace of residual foam.
  c.r = min(c.r + add * 0.8, max(c.r, 0.9));
  c.g = min(c.g + add, max(c.g, 1.4));
  // Soft window edge so the map never shows a hard border on the water.
  float edge = float(min(min(pix.x, pix.y), min(RES - 1 - pix.x, RES - 1 - pix.y)));
  // (No fade on the stored state: it would compound every frame. The water shader fades at read.)

  o = vec4(c.rg, hgt * smoothstep(0.0, 40.0, edge), 1.0);
}
`;

/**
 * Interaction foam map around the boat: 512^2 RGBA16F ping-pong covering 200 m, snapped to texel
 * steps (content shifted on recentre so it never swims). R = residual foam (0..~1.5; the water
 * shader draws it only as thinning lace), G = fresh churn (~1 s; the only opaque white),
 * B = signed water-height offset next to the hull (m; rebuilt each frame, read by the ocean VS).
 * Foam is stamped along the hull, at the bow wave and behind the stern, plus big patches where the
 * bow slams; it then slowly diffuses (the wake widens) and decays over ~30-60 s.
 */
export class Wake {
  readonly center = new THREE.Vector2();
  readonly size = SIZE;
  /** e-folding foam decay rate (1/s). */
  decayRate = 1 / 20;
  /** Turbulent diffusion of the wake (m^2/s). */
  diffusion = 0.8;
  /**
   * Relative vertical speed between hull and water at bow / midships / stern, normalised so
   * 1 ~ 2 m/s (0..1.3). Pumps white water out along the waterline when the hull pounds. Set it
   * each frame (e.g. with measurePound()) before update().
   */
  readonly pound = new THREE.Vector3();
  /**
   * Signed hull immersion rate at the same stations (+ = water rising against the hull), same
   * normalisation as `pound`. Filled by measurePound(); drives water climbing the topsides.
   */
  readonly immerse = new THREE.Vector3();

  private targets: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget];
  private cur = 0;
  private mat: THREE.RawShaderMaterial;
  private scene = new THREE.Scene();
  private cam = new THREE.Camera();
  private originX = 0;
  private originZ = 0;
  private initialised = false;
  private time = 0;
  private flowDist = 0;
  private fwd = new THREE.Vector3();
  private clearCol = new THREE.Color();
  private pTmp = new THREE.Vector3();
  private rTmp = new THREE.Vector3();
  private hv = { h: 0, v: 0 };

  constructor(private renderer: THREE.WebGLRenderer) {
    const opts = {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    };
    this.targets = [new THREE.WebGLRenderTarget(RES, RES, opts), new THREE.WebGLRenderTarget(RES, RES, opts)];
    this.mat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: VS,
      fragmentShader: FS,
      uniforms: {
        prevTex: { value: null },
        shiftTex: { value: new THREE.Vector2() },
        center: { value: this.center },
        texel: { value: TEXEL },
        dt: { value: 0 },
        time: { value: 0 },
        boatPos: { value: new THREE.Vector2() },
        boatFwd: { value: new THREE.Vector2(0, 1) },
        speed: { value: 0 },
        flowDist: { value: 0 },
        hullLen: { value: 14 },
        hullBeam: { value: 4.5 },
        decayRate: { value: this.decayRate },
        diffK: { value: 0 },
        slamCount: { value: 0 },
        pound: { value: this.pound },
        immerse: { value: this.immerse },
        slams: { value: Array.from({ length: MAX_SLAMS }, () => new THREE.Vector4()) },
        prop: { value: 0 },
        propImm: { value: 1 },
      },
      depthTest: false,
      depthWrite: false,
    });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    const quad = new THREE.Mesh(geo, this.mat);
    quad.frustumCulled = false;
    this.scene.add(quad);

    // Start from a clean map.
    const prev = renderer.getRenderTarget();
    renderer.getClearColor(this.clearCol);
    const alpha = renderer.getClearAlpha();
    renderer.setClearColor(0x000000, 0);
    for (const t of this.targets) {
      renderer.setRenderTarget(t);
      renderer.clear(true, false, false);
    }
    renderer.setClearColor(this.clearCol, alpha);
    renderer.setRenderTarget(prev);
  }

  /**
   * Fills `pound` from the hull's motion relative to the long-wave surface at three stations
   * (bow, midships, stern): |v_hull.y - v_water| / 2 m/s, fast attack, ~0.6 s release.
   */
  measurePound(
    dt: number,
    ocean: { heightVelAt(x: number, z: number, out: { h: number; v: number }): void },
    boatPos: THREE.Vector3,
    boatQuat: THREE.Quaternion,
    boatVel: THREE.Vector3,
    angVel: THREE.Vector3,
    length: number,
  ): void {
    const hl = length * 0.5;
    for (let i = 0; i < 3; i++) {
      // r = station offset from the reference point (world); v_point = v + w x r.
      this.rTmp.set(0, 0, i === 0 ? hl * 0.65 : i === 1 ? 0 : -hl * 0.7).applyQuaternion(boatQuat);
      this.pTmp.copy(this.rTmp).add(boatPos);
      const vy = boatVel.y + (angVel.z * this.rTmp.x - angVel.x * this.rTmp.z);
      ocean.heightVelAt(this.pTmp.x, this.pTmp.z, this.hv);
      // Only pumps while the station is near the surface (not when the forefoot is flying).
      const near = Math.max(0, 1 - Math.max(0, this.pTmp.y - this.hv.h - 0.5) / 1.5);
      const target = Math.min(1.3, (Math.abs(vy - this.hv.v) / 2.0) * near);
      const cur = this.pound.getComponent(i);
      const k = target > cur ? 1 - Math.exp(-dt * 12) : 1 - Math.exp(-dt / 0.6);
      this.pound.setComponent(i, cur + (target - cur) * k);
      // Signed: water climbs while the hull drives down into it (and the sea rises), then
      // drains off over ~0.4 s.
      const tI = Math.max(-0.6, Math.min(1.3, ((this.hv.v - vy) / 2.0) * near));
      const curI = this.immerse.getComponent(i);
      const kI = 1 - Math.exp(-dt * (tI > curI ? 8 : 2.5));
      this.immerse.setComponent(i, curI + (tI - curI) * kI);
    }
  }

  /** Current foam map (changes every frame: re-read after update()). */
  get texture(): THREE.Texture {
    return this.targets[this.cur].texture;
  }

  update(
    dt: number,
    boatPos: THREE.Vector3,
    boatQuat: THREE.Quaternion,
    boatVel: THREE.Vector3,
    length: number,
    beam: number,
    slams: { world: THREE.Vector3; strength: number }[],
    /** Propeller load: physics.propImmersion * max(0, throttle) (drives the stern boil). */
    prop = 0,
    /** Propeller immersion (physics.propImmersion; < 1 ventilates the boil at the transom). */
    propImmersion = 1,
  ): void {
    if (dt <= 0) return;
    this.time += dt;
    // Snap the window to whole texels around the boat; shift old content by the same amount.
    const ox = Math.round(boatPos.x / TEXEL);
    const oz = Math.round(boatPos.z / TEXEL);
    const u = this.mat.uniforms;
    const shift = u.shiftTex.value as THREE.Vector2;
    if (!this.initialised) {
      shift.set(RES * 4, RES * 4); // everything out of range -> clean
      this.initialised = true;
    } else {
      shift.set(ox - this.originX, oz - this.originZ);
    }
    this.originX = ox;
    this.originZ = oz;
    this.center.set(ox * TEXEL, oz * TEXEL);

    this.fwd.set(0, 0, 1).applyQuaternion(boatQuat);
    const fl = Math.hypot(this.fwd.x, this.fwd.z) || 1;
    (u.boatFwd.value as THREE.Vector2).set(this.fwd.x / fl, this.fwd.z / fl);
    (u.boatPos.value as THREE.Vector2).set(boatPos.x, boatPos.z);
    u.speed.value = Math.hypot(boatVel.x, boatVel.z);
    this.flowDist = (this.flowDist + (u.speed.value + 1.2) * Math.min(dt, 0.1)) % 4096;
    u.flowDist.value = this.flowDist;
    u.hullLen.value = length;
    u.hullBeam.value = beam;
    u.dt.value = Math.min(dt, 0.1);
    u.time.value = this.time;
    u.decayRate.value = this.decayRate;
    u.diffK.value = Math.min(1, (4 * this.diffusion * Math.min(dt, 0.1)) / (TEXEL * TEXEL));
    const arr = u.slams.value as THREE.Vector4[];
    let n = 0;
    for (let i = 0; i < slams.length && n < MAX_SLAMS; i++) {
      const s = slams[i];
      if (!(s.strength > 0)) continue;
      const k = Math.min(s.strength, 2.5);
      arr[n++].set(s.world.x, s.world.z, 2.5 + 2.5 * k, 0.8 * k);
    }
    u.slamCount.value = n;
    u.prop.value = Math.min(1, Math.max(0, prop));
    u.propImm.value = Math.min(1, Math.max(0, propImmersion));

    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const prevAutoClear = r.autoClear;
    r.autoClear = false;
    u.prevTex.value = this.targets[this.cur].texture;
    r.setRenderTarget(this.targets[1 - this.cur]);
    r.render(this.scene, this.cam);
    r.setRenderTarget(prevTarget);
    r.autoClear = prevAutoClear;
    this.cur = 1 - this.cur;
  }

  dispose(): void {
    this.targets[0].dispose();
    this.targets[1].dispose();
    this.mat.dispose();
  }
}
