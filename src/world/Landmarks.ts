import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { FX_LAYER } from '../post/Post';
import { lighting } from '../render/lighting';
import type { OceanSim } from '../ocean/OceanSim';
import type { SprayKind } from '../fx/Spray';
import { Discovery } from './Discovery';
import { type Circle, type Islet, buildIslet, buildLighthouse } from './geometry';
import { buildBuoy, buildPlatform, buildStacks, buildWreck } from './geometryExtra';
import { LANDMARKS, type LandmarkDef, type LightDef, beamYaw, observedFraction } from './layout';
import { LightGlare, beamGeometry, beamMaterial } from './lightFx';
import { type StructureUniforms, rockMaterial, structureMaterial, worldUniforms } from './materials';
import { surfRing } from './surf';

/** What the landmarks need from the sea (CpuOcean satisfies it). */
export interface WorldOcean {
  heightAt(x: number, z: number): number;
  heightVelAt(x: number, z: number, out: { h: number; v: number }): void;
}
/** What the landmarks need from the spray system (Spray satisfies it). */
export interface WorldSpray {
  emit(kind: SprayKind, worldPos: THREE.Vector3, worldVel: THREE.Vector3, strength: number, axisYaw?: number, burst?: number): void;
}

export interface LandmarksOptions {
  sim: OceanSim;
  ocean: WorldOcean;
  spray?: WorldSpray | null;
  /** EnvCapture.reflectionTexture, as the boat uses (so the landmarks pick up the same sky light). */
  envMap?: THREE.Texture | null;
}

export interface NearestInfo {
  index: number;
  id: string;
  name: string;
  /** Horizontal distance (m) from the query point to the landmark's centre. */
  distance: number;
  /** Heading from the query point to the landmark (atan2(dx, dz), rad). */
  bearing: number;
  charted: boolean;
}

interface LightRt {
  def: LightDef;
  /** World position (updated per frame for floating lights). */
  pos: THREE.Vector3;
  /** Last observed fraction of peak (for the lantern glass). */
  frac: number;
}

interface Probe {
  x: number;
  z: number;
  nx: number;
  nz: number;
  k: number;
}

interface Item {
  def: LandmarkDef;
  center: THREE.Vector3;
  cos: number;
  sin: number;
  detail: THREE.Group;
  surf: THREE.Mesh[];
  structU: StructureUniforms | null;
  lights: LightRt[];
  beams: THREE.Mesh | null;
  beamMat: THREE.ShaderMaterial | null;
  islet: Islet | null;
  circles: Circle[]; // world space
  probes: Probe[];
  probeCursor: number;
  sprayCooldown: number;
  buoy: { mesh: THREE.Mesh; y: number; tilt: THREE.Quaternion } | null;
  /** Bounding radius for broad-phase collision (m). */
  reach: number;
  camDist: number;
  boatDist: number;
}

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _n = new THREE.Vector3();
const _hv = { h: 0, v: 0 };
const UP = new THREE.Vector3(0, 1, 0);

/**
 * The charted world: lighthouses and other marks at fixed positions (see layout.ts), each with its
 * light characteristic, beams sweeping the murk, surf on its rocks, a discovery caption and soft
 * collision. One instance; add to the scene in the constructor.
 */
export class Landmarks {
  readonly defs: LandmarkDef[] = LANDMARKS;
  readonly discovery: Discovery;
  /** Layer-0 world objects (rock, structures, surf). */
  readonly group = new THREE.Group();
  /** FX-layer objects (beams, glare). */
  readonly fx = new THREE.Group();
  readonly glare: LightGlare;
  /** Full-detail range (m) from the camera; beyond it only the light shows. */
  detailRange = 3000;
  /** Beams drawn within this range (m). */
  beamRange = 7000;
  /** Lights (glare) drawn within this range (m), fading over the last 20 %. */
  lightRange = 9000;
  /** Surf ring / spray emission range (m) from the camera. */
  surfRange = 650;
  sprayRange = 320;
  /** Beam brightness gain (artistic, on top of the physical single scattering). */
  beamGain = 0.7;
  /** Boat radius used by repel() (m). */
  boatRadius = 5.5;
  /** Name of the last landmark repel() found the boat against. */
  struck = '';
  /** 0 low, 1 medium, 2 high. */
  quality = 2;

