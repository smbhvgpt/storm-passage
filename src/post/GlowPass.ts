import * as THREE from 'three';
import { fullscreenTriangle } from './LensDrops';
import { FS_VERT, GLOW_BLUR_FRAG, GLOW_BLUR_NEAR_FRAG, GLOW_DEPTH_FRAG } from './shaders';

/**
 * Half-resolution pass for the smooth additive glow of the boat's lamps (halos and searchlight beam):
 * the dearest pixels in the frame, and soft everywhere except where the opaque scene cuts them off.
 *
 * `scene` is drawn after the FX layer into a half-size target with its own depth buffer (the farthest
 * of each 2x2 pixels of the opaque depth), smoothed by a depth-aware 3x3 tent, and added by Post in
 * two places: per tap in the first bloom downsample (so bloom, metering and glare see it) and per
 * pixel in the composite. Everything in `scene` must be purely additive and leave alpha alone
 * (rgb One/One, alpha Zero/One): the target's alpha holds the inverse view depth.
 *
 * It is drawn twice. The second time, for the composite only, just the texels on an edge are shaded,
 * with the nearest of the four depths: without them a rail two pixels wide would hide the glow or let
 * it through depending on whether it starts on an even or an odd pixel.
 */
export class GlowPass {
  /** Put the glow meshes here (`post.glow.scene.add(mesh)`). While it is empty the pass does nothing. */
  readonly scene = new THREE.Scene();
  /**
   * Where the meshes live while the pass is off: Post hangs this group on its backdrop, so they are
   * drawn at full resolution with the FX layer of the main scene, exactly as before the pass existed.
   */
  readonly fullRes = new THREE.Group();
  /** 1 / view depth = x + y * depth buffer value, for the camera of the last render(). */
  readonly invDepth = new THREE.Vector2();
  /** render() drew this frame's glow and Post has not used it yet. */
  ready = false;

