import * as THREE from 'three';
import { WIND_DIR, WIND_SPEED } from './config';
import { buildCascades } from './ocean/spectrum';
import { OceanSim } from './ocean/OceanSim';
import { CpuOcean } from './ocean/CpuOcean';
import { OceanMesh } from './ocean/OceanMesh';
import { Wake } from './ocean/Wake';
import { EnvCapture, Sky } from './sky/Sky';
import { Lightning } from './sky/Lightning';
import { lighting } from './render/lighting';
import { CameraRig } from './camera/CameraRig';
import { FX_LAYER, Post } from './post/Post';
import { BoatModel } from './boat/BoatModel';
import { BoatPhysics, type BoatInput } from './boat/BoatPhysics';
import { Spray } from './fx/Spray';
import { Rain } from './fx/Rain';
import { LampHalos } from './fx/LampHalos';
import { HullSpray } from './fx/HullSpray';
import { DeckWater } from './fx/DeckWater';
import { StormAudio, type StormAudioParams } from './audio/StormAudio';
import { Hud } from './ui/Hud';
import { Controls, START_THROTTLE } from './ui/Controls';
import { Settings } from './ui/Settings';
import { Touch } from './ui/Touch';
import { EncounterDirector } from './encounters/EncounterDirector';
import { Landmarks } from './world/Landmarks';
import { GpuTimer } from './render/GpuTimer';
import { LANDMARKS } from './world/layout';
import { currentStormNumber, makeRng } from './game/seed';
import { bearingDeg, bearingDiff, headingToBearingDeg } from './game/nav';
import { Passage, planPassage, type Difficulty, type Outcome } from './game/Passage';
import { PassageUi } from './ui/PassageUi';
import { Compass, type CompassMarker } from './ui/Compass';
import { Chart } from './ui/Chart';
import { Radio, radioPhrase } from './ui/Radio';
import { ChartButton, StartCard } from './ui/StartCard';
import {
  PerfWatch, QUALITY, QUALITY_NAMES, QualityPicker, loadQuality, probeDevice, recommendQuality, saveQuality, showToast,
  type QualityLevel,
} from './ui/Quality';

performance.mark('storm-boot');
const canvas = document.createElement('canvas');
document.getElementById('app')!.appendChild(canvas);

/** Shows a plain message instead of a black page when the GPU can't run the scene. */
function fail(msg: string): never {
  const el = document.getElementById('app')!;
  el.innerHTML = `<div style="position:fixed;inset:0;display:flex;align-items:center;justify-content:center;color:#cfd6da;font:14px/1.6 ui-monospace,Menlo,monospace;text-align:center;padding:2em">${msg}</div>`;
  throw new Error(msg);
}
let renderer: THREE.WebGLRenderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance', stencil: true });
} catch {
  fail('Storm Passage needs WebGL 2. Enable hardware acceleration or try a current Chrome, Edge, Firefox or Safari.');
}
if (!renderer.capabilities.isWebGL2 || !renderer.extensions.has('EXT_color_buffer_float')) {
  fail('This GPU or browser cannot render to floating-point targets (EXT_color_buffer_float), which the ocean and HDR camera need.');
}
renderer.setPixelRatio(1);
renderer.autoClear = false;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
const gpuTimer = new GpuTimer(renderer.getContext() as WebGL2RenderingContext);

// --- Graphics quality: stored choice, else a guess from the device (the picker confirms it) ---
const device = probeDevice(renderer.getContext());
const recommendedQuality = recommendQuality(device);
const storedQuality = loadQuality();
let qLevel: QualityLevel = storedQuality ?? recommendedQuality;
let Q = QUALITY[qLevel];

const scene = new THREE.Scene();
// near 0.25 (was 0.1; the closest orbit is 9 m) for 2.5x more depth precision. far stays 20 km:
// landmark lights reach 9 km, lightning cells ~9.4 km and the ocean quadtree runs to the horizon.
// The FOV is set per aspect by CameraRig.
const camera = new THREE.PerspectiveCamera(46, 1, 0.25, 20000);

// --- Sea ---
const spectra = buildCascades();
const sim = new OceanSim(renderer, spectra, Q.fftSize);
const cpu = new CpuOcean(spectra[0], { async: true });
const ocean = new OceanMesh(sim, Q.oceanPatch);
ocean.mesh.renderOrder = 20;
scene.add(ocean.mesh);
const wake = new Wake(renderer);
// Pre-warm the foam history so the sea starts mid-storm rather than freshly calm.
const START_TIME = 40;
sim.prewarm(START_TIME);

// --- Sky & weather ---
lighting.windDir.value.set(WIND_DIR.x, WIND_DIR.z);
lighting.windSpeed.value = WIND_SPEED;
const sky = new Sky();
scene.add(sky.mesh);
const env = new EnvCapture(Q.envSize);
const nBeforeLightning = scene.children.length;
const lightning = new Lightning(scene);
// Depth-less FX (bolts, rain, spray, halos) render after depth of field and motion blur, so they
// aren't blurred as if they sat at the opaque surface behind them.
const toFxLayer = (o: THREE.Object3D): void =>
  o.traverse((c) => {
    if (!(c as THREE.Light).isLight) c.layers.set(FX_LAYER);
  });
for (const c of scene.children.slice(nBeforeLightning)) if ((c as THREE.Mesh).isMesh) toFxLayer(c);
const rain = new Rain(scene);
toFxLayer(rain.object);
rain.setOcean(sim);
rain.intensity = 0.6; // comfort: was 0.85 (lighter rain veil, fewer lens drops, softer rain audio)
// Storm ambient for the boat's standard materials (matches lighting.skyZenith/Horizon). Comfort:
// ~5 pm overcast daylight, brighter and less blue than the old dusk (0x8fa3b8 / 0x0c1014 @ 0.5), so
// the boat reads by daylight and the lamps are accents.
const hemi = new THREE.HemisphereLight(0x9aa6b2, 0x1a1f24, 1.0);
scene.add(hemi);