  private readonly items: Item[] = [];
  private readonly rockMat: THREE.MeshStandardMaterial;
  private readonly dists: Float32Array;
  private readonly nearestOut: NearestInfo = { index: -1, id: '', name: '', distance: 0, bearing: 0, charted: false };
  private readonly sim: OceanSim;
  private readonly ocean: WorldOcean;
  private readonly spray: WorldSpray | null;

  constructor(scene: THREE.Scene, opts: LandmarksOptions) {
    this.sim = opts.sim;
    this.ocean = opts.ocean;
    this.spray = opts.spray ?? null;
    const env = opts.envMap ?? null;
    this.rockMat = rockMaterial(env);
    this.group.name = 'Landmarks';
    this.fx.name = 'LandmarkFx';
    this.glare = new LightGlare();
    this.glare.mesh.layers.set(FX_LAYER);
    this.fx.add(this.glare.mesh);
    for (const def of this.defs) this.items.push(this.build(def, env));
    this.dists = new Float32Array(this.items.length).fill(1e9);
    this.discovery = new Discovery(this.defs);
    scene.add(this.group);
    scene.add(this.fx);
    this.updateOceanUniforms();
  }

  private build(def: LandmarkDef, env: THREE.Texture | null): Item {
    const seed = def.seed;
    const center = new THREE.Vector3(def.x, 0, def.z);
    const detail = new THREE.Group();
    detail.position.copy(center);
    detail.rotation.y = def.yaw;
    detail.name = def.id;
    detail.updateMatrixWorld(true);
    const M = detail.matrixWorld;
    const islet = def.islet ? buildIslet(def.islet, seed) : null;
    const rockGeos: THREE.BufferGeometry[] = [];
    if (islet) rockGeos.push(islet.geo);
    let structGeo: THREE.BufferGeometry | null = null;
    let localLights: THREE.Vector3[] = def.lights.map((l) => new THREE.Vector3(...l.pos));
    let circlesLocal: Circle[] = islet ? [...islet.circles] : [];
    let buoyAt: THREE.Vector3 | null = null;
    if (def.kind === 'lighthouse' && def.tower && islet) {
      const b = buildLighthouse(def.tower, islet, seed);
      structGeo = b.structure.merge();
      localLights = b.lightPos;
    } else if (def.kind === 'stack') {
      const b = buildStacks(seed, def.islet ? def.islet.color : [0.17, 0.1, 0.07]);
      const rg = b.rock.merge();
      if (rg) rockGeos.push(rg);
      circlesLocal = circlesLocal.concat(b.circles);
    } else if (def.kind === 'wreck' && islet) {
      const b = buildWreck(islet, seed);
      structGeo = b.structure.merge();
      circlesLocal = circlesLocal.concat(b.circles);
      buoyAt = b.buoyAt;
    } else if (def.kind === 'platform') {
      const b = buildPlatform();
      structGeo = b.structure.merge();
      circlesLocal = circlesLocal.concat(b.circles);
    }
    if (rockGeos.length > 0) {
      const g = rockGeos.length > 1 ? mergeGeometries(rockGeos, false) : rockGeos[0];
      if (rockGeos.length > 1) for (const r of rockGeos) r.dispose();
      g.computeBoundingSphere();
      const m = new THREE.Mesh(g, this.rockMat);
      m.name = `${def.id}-rock`;
      detail.add(m);
    }
    let structU: StructureUniforms | null = null;
    let structMat: THREE.MeshStandardMaterial | null = null;
    if (structGeo || buoyAt) {
      const s = structureMaterial(env, def.tower);
      structU = s.u;
      structMat = s.mat;
      if (structGeo) {
        const m = new THREE.Mesh(structGeo, s.mat);
        m.name = `${def.id}-structure`;
        detail.add(m);
      }
    }
    // Surf: round the islet, and round stacks / legs that stand outside it.
    const surf: THREE.Mesh[] = [];
    if (islet) surf.push(surfRing(islet.waterR, THREE.MathUtils.clamp(def.islet!.radius * 0.7, 14, 32)));
    if (def.kind === 'stack' || def.kind === 'platform') {
      for (const c of circlesLocal) {
        if (islet && Math.hypot(c.x, c.z) + c.r < islet.radiusAt(Math.atan2(c.z, c.x))) continue;
        if (islet && islet.circles.includes(c)) continue;
        const ring = surfRing(new Float32Array(24).fill(c.r), Math.max(6, c.r * 0.9));
        ring.position.set(c.x, 0, c.z);
        surf.push(ring);
      }
    }
    for (const s of surf) detail.add(s);
    // Buoy (floats; its own mesh outside the detail group so it can tilt freely).
    let buoy: Item['buoy'] = null;
    if (buoyAt && structMat) {
      const mesh = new THREE.Mesh(buildBuoy(), structMat);
      mesh.position.copy(buoyAt).applyMatrix4(M);
      mesh.name = `${def.id}-buoy`;
      this.group.add(mesh);
      buoy = { mesh, y: 0, tilt: new THREE.Quaternion() };
    }
    this.group.add(detail);
    // Lights.
    const lights: LightRt[] = def.lights.map((l, i) => ({ def: l, pos: (localLights[i] ?? new THREE.Vector3(...l.pos)).clone().applyMatrix4(M), frac: 0 }));
    let beams: THREE.Mesh | null = null;
    let beamMat: THREE.ShaderMaterial | null = null;
    const main = def.lights[0];
    if (main && main.pattern.kind === 'rotating') {
      const half = main.beamHalfAngle ?? 2.2;
      const len = 3000;
      beamMat = beamMaterial();
      beamMat.uniforms.uK.value = Math.tan(THREE.MathUtils.degToRad(half));
      beamMat.uniforms.uR0.value = main.lampRadius;
      beamMat.uniforms.uLen.value = len;
      (beamMat.uniforms.uCol.value as THREE.Color).setRGB(main.color[0], main.color[1], main.color[2]).multiplyScalar(main.intensity);
      beams = new THREE.Mesh(beamGeometry(main.pattern.beams, half, main.lampRadius, len), beamMat);
      beams.position.copy(lights[0].pos);
      beams.layers.set(FX_LAYER);
      beams.renderOrder = 44;
      beams.name = `${def.id}-beams`;
      this.fx.add(beams);
    }
    const cos = Math.cos(def.yaw), sin = Math.sin(def.yaw);
    const toWorld = (c: Circle): Circle => {
      _v.set(c.x, 0, c.z).applyMatrix4(M);
      return { x: _v.x, z: _v.z, r: c.r };
    };
    const circles = circlesLocal.map(toWorld);
    // Spray probes on the waterline.
    const probes: Probe[] = [];
    const addProbe = (lx: number, lz: number, nx: number, nz: number, k: number): void => {
      _v.set(lx, 0, lz).applyMatrix4(M);
      _n.set(nx, 0, nz).applyAxisAngle(UP, def.yaw);
      probes.push({ x: _v.x, z: _v.z, nx: _n.x, nz: _n.z, k });
    };
    if (islet) {
      for (let j = 0; j < 16; j++) {
        const a = (j / 16) * Math.PI * 2;
        const r = islet.radiusAt(a) + 1;
        addProbe(Math.cos(a) * r, Math.sin(a) * r, Math.cos(a), Math.sin(a), 1);
      }
    }
    if (def.kind !== 'lighthouse') {
      for (const c of circlesLocal) {
        if (islet && islet.circles.includes(c)) continue;
        for (let j = 0; j < 4; j++) {
          const a = (j / 4) * Math.PI * 2 + c.r;
          addProbe(c.x + Math.cos(a) * (c.r + 0.5), c.z + Math.sin(a) * (c.r + 0.5), Math.cos(a), Math.sin(a), def.kind === 'platform' ? 0.35 : 0.9);
        }
      }
    }
    let reach = 0;
    if (islet) for (const r of islet.waterR) reach = Math.max(reach, r);
    for (const c of circlesLocal) reach = Math.max(reach, Math.hypot(c.x, c.z) + c.r);
    return {
      def, center, cos, sin, detail, surf, structU, lights, beams, beamMat, islet, circles, probes, probeCursor: 0, sprayCooldown: 0,
      buoy, reach: reach + 10, camDist: 1e9, boatDist: 1e9,
    };
  }

