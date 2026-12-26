# Storm Passage — architecture contract

Browser game: pilot a ~14 m steel fishing boat (WASD) across a night storm sea; mouse orbits the camera, wheel zooms.
Goal: footage-grade realism. Stack: TypeScript 5.7 strict, Vite 6, three.js 0.172 `WebGLRenderer` (WebGL 2), hand-written GLSL 3.00.

Run: `npm run dev` (port 5317). Typecheck: `npx tsc --noEmit` (must stay clean: strict, noUnusedLocals/Parameters).

## Conventions

- Units: metres, seconds, radians. +Y up. Sea level y = 0.
- Boat local frame: +Z = bow (forward), +Y up, +X = port (left side when facing the bow; three.js is right-handed), −X = starboard. Origin on the centreline, at the design waterline, midships.
- Rendering is linear HDR into a `HalfFloat` render target (`Post.hdr`, 4× MSAA, with stencil); `Post` tone-maps (ACES) to the screen. Custom shaders output **linear radiance**, never tone-mapped or gamma-encoded.
- Custom ShaderMaterials use `glslVersion: THREE.GLSL3` and declare `layout(location = 0) out vec4 outColor;` themselves. Avoid GLSL reserved words such as `active`, `input`, `output`, `filter`, `sample`.
- The scene is very dark (late dusk under a storm deck): ambient radiance ≈ 0.01–0.03. Lights: lightning (brief, very bright), the boat's warm lantern, a searchlight. Exposure is handled in `Post`.

## Shared modules (owned by the integrator — do not edit; propose changes in your report)

- `src/config.ts` — wind (`WIND_DIR`, `WIND_SPEED` m/s), sea state, cascades.
- `src/render/lighting.ts` — `lighting` uniform bundle + `LIGHTING_GLSL` (declares the uniforms and helpers `lanternLight`, `spotLight`, `ambientSky`, `applyFog`, `ggxSpec`). Spread `...lighting` into a ShaderMaterial's uniforms and prepend `LIGHTING_GLSL` to the fragment shader to light anything consistently. Fields:
  `time, skyZenith, skyHorizon, flashDir (unit, toward flash), flashColor (colour × intensity, linear), flashPos (strike position in cloud), flashSky (0..~1.5 sky/cloud illumination), lanternPos, lanternColor, spotPos, spotDir, spotColor, spotCos (x=inner cos, y=outer cos), fogColor, fogDensity, envMap (sky cubemap), windDir (vec2), windSpeed`.
- `src/ocean/OceanSim.ts` — GPU FFT ocean. `sim.cascades[i]` = `{ size, choppy, disp, deriv }`; textures change every frame (ping-pong) so re-read `sim.cascades[i].disp` each frame. `disp` RGBA16F: xyz displacement (m), w persistent foam. `deriv` RGBA16F: x,y = surface slope dh/dx, dh/dz; z = Jacobian (<0.5 = breaking crest). Texture lookup for rest position p (xz, metres): `uv = p / size + 0.5/256.0`, repeat-wrapped. Surface point = (p.x + d.x, d.y, p.y + d.z).
- `src/ocean/CpuOcean.ts` — CPU twin of cascade 0 (the big waves). `heightAt(x,z)`, `heightVelAt(x,z,out{h,v})` (v = vertical water velocity), `displacementAt(restX, restZ, out)`. Matches the GPU to ~1 cm for long waves. Cascades 1–2 (short chop, ±0.5 m) are GPU only.
- `src/ocean/OceanMesh.ts` — CDLOD water surface; its material has stencil test `NotEqual 1` so anything that writes stencil 1 hides the sea (used for the deck mask).
- `src/sky/Sky.ts` — sky dome + `EnvCapture` (sky cubemap and the prefiltered `reflectionTexture` for standard materials).
- `src/camera/CameraRig.ts` — orbit camera; `impulse(strength)` to shake it.
- `src/main.ts` — creates everything, runs the loop, wires modules together.

## Module contracts (each built by one owner, in its own files)

Every module: one default-free named export class; constructor takes what it needs; `update(dt, ...)` per frame; adds its own objects to the scene passed in. Must not touch files outside its own list. Keep per-frame allocations at zero (reuse vectors).

