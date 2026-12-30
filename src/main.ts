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
import { BoatPhysics, type BoatInput, type BoatState } from './boat/BoatPhysics';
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
import type { PerfHooks, PerfPanel, PerfPose, PerfSwitch } from './ui/PerfPanel';
import { EncounterDirector } from './encounters/EncounterDirector';
import { rogueField } from './encounters/rogueField';
import { Landmarks } from './world/Landmarks';
import { FrameGovernor } from './render/FrameGovernor';
import { GpuTimer } from './render/GpuTimer';
import { Warmup } from './render/Warmup';
import { LANDMARKS } from './world/layout';
import { currentStormNumber, makeRng, stormDateFor } from './game/seed';
import { bearingDeg, bearingDiff, headingToBearingDeg } from './game/nav';
import { Passage, planPassage, type Difficulty, type Outcome } from './game/Passage';
import { PassageUi } from './ui/PassageUi';
import { Compass, type CompassMarker } from './ui/Compass';
import { Chart } from './ui/Chart';
import { Radio, radioPhrase } from './ui/Radio';
import { ChartButton, StartCard } from './ui/StartCard';
import {
  PerfWatch, QUALITY, QUALITY_NAMES, QualityPicker, forgetScale, loadQuality, loadScale, probeDevice, recommendQuality,
  saveQuality, saveScale, showNote, showToast, type QualityLevel,
} from './ui/Quality';

performance.mark('storm-boot');
const params = new URLSearchParams(location.search);
/**
 * ?fixed=1 (or storm.fixed = true): nothing moves or draws until storm.step() is called, and the CPU
 * sea is solved in step instead of in the worker, so the same steps give the same pictures.
 */
let fixedStep = params.has('fixed');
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
  // (No depth or stencil on the canvas: only full-screen passes draw to it. Post.hdr has its own.)
  renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance', depth: false, stencil: false });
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
// Reading a program's status back waits for the driver: only while developing or testing.
renderer.debug.checkShaderErrors = import.meta.env.DEV || fixedStep;

// --- Frame pacing: which animation frames are drawn, the time step, the render scale ---
const governor = new FrameGovernor();
const newGpuTimer = (): GpuTimer => {
  const g = new GpuTimer(renderer.getContext() as WebGL2RenderingContext);
  g.onSample = (ms) => governor.gpuSample(ms);
  return g;
};
let gpuTimer = newGpuTimer();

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
cpu.sync = fixedStep;
const ocean = new OceanMesh(sim, Q.oceanPatch);
ocean.mesh.renderOrder = 20;
scene.add(ocean.mesh);
const wake = new Wake(renderer);
// The foam history is pre-warmed up to here (boot()), so the sea starts mid-storm, not freshly calm.
const START_TIME = 40;

// --- Sky & weather ---
lighting.windDir.value.set(WIND_DIR.x, WIND_DIR.z);
lighting.windSpeed.value = WIND_SPEED;
const sky = new Sky();
scene.add(sky.mesh);
const env = new EnvCapture(Q.envSize);
env.cubeMs = Q.envMs;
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
boat.setEnvMap(env.reflectionTexture, 1);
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
const encounters = new EncounterDirector(scene, {
  ocean: cpu, spray, boatLength: boat.dims.length, boatBeam: boat.dims.beam, seed: plan.seed, landmarks: LANDMARKS,
});
encounters.hold = true; // clocks start when the helm is taken
const halos = new LampHalos(scene, boat);
// Fixed open-world landmarks: lighthouses, a wreck, a platform, sea stacks (beams/glare on FX_LAYER).
const landmarks = new Landmarks(scene, { sim, ocean: cpu, spray, envMap: env.reflectionTexture });
const teleTmp = new THREE.Vector3();
toFxLayer(halos.mesh);
// Lights on both layers: with another number of lights in the FX pass than in the main one, three.js
// would look up the program of every lit material again in each of them.
scene.traverse((o) => {
  if ((o as THREE.Light).isLight) o.layers.enable(FX_LAYER);
});