  /** 0 = low (no surf/spray, plain beams, 2 km detail), 1 = medium, 2 = high. */
  setQuality(q: number): void {
    this.quality = THREE.MathUtils.clamp(Math.round(q), 0, 2);
    this.detailRange = this.quality === 0 ? 2200 : 3000;
    for (const it of this.items) if (it.beamMat) it.beamMat.uniforms.uNoise.value = this.quality >= 1 ? 1 : 0;
  }

  private updateOceanUniforms(): void {
    const c = this.sim.cascades;
    worldUniforms.lmDisp0.value = c[0].disp;
    worldUniforms.lmDisp1.value = c[Math.min(1, c.length - 1)].disp;
    worldUniforms.lmTile.value.set(c[0].size, c[Math.min(1, c.length - 1)].size, 0.5 / this.sim.n);
  }

  /**
   * Per frame, after the camera is placed. t: simulation time (s); boatPos: boat origin;
   * rain: 0..1 (Rain.intensity); heightPx: drawing-buffer height (for the glare's pixel size).
   */
  update(dt: number, t: number, camera: THREE.PerspectiveCamera, boatPos: THREE.Vector3, rain = 0.85, heightPx = 1080): void {
    this.updateOceanUniforms();
    const cam = camera.position;
    const q = this.quality;
    const fogD = lighting.fogDensity.value;
    this.glare.mat.uniforms.uRain.value = rain;
    this.glare.begin();
    for (let i = 0; i < this.items.length; i++) {
      const it = this.items[i];
      const cd = Math.hypot(cam.x - it.center.x, cam.z - it.center.z);
      it.camDist = cd;
      it.boatDist = Math.hypot(boatPos.x - it.center.x, boatPos.z - it.center.z);
      this.dists[i] = it.boatDist;
      const near = cd < this.detailRange;
      it.detail.visible = near;
      for (const s of it.surf) s.visible = near && q >= 1 && cd < this.surfRange + it.reach;
      if (it.buoy) {
        it.buoy.mesh.visible = near;
        if (near) this.floatBuoy(it, dt);
      }
      // Lights.
      for (let k = 0; k < it.lights.length; k++) {
        const L = it.lights[k];
        if (it.buoy && L.def.floating) L.pos.set(0, 6.25, 0).applyMatrix4(it.buoy.mesh.matrixWorld);
        _v.subVectors(cam, L.pos);
        const horiz = Math.hypot(_v.x, _v.z);
        const frac = observedFraction(L.def, t, Math.atan2(_v.x, _v.z), Math.atan2(_v.y, Math.max(horiz, 1)), it.def.yaw);
        L.frac = frac;
        if (horiz < this.lightRange) {
          const fade = 1 - THREE.MathUtils.smoothstep(horiz, this.lightRange * 0.8, this.lightRange);
          // The steady lantern-room glow between flashes only as a far point; close in, the lit
          // lantern glass (emissive geometry) shows it, and the glare is the flash alone.
          const fl = L.def.floor;
          const I = L.def.intensity * fade * (Math.max(frac - fl, 0) + fl * THREE.MathUtils.smoothstep(horiz, 300, 1200));
          this.glare.push(L.pos, L.def.color[0] * I, L.def.color[1] * I, L.def.color[2] * I, L.def.lampRadius, cam, fogD);
        }
      }
      if (it.structU && it.lights.length > 0) {
        const L = it.lights[0];
        const k = 2.5 + 300 * L.frac;
        it.structU.uLamp.value.setRGB(L.def.color[0] * k, L.def.color[1] * k, L.def.color[2] * k);
      }
      if (it.beams && it.beamMat) {
        const show = cd < this.beamRange;
        it.beams.visible = show;
        if (show) {
          it.beams.rotation.y = beamYaw(it.def.lights[0], t) + it.def.yaw;
          const u = it.beamMat.uniforms;
          u.uSigma.value = 0.002 + 0.005 * THREE.MathUtils.clamp(rain, 0, 1);
          u.uGain.value = this.beamGain * (1 - THREE.MathUtils.smoothstep(cd, this.beamRange * 0.75, this.beamRange));
        }
      }
      // Surf spray off the rocks where the sea surges up them.
      if (this.spray && q >= 1 && cd < this.sprayRange + it.reach && it.probes.length > 0 && dt > 0) {
        it.sprayCooldown -= dt;
        const n = Math.min(3, it.probes.length);
        for (let j = 0; j < n && it.sprayCooldown <= 0; j++) {
          const p = it.probes[it.probeCursor];
          it.probeCursor = (it.probeCursor + 1) % it.probes.length;
          if (Math.hypot(cam.x - p.x, cam.z - p.z) > this.sprayRange) continue;
          this.ocean.heightVelAt(p.x, p.z, _hv);
          if (_hv.v > 0.9 && _hv.h > -1.2) {
            const s = THREE.MathUtils.clamp((_hv.v - 0.7) * 0.9, 0.25, 2.2) * p.k;
            _v.set(p.x, _hv.h + 0.3, p.z);
            _v2.set(p.nx * 2.5, _hv.v * 1.5, p.nz * 2.5);
            this.spray.emit('slam', _v, _v2, s, 0, q >= 2 ? 0.45 : 0.25);
            it.sprayCooldown = q >= 2 ? 0.3 : 0.7;
          }
        }
      }
    }
    this.glare.end(camera, heightPx, rain);
    this.discovery.update(dt, this.dists);
  }