// --- Boat ---
const boat = new BoatModel();
scene.add(boat.group);
boat.setEnvMap(env.target.texture, 1);
const physics = new BoatPhysics(boat, cpu, new THREE.Vector3(0, 0, 0));
// Today's storm: the same orders, start heading and encounter rhythm for every player of the day.
const storm = currentStormNumber();
const plan = planPassage(storm);
// The title card previews the passage start (plan.start, pointing plan.startYaw); taking the helm
// for today's passage puts the boat back there exactly (placeAtStart).
const startYaw = plan.startYaw;
physics.reset(new THREE.Vector3(plan.start.x, 0, plan.start.z), startYaw);
// Open under way at half-ahead cruise (~18 kn) rather than accelerating from rest.
physics.velocity.set(Math.sin(startYaw), 0, Math.cos(startYaw)).multiplyScalar(9);
const spray = new Spray(renderer, sim);
scene.add(spray.mesh);
toFxLayer(spray.mesh);
const hullSpray = new HullSpray(boat, physics, cpu, spray);
spray.setNavLamps(boat.lamps);
const deckWater = new DeckWater(boat, physics);
// Boat lamps that cast shadows. They ride rigidly with their casters, so between shadow-map
// refreshes (quality) only their matrices need to follow the boat.
const shadowLights: (THREE.Light & { shadow: THREE.LightShadow })[] = [];
boat.group.traverse((o) => {
  const l = o as THREE.Light & { shadow?: THREE.LightShadow };
  if (l.isLight && l.castShadow && l.shadow) shadowLights.push(l as THREE.Light & { shadow: THREE.LightShadow });
});
const encounters = new EncounterDirector(scene, {
  ocean: cpu, spray, boatLength: boat.dims.length, boatBeam: boat.dims.beam, seed: plan.seed, landmarks: LANDMARKS,
});
encounters.hold = true; // clocks start when the helm is taken
const halos = new LampHalos(scene, boat);
// Fixed open-world landmarks: lighthouses, a wreck, a platform, sea stacks (beams/glare on FX_LAYER).
const landmarks = new Landmarks(scene, { sim, ocean: cpu, spray, envMap: env.target.texture });
const teleTmp = new THREE.Vector3();
toFxLayer(halos.mesh);

// --- Camera, post, audio, UI ---
const rig = new CameraRig(camera, canvas);
rig.yaw = startYaw + Math.PI + 0.45;
const post = new Post(renderer, 1, 1);
scene.add(post.backdrop);
renderer.shadowMap.autoUpdate = false; // two scene passes per frame: update shadows once
const audio = new StormAudio();
const settings = new Settings({
  quality: (l) => {
    saveQuality(l);
    applyQuality(l);
  },
  sound: (on) => audio.setMuted(!on),
  lightning: (on) => {
    lightning.auto = on;
  },
  encounters: (on) => {
    encounters.enabled = on;
  },
}, { quality: qLevel });
const controls = new Controls(canvas, audio, settings);
const touch = new Touch(controls, rig, audio);
const hud = new Hud();
window.addEventListener('keydown', () => {
  if (controls.started) void audio.start();
});

// --- Passage: orders on the start card, compass ribbon, chart, radio, end card ---
const startCard = new StartCard(controls.startInner, plan, controls.startInner.querySelector('.keys'));
let difficulty: Difficulty = startCard.difficulty;
startCard.onDifficulty = (d) => {
  difficulty = d;
};
const pui = new PassageUi();
const compass = new Compass();
compass.setVisible(false);
const chart = new Chart();
const stormDate = new Date(2026, 11, 13 + storm).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
chart.setTitle(`Storm Passage #${storm} · ${stormDate}`);
chart.setPlan(plan);
const chartBtn = new ChartButton(() => {
  if (!pui.endOpen) chart.toggle();
});
chart.onToggle = (open) => {
  chartBtn.setOpen(open);
  // The gear menu and the chart button share the top-left corner: opening the chart closes the menu.
  if (open) document.querySelector('.settings.open')?.classList.remove('open');
};
const radio = new Radio({ onSay: () => audio.radioSquelch() });
let phraseRng = makeRng(plan.seed ^ 0x9e37);
/** The current run (null until the helm is taken). Free sail is a Passage in 'free' mode: no ending. */
let passage: Passage | null = null;
/** Seconds until the Coastguard's opening call (daily passage), < 0 = none pending. */
let welcomeIn = -1;
const shareUrl = (): string => `${location.origin}${location.pathname}?storm=${storm}`;
controls.onKey = (k) => {
  if (k === 'm' && !pui.endOpen) chart.toggle();
};

/** Boat back at the plan start, under way at cruise, camera behind it (cut, not a swing). */
function placeAtStart(): void {
  physics.reset(teleTmp.set(plan.start.x, 0, plan.start.z), plan.startYaw);
  physics.velocity.set(Math.sin(plan.startYaw), 0, Math.cos(plan.startYaw)).multiplyScalar(9);
  rig.yaw = plan.startYaw + Math.PI + 0.45;
  rig.snap();
}

