import * as THREE from 'three';
import { LIGHTING_GLSL, lighting } from '../render/lighting';
import type { OceanSim } from './OceanSim';
import { rogueField } from '../encounters/rogueField';
import { buildFoamData } from './foamTexture';
import { WATER_FS, WATER_VS } from './waterShader';

const PATCH = 32; // quads per patch side (default; see setPatchRes)
const MIN_NODE = 6; // metres, finest node size (cell = MIN_NODE / PATCH ≈ 0.19 m)
const LEVELS = 12; // node sizes MIN_NODE * 2^l
const RANGE_K = 2.6; // LOD range = RANGE_K * nodeSize
const MAX_INSTANCES = 2048;
// LOD distance bias around the boat: the metric is min(camera distance, boat distance + FOCUS_BIAS),
// which keeps 12 m nodes (0.375 m cells) along the hull at any camera range, so the wake map's
// hull/water height field (bow cushion, run-up) is resolved. Still 1-Lipschitz, so CDLOD stays crack-free.
const FOCUS_BIAS = 16;
const NAV_N = 4;

/** A boat lamp (structurally matches BoatModel's BoatLamp; positions/axes are boat-local). */
export interface OceanLamp {
  pos: THREE.Vector3;
  dir: THREE.Vector3;
  cosHalf: number;
  color: THREE.Color;
  intensity: number;
  lantern: boolean;
}

/** Compile-time switches of the water shader (OceanMesh.setDefines). */
export interface OceanDefines {
  /** Heightfield shadowing of the boat's lamps by the waves (default on; the Low level turns it off). */
  waveShadow?: boolean;
  /** Compiles the debug views in (pick one with the `debugMode` uniform). Slower; default off. */
  debug?: boolean;
  /** Not exact (drops faint foam flecks on calm water): skips the whitecap lookups there. Default off. */
  whitecapSkip?: boolean;
  /** Same picture: reads the low-sky ring per vertex instead of per pixel. Default off, to be measured. */
  envRingVs?: boolean;
}

const DEFINE_NAMES: Record<keyof OceanDefines, string> = {
  waveShadow: 'WAVE_SHADOW',
  debug: 'WATER_DEBUG',
  whitecapSkip: 'WHITECAP_SKIP',
  envRingVs: 'ENV_RING_VS',
};

/**
 * Continuous distance-dependent LOD (CDLOD) quadtree. World-aligned nodes, so vertices
 * never swim; vertices morph to the coarser lattice before a level change, so no cracks.
 */
export class OceanMesh {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  private geometry: THREE.InstancedBufferGeometry;
  private instAttr: THREE.InstancedBufferAttribute;
  private instData: Float32Array;
  private count = 0;
  private frustum = new THREE.Frustum();
  private projView = new THREE.Matrix4();
  private box = new THREE.Box3();
  private focusX = 0;
  private focusZ = 0;
  private navTmp = new THREE.Vector3();

  private patchRes: number;
  private simN: number;