### Boat — `src/boat/BoatModel.ts`, `src/boat/BoatPhysics.ts`, `src/boat/hullTextures.ts` (optional)
### Spray & green water — `src/fx/Spray.ts`, `src/fx/sprayShaders.ts`, `src/ocean/Wake.ts`
### Atmosphere — `src/fx/Rain.ts`, `src/sky/Lightning.ts`
### Post — `src/post/Post.ts` (replace the placeholder), `src/post/shaders.ts`, `src/post/LensDrops.ts`
### Audio — `src/audio/StormAudio.ts`

(Detailed APIs are in each owner's brief.)

## Debug hooks

`window.storm` (see `main.ts`) exposes `paused`, `timeScale`, `simTime`, `fixed` / `step(n, dt)` (fixed-step mode), `view` / `path` (fixed camera), `effect(name, on)`, `governor`, `setRes`, `autoRes`, `fps`, `gpuMs`, `rig` (yaw/pitch/distance), `lighting`, and module instances for automated inspection.

## Current module map

- `src/main.ts` — setup, start-up (`boot`), frame loop (`frame` = pacing, `run` = simulation, `draw` = every GPU pass of the picture), wiring, debug hooks (`window.storm`).
- Pacing: `render/FrameGovernor.ts` decides which animation frames are drawn, the time step (one `dt` for everything) and the render scale. The scale only goes down by itself, except once, when a lower rate leaves room for the sharper picture again. The canvas keeps its size; only `Post`'s targets follow the scale (`post.setInternalScale`), so size pixel effects with `post.renderHeight`, not the canvas. `render/Warmup.ts` compiles and first-draws hidden meshes: put new hidden effects in the scene at start-up so it finds them.
- Refresh jobs: `EnvCapture.step` does at most one per frame; lamp shadow maps are drawn once (`boat.syncShadows`). Nothing that casts a shadow on the boat may move relative to it.
- Speed test: `ui/PerfPanel.ts`, connected through `perfHooks` in main.ts, loaded on demand.
- Ocean: `ocean/OceanSim.ts` (GPU FFT + foam), `ocean/CpuOcean.ts` + `cpuOceanCore.ts` + `cpuOceanWorker.ts` (physics twin in a worker), `ocean/OceanMesh.ts` + `waterShader.ts` (surface), `ocean/Wake.ts` (interaction map), `ocean/foamTexture.ts`, `ocean/whitecapGate.ts`, `ocean/spectrum.ts`, `ocean/fft.ts`.
- Boat: `boat/BoatModel.ts` (+ `hullTextures.ts`), `boat/BoatPhysics.ts`.
- FX: `fx/Spray.ts` + `sprayShaders.ts`, `fx/HullSpray.ts`, `fx/DeckWater.ts`, `fx/Rain.ts`, `fx/LampHalos.ts`, `fx/flashState.ts`.
- Sky: `sky/Sky.ts` (dome + env cube), `sky/Lightning.ts`.
- Post: `post/Post.ts` (+ `shaders.ts`, `LensDrops.ts`, `GlowPass.ts`). Frame order: opaque world (layer 0) → motion blur + DOF (`renderPre`) → FX on `FX_LAYER` → lamp halos and searchlight beam at half resolution (`glow.render`; two layers, so that thin rails cut the glow as they would at full size) → bloom, exposure, lens, tone map (`render`).
- Shared lighting: `render/lighting.ts` (lantern/deck flood, mast work flood, searchlight, lightning, fog helpers).

- World: `world/Landmarks.ts` (+ `layout.ts`, `geometry.ts`, `geometryExtra.ts`, `materials.ts`, `lightFx.ts`, `surf.ts`, `Discovery.ts`): fixed landmarks, lights and beams, discovery captions, soft collision. `materials.ts` `lmFog` mirrors `applyFog`/`flashInscatter`; keep them in step.
- Monster wave: `encounters/MonsterWave.ts` + `MonsterSpindrift.ts`; a second packet in `rogueField` (`rogueField.monster`, `seaScale` flattening of the long-wave sea under it, identical on CPU and GPU); `CpuOcean.packetFlowAt` feeds the packets' own orbital velocity to the boat physics. CameraRig widens the FOV and swings to frame it.
- Quality: `ui/Quality.ts` presets (Low..Ultra), picker, slow-frame toast and note, remembered render scale; `applyQuality()` in main.ts applies everything live.
