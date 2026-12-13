import * as THREE from 'three';

/**
 * Camera-facing quads, one per instance: `iA` = world position xyz + radius, `iB` = free params.
 * Fill `a`/`b` (4 floats per instance) for the first `count` instances, then call commit().
 */
export class SpriteBatch {
  readonly mesh: THREE.Mesh;
  readonly a: Float32Array;
  readonly b: Float32Array;
  count = 0;
  private geo: THREE.InstancedBufferGeometry;
  private attrA: THREE.InstancedBufferAttribute;
  private attrB: THREE.InstancedBufferAttribute;

  constructor(readonly max: number, material: THREE.ShaderMaterial) {
    this.geo = new THREE.InstancedBufferGeometry();
    this.geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    this.geo.setIndex([0, 1, 2, 0, 2, 3]);
    this.a = new Float32Array(max * 4);
    this.b = new Float32Array(max * 4);
    this.attrA = new THREE.InstancedBufferAttribute(this.a, 4);
    this.attrB = new THREE.InstancedBufferAttribute(this.b, 4);
    this.attrA.setUsage(THREE.DynamicDrawUsage);
    this.attrB.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('iA', this.attrA);
    this.geo.setAttribute('iB', this.attrB);
    this.geo.instanceCount = 0;
    this.mesh = new THREE.Mesh(this.geo, material);
    this.mesh.frustumCulled = false;
  }

  commit(): void {
    const n = this.count;
    this.geo.instanceCount = n;
    this.mesh.visible = n > 0;
    if (n === 0) return;
    upload(this.attrA, n);
    upload(this.attrB, n);
  }
}

function upload(at: THREE.InstancedBufferAttribute, n: number): void {
  at.clearUpdateRanges();
  at.addUpdateRange(0, n * 4);
  at.needsUpdate = true;
}

/**
 * Vertex shader for sprites that sit under the sea surface (iB.w = surface height above them):
 * the quad is moved along the view ray up to the surface (same screen position and apparent size),
 * so the opaque water's depth does not hide it while waves in front and the hull still do.
 * Outputs vUv (-1..1), vB (iB), vWorld (true position), vDepth (m below the surface), vMu (cos of
 * the view angle to the vertical, for the surface transmission).
 */
export const UNDERSEA_SPRITE_VS = /* glsl */ `
in vec4 iA;
in vec4 iB;
out vec2 vUv;
out vec4 vB;
out vec3 vWorld;
out float vDepth;
out float vMu;
void main() {
  vec3 P = iA.xyz;
  float r = iA.w;
  float hS = iB.w;
  vec3 cam = cameraPosition;
  vec3 Q = P;
  float scale = 1.0;
  vDepth = max(hS - P.y, 0.0);
  if (cam.y > hS + 0.05 && P.y < hS) {
    float t = (cam.y - hS) / (cam.y - P.y);
    Q = cam + (P - cam) * t;
    scale = t;
    // A little toward the camera so the surface right there does not z-fight it.
    Q += normalize(cam - Q) * min(0.35, 0.05 * length(cam - Q));
  }
  vec3 toCam = normalize(cam - P);
  vMu = abs(toCam.y);
  vec3 right = normalize(vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]));
  vec3 up = normalize(vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]));
  vec3 W = Q + (right * position.x + up * position.y) * r * scale;
  vUv = position.xy;
  vB = iB;
  vWorld = P;
  gl_Position = projectionMatrix * viewMatrix * vec4(W, 1.0);
}
`;