  private floatBuoy(it: Item, dt: number): void {
    const b = it.buoy!;
    const p = b.mesh.position;
    const h = this.ocean.heightAt(p.x, p.z);
    const hx = this.ocean.heightAt(p.x + 2.5, p.z);
    const hz = this.ocean.heightAt(p.x, p.z + 2.5);
    const k = Math.min(1, dt * 3.5);
    b.y += (h - 0.6 - b.y) * k;
    p.y = b.y;
    _n.set(-(hx - h) / 2.5, 1, -(hz - h) / 2.5).normalize();
    _q.setFromUnitVectors(UP, _n);
    b.tilt.slerp(_q, Math.min(1, dt * 2));
    b.mesh.quaternion.copy(b.tilt);
    b.mesh.updateMatrixWorld();
  }

  /**
   * Soft collision: keeps a boat at `pos` (radius boatRadius) out of the islets, stacks, wreck and
   * platform legs by editing its velocity (bounce off, scrub along, push clear). Call right after
   * the physics step. Returns the inward speed of the hardest contact this frame (m/s; 0 = none),
   * for camera shake / sound / spray / hull damage; `struck` then names what it hit.
   */
  repel(pos: THREE.Vector3, vel: THREE.Vector3, dt: number): number {
    void dt;
    let impact = 0;
    const br = this.boatRadius;
    for (const it of this.items) {
      const before = impact;
      const dx = pos.x - it.center.x, dz = pos.z - it.center.z;
      const d = Math.hypot(dx, dz);
      if (d > it.reach + br) continue;
      if (it.islet && d > 1e-3) {
        // Islet outline in the landmark frame: local = R(-yaw) * world offset.
        const lx = dx * it.cos - dz * it.sin;
        const lz = dx * it.sin + dz * it.cos;
        const R = it.islet.radiusAt(Math.atan2(lz, lx)) + br;
        if (d < R) impact = Math.max(impact, this.push(vel, dx / d, dz / d, R - d));
      }
      for (const c of it.circles) {
        const cx = pos.x - c.x, cz = pos.z - c.z;
        const cdist = Math.hypot(cx, cz);
        const R = c.r + br;
        if (cdist < R && cdist > 1e-3) impact = Math.max(impact, this.push(vel, cx / cdist, cz / cdist, R - cdist));
      }
      if (impact > before) this.struck = it.def.name;
    }
    return impact;
  }