  /**
   * @param patchRes quads per node side (even; 32 = full detail, 16 = a quarter of the vertices).
   *   The draw range is the same at every resolution (the coarsest nodes reach ~25 km).
   */
  constructor(private sim: OceanSim, patchRes = PATCH) {
    this.patchRes = patchRes;
    this.simN = sim.n;
    this.geometry = new THREE.InstancedBufferGeometry();
    this.setGrid(patchRes);
    this.instData = new Float32Array(MAX_INSTANCES * 4);
    this.instAttr = new THREE.InstancedBufferAttribute(this.instData, 4);
    this.instAttr.setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('inst', this.instAttr);
    this.geometry.instanceCount = 0;

    const c = sim.cascades;
    const uniforms: Record<string, THREE.IUniform> = {
      ...(lighting as unknown as Record<string, THREE.IUniform>),
      // Rare analytic rogue-wave packet (rogueA/B/C), driven by the EncounterDirector.
      ...rogueField.uniforms,
      disp0: { value: c[0].disp },
      disp1: { value: c[1].disp },
      disp2: { value: c[2].disp },
      deriv0: { value: c[0].deriv },
      deriv1: { value: c[1].deriv },
      deriv2: { value: c[2].deriv },
      tileSize: { value: new THREE.Vector3(c[0].size, c[1].size, c[2].size) },
      halfTexel: { value: 0.5 / sim.n },
      texelWorld: { value: new THREE.Vector3(c[0].size / sim.n, c[1].size / sim.n, c[2].size / sim.n) },
      patchRes: { value: patchRes },
      rangeK: { value: RANGE_K },
      wakeTex: { value: null },
      wakeCenter: { value: new THREE.Vector2() },
      wakeSize: { value: 1 },
      boatPos: { value: new THREE.Vector3() },
      boatFwd: { value: new THREE.Vector3(0, 0, 1) },
      lodFocus: { value: new THREE.Vector3(0, 0, FOCUS_BIAS) },
      foamTex: { value: makeFoamTexture() },
      /** Debug view number (see waterShader.ts); only read after setDefines({ debug: true }). */
      debugMode: { value: 0 },
      /** Near-surface spume/spindrift haze strength (0 = off, 1 = default). */
      spumeHaze: { value: 1 },
      /** Rain on the sea (0..1): drop ring waves near the camera and rain roughness further out. */
      rainAmt: { value: 0.85 },
      // Navigation lamps (world), filled by setNavLamps(): position, colour x intensity, sector axis + cos.
      navPos: { value: Array.from({ length: NAV_N }, () => new THREE.Vector3()) },
      navCol: { value: Array.from({ length: NAV_N }, () => new THREE.Vector3()) },
      navDir: { value: Array.from({ length: NAV_N }, () => new THREE.Vector4(0, 0, 1, -2)) },
    };
    this.material = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      // (false = not defined. All names stay listed, so a switch flipped back finds its old program.)
      defines: { WAVE_SHADOW: 1, WATER_DEBUG: false, WHITECAP_SKIP: false, ENV_RING_VS: false },
      uniforms,
      vertexShader: WATER_VS,
      fragmentShader: LIGHTING_GLSL + WATER_FS,
      side: THREE.DoubleSide,
      stencilWrite: true,
      stencilFunc: THREE.NotEqualStencilFunc,
      stencilRef: 1,
      stencilFuncMask: 0xff,
      stencilWriteMask: 0x00,
      stencilZPass: THREE.KeepStencilOp,
    });
    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.frustumCulled = false;
  }

  /** Grid vertices for `res` quads per node side (positions in [0,1]^2 on XZ). */
  private setGrid(res: number): void {
    const base = new THREE.PlaneGeometry(1, 1, res, res);
    // PlaneGeometry is in XY centred on 0; convert to grid coords [0,1] in XZ.
    const pos = base.attributes.position as THREE.BufferAttribute;
    const grid = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) {
      grid[i * 3] = pos.getX(i) + 0.5;
      grid[i * 3 + 1] = 0;
      grid[i * 3 + 2] = 0.5 - pos.getY(i);
    }
    this.geometry.setAttribute('position', new THREE.BufferAttribute(grid, 3));
    // Same triangle order as PlaneGeometry (the material is double-sided).
    const idx = base.index!.array as ArrayLike<number>;
    this.geometry.setIndex(new THREE.BufferAttribute(Uint32Array.from(idx), 1));
    base.dispose();
  }

  /** Quality: vertex density of the CDLOD nodes (even, >= 8). Live. */
  setPatchRes(res: number): void {
    res = Math.max(8, Math.round(res / 2) * 2);
    if (res === this.patchRes) return;
    this.patchRes = res;
    const old = this.geometry;
    const inst = old.getAttribute('inst');
    this.geometry = new THREE.InstancedBufferGeometry();
    this.setGrid(res);
    this.geometry.setAttribute('inst', inst);
    this.geometry.instanceCount = old.instanceCount;
    this.mesh.geometry = this.geometry;
    old.deleteAttribute('inst'); // shared with the new geometry: keep its GPU buffer
    old.dispose();
    this.material.uniforms.patchRes.value = res;
  }

  /**
   * Compile-time switches: only the named ones change. A real change recompiles the water shader at
   * its next draw (a variant already used is kept by three.js and costs nothing), so set them before
   * a compileAsync warm-up rather than in the middle of play.
   */
  setDefines(d: OceanDefines): void {
    const defs = this.material.defines;
    let changed = false;
    for (const key of Object.keys(DEFINE_NAMES) as (keyof OceanDefines)[]) {
      const on = d[key];
      if (on === undefined) continue;
      const value = on ? 1 : false;
      if (defs[DEFINE_NAMES[key]] === value) continue;
      defs[DEFINE_NAMES[key]] = value;
      changed = true;
    }
    if (changed) this.material.needsUpdate = true;
  }

  update(camera: THREE.Camera): void {
    const u = this.material.uniforms;
    const c = this.sim.cascades;
    if (this.sim.n !== this.simN) {
      // FFT resolution changed (quality): texel-size uniforms follow.
      this.simN = this.sim.n;
      u.halfTexel.value = 0.5 / this.simN;
      (u.texelWorld.value as THREE.Vector3).set(c[0].size / this.simN, c[1].size / this.simN, c[2].size / this.simN);
    }
    u.disp0.value = c[0].disp;
    u.disp1.value = c[1].disp;
    u.disp2.value = c[2].disp;
    u.deriv0.value = c[0].deriv;
    u.deriv1.value = c[1].deriv;
    u.deriv2.value = c[2].deriv;

    camera.updateMatrixWorld();
    this.projView.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.projView);
    const cam = camera.position;
    const bp = u.boatPos.value as THREE.Vector3;
    this.focusX = bp.x;
    this.focusZ = bp.z;
    (u.lodFocus.value as THREE.Vector3).set(bp.x, bp.z, FOCUS_BIAS);
    this.count = 0;
    const top = MIN_NODE * 2 ** (LEVELS - 1);
    const cx = Math.floor(cam.x / top) * top;
    const cz = Math.floor(cam.z / top) * top;
    for (let gz = -1; gz <= 1; gz++) {
      for (let gx = -1; gx <= 1; gx++) {
        this.select(cx + gx * top, cz + gz * top, top, LEVELS - 1, cam);
      }
    }
    this.instAttr.needsUpdate = true;
    this.instAttr.clearUpdateRanges();
    this.instAttr.addUpdateRange(0, this.count * 4);
    this.geometry.instanceCount = this.count;
  }

  /**
   * Navigation lamps that light the sea, foam and wake (sidelights, masthead, stern light; the deck
   * lantern is skipped, it comes through lighting.lantern*). Call every frame after the boat's
   * matrixWorld is updated, with boat.lamps (boat-local) and boat.group.matrixWorld. No allocations.
   */
  setNavLamps(lamps: readonly OceanLamp[], M: THREE.Matrix4): void {
    const u = this.material.uniforms;
    const P = u.navPos.value as THREE.Vector3[];
    const C = u.navCol.value as THREE.Vector3[];
    const D = u.navDir.value as THREE.Vector4[];
    let n = 0;
    for (let i = 0; i < lamps.length && n < NAV_N; i++) {
      const l = lamps[i];
      if (l.lantern) continue;
      P[n].copy(l.pos).applyMatrix4(M);
      C[n].set(l.color.r, l.color.g, l.color.b).multiplyScalar(l.intensity);
      const d = this.navTmp.copy(l.dir).transformDirection(M);
      D[n].set(d.x, d.y, d.z, l.cosHalf);
      n++;
    }
    for (; n < NAV_N; n++) C[n].set(0, 0, 0);
  }

  private distToNode(x: number, z: number, size: number, cam: THREE.Vector3): number {
    const dx = Math.max(x - cam.x, 0, cam.x - (x + size));
    const dz = Math.max(z - cam.z, 0, cam.z - (z + size));
    const dy = Math.max(Math.abs(cam.y) - 8, 0);
    const fx = Math.max(x - this.focusX, 0, this.focusX - (x + size));
    const fz = Math.max(z - this.focusZ, 0, this.focusZ - (z + size));
    return Math.min(Math.hypot(dx, dy, dz), Math.hypot(fx, fz) + FOCUS_BIAS);
  }

  private select(x: number, z: number, size: number, level: number, cam: THREE.Vector3): void {
    // Vertical/horizontal slack for the displaced surface (more while a rogue packet is running).
    const ry = rogueField.live ? Math.max(14, rogueField.reach) : 0;
    this.box.min.set(x - 12 - ry, -14 - ry, z - 12 - ry);
    this.box.max.set(x + size + 12 + ry, 14 + ry, z + size + 12 + ry);
    if (!this.frustum.intersectsBox(this.box)) return;
    const childRange = RANGE_K * (size * 0.5);
    if (level > 0 && this.distToNode(x, z, size, cam) < childRange) {
      const h = size * 0.5;
      this.select(x, z, h, level - 1, cam);
      this.select(x + h, z, h, level - 1, cam);
      this.select(x, z + h, h, level - 1, cam);
      this.select(x + h, z + h, h, level - 1, cam);
      return;
    }
    if (this.count >= MAX_INSTANCES) return;
    const o = this.count * 4;
    this.instData[o] = x;
    this.instData[o + 1] = z;
    this.instData[o + 2] = size;
    this.instData[o + 3] = level;
    this.count++;
  }

  get instanceCount(): number {
    return this.count;
  }
}

/** Tileable foam detail texture (see foamTexture.ts for the channel layout). */
function makeFoamTexture(): THREE.DataTexture {
  const n = 256;
  const tex = new THREE.DataTexture(buildFoamData(n), n, n, THREE.RGBAFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}
