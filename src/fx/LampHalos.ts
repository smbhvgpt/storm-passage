import * as THREE from 'three';
import { LIGHTING_GLSL, lighting, syncLampsLocal } from '../render/lighting';
import type { BoatLamp } from '../boat/BoatModel';

/**
 * Wet-air halos ("airlight") around the boat's lamps in rain and spray: the soft glowing ball of
 * lit droplets every all-round light sits in on a stormy night, and the lit cone of rain under the
 * shaded deck floodlight (lighting.lanternDir / lanternCos).
 *
 * One camera-facing quad per lamp, additive, after the rain. Per pixel the single-scattering
 * integral of a point light along the view ray (Sun et al. 2005) is evaluated numerically in the
 * scattering angle psi: with b the ray's closest distance to the lamp,
 *   L = sigma * I / b * integral p(psi) * vis * sector * exp(-sigma_t (t + r)) dpsi,
 * so the lantern's halo is cut by the wheelhouse (lanternVis), sidelights only glow in their
 * sectors, and the forward lobe of the drops gives the bright aureole near the lamp.
 *
 * The mesh works in the main scene (full resolution) or in `post.glow.scene` (half resolution).
 */

const MAX_LAMPS = 10;

const VERT = /* glsl */ `
in vec4 aLampPos;  // xyz world, w quad radius (m)
in vec4 aLampCol;  // rgb: colour * intensity (irradiance at 1 m), w: 1 for the lantern, 2 for the mast flood
in vec4 aLampDir;  // xyz: sector centre (world), w: cos of the sector half-angle
in vec2 aLampBias; // x: back-half quad pulled toward the camera by this much (m); y: 1 = front half
uniform float uTexel; // half-res glow pass: metres per target pixel at 1 m (0 = drawn at full res)
out vec3 vWorld;
flat out vec4 vPos;
flat out vec4 vCol;
flat out vec4 vDir;
flat out float vFront;
flat out float vCore;
void main() {
  vec4 c = viewMatrix * vec4(aLampPos.xyz, 1.0);
  float R = aLampPos.w;
  float d = length(c.xyz);
  if (c.z > -0.3 || R <= 0.0 || dot(aLampCol.rgb, vec3(1.0)) <= 0.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  // Two quads per lamp. The back one sits at the lamp (bias) and carries the in-scatter behind
  // the lamp's closest approach to the ray; the front one is pulled to the near side of the lit
  // volume, so the lit rain between the camera and the boat glows OVER the hull and rigging
  // (softening their edges) instead of being cut out by them. Lit-ness itself (lanternVis,
  // sectors) is evaluated per sample, so a house between the lamp and the rain still shadows it.
  float pull = min(aLampBias.y > 0.5 ? R : aLampBias.x, d - 0.3);
  vec3 cv = c.xyz * ((d - pull) / d);
  float s = (d - pull) / d;
  cv.xy += position.xy * R * s;
  gl_Position = projectionMatrix * vec4(cv, 1.0);
  vWorld = (inverse(viewMatrix) * vec4(cv, 1.0)).xyz;
  vPos = aLampPos;
  vCol = aLampCol;
  vDir = aLampDir;
  vFront = aLampBias.y;
  // The 1/b core is cut off at 0.12 m. At half res a distant lamp's core would fall between the
  // pixels and pulse as it crosses them, so there it is never narrower than the pixel grid resolves.
  vCore = max(0.12, 0.75 * uTexel * -c.z);
}`;