  private on = true;
  private readonly rt: THREE.WebGLRenderTarget;
  private readonly blurRT: THREE.WebGLRenderTarget;
  private readonly nearRT: THREE.WebGLRenderTarget;
  private readonly depthMat: THREE.ShaderMaterial;
  private readonly blurMat: THREE.ShaderMaterial;
  private readonly blurNearMat: THREE.ShaderMaterial;
  private readonly quadScene = new THREE.Scene();
  private readonly quad: THREE.Mesh;
  private readonly cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  /** depth: the opaque scene's depth texture; layer: the camera layer the full-resolution path draws on. */
  constructor(depth: THREE.DepthTexture, private readonly layer: number) {
    this.fullRes.name = 'GlowFullRes';
    const opts = {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      stencilBuffer: false,
      generateMipmaps: false,
    };
    this.rt = new THREE.WebGLRenderTarget(1, 1, { ...opts, depthBuffer: true });
    this.blurRT = new THREE.WebGLRenderTarget(1, 1, { ...opts, depthBuffer: false });
    this.nearRT = new THREE.WebGLRenderTarget(1, 1, { ...opts, depthBuffer: false });
    this.depthMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: { tDepth: { value: depth }, invDepth: { value: this.invDepth }, nearLayer: { value: 0 } },
      vertexShader: FS_VERT,
      fragmentShader: GLOW_DEPTH_FRAG,
      // The depth test must be on for depth to be written at all.
      depthTest: true,
      depthFunc: THREE.AlwaysDepth,
      depthWrite: true,
      blending: THREE.NoBlending,
    });
    const blur = (fragmentShader: string, uniforms: Record<string, THREE.IUniform>): THREE.ShaderMaterial =>
      new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        uniforms,
        vertexShader: FS_VERT,
        fragmentShader,
        depthTest: false,
        depthWrite: false,
        blending: THREE.NoBlending,
      });
    this.blurMat = blur(GLOW_BLUR_FRAG, { tGlow: { value: this.rt.texture } });
    this.blurNearMat = blur(GLOW_BLUR_NEAR_FRAG, { tGlow: { value: this.rt.texture }, tGlowFar: { value: this.blurRT.texture } });
    this.quad = new THREE.Mesh(fullscreenTriangle(), this.depthMat);
    this.quad.frustumCulled = false;
    this.quadScene.add(this.quad);
  }

  /** The finished glow: rgb radiance, a = inverse view depth of the surface behind it. */
  get texture(): THREE.Texture {
    return this.blurRT.texture;
  }

  /** The same up to the nearer surface where a texel lies on an edge; empty (a = 0) everywhere else. */
  get nearTexture(): THREE.Texture {
    return this.nearRT.texture;
  }

  /** The pass's own materials, for the shader warm-up. */
  get materials(): THREE.Material[] {
    return [this.depthMat, this.blurMat, this.blurNearMat];
  }

  /** false = the old path: the same meshes at full resolution in the main scene. Live, from the next frame. */
  get enabled(): boolean {
    return this.on;
  }

  set enabled(v: boolean) {
    this.on = v;
    this.rehome();
  }

  /** Full render size (the pass runs at half of it, matching the first bloom level). */
  setSize(w: number, h: number): void {
    const hw = Math.max(1, w >> 1);
    const hh = Math.max(1, h >> 1);
    this.rt.setSize(hw, hh);
    this.blurRT.setSize(hw, hh);
    this.nearRT.setSize(hw, hh);
  }

  /**
   * Draws the glow. Call after the FX layer has been rendered into `post.hdr`: this binds its own
   * targets, so the depth texture it reads is no longer attached to the bound framebuffer. Leaves its
   * own target bound (binding hdr again would only make the GPU reload it). Post.render() calls it if
   * nobody has.
   */
  render(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera): void {
    this.ready = false;
    this.rehome(); // meshes added to `scene` while the pass was off
    if (!this.on || !this.scene.children.some((o) => o.visible)) return;
    const prevAutoClear = renderer.autoClear;
    renderer.autoClear = false;
    this.invDepth.set(1 / camera.near, 1 / camera.far - 1 / camera.near);
    // Metres per target pixel at 1 m, for shapes that must not get narrower than the pixel grid (LampHalos).
    this.scene.userData.glowTexel = 2 / (camera.projectionMatrix.elements[5] * this.rt.height);

    this.drawLayer(renderer, camera, 0, this.blurMat, this.blurRT);
    this.drawLayer(renderer, camera, 1, this.blurNearMat, this.nearRT);

    renderer.autoClear = prevAutoClear;
    this.ready = true;
  }

  /** One layer: depth, the glow in front of it, then the tent into `out`. */
  private drawLayer(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera, near: 0 | 1, blur: THREE.ShaderMaterial, out: THREE.WebGLRenderTarget): void {
    const prevLayers = camera.layers.mask;
    renderer.setRenderTarget(this.rt);
    renderer.clear(true, true, false);
    this.depthMat.uniforms.nearLayer.value = near;
    this.quad.material = this.depthMat;
    renderer.render(this.quadScene, this.cam);
    // Blends onto the depth just written: no clear here.
    camera.layers.enableAll();
    renderer.render(this.scene, camera);
    camera.layers.mask = prevLayers;

    this.quad.material = blur;
    renderer.setRenderTarget(out);
    renderer.clear(true, false, false);
    renderer.render(this.quadScene, this.cam);
  }

  dispose(): void {
    this.rt.dispose();
    this.blurRT.dispose();
    this.nearRT.dispose();
    this.depthMat.dispose();
    this.blurMat.dispose();
    this.blurNearMat.dispose();
    this.quad.geometry.dispose();
  }

  /** Moves the glow meshes to the scene that draws them in the current mode. */
  private rehome(): void {
    const from = this.on ? this.fullRes : this.scene;
    const to = this.on ? this.scene : this.fullRes;
    while (from.children.length > 0) {
      const o = from.children[0];
      if (!this.on) o.traverse((c) => c.layers.set(this.layer));
      to.add(o); // three takes it out of its old parent
    }
  }
}