/** Start a run: today's passage from the plan start, or free sail from wherever the boat is. */
function beginPassage(m: 'daily' | 'free'): void {
  const p = new Passage(plan, m, difficulty);
  p.onEnd = onPassageEnd;
  passage = p;
  pui.resetForNewPassage();
  radio.clear();
  if (m === 'daily') {
    placeAtStart();
    chart.clearTrack();
    chart.setPlan(plan);
    // Hard: a rogue / monster still out from the last run must not carry into the retry.
    encounters.restart(plan.seed, true);
    phraseRng = makeRng(plan.seed ^ 0x9e37);
    welcomeIn = 6;
  } else {
    chart.setPlan(null);
    const seed = (Math.random() * 0xffffffff) >>> 0 || 1;
    encounters.restart(seed);
    phraseRng = makeRng(seed ^ 0x9e37);
    welcomeIn = -1;
  }
  encounters.setPassageProgress(m === 'daily' ? 0 : null);
  p.start();
}

function onPassageEnd(p: Passage): void {
  chart.close();
  // The boat idles behind the card: lever to stop, helm keys and stick ignored.
  controls.locked = true;
  controls.clearKeys();
  controls.helm.throttle = 0;
  welcomeIn = -1;
  const resume = (): void => {
    controls.clearKeys();
    controls.locked = false;
    controls.helm.throttle = START_THROTTLE;
  };
  pui.showEnd(p, {
    url: shareUrl(),
    onFree: () => {
      resume();
      beginPassage('free'); // the boat stays where it is
    },
    onAgain: () => {
      resume();
      beginPassage('daily');
    },
  });
}

controls.onBegin = () => beginPassage(startCard.mode);

encounters.onEvent = (e) => {
  const line = radioPhrase(e, phraseRng);
  if (line) radio.say(line.text, line.from);
  if (e.x !== undefined && e.z !== undefined) {
    const dx = e.x - camera.position.x;
    const dz = e.z - camera.position.z;
    const b = Math.atan2(dx, dz);
    if ((e.kind === 'whale' || e.kind === 'breach') && e.phase === 'warn') audio.whaleBlow(b, Math.hypot(dx, dz));
    if (e.kind === 'rogue' && e.phase === 'warn') audio.seaRumble(b, 0.8);
  }
  passage?.note(e);
};
// Any approach within the charting radius on this run counts on the end card (first or revisit).
landmarks.discovery.onApproach = (i) => passage?.charted(landmarks.defs[i].id);

// Compass ribbon markers: fixed objects, refreshed in place every frame (the compass copies them).
const cmpMarkers: CompassMarker[] = [];
const cmpDest: CompassMarker = { id: 'dest', kind: 'destination', bearing: 0, distance: 0, label: plan.destName };
const cmpCourse: CompassMarker = { id: 'course', kind: 'course', bearing: plan.courseBearing };
const cmpMarks: CompassMarker[] = LANDMARKS.map((l) => ({ id: `lm-${l.id}`, kind: 'landmark' as const, bearing: 0, label: l.name }));
const cmpHazards: Record<string, CompassMarker> = {
  rogue: { id: 'hz-rogue', kind: 'hazard', bearing: 0, label: 'heavy seas' },
  monster: { id: 'hz-monster', kind: 'hazard', bearing: 0, label: 'big sea' },
};
let compassOn = false;
let radioOn = true;

// Nightfall: as the passage clock runs out the light eases down by at most 25% and cools a little
// (comfort: never dark). Lerps from the 17:00 values; exposure is untouched.
const dayZenith = lighting.skyZenith.value.clone();
const dayHorizon = lighting.skyHorizon.value.clone();
const dayFog = lighting.fogColor.value.clone();
const daySun = lighting.sunColor.value.clone();
const dayHemi = hemi.intensity;
const duskTint = new THREE.Color();
let dusk = 0;
let duskShown = 0;
function applyDusk(k: number): void {
  const dim = 1 - 0.25 * k;
  duskTint.setRGB((1 - 0.07 * k) * dim, (1 - 0.02 * k) * dim, (1 + 0.03 * k) * dim);
  lighting.skyZenith.value.copy(dayZenith).multiply(duskTint);
  lighting.skyHorizon.value.copy(dayHorizon).multiply(duskTint);
  lighting.fogColor.value.copy(dayFog).multiply(duskTint);
  lighting.sunColor.value.copy(daySun).multiply(duskTint);
  hemi.intensity = dayHemi * dim;
}

// Dynamic resolution: trade pixels for a steady frame rate.
let resScale = 1;
// Pixel budget (per quality level): at Ultra ~2.1 MP (1080p) of HDR + 4x MSAA is what the post
// chain and spray can afford; beyond that, the soft storm image hides the difference far better
// than the GPU hides the cost.
function resize(): void {
  // Re-read the pixel ratio each time: moving to another monitor or zooming changes it.
  const dpr = Math.min(window.devicePixelRatio || 1, Q.dprCap);
  const cssW = Math.max(window.innerWidth * dpr, 1);
  const cssH = Math.max(window.innerHeight * dpr, 1);
  const budget = Math.min(1, Math.sqrt(Q.pixelBudget / (cssW * cssH)));
  // One uniform scale for both axes (with a small minimum size) so the aspect ratio is kept.
  const sc = Math.max(budget * resScale, 320 / cssW, 200 / cssH);
  const w = Math.max(1, Math.round(cssW * sc));
  const h = Math.max(1, Math.round(cssH * sc));
  renderer.setSize(w, h, false);
  canvas.style.width = '100vw';
  canvas.style.height = '100vh';
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  post.setSize(w, h);
}
window.addEventListener('resize', resize);
// devicePixelRatio changes (dragging between displays) don't always fire 'resize'.
const watchDpr = (): void => {
  matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener('change', () => {
    resize();
    watchDpr();
  }, { once: true });
};
watchDpr();

