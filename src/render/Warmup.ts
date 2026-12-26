import * as THREE from 'three';
import type { OceanMesh } from '../ocean/OceanMesh';
import type { Post } from '../post/Post';

/** Camera layer nothing else uses: a mesh put on it can be drawn alone in the scene's own light. */
const WARM_LAYER = 5;

/**
 * Gets shaders ready before they are needed, so that the first bolt, whale or lighthouse beam does
 * not freeze the game while its program is built.
 *
 * Two parts. compile() asks the driver for the programs without waiting for them. That is not all of
 * it: some drivers (Metal) finish a pipeline only at the first draw, and geometry is uploaded then
 * too. So step(), called after each drawn frame, draws a mesh or two that the view does not show
 * into a single pixel of the HDR target, whose contents are no longer needed at that point.
 */
export class Warmup {
  private readonly queue: THREE.Mesh[] = [];
  private asked = false;

  /** Create it once every light is in the scene: a program depends on the number of lights. */
  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    private readonly scene: THREE.Scene,
    private readonly camera: THREE.PerspectiveCamera,
    private readonly post: Post,
    private readonly ocean: OceanMesh,
  ) {
    scene.traverse((o) => {
      if ((o as THREE.Light).isLight) o.layers.enable(WARM_LAYER);
    });
  }

  /**
   * Asks for every program of the first frame. Resolves when they are ready, or after `limit` ms (a
   * lost context never reports): drawing then waits for the rest, as it would without this.
   */
  compile(limit = 8000): Promise<void> {
    const { post } = this;
    const own = post.warmScenes();
    this.asked = false;
    const all = Promise.all([
      this.ask(this.scene, post.hdr),
      this.ask(post.glow.scene, post.hdr),
      this.ask(own.first, post.hdr),
      this.ask(own.screen, null),
    ]);
    return Promise.race([all.then(() => undefined), new Promise<void>((ok) => setTimeout(ok, limit))]);
  }

  /** Queues the meshes that are not in view (after start-up, a level or MSAA change, a restored context). */
  restart(): void {
    this.queue.length = 0;
    const seen = new Set<string>();
    this.scene.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh || (!m.frustumCulled && drawn(m))) return; // the latter is in every frame anyway
      let fresh = !seen.has(m.geometry.uuid); // its vertex buffers are uploaded now too
      seen.add(m.geometry.uuid);
      for (const mat of Array.isArray(m.material) ? m.material : [m.material]) {
        const key = `${mat.uuid}${(m as THREE.InstancedMesh).isInstancedMesh ? 'i' : ''}`;
        if (!seen.has(key)) fresh = true;
        seen.add(key);
      }
      if (fresh) this.queue.push(m);
    });
  }

  /** Call at the end of a drawn frame. Draws up to `n` queued meshes; false when nothing was left to do. */
  step(n = 2): boolean {
    if (this.queue.length === 0) return false;
    if (!this.asked) {
      this.asked = true;
      this.askLater();
      return true;
    }
    const { renderer: r, camera } = this;
    const hdr = this.post.hdr;
    const layers = camera.layers.mask;
    camera.layers.set(WARM_LAYER);
    r.setRenderTarget(hdr);
    r.clear(true, true, true); // whole target: cheaper on a tile GPU than keeping what is there
    hdr.scissor.set(0, 0, 1, 1);
    hdr.scissorTest = true;
    r.setRenderTarget(hdr);
    try {
      while (n-- > 0 && this.queue.length > 0) this.draw(this.queue.pop()!);
    } finally {
      hdr.scissorTest = false;
      hdr.scissor.set(0, 0, hdr.width, hdr.height);
      r.setRenderTarget(null);
      camera.layers.mask = layers;
    }
    return true;
  }

  /** Programs only another quality level or a wet lens uses. Nothing waits for them. */
  private askLater(): void {
    const { ocean, post } = this;
    void this.ask(post.warmScenes().later, post.hdr);
    // The sea with and without wave shadows (Low): three.js keeps both variants once it has them.
    const on = !!ocean.material.defines.WAVE_SHADOW;
    ocean.setDefines({ waveShadow: !on });
    void this.ask(ocean.mesh, post.hdr, this.scene);
    ocean.setDefines({ waveShadow: on });
  }

  /** compileAsync as the main pass would draw it: `target` bound, lit by `lights` (default `what`). */
  private ask(what: THREE.Object3D, target: THREE.WebGLRenderTarget | null, lights: THREE.Scene | null = null): Promise<unknown> {
    const { renderer: r, camera } = this;
    const was = r.getRenderTarget();
    const layers = camera.layers.mask;
    camera.layers.set(0);
    r.setRenderTarget(target);
    const done = r.compileAsync(what, camera, lights);
    r.setRenderTarget(was);
    camera.layers.mask = layers;
    return done;
  }

  /** Draws one mesh, shown for the moment whatever hides it. */
  private draw(m: THREE.Mesh): void {
    const hidden: THREE.Object3D[] = [];
    for (let o: THREE.Object3D | null = m; o; o = o.parent) {
      if (o.visible) continue;
      o.visible = true;
      hidden.push(o);
    }
    const geo = m.geometry as THREE.InstancedBufferGeometry;
    const inst = m as THREE.InstancedMesh;
    const { frustumCulled } = m;
    const layers = m.layers.mask;
    const count = inst.count;
    const instances = geo.instanceCount;
    const range = geo.drawRange.count;
    m.frustumCulled = false;
    m.layers.enable(WARM_LAYER);
    // Empty batches (no bolt, no sprites yet) draw nothing: let them have one instance, one triangle.
    if (count === 0) inst.count = 1;
    if (instances === 0) geo.instanceCount = 1;
    if (range === 0) geo.drawRange.count = 3;
    try {
      this.renderer.render(this.scene, this.camera);
    } finally {
      if (count === 0) inst.count = 0;
      if (instances === 0) geo.instanceCount = 0;
      if (range === 0) geo.drawRange.count = 0;
      m.layers.mask = layers;
      m.frustumCulled = frustumCulled;
      for (const o of hidden) o.visible = false;
    }
  }
}

/** Drawn whenever its place is in view: it and its parents are shown and it has something to draw. */
function drawn(m: THREE.Mesh): boolean {
  for (let o: THREE.Object3D | null = m; o; o = o.parent) if (!o.visible) return false;
  const geo = m.geometry as THREE.InstancedBufferGeometry;
  return geo.instanceCount !== 0 && (m as THREE.InstancedMesh).count !== 0 && geo.drawRange.count !== 0;
}