const FRAG = /* glsl */ `
${LIGHTING_GLSL}
uniform float uSigma;   // scattering coefficient of rain + spray (1/m)
in vec3 vWorld;
flat in vec4 vPos;
flat in vec4 vCol;
flat in vec4 vDir;
flat in float vFront;
flat in float vCore;
layout(location = 0) out vec4 outColor;
float hgH(float c, float g) {
  float d = 1.0 + g * g - 2.0 * g * c;
  return (1.0 - g * g) / (4.0 * PI * d * sqrt(d));
}
float h31H(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}
float vn3H(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(h31H(i), h31H(i + vec3(1, 0, 0)), f.x), mix(h31H(i + vec3(0, 1, 0)), h31H(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(h31H(i + vec3(0, 0, 1)), h31H(i + vec3(1, 0, 1)), f.x), mix(h31H(i + vec3(0, 1, 1)), h31H(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
void main() {
  vec3 ro = cameraPosition;
  vec3 rd = normalize(vWorld - ro);
  vec3 lp = vPos.xyz;
  float R = vPos.w;
  float tc = dot(lp - ro, rd);
  float b = length(ro + rd * tc - lp);
  if (b > R) discard;
  b = max(b, vCore);
  // Scattering angle psi = theta + pi/2 runs from psi0 (toward the camera) to psi1 (far side).
  // The front quad integrates up to the lamp's closest approach (psi = pi/2), the back one beyond.
  float t1 = tc + R;
  float psiA = atan(-tc / b) + 0.5 * PI;
  float psiB = atan((t1 - tc) / b) + 0.5 * PI;
  float psi0 = vFront > 0.5 ? psiA : max(psiA, 0.5 * PI);
  float psi1 = vFront > 0.5 ? min(psiB, 0.5 * PI) : psiB;
  if (psi1 <= psi0) discard;
  // Interleaved gradient noise as a fixed spatial pattern. Comfort: it used to re-roll every frame
  // (60 Hz) so the bright halos boiled; with a fixed per-pixel pattern 8 samples per half read as a smooth, static glow.
  float jit = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  float sigT = max(uSigma, fogDensity);
  // Gusty medium: rain bands and spray torn along the wind (metre-scale lumps, streaked downwind),
  // so the lit volume has the ragged structure of real lit rain instead of a smooth ball.
  vec3 wd3 = vec3(windDir.x, 0.0, windDir.y);
  vec3 cr3 = vec3(-windDir.y, 0.0, windDir.x);
  float acc = 0.0;
  const int N = 5; // per half (front and back quads): the glow fills the screen when the camera is close, so keep it cheap
  for (int i = 0; i < N; i++) {
    // Samples crowd toward psi0, where the forward lobe of the drops peaks.
    float u0 = float(i) / float(N);
    float u1 = float(i + 1) / float(N);
    float u = mix(u0, u1, jit);
    float w0 = u0 * u0, w1 = u1 * u1;
    float psi = mix(psi0, psi1, u * u);
    float dpsi = (psi1 - psi0) * (w1 - w0);
    float th = psi - 0.5 * PI;
    float t = tc + b * tan(clamp(th, -1.55, 1.55));
    vec3 x = ro + rd * t;
    vec3 w = x - lp;
    float r = length(w);
    w /= max(r, 1e-4);
    // Light reaching the sample first (sector x visibility): most samples of the shaded and sectored
    // lamps are dark, and a dark one adds nothing whatever the drops there would do with the light.
    float lit;
    if (vCol.w > 1.5) {
      // Mast work flood: its wide cone (lighting.floodDir / floodCos), hidden only by the hull and bulwarks.
      lit = smoothstep(floodCos.x, floodCos.y, dot(w, floodDir));
      if (lit > 0.0) lit *= floodVis(x);
    } else if (vCol.w > 0.5) {
      // Deck floodlight: the same cone (with the shade's spill) as lanternLight, and its occluders.
      lit = (0.035 + 0.965 * smoothstep(lanternCos.x, lanternCos.y, dot(w, lanternDir))) * lanternVis(x);
    } else {
      lit = vDir.w < -1.5 ? 1.0 : smoothstep(vDir.w - 0.1, vDir.w + 0.05, dot(w, vDir.xyz));
    }
    if (lit <= 0.0) continue;
    float c = cos(psi);
    // Drops: a narrow diffraction/refraction aureole hugging the lamp, a broader lobe, an isotropic floor.
    float ph = 0.45 * hgH(c, 0.93) + 0.3 * hgH(c, 0.7) + 0.25 / (4.0 * PI);
    vec3 xp = x - wd3 * windSpeed * 0.8 * time;
    vec3 sq = vec3(dot(xp, wd3) * 0.22, xp.y * 0.45, dot(xp, cr3) * 0.6);
    float m = vn3H(sq) * 0.65 + vn3H(sq * 2.7 + 5.1) * 0.35;
    float med = 0.3 + 1.9 * m * m;
    acc += ph * lit * med * exp(-sigT * (max(t, 0.0) + r)) * dpsi;
  }
  vec3 col = vCol.rgb * uSigma / b * acc;
  // Fade the quad's edge out smoothly.
  float e = b / R;
  col *= (1.0 - e * e) * (1.0 - e * e);
  outColor = vec4(min(col, vec3(20.0)), 1.0);
}`;