let resProbe: { from: number; fps: number } | null = null;
let resHoldUntil = 0;
/** Forces a shadow-map refresh next frame (after a map-size change). */
let shadowDirty = true;
const perfWatch = new PerfWatch();
/**
 * Applies a graphics quality level. Everything is live (no reload): post features and MSAA, ocean
 * FFT resolution (foam history is re-warmed) and mesh density, wave shadowing, spray and rain
 * counts, env-map and lamp-shadow refresh, pixel budget and the dynamic-resolution floor.
 */
function applyQuality(l: QualityLevel): void {
  qLevel = l;
  Q = QUALITY[l];
  const ps = post.settings;
  ps.motionBlur = Q.motionBlur;
  ps.dof = Q.dof;
  ps.fogStructure = Q.fogStructure;
  ps.flashCurtains = Q.flashCurtains;
  ps.ghosts = Q.ghosts;
  ps.starburst = Q.starburst;
  landmarks.setQuality(Math.min(2, l) as 0 | 1 | 2);
  post.setSamples(Q.msaa);
  if (sim.setResolution(Q.fftSize)) sim.prewarm(debug.simTime, 24);
  ocean.setPatchRes(Q.oceanPatch);
  ocean.material.uniforms.waveShadow.value = Q.waveShadow ? 1 : 0;
  spray.density = Q.spray;
  rain.density = Q.rain;
  env.setSize(Q.envSize);
  for (const li of shadowLights) {
    if (li.shadow.mapSize.x === Q.shadowSize) continue;
    li.shadow.mapSize.set(Q.shadowSize, Q.shadowSize);
    li.shadow.map?.dispose();
    li.shadow.map = null;
  }
  shadowDirty = true;
  resScale = 1;
  resProbe = null;
  resHoldUntil = 0;
  perfWatch.reset();
  resize();
}

// First visit: the graphics card comes up when the player takes the helm (the scene previews
// each level live behind it). Later visits start straight away; the gear menu can change it.
const picker = new QualityPicker();
let previewTimer = 0;
if (storedQuality === null) {
  controls.gate = () => {
    picker.show(qLevel, recommendedQuality, (l) => {
      clearTimeout(previewTimer);
      previewTimer = window.setTimeout(() => {
        settings.setQuality(l, false);
        applyQuality(l);
      }, 180);
    }, (l) => {
      clearTimeout(previewTimer);
      saveQuality(l);
      controls.gate = null;
      settings.setQuality(l, false);
      if (l !== qLevel) applyQuality(l);
      controls.begin(); // inside the Play click / Enter: sound is allowed
    });
    return true;
  };
}
function offerLowerQuality(): void {
  if (qLevel === 0) return;
  const lower = (qLevel - 1) as QualityLevel;
  showToast(`Running at ${Math.round(debug.fps)} fps. Switch to ${QUALITY_NAMES[lower]} graphics?`, QUALITY_NAMES[lower], () => settings.setQuality(lower));
}

// Debug / automation hooks (used while tuning).
const debug = {
  paused: false,
  timeScale: 1,
  simTime: START_TIME,
  autopilot: null as BoatInput | null,
  /** Test helper: heading (atan2(fwd.x, fwd.z)) the autopilot steers for, or null. */
  holdHeading: null as number | null,
  /** Heading that points the bow into the oncoming sea. */
  intoSea: Math.atan2(-WIND_DIR.x, -WIND_DIR.z),
  autoRes: true,
  /** Graphics quality: storm.quality.set(0..3), .level, .preset, .offer() (slow-frame toast), .forget() (show the picker again on reload). */
  quality: {
    get level() {
      return qLevel;
    },
    get preset() {
      return Q;
    },
    presets: QUALITY,
    recommended: recommendedQuality,
    device,
    set(l: QualityLevel) {
      settings.setQuality(l);
    },
    offer() {
      offerLowerQuality();
    },
    forget() {
      try {
        localStorage.removeItem('storm-passage.quality.v1');
      } catch {
        /* ignore */
      }
    },
    picker,
    perfWatch,
  },
  rig,
  lighting,
  ocean,
  sim,
  cpu,
  camera,
  boat,
  physics,
  spray,
  hullSpray,
  deckWater,
  encounters,
  landmarks,
  world: {
    teleportTo(i: number, dist = 330) {
      const yaw = landmarks.teleportPose(i, teleTmp, dist);
      physics.reset(teleTmp, yaw);
      physics.velocity.set(Math.sin(yaw), 0, Math.cos(yaw)).multiplyScalar(6);
      const d = landmarks.defs[i];
      // Camera behind the boat looking past it at the landmark (slightly off-axis so the boat does not hide it).
      rig.yaw = Math.atan2(-(d.x - teleTmp.x), -(d.z - teleTmp.z)) + 0.05;
      rig.snap();
    },
    list: () => landmarks.defs.map((d, i) => `${i} ${d.name} ${d.characteristic} ${Math.round(Math.hypot(d.x, d.z))} m`),
    nearest: () => ({ ...landmarks.nearest(physics.position) }),
    info: () => landmarks.debugInfo(),
    resetCharts: () => landmarks.discovery.reset(),
  },
  settings,
  touch,
  halos,
  wake,
  lightning,
  rain,
  post,
  audio,
  controls,
  hemi,
  renderer,
  fps: 0,
  get gpuMs() {
    return gpuTimer.ms;
  },
  get resScale() {
    return resScale;
  },
  setRes(s: number) {
    resScale = s;
    resize();
  },
  // --- Passage (storm.passage, storm.plan, ...) ---
  storm,
  plan,
  get passage() {
    return passage;
  },
  get difficulty() {
    return difficulty;
  },
  get dusk() {
    return dusk;
  },
  chart,
  compass,
  radio,
  pui,
  startCard,
  /** Start a run directly (as the start card would). */
  beginPassage,
  /** Force today's passage to end: 'arrived' (moves the boat 200 m off the destination), 'foundered', 'nightfall'. */
  endPassage(o: Outcome = 'arrived') {
    const p = passage;
    if (!p || p.mode !== 'daily' || p.state !== 'underway') return false;
    if (o === 'foundered') p.hull = 0;
    else if (o === 'nightfall') p.elapsed = p.plan.timeLimit;
    else debug.teleportNear(p.plan.destId, 200);
    return true;
  },
  /** Place the boat `dist` m from a landmark by id (e.g. 'corran', 'mara'), facing it. */
  teleportNear(id: string, dist = 400) {
    const i = landmarks.defs.findIndex((d) => d.id === id);
    if (i < 0) return false;
    debug.world.teleportTo(i, dist);
    return true;
  },
};
(window as unknown as { storm: typeof debug }).storm = debug;
applyQuality(qLevel);