// --- Camera, post, audio, UI ---
const rig = new CameraRig(camera, canvas);
rig.yaw = startYaw + Math.PI + 0.45;
const post = new Post(renderer, 1, 1);
scene.add(post.backdrop);
post.glow.scene.add(halos.mesh, rain.beam); // drawn at half resolution (GlowPass)
renderer.shadowMap.autoUpdate = false; // drawn when boat.syncShadows() asks for it
const warmup = new Warmup(renderer, scene, camera, post, ocean);
const audio = new StormAudio();
const settings = new Settings({
  quality: (l) => {
    saveQuality(l);
    forgetScale(l); // picked by hand: from full size again
    applyQuality(l);
  },
  sound: (on) => audio.setMuted(!on),
  lightning: (on) => {
    lightning.auto = on;
  },
  encounters: (on) => {
    encounters.enabled = on;
  },
  speedTest: () => void openPerf(true),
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
const stormDate = stormDateFor(storm).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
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
/** While a test runs, what it must give back afterwards. The passage, encounters and chart stand still. */
let testRun: {
  boat: BoatState;
  time: number;
  view: { yaw: number; pitch: number; distance: number };
  autopilot: BoatInput | null;
  heading: number | null;
  scale: number;
  rogue: number;
  monster: number;
} | null = null;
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
    freeDusk = 0;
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
      freeDusk = 1 - p.daylight;
      beginPassage('free'); // the boat stays where it is, and so does the hour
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
landmarks.discovery.onApproach = (i) => {
  if (!testRun) passage?.charted(landmarks.defs[i].id);
};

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

// Nightfall: the 17:00 light holds for the first 40% of the clock, then eases down to a blue, near-dark
// dusk at 18:45. The brightness falls by equal ratios (even steps to the eye) and stops where the crests
// and the boat still read by the sky alone. Lerps from the 17:00 values; exposure is untouched.
const NIGHT_LIGHT = 0.19; // sky light left at nightfall
const NIGHT_SUN = 0.04; // the low sun's break in the cloud goes first
const dayZenith = lighting.skyZenith.value.clone();
const dayHorizon = lighting.skyHorizon.value.clone();
const dayFog = lighting.fogColor.value.clone();
const daySun = lighting.sunColor.value.clone();
const dayHemi = hemi.intensity;
// The rain and the glow round the lamps are tuned against a daylight sky. Against a dark one the same
// light reads as a downpour and a white-out, so both ease back with the sky: the weather stays the same.
const dayRain = { lamp: rain.lampGain, flood: rain.floodGain, cap: rain.lampStreakCap };
const dayHalo = { sigma: halos.sigma, floor: halos.sigmaFloor };
const duskTint = new THREE.Color();
let dusk = 0;
let duskShown = 0;
/** Free sail has no clock: it keeps the light it began with (after a passage, that of the ending). */
let freeDusk = 0;
function applyDusk(k: number): void {
  const dim = Math.pow(NIGHT_LIGHT, k);
  duskTint.setRGB((1 - 0.28 * k) * dim, (1 - 0.08 * k) * dim, (1 + 0.16 * k) * dim);
  lighting.skyZenith.value.copy(dayZenith).multiply(duskTint);
  lighting.skyHorizon.value.copy(dayHorizon).multiply(duskTint);
  lighting.fogColor.value.copy(dayFog).multiply(duskTint);
  lighting.sunColor.value.copy(daySun).multiplyScalar(Math.pow(NIGHT_SUN, k));
  hemi.intensity = dayHemi * dim;
  const wet = 1 - 0.65 * k;
  rain.lampGain = dayRain.lamp * wet;
  rain.floodGain = dayRain.flood * wet;
  rain.lampStreakCap = dayRain.cap * wet;
  const glow = 1 - 0.4 * k;
  halos.sigma = dayHalo.sigma * glow;
  halos.sigmaFloor = dayHalo.floor * glow;
}

// Size of the canvas: window x pixel ratio, within the level's pixel budget. At Ultra ~2.1 MP (1080p)
// of HDR + 4x MSAA is what the post chain and spray can afford; beyond that, the soft storm image
// hides the difference far better than the GPU hides the cost. The canvas keeps this size: when the
// governor lowers the render scale, only Post's internal targets get smaller.
let canvasW = 0;
let canvasH = 0;
/** Earliest time (performance.now()) the canvas may take that size; 0 = it has it. */
let sizeDue = 0;
canvas.style.width = '100vw';
canvas.style.height = '100vh';
const portrait = (): boolean => window.innerHeight > window.innerWidth;

/**
 * Works out the canvas size. The view follows at once (camera aspect; CSS stretches the canvas); the
 * targets are re-allocated by applySize() at the start of a drawn frame, because resizing clears the
 * canvas. `dragging`: wait until the window has kept its size for a moment, unless it was turned.
 */
function resize(dragging = false): void {
  // Re-read the pixel ratio each time: moving to another monitor or zooming changes it.
  const dpr = Math.min(window.devicePixelRatio || 1, Q.dprCap);
  const cssW = Math.max(window.innerWidth * dpr, 1);
  const cssH = Math.max(window.innerHeight * dpr, 1);
  const budget = Math.min(1, Math.sqrt(Q.pixelBudget / (cssW * cssH)));
  // One uniform scale for both axes (with a small minimum size) so the aspect ratio is kept.
  const sc = Math.max(budget, 320 / cssW, 200 / cssH);
  const w = Math.max(1, Math.round(cssW * sc));
  const h = Math.max(1, Math.round(cssH * sc));
  const turned = w > h !== canvas.width > canvas.height;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  canvasW = w;
  canvasH = h;
  if (w === canvas.width && h === canvas.height) sizeDue = 0;
  else sizeDue = performance.now() + (dragging && !turned && !fixedStep ? 120 : 0);
}

function applySize(): void {
  if (sizeDue === 0 || performance.now() < sizeDue) return;
  sizeDue = 0;
  renderer.setSize(canvasW, canvasH, false);
  post.setSize(canvasW, canvasH);
  governor.noteReset('resize');
}
window.addEventListener('resize', () => resize(true));
window.addEventListener('orientationchange', () => resize());
// devicePixelRatio changes (dragging between displays) don't always fire 'resize'.
const watchDpr = (): void => {
  matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener('change', () => {
    resize();
    watchDpr();
  }, { once: true });
};
watchDpr();

/** The start-up work is done (see boot()). */
let booted = false;
/** When the level was applied: a scale step soon after is this device's own, one much later is heat. */
let levelAt = 0;
const OWN_SCALE_MS = 120000;
let scaleByHand = false;
governor.onScale = (s) => {
  post.setInternalScale(s);
  if (!scaleByHand && !testRun && performance.now() - levelAt < OWN_SCALE_MS) saveScale(qLevel, portrait(), s);
};
/**
 * Sets the governor's scale range from code (nothing is remembered for the next visit). `max`: the
 * largest it may go back to when it gives up a frame rate (left out = as before).
 */
function setScale(floor: number, start: number, max?: number): void {
  scaleByHand = true;
  governor.setLimits({ floor, start, max });
  scaleByHand = false;
}

const perfWatch = new PerfWatch();
/**
 * Applies a graphics quality level. Everything is live (no reload): post features and MSAA, ocean
 * FFT resolution (the foam carries over) and mesh density, wave shadowing, spray and rain counts,
 * env-map refresh, lamp-shadow size, pixel budget and the floor of the render scale.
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
  sim.setResolution(Q.fftSize);
  ocean.setPatchRes(Q.oceanPatch);
  ocean.setDefines({ waveShadow: Q.waveShadow });
  spray.density = Q.spray;
  rain.density = Q.rain;
  env.setSize(Q.envSize);
  env.cubeMs = Q.envMs;
  boat.setShadowSize(Q.shadowSize);
  levelAt = performance.now();
  setScale(Q.resFloor, loadScale(l, portrait()), 1);
  governor.noteReset('level');
  resize();
  if (booted) warmup.restart();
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

/** Parts of the frame that can be switched off (speed test, storm.effect()); true = as the level has them. */
const effects: Record<PerfSwitch, boolean> = {
  halos: true, beam: true, sky: true, sea: true, spray: true, post: true, sim: true, refresh: true,
};
const beamScatter = rain.beamScatter;
/** Post settings while the extras are switched off. */
let postKept: Partial<typeof post.settings> | null = null;
function setEffect(e: PerfSwitch, on: boolean): void {
  if (effects[e] === on) return;
  effects[e] = on; // sim and refresh: read by run() and draw()
  if (e === 'halos') halos.mesh.visible = on;
  else if (e === 'sky') sky.mesh.visible = on;
  else if (e === 'sea') ocean.mesh.visible = on;
  else if (e === 'spray') spray.mesh.visible = rain.object.visible = on;
  else if (e === 'beam') {
    rain.beamScatter = on ? beamScatter : 0;
    rain.update(0, camera); // it decides whether the beam shows
  } else if (e === 'post') {
    const ps = post.settings;
    if (postKept) {
      Object.assign(ps, postKept);
      postKept = null;
    } else {
      postKept = { ...ps };
      ps.bloom = ps.fxaa = ps.motionBlur = ps.dof = ps.flashCurtains = ps.drops = ps.halation = false;
      ps.fogStructure = ps.lampGlare = 0;
    }
  }
}

/** Camera poses for image comparisons: the everyday view, close up, looking into the searchlight, far off. */
const VIEWS = {
  chase: { bearing: 0.3, pitch: 0.15, distance: 24 },
  close: { bearing: 0.3, pitch: 0.15, distance: 9 },
  bow: { bearing: 2.9, pitch: 0.15, distance: 24 },
  far: { bearing: 0.3, pitch: 0.2, distance: 80 },
} satisfies Record<string, PerfPose>;
type ViewName = keyof typeof VIEWS;
const heldView = { yaw: 0, pitch: 0, distance: 0 };
/** Holds the camera at a pose measured from the heading of the start (null = the player's view again). */
function holdView(p: PerfPose | null): void {
  if (p) {
    heldView.yaw = plan.startYaw + Math.PI + p.bearing;
    heldView.pitch = p.pitch;
    heldView.distance = p.distance;
  }
  rig.held = p ? heldView : null;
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
  /** false = the governor keeps the frame rate and the render scale as they are. */
  get autoRes() {
    return !governor.frozen;
  },
  set autoRes(on: boolean) {
    governor.frozen = !on;
  },
  governor,
  // --- Speed test and image comparisons ---
  /** Opens the speed panel (as ?perf=1); true = with the test's start card. */
  speedTest(test = false) {
    void openPerf(test);
  },
  get perf() {
    return perf;
  },
  /** Fixed-step mode (as ?fixed=1): the game stands still between calls of step(). */
  get fixed() {
    return fixedStep;
  },
  set fixed(on: boolean) {
    fixedStep = cpu.sync = on;
    if (on) return;
    governor.noteReset('visible');
    if (!booted && !compiled) compileFirst(); // loaded with ?fixed=1 and never stepped: boot() waits for it
  },
  /**
   * Runs and draws n frames of dt seconds at once; returns the scene clock. The same calls after the
   * same page load give the same frames (a few cosmetic draws use Math.random: seed that first).
   */
  step(n = 1, dt = 1 / 60) {
    if (!fixedStep) debug.fixed = true;
    while (!booted) boot(true);
    for (let i = 0; i < n; i++) {
      clock += dt * 1000;
      run(clock, dt);
    }
    return debug.simTime;
  },
  /** Holds the camera at a named pose (views) or a given one, from the heading of the start; null = the player's again. */
  view(v: ViewName | PerfPose | null) {
    holdView(typeof v === 'string' ? VIEWS[v] : v);
  },
  views: VIEWS,
  /** Fixed camera path through all the views, 6 s each (3 s still, 3 s moving): the pose at t seconds. */
  path(t: number) {
    const names = Object.keys(VIEWS) as ViewName[];
    const k = Math.max(0, t) / 6;
    const a = VIEWS[names[Math.floor(k) % names.length]];
    const b = VIEWS[names[(Math.floor(k) + 1) % names.length]];
    const f = THREE.MathUtils.smoothstep(k % 1, 0.5, 1);
    const mix = THREE.MathUtils.lerp;
    holdView({ bearing: mix(a.bearing, b.bearing, f), pitch: mix(a.pitch, b.pitch, f), distance: mix(a.distance, b.distance, f) });
  },
  /** Switches one part of the frame off or back on: halos, beam, sky, sea, spray, post, sim, refresh. */
  effect(e: PerfSwitch, on: boolean) {
    setEffect(e, on);
  },
  effects,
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
    return governor.scale;
  },
  /** Sets the render scale (fraction of the canvas size). The governor may still lower it to the level's floor. */
  setRes(s: number) {
    setScale(Math.min(Q.resFloor, s), s, s);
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

// --- Speed test (?perf=1, or from the settings menu): loaded only when asked for ---
let perf: PerfPanel | null = null;
/** The speed test holds the loop still (it draws by itself through renderOnce). */
let held = false;
/** Clock (ms) of frames that no animation frame asked for: fixed steps and the test's own. */
let clock = 0;
const pixel = new Uint8Array(4);

const perfHooks: PerfHooks = {
  info: () => ({ quality: QUALITY_NAMES[qLevel], width: post.renderWidth, height: post.renderHeight, gpuMs: gpuTimer.ms }),
  stats: () => governor.stats,
  session(on) {
    if (on) {
      testRun = {
        boat: physics.save(),
        time: debug.simTime,
        view: { yaw: rig.yaw, pitch: rig.pitch, distance: rig.distance },
        autopilot: debug.autopilot,
        heading: debug.holdHeading,
        scale: governor.scale,
        rogue: rogueField.b.x,
        monster: rogueField.monster.b.x,
      };
      // The same sea, boat and heading every time, without a rogue wave left standing in it.
      rogueField.b.x = rogueField.monster.b.x = 0;
      lightning.auto = false;
      chart.close();
      debug.simTime = START_TIME;
      cpu.jump(START_TIME);
      post.lens.clear();
      placeAtStart();
    } else if (testRun) {
      const was = testRun;
      testRun = null;
      rogueField.b.x = was.rogue;
      rogueField.monster.b.x = was.monster;
      lightning.auto = settings.values.lightning;
      debug.autopilot = was.autopilot;
      debug.holdHeading = was.heading;
      debug.simTime = was.time;
      cpu.jump(was.time);
      physics.restore(was.boat);
      fwd.set(0, 0, 1).applyQuaternion(physics.quaternion);
      rig.setView(was.view);
      rig.snap();
      // A step down for the test's dearest view is not the player's (still behind the test's cover).
      setScale(Q.resFloor, was.scale);
    }
  },
  hold(on) {
    held = on;
    if (!on) governor.noteReset('visible');
  },
  renderOnce() {
    // Every pass of a normal frame, with the scene's clock standing still.
    clock += 1000 / 60;
    applySize();
    if (effects.sim) sim.update(debug.simTime, 0);
    ocean.update(camera);
    draw(clock, 0);
  },
  readback() {
    const gl = renderer.getContext();
    renderer.setRenderTarget(null);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
  },
  switches: Object.fromEntries((Object.keys(effects) as PerfSwitch[]).map((e) => [e, (on: boolean) => setEffect(e, on)])),
  scale: { get: () => governor.scale, set: (s) => post.setInternalScale(s) },
  pace: (mode) => governor.setPace(mode),
  autopilot(on) {
    debug.autopilot = on ? { throttle: START_THROTTLE, rudder: 0 } : null;
    debug.holdHeading = on ? plan.startYaw : null;
  },
  camera: holdView,
  flash() {
    if (!settings.values.lightning) return false;
    lightning.trigger({ distance: 2600, cloudToGround: true });
    return true;
  },
};

async function openPerf(test: boolean): Promise<void> {
  try {
    const m = await import('./ui/PerfPanel');
    perf ??= new m.PerfPanel(perfHooks);
    perf.open(test);
  } catch (e) {
    console.warn('speed test not loaded', e);
    showNote('The speed test could not be loaded.');
  }
}

// --- Start-up, page events ---
/** The first frame's shaders are ready (or have been waited for long enough). */
let compiled = false;
let audioReady = false;
/**
 * Start-up work spread over animation frames before the first drawn one: the sea's foam history and
 * the sounds, while the driver compiles. Returns true once the scene can be drawn. `now`: all at once.
 */
function boot(now = false): boolean {
  let warm = false;
  for (let i = 0; !warm && (now || i < 4); i++) warm = sim.prewarmStep(START_TIME);
  if (!now) {
    prepareAudio();
    if (!warm || !compiled) return false;
  }
  booted = true;
  warmup.restart();
  return true;
}
function compileFirst(): void {
  compiled = false;
  const done = (): void => {
    compiled = true;
  };
  try {
    warmup.compile().then(done, done);
  } catch {
    done(); // the first frame then compiles what it needs, as without a warm-up
  }
}
/** Makes the sounds in small slices up to the start (what is missing by then, audio.start() makes). */
function prepareAudio(): void {
  if (!audioReady) audioReady = audio.prepare(performance.now() + 3);
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') governor.noteReset('visible');
});
// The browser may take the GPU away (long in the background, driver reset) and give it back empty.
// three.js uploads everything again by itself; what was only ever drawn on the GPU starts over here.
let contextLost = false;
canvas.addEventListener('webglcontextlost', () => {
  contextLost = true;
});
canvas.addEventListener('webglcontextrestored', () => {
  contextLost = false;
  gpuTimer = newGpuTimer();
  env.invalidate();
  boat.invalidateShadows();
  spray.reset();
  post.reset();
  if (booted) sim.prewarm(debug.simTime, 24);
  booted = false; // the programs are gone too: through boot() again
  compileFirst();
  governor.noteReset('context');
});

let firstFrameDone = false;
let secondAt = 0;
let cappedNoted = false;
function frame(now: number): void {
  requestAnimationFrame(frame);
  if (fixedStep || held || contextLost) return;
  if (!booted && !boot()) return;
  // Behind a menu a faster rate may be tried: a stumble there spoils nothing.
  governor.calm = !testRun && (!controls.started || picker.open || pui.endOpen || settings.isOpen || debug.paused);
  // Not every animation frame is drawn: an even rate looks smoother than a higher uneven one.
  const tick = governor.begin(now);
  if (!tick.render) return;
  if (!firstFrameDone) performance.mark('storm-frame1-start');
  clock = now;
  run(now, tick.dt);
  if (!firstFrameDone) {
    firstFrameDone = true;
    performance.mark('storm-first-frame');
    document.body.classList.add('drawn');
  }
  perf?.frame(now);
  // Left-over preparations, a little per frame. The timing of these frames says nothing.
  let busy = warmup.step();
  if (!controls.started && !audioReady) {
    prepareAudio();
    busy = true;
  }
  if (busy) governor.noteReset('resize');
  if (now - secondAt >= 1000) {
    secondAt = now;
    everySecond();
  }
}

/** Frame-rate readout, and an offer or a note when the device cannot keep up. */
function everySecond(): void {
  const st = governor.stats;
  debug.fps = st.fps;
  hud.setFps(st.fps, `${QUALITY_NAMES[qLevel].toUpperCase()}  ·  ${Math.round(st.scale * 100)}%`);
  if (perf?.running) return;
  const playing = controls.started && !picker.open && !debug.paused;
  if (st.capped) {
    if (playing && !cappedNoted) {
      cappedNoted = true;
      showNote('Your device is limiting this page to 30 fps (Low Power Mode or heat).');
    }
  } else if (perfWatch.sample(governor.stuckSeconds, qLevel, playing)) offerLowerQuality();
}

/** One drawn frame: everything moves on by realDt seconds, then it is drawn. `now`: ms, for refreshes on a timer. */
function run(now: number, realDt: number): void {
  applySize();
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
  if (effects.sim) sim.update(t, dt);
  // Rogue-wave parameters for time t must be set before physics, camera and the ocean mesh sample them.
  // (The passage stands still during a speed test: no clock, damage, encounters or chart.)
  const voyage = testRun ? null : passage;
  if (!testRun) {
    encounters.hold = !controls.started || pui.endOpen;
    encounters.setPassageProgress(voyage && voyage.mode === 'daily' ? voyage.progress : null);
    // Heading from the previous frame's bow vector (fwd is refreshed after the physics step).
    encounters.update(dt, t, camera, physics.position, physics.velocity, Math.atan2(fwd.x, fwd.z));
  }

  // Boat
  if (dt > 0) {
    physics.step(dt, input);
    const hit = landmarks.repel(physics.position, physics.velocity, dt); // inward speed m/s, 0 = no contact
    if (hit > 0) voyage?.addRock(hit, landmarks.struck);
    if (hit > 0.8) {
      rig.impulse(Math.min(1.5, hit / 6));
      audio.slam(Math.min(1.5, hit / 5), Math.atan2(physics.position.x - camera.position.x, physics.position.z - camera.position.z));
      spray.emit('slam', physics.position, physics.velocity, Math.min(2, hit / 4));
    }
  } else {
    // Paused: the last step's blows are not struck again on every frame.
    physics.slams.length = 0;
    physics.greenWater.length = 0;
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
    voyage?.addSlam(s.strength);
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
    voyage?.addGreenWater(total);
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
    if (!testRun && wakeSlams.length < wakeSlamPool.length) {
      const ws = wakeSlamPool[wakeSlams.length];
      ws.world.copy(e.world);
      ws.strength = e.strength;
      wakeSlams.push(ws);
    }
  }
  if (!testRun && encounters.monsterImpact > 0) {
    const mi = encounters.monsterImpact;
    rig.impulse(mi * 0.9);
    audio.slam(Math.min(1.5, mi), Math.atan2(physics.position.x - camera.position.x, physics.position.z - camera.position.z));
    audio.greenWater(Math.min(1.5, mi));
    post.lens.addSplash(mi * 0.8);
    if (voyage) {
      // bowOn: cosine between the bow and the way the wall comes from (head-on = 1). Measured against
      // the wave's travel, not the hazard bearing (that is the group's middle, down-sea once past).
      const bowOn = Math.cos((bearingDiff(encounters.monsterFrom, headingToBearingDeg(Math.atan2(fwd.x, fwd.z))) * Math.PI) / 180);
      voyage.addMonsterImpact(mi, physics.speed, bowOn);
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
  landmarks.update(dt, t, camera, physics.position, rain.intensity, post.renderHeight);
  // Passage clock and endings after charting (so a mark charted on arrival makes the end card).
  voyage?.update(dt, physics.position.x, physics.position.z, physics.speed);
  spray.update(dt, camera, boatInfo);

  // Render (a frozen frame freezes the camera too: gain loop, lens drops, motion blur)
  draw(now, debug.paused ? 0 : realDt);
  gpuTimer.end();

  // Sound & HUD
  audioParams.rain = rain.intensity;
  audioParams.throttle = input.throttle;
  audioParams.boatSpeed = Math.abs(physics.speed);
  audioParams.propOut = 1 - physics.propImmersion;
  audioParams.cameraYaw = rig.yaw;
  audioParams.cameraHeight = camera.position.y - cpu.heightAt(camera.position.x, camera.position.z);
  audioParams.cameraDistance = rig.distance * 1.25; // audio tuned for ~38 m at the old 32 deg lens
  const ma = encounters.monsterAudio;
  audio.setMonster(testRun ? 0 : ma.roar, testRun ? 0 : ma.crash, ma.bearing);
  audio.update(realDt, audioParams);
  hudState.speed = physics.speed;
  hudState.heading = Math.atan2(fwd.x, fwd.z);
  hudState.throttle = input.throttle;
  hudState.rudder = input.rudder;
  hud.update(realDt, hudState);
  if (!testRun) updatePassageUi(realDt, hudState.heading);
}

/** Every pass of a frame, from the sky's reflections to the canvas. */
function draw(now: number, postDt: number): void {
  // Sky cubemap and reflections: a small job at a time, before the HDR target is bound.
  if (effects.refresh) env.step(renderer, now, camera.position, lighting.flashSky.value);
  boat.syncShadows(renderer);
  renderer.setRenderTarget(post.hdr);
  renderer.setClearColor(0x000000, 1);
  renderer.clear(true, true, true);
  postOpts.flash = lightning.flashLevel;
  postOpts.rain = rain.intensity;
  postOpts.focus = rig.focusDistance;
  // Opaque world -> motion blur + depth of field -> depth-less FX on top -> lamp glow -> bloom/exposure/lens.
  camera.layers.set(0);
  renderer.render(scene, camera);
  post.renderPre(postDt, camera, postOpts);
  camera.layers.set(FX_LAYER);
  renderer.setRenderTarget(post.hdr);
  renderer.clear(true, false, false); // the backdrop repaints the colour: spares tile GPUs reading it back
  renderer.render(scene, camera);
  camera.layers.set(0);
  post.glow.render(renderer, camera);
  post.render(postDt, camera, postOpts);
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
  const target = !p ? 0 : p.mode === 'free' ? freeDusk : 1 - p.daylight;
  dusk += (target - dusk) * (1 - Math.exp(-realDt / 2.5));
  if (Math.abs(dusk - duskShown) > 0.002 || (target === 0 && dusk < 0.002 && duskShown !== 0)) {
    duskShown = dusk < 0.002 && target === 0 ? 0 : dusk;
    applyDusk(duskShown);
  }
}
applySize();
if (!fixedStep) compileFirst();
if (params.has('perf')) void openPerf(false);
performance.mark('storm-setup-done');
requestAnimationFrame(frame);