export class LampHalos {
  readonly mesh: THREE.Mesh;
  /**
   * Scattering coefficient of rain + spume + spray around the boat (1/m) at full rain intensity.
   * Heavy rain alone is ~0.008/m (visibility ~400 m); within a few metres of a hull working in a
   * gale the spray and spume roughly double it, which is what makes every lamp sit in a glowing cone.
   */
  sigma = 0.016;
  /** Floor of the scattering coefficient with no rain (spray and spume alone). */
  sigmaFloor = 0.005;
  /**
   * Extra gain on the deck flood's in-scatter, matching Rain.lampGain: the flood reads far brighter
   * against the night than its nominal 45 cd once the camera has adapted to it, and the lit air
   * around it must stay consistent with the lit streaks in it.
   */
  floodGain = 4;
  /** Halo quad radius per sqrt(cd): how far out the lit volume is integrated. */
  reach = 2.3;
  /** Gain on the mast work flood's in-scatter (a real kW flood: no adaptation boost). */
  workFloodGain = 1;
  /** Radius (m) of the volume integrated around the mast flood (its cone reaches the sea 0-25 m out). */
  workFloodReach = 22;
  /** Fraction of the searchlight's intensity spilled outside the beam (lens flare, reflector rim). */
  searchSpill = 0.0003;

  private readonly geo: THREE.InstancedBufferGeometry;
  private readonly mat: THREE.ShaderMaterial;
  private readonly aPos: THREE.InstancedBufferAttribute;
  private readonly aCol: THREE.InstancedBufferAttribute;
  private readonly aDir: THREE.InstancedBufferAttribute;
  private readonly aBias: THREE.InstancedBufferAttribute;
  private readonly lamps: BoatLamp[];
  private readonly tmp = new THREE.Vector3();
  private readonly tmp2 = new THREE.Vector3();
  private readonly nm = new THREE.Matrix3();

  constructor(
    scene: THREE.Scene,
    private readonly boat: { group: THREE.Object3D; lamps: BoatLamp[] },
  ) {
    this.lamps = boat.lamps.slice(0, MAX_LAMPS - 2);
    this.geo = new THREE.InstancedBufferGeometry();
    this.geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
    this.geo.setIndex([0, 1, 2, 0, 2, 3]);
    const mk = (n: number): THREE.InstancedBufferAttribute => {
      const a = new THREE.InstancedBufferAttribute(new Float32Array(MAX_LAMPS * 2 * n), n);
      a.setUsage(THREE.DynamicDrawUsage);
      return a;
    };
    this.aPos = mk(4);
    this.aCol = mk(4);
    this.aDir = mk(4);
    this.aBias = mk(2);
    this.geo.setAttribute('aLampPos', this.aPos);
    this.geo.setAttribute('aLampCol', this.aCol);
    this.geo.setAttribute('aLampDir', this.aDir);
    this.geo.setAttribute('aLampBias', this.aBias);
    this.geo.instanceCount = 2 * (this.lamps.length + 2);
    this.mat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: {
        ...(lighting as unknown as Record<string, THREE.IUniform>),
        uSigma: { value: this.sigma },
        uTexel: { value: 0 },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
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
    });
    this.mesh = new THREE.Mesh(this.geo, this.mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 46;
    this.mesh.name = 'LampHalos';
    // Set by GlowPass on its own scene only; 0 in the main scene (full resolution).
    this.mesh.onBeforeRender = (_renderer, from) => {
      this.mat.uniforms.uTexel.value = (from.userData.glowTexel as number | undefined) ?? 0;
    };
    scene.add(this.mesh);
  }