const input: BoatInput = { throttle: START_THROTTLE, rudder: 0 };
const windDir3 = new THREE.Vector3(WIND_DIR.x, 0, WIND_DIR.z);
const tmpV = new THREE.Vector3();
const tmpV2 = new THREE.Vector3();
const fwd = new THREE.Vector3();
const hv = { h: 0, v: 0 };
// Per-frame parameter objects, reused (no allocation in the loop).
const boatState = { throttle: 0, flash: 0 };
const postOpts = { flash: 0, windDir: windDir3, rain: 0, anchor: boat.group.matrixWorld, focus: 78 };
const hudState = { speed: 0, heading: 0, throttle: 0, rudder: 0, wind: WIND_SPEED };
const bowR = new THREE.Vector3();
const bowVp = new THREE.Vector3();
const cgWorld = new THREE.Vector3();
const sternLocal = new THREE.Vector3(0, 0, -boat.dims.length * 0.5);
// Most forward point on the bulwark caps: where a buried bow ships water over the fo'c'sle.
const bowDeckLocal = boat.deckEdgePoints.reduce((a, b) => (b.z > a.z ? b : a)).clone();
const bowDeckWorld = new THREE.Vector3();
let bowGreenCooldown = 0;
const boatInfo = {
  matrixWorld: boat.group.matrixWorld,
  deckY: boat.dims.deckY,
  deckHalfLength: boat.dims.length * 0.44,
  deckHalfBeam: boat.dims.beam * 0.45,
  velocity: physics.velocity,
};
const wakeSlams: { world: THREE.Vector3; strength: number }[] = [];
const wakeSlamPool = Array.from({ length: 8 }, () => ({ world: new THREE.Vector3(), strength: 0 }));
const audioParams: StormAudioParams = { wind: WIND_SPEED, rain: 0.85, throttle: 0, boatSpeed: 0, propOut: 0, cameraYaw: 0, cameraHeight: 5, cameraDistance: 20 };
let greenCooldown = 0;