  private push(vel: THREE.Vector3, nx: number, nz: number, pen: number): number {
    const vn = vel.x * nx + vel.z * nz;
    let hit = 0;
    if (vn < 0) {
      hit = -vn;
      // Bounce (restitution 0.25) and scrub some of the along-shore speed.
      vel.x -= 1.25 * vn * nx;
      vel.z -= 1.25 * vn * nz;
      const tx = vel.x - (vel.x * nx + vel.z * nz) * nx;
      const tz = vel.z - (vel.x * nx + vel.z * nz) * nz;
      vel.x -= tx * 0.25;
      vel.z -= tz * 0.25;
    }
    // Push clear: an outward speed proportional to the overlap.
    const want = Math.min(pen * 1.5, 3);
    const vn2 = vel.x * nx + vel.z * nz;
    if (vn2 < want) {
      vel.x += (want - vn2) * nx;
      vel.z += (want - vn2) * nz;
    }
    return hit;
  }

  /** Nearest landmark to `pos` (horizontal). The returned object is reused. */
  nearest(pos: THREE.Vector3): NearestInfo {
    let best = -1, bd = Infinity;
    for (let i = 0; i < this.items.length; i++) {
      const c = this.items[i].center;
      const d = Math.hypot(pos.x - c.x, pos.z - c.z);
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    const o = this.nearestOut;
    const it = this.items[best];
    o.index = best;
    o.id = it.def.id;
    o.name = it.def.name;
    o.distance = bd;
    o.bearing = Math.atan2(it.center.x - pos.x, it.center.z - pos.z);
    o.charted = this.discovery.charted.has(it.def.id);
    return o;
  }

  /**
   * Test helper: a pose `dist` metres off landmark i (on the side facing the start), heading past
   * it with the mark fine on the bow. Writes the position into `out`, returns the yaw.
   */
  teleportPose(i: number, out: THREE.Vector3, dist = 330): number {
    const it = this.items[((i % this.items.length) + this.items.length) % this.items.length];
    const a = Math.atan2(-it.center.x, -it.center.z) + 0.45; // toward the origin, swung a little
    const d = Math.max(dist, it.reach + 60);
    out.set(it.center.x + Math.sin(a) * d, 0, it.center.z + Math.cos(a) * d);
    return Math.atan2(it.center.x - out.x, it.center.z - out.z) + 0.3;
  }

  /** World position of landmark i's centre. */
  positionOf(i: number, out: THREE.Vector3): THREE.Vector3 {
    return out.copy(this.items[i].center);
  }

  get count(): number {
    return this.items.length;
  }

  /** Debug: distances from the camera, LOD state. */
  debugInfo(): { id: string; camDist: number; boatDist: number; detail: boolean; beams: boolean }[] {
    return this.items.map((it) => ({ id: it.def.id, camDist: Math.round(it.camDist), boatDist: Math.round(it.boatDist), detail: it.detail.visible, beams: !!it.beams?.visible }));
  }

  dispose(): void {
    this.group.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh) {
        m.geometry.dispose();
        (m.material as THREE.Material).dispose();
      }
    });
    this.fx.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh) {
        m.geometry.dispose();
        (m.material as THREE.Material).dispose();
      }
    });
    this.group.removeFromParent();
    this.fx.removeFromParent();
    this.discovery.dispose();
  }
}