  /** rain: 0..1 rain intensity (Rain.intensity). */
  update(rain: number): void {
    syncLampsLocal();
    const sig = this.sigmaFloor + (this.sigma - this.sigmaFloor) * THREE.MathUtils.clamp(rain, 0, 1);
    this.mat.uniforms.uSigma.value = sig;
    const M = this.boat.group.matrixWorld;
    this.nm.setFromMatrix4(M);
    let k = 0;
    for (const l of this.lamps) {
      const p = this.tmp.copy(l.pos).applyMatrix4(M);
      let cr: number, cg: number, cb: number;
      if (l.lantern) {
        // Live lantern colour * intensity (zero when it is switched off).
        const lc = lighting.lanternColor.value;
        cr = lc.r * this.floodGain;
        cg = lc.g * this.floodGain;
        cb = lc.b * this.floodGain;
      } else {
        cr = l.color.r * l.intensity;
        cg = l.color.g * l.intensity;
        cb = l.color.b * l.intensity;
      }
      const I = Math.max(cr, cg, cb) / (l.lantern ? this.floodGain : 1);
      // The flood's lit cone reaches the deck and well beyond the transom: give it room.
      const R = THREE.MathUtils.clamp(Math.sqrt(I) * this.reach * (l.lantern ? 1.0 : 1.0), 1.5, 16);
      const d = this.tmp2.copy(l.dir).applyMatrix3(this.nm).normalize();
      // The lantern sits right behind the wheelhouse: keep its back quad at the lamp so the house hides
      // what lies behind it. Other lamps: their glow sits over nearby hull/rigging as glare.
      const bias = l.lantern ? 0.3 : R * 0.75;
      k = this.put(k, p, R, cr, cg, cb, l.lantern ? 1 : 0, d, l.cosHalf, bias);
    }
    // Searchlight: light spilled around the lens rim and off the wet glass (a forward skirt).
    const sc = lighting.spotColor.value;
    const sp = lighting.spotPos.value;
    const sd = lighting.spotDir.value;
    const f = this.searchSpill;
    const I = Math.max(sc.r, sc.g, sc.b) * f;
    const R = THREE.MathUtils.clamp(Math.sqrt(I) * 1.2, 0.5, 4.0);
    this.tmp.copy(sp).addScaledVector(sd, 0.05);
    // The reflector rim spills into a ~35 deg skirt around the beam, not behind it.
    k = this.put(k, this.tmp, R, sc.r * f, sc.g * f, sc.b * f, 0, sd, 0.82, R * 0.5);
    // Mast work flood: a wide cone of lit rain and spume from the masthead down to the sea.
    const fc = lighting.floodColor.value;
    if (fc.r + fc.g + fc.b > 0) {
      const g = this.workFloodGain;
      const Rf = this.workFloodReach;
      k = this.put(k, lighting.floodPos.value, Rf, fc.r * g, fc.g * g, fc.b * g, 2, lighting.floodDir.value, lighting.floodCos.value.x, Rf * 0.45);
    }
    this.geo.instanceCount = k;
    this.aPos.needsUpdate = true;
    this.aCol.needsUpdate = true;
    this.aDir.needsUpdate = true;
    this.aBias.needsUpdate = true;
  }

  /** Writes the back and front instances of one lamp (none when it is off); returns the next free slot. */
  private put(k: number, p: THREE.Vector3, R: number, r: number, g: number, b: number, lantern: number, d: THREE.Vector3, cosHalf: number, bias: number): number {
    if (r + g + b <= 0) return k;
    const P = this.aPos.array as Float32Array;
    const C = this.aCol.array as Float32Array;
    const D = this.aDir.array as Float32Array;
    const B = this.aBias.array as Float32Array;
    for (let h = 0; h < 2; h++, k++) {
      P[k * 4] = p.x;
      P[k * 4 + 1] = p.y;
      P[k * 4 + 2] = p.z;
      P[k * 4 + 3] = R;
      C[k * 4] = r;
      C[k * 4 + 1] = g;
      C[k * 4 + 2] = b;
      C[k * 4 + 3] = lantern;
      D[k * 4] = d.x;
      D[k * 4 + 1] = d.y;
      D[k * 4 + 2] = d.z;
      D[k * 4 + 3] = cosHalf;
      B[k * 2] = bias;
      B[k * 2 + 1] = h;
    }
    return k;
  }
}