let last = performance.now();
let firstFrameDone = false;
let frameNo = 0;
let prevFlashSky = 0;
let fpsAcc = 0;
let fpsFrames = 0;
// Dynamic-resolution hysteresis state (seconds over / under budget, time of the last change).
let resOverSec = 0;
let resUnderSec = 0;
let resLastChange = 0;
function frame(now: number): void {
  requestAnimationFrame(frame);
  if (!firstFrameDone) performance.mark('storm-frame1-start');
  const realDt = THREE.MathUtils.clamp((now - last) / 1000, 0, 1 / 15);
  last = now;
  fpsAcc += realDt;
  fpsFrames++;
  if (fpsAcc > 1.0) {
    debug.fps = fpsFrames / fpsAcc;
    fpsAcc = 0;
    fpsFrames = 0;
    // Dynamic resolution. Prefer measured GPU time when the timer query gives sane values;
    // otherwise lower resolution only if doing so actually raises the frame rate (the display
    // rate can be throttled by the browser, which no resolution change will fix).
    if (debug.autoRes) {
      const prev = resScale;
      const gpu = gpuTimer.ms > 0 && gpuTimer.ms < 60 ? gpuTimer.ms : -1;
      const floor = Q.resFloor;
      if (resProbe) {
        if (debug.fps < resProbe.fps * 1.08) {
          resScale = resProbe.from;
          resHoldUntil = now + 20000;
        }
        resProbe = null;
      } else if (now > resHoldUntil) {
        // Comfort: strong hysteresis so sharpness never "breathes". Count consecutive 1 s samples
        // over / under budget; step down only after ~3 s over, up only after ~10 s under, by one
        // 0.1 step, and at most once every 8 s (each change also reallocates the post targets).
        const over = gpu > 0 ? gpu > 14 : debug.fps < 50;
        const under = gpu > 0 ? gpu < 9 : debug.fps > 58;
        resOverSec = over ? resOverSec + 1 : 0;
        resUnderSec = under ? resUnderSec + 1 : 0;
        if (now - resLastChange >= 8000) {
          if (resOverSec >= 3 && resScale > floor) {
            if (gpu <= 0) resProbe = { from: resScale, fps: debug.fps };
            resScale = Math.max(floor, Math.round((resScale - 0.1) * 100) / 100);
          } else if (resUnderSec >= 10 && resScale < 1) {
            resScale = Math.min(1, Math.round((resScale + 0.1) * 100) / 100);
          }
        }
      }
      if (prev !== resScale) {
        resLastChange = now;
        resOverSec = 0;
        resUnderSec = 0;
        resize();
      }
    }
    // Still slow with the resolution at its floor (or resolution not helping): offer a lower level.
    const resSpent = resScale <= Q.resFloor + 0.01 || now < resHoldUntil || !debug.autoRes;
    const playing = controls.started && !picker.open && !debug.paused && document.visibilityState === 'visible';
    if (perfWatch.sample(debug.fps, qLevel, resSpent, playing)) offerLowerQuality();
    hud.setFps(debug.fps, `${QUALITY_NAMES[qLevel].toUpperCase()}  ·  ${Math.round(resScale * 100)}%`);
  }
  frameNo++;
  const dt = debug.paused ? 0 : realDt * debug.timeScale;
  debug.simTime += dt;
  const t = debug.simTime;
  lighting.time.value = t;

  // Helm: the telegraph and wheel move at finite rates, like the real thing.
  if (debug.holdHeading !== null && debug.autopilot) {
    const cur = Math.atan2(fwd.x, fwd.z);
    let err = debug.holdHeading - cur;
    err = Math.atan2(Math.sin(err), Math.cos(err));
    debug.autopilot.rudder = THREE.MathUtils.clamp(err * 2.5, -1, 1);
  }
  const want = debug.autopilot ?? controls.helm;
  // Controls already move the lever and wheel at realistic-but-quick rates.
  input.throttle = want.throttle;
  input.rudder = want.rudder;

  gpuTimer.begin();
  // Sea
  cpu.update(t);
  sim.update(t, dt);
  // Rogue-wave parameters for time t must be set before physics, camera and the ocean mesh sample them.
  encounters.hold = !controls.started || pui.endOpen;
  encounters.setPassageProgress(passage && passage.mode === 'daily' ? passage.progress : null);
  // Heading from the previous frame's bow vector (fwd is refreshed after the physics step).
  encounters.update(dt, t, camera, physics.position, physics.velocity, Math.atan2(fwd.x, fwd.z));

  // Boat
  if (dt > 0) {
    physics.step(dt, input);
    const hit = landmarks.repel(physics.position, physics.velocity, dt); // inward speed m/s, 0 = no contact
    if (hit > 0.8) {
      rig.impulse(Math.min(1.5, hit / 6));
      audio.slam(Math.min(1.5, hit / 5), Math.atan2(physics.position.x - camera.position.x, physics.position.z - camera.position.z));
      spray.emit('slam', physics.position, physics.velocity, Math.min(2, hit / 4));
    }
  }
  boat.group.position.copy(physics.position);
  boat.group.quaternion.copy(physics.quaternion);
  boat.rudder = input.rudder;
  boat.group.updateMatrixWorld(true);
  boatState.throttle = input.throttle;
  boatState.flash = lightning.flashLevel;
  boat.update(dt, t, boatState);
  boat.syncLighting(lighting);
  lighting.boatInvL.value.copy(boat.group.matrixWorld).invert();
  ocean.setNavLamps(boat.lamps, boat.group.matrixWorld);
  fwd.set(0, 0, 1).applyQuaternion(physics.quaternion);

  // Impacts -> spray, camera shake, sound, lens
  wakeSlams.length = 0;
  for (const s of physics.slams) {
    spray.emit('slam', s.world, physics.velocity, s.strength);
    if (wakeSlams.length < wakeSlamPool.length) {
      const w = wakeSlamPool[wakeSlams.length];
      w.world.copy(s.world);
      w.strength = s.strength;
      wakeSlams.push(w);
    }
    const d = s.world.distanceTo(camera.position);
    // Raw slam strength (distance-attenuated): the rig only nods for blows above 0.6.
    rig.impulse(s.strength * Math.min(1, 37 / Math.max(d, 6)));
    audio.slam(Math.min(1.5, s.strength), Math.atan2(s.world.x - camera.position.x, s.world.z - camera.position.z));
    passage?.addSlam(s.strength);
    // Spray reaches the lens when the camera is close and downwind of the impact.
    tmpV2.subVectors(camera.position, s.world);
    const downwind = tmpV2.dot(windDir3) / Math.max(tmpV2.length(), 1);
    const reach = Math.max(0, 1 - d / 65) * THREE.MathUtils.smoothstep(downwind, -0.3, 0.6);
    if (reach > 0.05) post.lens.addSplash(s.strength * reach * 1.4);
    // A hard slam buries the flare: solid water comes over the bow and runs aft along the deck.
    if (s.strength > 0.4 && bowGreenCooldown <= 0) {
      bowDeckWorld.copy(bowDeckLocal).applyMatrix4(boat.group.matrixWorld);
      spray.emit('green', bowDeckWorld, physics.velocity, Math.min(2, s.strength * 1.3));
      audio.greenWater(Math.min(1.5, s.strength));
      bowGreenCooldown = 0.6;
    }
  }
  bowGreenCooldown -= dt;
  // Bow driven under a crest (water within ~0.4 m of the bow cap) also ships water.
  bowDeckWorld.copy(bowDeckLocal).applyMatrix4(boat.group.matrixWorld);
  const bowSub = cpu.heightAt(bowDeckWorld.x, bowDeckWorld.z) - (bowDeckWorld.y - 0.4);
  if (bowSub > 0 && bowGreenCooldown <= 0) {
    spray.emit('green', bowDeckWorld, physics.velocity, Math.min(2, 0.5 + bowSub * 2));
    audio.greenWater(Math.min(1.5, 0.3 + bowSub));
    bowGreenCooldown = 0.35;
  }
  greenCooldown -= dt;
  if (physics.greenWater.length > 0 && greenCooldown <= 0) {
    let best = physics.greenWater[0];
    let total = 0;
    for (const g of physics.greenWater) {
      total += g.amount;
      if (g.amount > best.amount) best = g;
    }
    spray.emit('green', best.world, physics.velocity, Math.min(2, 0.4 + total * 2));
    audio.greenWater(Math.min(1.5, total * 2));
    passage?.addGreenWater(total);
    greenCooldown = 0.18;
  }
  // Bow wash where the flare meets the water: driven by how fast the flare plunges into the
  // sea (pitching into a crest throws spray even at low speed) as well as by boat speed.
  cgWorld.copy(boat.cg).applyMatrix4(boat.group.matrixWorld);
  for (let i = 0; i < boat.bowSprayPoints.length; i++) {
    tmpV.copy(boat.bowSprayPoints[i]).applyMatrix4(boat.group.matrixWorld);
    cpu.heightVelAt(tmpV.x, tmpV.z, hv);
    const sub = THREE.MathUtils.clamp(hv.h - tmpV.y + 0.4, 0, 2);
    // Velocity of the flare point (rigid body: v + w x r).
    bowR.subVectors(tmpV, cgWorld);
    bowVp.crossVectors(physics.angularVelocity, bowR).add(physics.velocity);
    const plunge = Math.max(0, hv.v - bowVp.y);
    let str = THREE.MathUtils.smoothstep(sub, 0.1, 1.0) * (0.25 + Math.max(0, physics.speed - 1) / 5 + 0.35 * plunge);
    // A hull working in a 6 m sea always throws some wash at the stem, even between plunges.
    str += 0.12 * THREE.MathUtils.smoothstep(hv.h - tmpV.y, -0.6, 0.2);
    if (str > 0.03) spray.emit('bow', tmpV, bowVp, Math.min(2.5, str));
  }
  tmpV.copy(sternLocal).applyMatrix4(boat.group.matrixWorld);
  if (physics.speed > 1.5) spray.emit('wake', tmpV, physics.velocity, (0.12 * physics.speed) / 5);

  hullSpray.rain = rain.intensity;
  boat.rain.value = rain.intensity;
  for (const e of encounters.events) {
    if (wakeSlams.length < wakeSlamPool.length) {
      const ws = wakeSlamPool[wakeSlams.length];
      ws.world.copy(e.world);
      ws.strength = e.strength;
      wakeSlams.push(ws);
    }
  }
  if (encounters.monsterImpact > 0) {
    const mi = encounters.monsterImpact;
    rig.impulse(mi * 0.9);
    audio.slam(Math.min(1.5, mi), Math.atan2(physics.position.x - camera.position.x, physics.position.z - camera.position.z));
    audio.greenWater(Math.min(1.5, mi));
    post.lens.addSplash(mi * 0.8);
    if (passage) {
      // bowOn: cosine between the bow and the way the wall comes from (head-on = 1). Measured against
      // the wave's travel, not the hazard bearing (that is the group's middle, down-sea once past).
      const bowOn = Math.cos((bearingDiff(encounters.monsterFrom, headingToBearingDeg(Math.atan2(fwd.x, fwd.z))) * Math.PI) / 180);
      passage.addMonsterImpact(mi, physics.speed, bowOn);
    }
  }
  hullSpray.update(dt);
  deckWater.update(dt, hullSpray.deckWater);
  wake.measurePound(dt, cpu, physics.position, physics.quaternion, physics.velocity, physics.angularVelocity, boat.dims.length);
  wake.update(dt, physics.position, physics.quaternion, physics.velocity, boat.dims.length, boat.dims.beam, wakeSlams,
    physics.propImmersion * Math.max(0, input.throttle), physics.propImmersion);
  const ou = ocean.material.uniforms;
  ou.wakeTex.value = wake.texture;
  ou.wakeCenter.value.copy(wake.center);
  ou.wakeSize.value = wake.size;
  ou.rainAmt.value = rain.intensity;
  ou.boatPos.value.copy(physics.position);
  ou.boatFwd.value.copy(fwd);

  // Camera follows the boat
  // Orientation + wheel: the orbit follows the steering, not the wave-driven yaw (comfort).
  rig.update(dt, physics.position, cpu, WIND_SPEED, fwd, physics.quaternion, input.rudder);
  camera.updateMatrixWorld();

  // Weather (after the camera is placed, before the env capture)
  lightning.update(dt, camera.position);
  for (const s of lightning.strikes) {
    // Lightning bearing: dir = (cos b, sin b) in xz. Audio wants atan2(dx, dz).
    audio.thunder(s.distance, s.intensity, Math.atan2(Math.cos(s.bearing), Math.sin(s.bearing)));
  }
  ocean.update(camera);
  rain.focusDistance = rig.focusDistance;
  spray.focusDistance = rig.focusDistance;
  rain.update(dt, camera);
  halos.update(rain.intensity);
  boat.glowSigma.value = halos.sigma * 0.45 * (0.4 + 0.6 * rain.intensity);
  landmarks.update(dt, t, camera, physics.position, rain.intensity, renderer.domElement.height);
  // Passage clock and endings after charting (so a mark charted on arrival makes the end card).
  passage?.update(dt, physics.position.x, physics.position.z, physics.speed);
  spray.update(dt, camera, boatInfo);

  // Render
  // The sky cubemap changes slowly except in a flash: refresh it every Q.envEvery frames. While
  // lightning lights the clouds, refresh every 3rd frame only (comfort: every-frame refreshes caused
  // frame-time spikes, i.e. stutter, exactly during flashes), plus once when the flash has ended so
  // the reflections do not keep a lit sky.
  const flashSky = lighting.flashSky.value;
  const envFlash = flashSky > 1e-3 || prevFlashSky > 1e-3;
  const envFlashEnded = flashSky <= 1e-3 && prevFlashSky > 1e-3;
  const envDue = envFlash ? frameNo % 3 === 0 : Q.envEvery <= 1 || frameNo % Q.envEvery === 0;
  if (envDue || envFlashEnded) env.update(renderer, camera.position);
  prevFlashSky = flashSky;
  renderer.setRenderTarget(post.hdr);
  renderer.setClearColor(0x000000, 1);
  renderer.clear(true, true, true);
  postOpts.flash = lightning.flashLevel;
  postOpts.rain = rain.intensity;
  postOpts.focus = rig.focusDistance;
  // A frozen frame freezes the camera too (gain loop, lens drops, motion blur).
  const postDt = debug.paused ? 0 : realDt;
  if (Q.shadowEvery <= 1 || frameNo % Q.shadowEvery === 0 || shadowDirty) {
    renderer.shadowMap.needsUpdate = true;
    shadowDirty = false;
  } else {
    // Lamps and casters move together: the old map stays valid in light space.
    for (const li of shadowLights) li.shadow.updateMatrices(li);
  }
  // Opaque world -> motion blur + depth of field -> depth-less FX on top -> bloom/exposure/lens.
  camera.layers.set(0);
  renderer.render(scene, camera);
  post.renderPre(postDt, camera, postOpts);
  camera.layers.set(FX_LAYER);
  renderer.setRenderTarget(post.hdr);
  renderer.render(scene, camera);
  camera.layers.set(0);
  post.render(postDt, camera, postOpts);
  gpuTimer.end();
  if (!firstFrameDone) {
    firstFrameDone = true;
    performance.mark('storm-first-frame');
  }

  // Sound & HUD
  audioParams.rain = rain.intensity;
  audioParams.throttle = input.throttle;
  audioParams.boatSpeed = Math.abs(physics.speed);
  audioParams.propOut = 1 - physics.propImmersion;
  audioParams.cameraYaw = rig.yaw;
  audioParams.cameraHeight = camera.position.y - cpu.heightAt(camera.position.x, camera.position.z);
  audioParams.cameraDistance = rig.distance * 1.25; // audio tuned for ~38 m at the old 32 deg lens
  const ma = encounters.monsterAudio;
  audio.setMonster(ma.roar, ma.crash, ma.bearing);
  audio.update(realDt, audioParams);
  hudState.speed = physics.speed;
  hudState.heading = Math.atan2(fwd.x, fwd.z);
  hudState.throttle = input.throttle;
  hudState.rudder = input.rudder;
  hud.update(realDt, hudState);
  updatePassageUi(realDt, hudState.heading);
}

/** Orders strip, compass ribbon, chart, radio, nightfall light (all self-throttled; no allocation). */
function updatePassageUi(realDt: number, heading: number): void {
  const p = passage;
  const hudOn = settings.values.hud;
  pui.update(realDt, p);
  const endOpen = pui.endOpen;
  const hdgDeg = headingToBearingDeg(heading);
  const px = physics.position.x;
  const pz = physics.position.z;

  const cOn = hudOn && controls.started && !endOpen;
  if (cOn !== compassOn) {
    compassOn = cOn;
    compass.setVisible(cOn);
  }
  if (cOn) {
    cmpMarkers.length = 0;
    if (p && p.mode === 'daily' && !p.ended) {
      if (p.difficulty === 'pilot') {
        cmpDest.bearing = p.bearingToDest;
        cmpDest.distance = p.distanceToDest;
        cmpMarkers.push(cmpDest);
      } else cmpMarkers.push(cmpCourse);
    }
    // Charted marks: pilot and free sail only. A navigator on today's passage gets no live bearings
    // (charted marks persist between visits: they would point at the destination and give a fix);
    // they find themselves by the lights' flash patterns.
    const navRun = !!p && p.mode === 'daily' && !p.ended && p.difficulty === 'navigator';
    const charted = landmarks.discovery.charted;
    for (let i = 0; i < LANDMARKS.length && !navRun; i++) {
      const l = LANDMARKS[i];
      if (!charted.has(l.id)) continue;
      // Today's light is marked by the destination diamond (pilot), never twice.
      if (p?.mode === 'daily' && l.id === plan.destId) continue;
      cmpMarks[i].bearing = bearingDeg(l.x - px, l.z - pz);
      cmpMarkers.push(cmpMarks[i]);
    }
    for (const h of encounters.hazards) {
      const m = cmpHazards[h.kind];
      if (!m) continue;
      m.bearing = h.bearing;
      cmpMarkers.push(m);
    }
    compass.update(realDt, hdgDeg, cmpMarkers);
  }
  chart.update(px, pz, hdgDeg, landmarks.discovery.charted, difficulty === 'pilot');

  const rOn = hudOn && !chart.isOpen && !endOpen;
  if (rOn !== radioOn) {
    radioOn = rOn;
    radio.setVisible(rOn);
  }
  if (welcomeIn > 0) {
    welcomeIn -= realDt;
    if (welcomeIn <= 0 && p && p.mode === 'daily' && p.state === 'underway') {
      radio.say(`Storm Passage, Coastguard. Gale eight, rising nine. Make ${plan.destName} before dark.`, 'Coastguard');
    }
  }
  radio.update(realDt);

  // Nightfall light: eased (time constant ~2.5 s) so a restart brightens gently instead of cutting.
  const target = p ? 1 - p.daylight : 0;
  dusk += (target - dusk) * (1 - Math.exp(-realDt / 2.5));
  if (Math.abs(dusk - duskShown) > 0.002 || (target === 0 && dusk < 0.002 && duskShown !== 0)) {
    duskShown = dusk < 0.002 && target === 0 ? 0 : dusk;
    applyDusk(duskShown);
  }
}
performance.mark('storm-setup-done');
requestAnimationFrame(frame);
