// Frame governor: plain node assertions against made-up screens and GPUs (bundled with esbuild).
// npx esbuild tests/governor.test.ts --bundle --platform=node --format=esm --outfile=node_modules/.cache/governor.test.mjs --log-level=warning && node node_modules/.cache/governor.test.mjs

import { FrameGovernor, fitScale, rateLadder } from '../src/render/FrameGovernor';

let fails = 0;
const check = (name: string, ok: boolean, info = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${info}`); if (!ok) fails++; };

// Fixed noise, so a failure repeats.
let seed = 1;
const rand = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/**
 * How the browser holds back callbacks while the GPU is behind:
 * queued: one frame may wait, so 20 ms of work gives a mix of single and double gaps (Chrome);
 * strict: nothing may wait, so 20 ms of work gives double gaps every time;
 * loose: the callback comes as soon as the GPU is free, not on a refresh.
 */
type Queue = 'queued' | 'strict' | 'loose';

interface Device {
  hz: number;
  /** Window moved to another screen: [second, Hz]. */
  move?: [number, number];
  /** GPU ms of a frame at full scale; the scale works on `pixels` of it (default 0.8). */
  cost: number | ((sec: number) => number);
  pixels?: number;
  queue?: Queue;
  /** Browser limit on callbacks (fps) at a given time, 0 = none. */
  cap?: (sec: number) => number;
  /** Timestamp noise, +-ms. */
  noise?: number;
  /** One-off stops: [second, ms]. */
  stalls?: [number, number][];
  timer?: boolean;
  seconds: number;
  setup?: (g: FrameGovernor) => void;
  each?: (g: FrameGovernor, sec: number) => void;
}

interface Run {
  g: FrameGovernor;
  /** Per drawn frame: time (s), true gap (ms), dt (ms), period aimed for (ms). */
  at: number[]; gap: number[]; dt: number[]; period: number[];
  /** Period changes that lasted over a second, and shorter ones (tries that failed). */
  rates: { at: number; fps: number }[]; tries: number;
  scales: { at: number; s: number }[];
}

function run(d: Device): Run {
  seed = 1;
  const g = new FrameGovernor();
  g.setLimits({ floor: 0.75, start: 1 });
  const r: Run = { g, at: [], gap: [], dt: [], period: [], rates: [], tries: 0, scales: [] };
  let t = 0;
  let free = 0;
  let last = NaN;
  g.onScale = (s) => r.scales.push({ at: t / 1000, s });
  d.setup?.(g);
  const px = d.pixels ?? 0.8;
  const stalls = [...(d.stalls ?? [])];
  const done: { at: number; ms: number }[] = [];
  while (t < d.seconds * 1000) {
    const sec = t / 1000;
    d.each?.(g, sec);
    const tick = g.begin(1000 + t + (rand() * 2 - 1) * (d.noise ?? 0));
    if (tick.render) {
      const full = typeof d.cost === 'number' ? d.cost : d.cost(sec);
      const ms = full * (1 - px + px * g.scale * g.scale);
      free = Math.max(free, t) + ms;
      if (d.timer) done.push({ at: free, ms });
      if (!Number.isNaN(last)) {
        r.at.push(sec); r.gap.push(t - last); r.dt.push(tick.dt * 1000); r.period.push(tick.period);
      }
      last = t;
    }
    while (done.length && done[0].at <= t) g.gpuSample(done.shift()!.ms);
    // Next callback.
    const hz = d.move && sec >= d.move[0] ? d.move[1] : d.hz;
    const V = 1000 / hz;
    const step = d.cap?.(sec) ? Math.round(hz / d.cap(sec)) * V : V;
    let next = (Math.floor(t / step + 1e-6) + 1) * step;
    if (stalls.length && sec >= stalls[0][0]) next = Math.ceil((t + stalls.shift()![1]) / step) * step;
    if (d.queue === 'loose') next = Math.max(next, free);
    else while (free > next + (d.queue === 'strict' ? 0.01 : V)) next += step;
    t = next;
  }
  let from = 0;
  for (let i = 1; i <= r.period.length; i++) {
    if (i < r.period.length && Math.abs(r.period[i] - r.period[from]) < 1) continue;
    const end = i < r.at.length ? r.at[i] : d.seconds;
    const fps = 1000 / r.period[from];
    if (end - r.at[from] < 1 && i < r.at.length) r.tries++;
    else if (!r.rates.length || Math.abs(r.rates[r.rates.length - 1].fps - fps) > 1) r.rates.push({ at: r.at[from], fps });
    from = i;
  }
  return r;
}

/** Share of drawn frames in [a, b) seconds that missed their slot, %. */
const lateIn = (r: Run, a: number, b: number, refresh: number) => {
  let n = 0, late = 0;
  r.at.forEach((s, i) => { if (s >= a && s < b) { n++; if (r.gap[i] > r.period[i] + refresh / 2) late++; } });
  return n ? (100 * late) / n : NaN;
};
const fpsIn = (r: Run, a: number, b: number) => r.at.filter((s) => s >= a && s < b).length / (b - a);
const sd = (v: number[]) => { const m = v.reduce((p, c) => p + c, 0) / v.length; return Math.sqrt(v.reduce((p, c) => p + (c - m) ** 2, 0) / v.length); };
const drift = (r: Run) => r.dt.reduce((p, c) => p + c, 0) - r.gap.reduce((p, c) => p + c, 0);
const near = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol;
const path = (r: Run) => `rates ${r.rates.map((x) => `${x.fps.toFixed(0)}@${x.at.toFixed(0)}s`).join(' ')} | tries ${r.tries} | scale ${r.scales.map((x) => `${x.s}@${x.at.toFixed(0)}s`).join(' ') || '1'} | drift ${drift(r).toFixed(1)} ms`;
/** The size goes up only in the same moment as the rate drops, and not again and again. */
const neverUp = (r: Run) => {
  let ups = 0;
  const ok = r.scales.every((x, i) => {
    if (x.s < (i ? r.scales[i - 1].s : 1)) return true;
    ups++;
    const k = r.at.findIndex((a) => a >= x.at - 1e-6);
    return k > 0 && r.period[k] > r.period[k - 1] + 1;
  });
  return ok && ups <= 2;
};
/** Largest size (0.01 steps) at which `full` ms, `px` of it pixels, takes at most `share` of `period`. */
const fitting = (full: number, px: number, period: number, share: number) => Math.min(1, Math.floor(100 * Math.sqrt(Math.max(0, (share * period / full - 1 + px) / px))) / 100);

// 1. Rate ladders: whole refreshes only.
{
  const fps = (hz: number, max?: number) => rateLadder(1000 / hz, max).map((n) => Math.round(hz / n)).join(',');
  check('60 Hz: 60, 30', fps(60) === '60,30', fps(60));
  check('59.94 Hz: 60, 30', fps(59.94) === '60,30');
  check('120 Hz: 60, 40, 30', fps(120) === '60,40,30', fps(120));
  check('120 Hz opted in: 120 on top', fps(120, 120).startsWith('120,60'), fps(120, 120));
  check('90 Hz: never 60', fps(90) === '90,45,30', fps(90));
  check('30 Hz: 30', fps(30) === '30');
  check('other screens stay between 24 and 90', [48, 50, 72, 75, 85, 100, 144, 165, 240].every((hz) => rateLadder(1000 / hz).every((n) => hz / n > 23.4 && hz / n < 91)));
}

// 2. Devices that keep up: every wanted slot is drawn, nothing changes, time is exact.
for (const [name, hz, cost, fps] of [['60 Hz at 10 ms', 60, 10, 60], ['120 Hz at 7 ms', 120, 7, 60], ['120 Hz at 14 ms', 120, 14, 60], ['90 Hz at 9 ms', 90, 9, 90], ['50 Hz at 12 ms', 50, 12, 50], ['59.94 Hz at 12 ms', 59.94, 12, 59.94]] as const) {
  const r = run({ hz, cost, seconds: 180 });
  check(`${name}: steady ${fps}`, r.rates.length === 1 && r.tries === 0 && r.scales.length === 0 && near(fpsIn(r, 1, 180), fps, 0.6), path(r));
  check(`${name}: nothing late, no drift`, lateIn(r, 1, 180, 1000 / hz) === 0 && Math.abs(drift(r)) < 5);
  check(`${name}: same dt every frame`, sd(r.dt.slice(120)) < 0.02, `sd ${sd(r.dt.slice(120)).toFixed(4)} ms`);
}

// 3. 60 Hz screen, 20 ms of GPU work: one step down in size holds 60; no room to shrink -> even 30.
for (const queue of ['queued', 'loose'] as const) {
  const r = run({ hz: 60, cost: 20, queue, seconds: 600 });
  check(`20 ms (${queue}): one smaller size, stays at 60`, r.scales.length === 1 && r.rates.length === 1 && near(fpsIn(r, 20, 600), 60, 0.5), path(r));
  check(`20 ms (${queue}): settled within 10 s, then never late`, r.scales[0].at < 10 && lateIn(r, 11, 600, 16.7) < 0.1);
  const f = run({ hz: 60, cost: 20, queue, seconds: 1200, setup: (g) => g.setLimits({ floor: 1 }) });
  check(`20 ms, fixed size (${queue}): even 30, no seesaw`, f.rates.length === 2 && near(f.rates[1].fps, 30, 0.1) && f.scales.length === 0 && f.tries <= 3, path(f));
  check(`20 ms, fixed size (${queue}): late under 0.5%`, lateIn(f, 11, 1200, 16.7) < 0.5, `${lateIn(f, 11, 1200, 16.7).toFixed(2)}%`);
}

// 4. 60 Hz screen, 30 ms: even 30 at full sharpness.
for (const queue of ['queued', 'strict', 'loose'] as const) {
  const r = run({ hz: 60, cost: 30, queue, seconds: 1200 });
  check(`30 ms (${queue}): even 30 at full size`, r.rates.length === 2 && near(r.rates[1].fps, 30, 0.1) && r.rates[1].at < 12 && r.scales.length === 0, path(r));
  check(`30 ms (${queue}): at most one short try, no drift`, r.tries <= 1 && lateIn(r, 13, 1200, 16.7) < 0.5 && Math.abs(drift(r)) < 40);
  check(`30 ms (${queue}): not taken for a browser limit`, !r.g.stats.capped);
}

// 5. With a GPU timer (Chrome) the same answers; a CPU that is late does not cost sharpness.
{
  const a = run({ hz: 60, cost: 20, timer: true, seconds: 300 });
  check('GPU timer, 20 ms: one smaller size, 60', a.scales.length === 1 && a.rates.length === 1 && lateIn(a, 11, 300, 16.7) < 0.1, path(a));
  const b = run({ hz: 60, cost: 30, timer: true, seconds: 900 });
  check('GPU timer, 30 ms: even 30, never tries 60', b.rates.length === 2 && b.tries === 0 && b.scales.length === 0, path(b));
  const c = run({ hz: 60, cost: 20, seconds: 60, each: (g) => g.gpuSample(5) });
  check('GPU light but frames late: 30 at full size', c.scales.length === 0 && c.rates.length === 2, path(c));
  const e = run({ hz: 60, cost: 15.9, timer: true, seconds: 120 });
  check('GPU nearly full but never late: left alone', e.scales.length === 0 && e.rates.length === 1, path(e));
}

// 6. 120 Hz screen that cannot hold 60.
{
  const r = run({ hz: 120, cost: 22, seconds: 600, setup: (g) => g.setLimits({ floor: 1 }) });
  check('120 Hz at 22 ms, fixed size: even 40', r.rates.length === 2 && near(r.rates[1].fps, 40, 0.1) && lateIn(r, 13, 600, 8.33) < 1, path(r));
  const s = run({ hz: 120, cost: 30, seconds: 600 });
  check('120 Hz at 30 ms: even 30', near(1000 / s.period[s.period.length - 1], 30, 0.1) && s.scales.length === 0 && lateIn(s, 13, 600, 8.33) < 1, path(s));
}

// 7. A browser limit of 30 (Low Power Mode, heat): no loss of sharpness, reported, and undone after.
{
  const r = run({ hz: 60, cost: 9, cap: () => 30, seconds: 120 });
  check('capped from the start: 30, full size, reported', r.rates.length === 1 && near(r.rates[0].fps, 30, 0.1) && r.scales.length === 0 && r.g.stats.capped, path(r));
  check('capped: nothing late, no offer', r.g.stats.latePct === 0 && r.g.stuckSeconds === 0 && Math.abs(drift(r)) < 5);
  let seen = false;
  const m = run({ hz: 60, cost: 9, cap: (s) => (s > 40 && s < 100 ? 30 : 0), seconds: 200, each: (g, s) => { if (s > 60 && s < 99) seen = g.stats.capped; } });
  check('capped for a minute: 60, 30, 60', m.rates.map((x) => Math.round(x.fps)).join() === '60,30,60' && seen && !m.g.stats.capped && m.scales.length === 0, path(m));
  check('capped for a minute: back at 60 within 20 s, time kept', m.rates[2].at < 120 && Math.abs(drift(m)) < 40);
  const l = run({ hz: 60, cost: 9, cap: (s) => (s < 50 ? 30 : 0), seconds: 100 });
  check('limit lifted: 60', l.rates.map((x) => Math.round(x.fps)).join() === '30,60' && !l.g.stats.capped && l.g.stats.refresh < 17, path(l));
}

// The window moves to another screen.
for (const [from, to, fps] of [[60, 120, 60], [120, 60, 60], [60, 50, 50], [120, 50, 50]] as const) {
  const r = run({ hz: from, move: [30, to], cost: 7, seconds: 90 });
  check(`${from} Hz to ${to} Hz: ${fps} within 10 s, full size`, near(fpsIn(r, 40, 90), fps, 0.5) && r.scales.length === 0 && lateIn(r, 40, 90, 1000 / to) === 0 && !r.g.stats.capped && Math.abs(drift(r)) < 60, path(r));
}

// 8. Timer noise: dt stays put while the gaps jump about.
for (const [hz, cost] of [[60, 10], [120, 7], [90, 8]] as const) {
  const r = run({ hz, cost, noise: 1, seconds: 120 });
  const s = sd(r.dt.slice(200));
  check(`${hz} Hz, noise of 1 ms: dt steady to 1%`, s < 0.01 * r.g.stats.period && Math.abs(drift(r)) < 5, `sd ${s.toFixed(3)} ms of ${r.g.stats.period.toFixed(1)}`);
  check(`${hz} Hz, noise of 1 ms: rate and size untouched`, r.rates.length === 1 && r.tries === 0 && r.scales.length === 0 && lateIn(r, 1, 120, 1000 / hz) === 0, path(r));
}
{
  const r = run({ hz: 60, cost: 30, noise: 1, seconds: 600 });
  check('30 ms with noise: still an even 30', r.rates.length === 2 && r.scales.length === 0 && lateIn(r, 13, 600, 16.7) < 0.5, path(r));
}

// 9. Hitches and a hidden tab.
{
  const r = run({ hz: 60, cost: 10, stalls: [[20, 100]], seconds: 40 });
  const i = r.gap.findIndex((g) => g > 90);
  check('100 ms hitch: one step of two frames, then normal', near(r.dt[i], 33.3, 1) && near(r.dt[i + 1], 16.7, 0.9) && r.rates.length === 1 && r.scales.length === 0, `dt ${r.dt[i].toFixed(1)}, ${r.dt[i + 1].toFixed(1)}`);
  const many = run({ hz: 60, cost: 10, stalls: [5, 9, 13, 14, 20, 21, 22, 30].map((s) => [s, 100]), seconds: 60 });
  check('scattered hitches change nothing', many.rates.length === 1 && many.scales.length === 0, path(many));
  for (const note of [true, false]) {
    let told = !note;
    const h = run({ hz: 60, cost: 10, stalls: [[20, 60000]], seconds: 120, each: (g, s) => { if (s > 70 && !told) { told = true; g.noteReset('visible'); } } });
    const j = h.gap.findIndex((g) => g > 50000);
    check(`hidden for a minute (${note ? 'told' : 'not told'}): one ordinary step`, near(h.dt[j], 16.7, 0.1) && near(h.dt[j + 1], 16.7, 0.1), `dt ${h.dt[j].toFixed(1)}`);
    check(`hidden for a minute (${note ? 'told' : 'not told'}): nothing changes`, h.rates.length === 1 && h.scales.length === 0 && h.g.stats.worst < 20, path(h));
  }
}

// 10. Slow heating over ten minutes: rare small steps down, then an even 30; never back and forth.
for (const queue of ['queued', 'strict', 'loose'] as const) {
  const r = run({ hz: 60, cost: (s) => 12 + 12 * Math.min(1, s / 600), queue, seconds: 1200 });
  const gaps = r.scales.slice(1).map((x, i) => x.at - r.scales[i].at);
  check(`heating (${queue}): size only goes down, a minute apart`, neverUp(r) && r.scales.every((x) => x.s >= 0.75) && gaps.every((g) => g >= 60), path(r));
  check(`heating (${queue}): the rate drops at most once`, r.rates.length <= 2 && r.tries <= 3);
  check(`heating (${queue}): late under 2% overall`, lateIn(r, 5, 1200, 16.7) < 2, `${lateIn(r, 5, 1200, 16.7).toFixed(2)}%`);
}
{
  const r = run({ hz: 60, cost: (s) => (s < 100 ? 24 : 11), seconds: 900, setup: (g) => g.setLimits({ floor: 1 }) });
  check('cooled down: 60 comes back once', r.rates.map((x) => Math.round(x.fps)).join() === '60,30,60', path(r));
  const load = run({ hz: 60, cost: (s) => (s % 60 < 25 ? 21 : 11), seconds: 3600, setup: (g) => g.setLimits({ floor: 1 }) });
  check('load that comes and goes for an hour: few rate changes', load.rates.length <= 8 && load.rates[load.rates.length - 1].at < 1500, path(load));
}

// The size given up for 60 comes back when 60 is given up: 30 at the sharpest size that fits.
for (const timer of [false, true]) for (const queue of ['queued', 'loose'] as const) {
  const name = `${queue}${timer ? ', GPU timer' : ''}`;
  const r = run({ hz: 60, cost: 23, pixels: 0.5, queue, timer, seconds: 600 });
  check(`23 ms, half of it pixels (${name}): 30 at full size`, r.rates.length === 2 && near(r.rates[1].fps, 30, 0.1) && r.scales.length === 2 && r.scales[0].s === 0.75 && r.g.scale === 1 && neverUp(r) && lateIn(r, 20, 600, 16.7) < 0.5, path(r));
  const h = run({ hz: 60, cost: (s) => 15 + 12 * Math.min(1, s / 600), queue, timer, seconds: 1200 });
  check(`heating to 27 ms (${name}): 30 at full size`, Math.round(h.rates[h.rates.length - 1].fps) === 30 && h.g.scale === 1 && neverUp(h) && h.tries <= 3 && lateIn(h, 700, 1200, 16.7) < 0.5, path(h));
  const x = run({ hz: 60, cost: (s) => 15 + 25 * Math.min(1, s / 900), queue, timer, seconds: 1500 });
  const most = fitting(40, 0.8, 33.33, 1.02); // (a frame may wait in the queue, so a hair over still holds)
  check(`heating to 40 ms (${name}): 30, then as sharp as fits`, near(1000 / x.period[x.period.length - 1], 30, 0.1) && x.g.scale <= most && x.g.scale >= most - 0.12 && neverUp(x) && lateIn(x, 1000, 1500, 16.7) < 0.5, `${path(x)} (fits ${most})`);
}
{
  const r = run({ hz: 60, cost: 23, pixels: 0.5, seconds: 60, setup: (g) => g.setLimits({ floor: 0.7, start: 0.8, max: 0.8 }) });
  check('never above the size it is allowed', r.scales.every((x) => x.s <= 0.8) && r.g.scale === 0.8, path(r));
}

// 11. Too slow even for 30: smallest size, then ask for the next level down.
{
  const r = run({ hz: 60, cost: 60, seconds: 60 });
  check('60 ms: floor, and stuck for over 10 s', r.g.scale === 0.75 && r.g.stuckSeconds >= 10, `${path(r)} stuck ${r.g.stuckSeconds}`);
  r.g.setLimits({ start: 1 });
  r.g.noteReset('level');
  check('new level: size as told, asks again only after new evidence', r.g.scale === 1 && r.g.stuckSeconds === 0);
}

// Slower than four frames a second: late frames, not a stopped tab.
for (const cost of [260, 300, 900]) {
  const r = run({ hz: 60, cost, pixels: 0, seconds: 90 });
  check(`${cost} ms: floor, stuck for over 10 s, longest step`, r.g.scale === 0.75 && r.g.stuckSeconds >= 10 && near(r.dt[r.dt.length - 1], 66.7, 0.1) && near(r.g.stats.fps, 1000 / cost, 0.3), `${path(r)} stuck ${r.g.stuckSeconds} fps ${r.g.stats.fps.toFixed(1)}`);
}
{
  const spikes = Array.from({ length: 30 }, (_, i): [number, number] => [3 + 4 * i, 280]);
  const r = run({ hz: 60, cost: 24, stalls: spikes, seconds: 120, setup: (g) => g.setLimits({ floor: 1 }) });
  check('24 ms with a 280 ms spike every 4 s: still helped (30)', Math.round(1000 / r.period[r.period.length - 1]) === 30, path(r));
  const q = run({ hz: 60, cost: 10, stalls: spikes, seconds: 120 });
  check('10 ms with the same spikes: nothing changes', q.rates.length === 1 && q.scales.length === 0, path(q));
}

// 12. Modes: A/B test, frozen, calm retry, 120 opt-in.
{
  const e = run({ hz: 120, cost: 7, seconds: 20, setup: (g) => g.setPace('even30') });
  check('even30 on 120 Hz', near(fpsIn(e, 2, 20), 30, 0.2) && lateIn(e, 2, 20, 8.33) === 0);
  const f = run({ hz: 60, cost: 22, seconds: 60, setup: (g) => g.setPace('free') });
  check('free: draws every callback, changes nothing', near(fpsIn(f, 5, 60), 1000 / 22, 1) && f.scales.length === 0 && f.rates.length === 1);
  const z = run({ hz: 60, cost: 22, seconds: 60, setup: (g) => { g.frozen = true; } });
  check('frozen: no change of rate or size', z.rates.length === 1 && z.scales.length === 0);
  const c = run({ hz: 60, cost: (s) => (s < 20 ? 30 : 10), seconds: 60, each: (g, s) => { g.calm = s > 25; } });
  check('calm moment: 60 is tried early', c.rates.length === 3 && c.rates[2].at < 40, path(c));
  // Read the title card for 90 s on a device that cannot hold 60 there, then play something lighter.
  const w = run({ hz: 60, cost: (s) => (s < 90 ? 20 : 11), seconds: 300, setup: (g) => g.setLimits({ floor: 1 }), each: (g, s) => { g.calm = s < 90; } });
  check('failed tries behind a menu: few, and 60 returns in play', w.tries <= 3 && w.rates.map((x) => Math.round(x.fps)).join() === '60,30,60', path(w));
  const m = run({ hz: 60, cost: 20, seconds: 1800, setup: (g) => g.setLimits({ floor: 1 }), each: (g) => { g.calm = true; } });
  check('half an hour behind a menu: three tries', m.tries === 3 && m.rates.length === 2, path(m));
  const o = run({ hz: 120, cost: 6, seconds: 60, setup: (g) => g.setLimits({ maxFps: 120 }) });
  check('120 opt-in', near(fpsIn(o, 2, 60), 120, 0.5) && o.rates.length === 1, path(o));
}

// 13. Title-card calibration.
{
  const ms = (s: number) => 4 + 16 * s * s;
  const s = fitScale(1, ms(1), 0.8, ms(0.8), 16.67, 0.7);
  check('fitScale leaves 28% headroom', ms(s) <= 12.01 && ms(s + 0.02) > 12, `${s}`);
  check('fitScale: light load -> 1, hopeless -> floor', fitScale(1, 6, 0.8, 5, 16.67, 0.7) === 1 && fitScale(1, 60, 0.8, 45, 16.67, 0.7) === 0.7);
}

// 14. Sweep: any load, any screen, uneven frame costs and noise. The promises must always hold.
{
  let runs = 0;
  const bad: string[] = [];
  let worstLate = 0;
  for (const hz of [60, 75, 90, 120]) for (const queue of ['queued', 'strict', 'loose'] as const) for (let cost = 5; cost <= 50; cost += 1.5) {
    let k = 0;
    const r = run({ hz, queue, cost: () => cost * (0.9 + 0.2 * (((k++ * 7919) % 101) / 100)), noise: 0.5, seconds: 400 });
    runs++;
    const changes = r.rates.length - 1;
    const late = lateIn(r, 340, 400, 1000 / hz);
    const done = r.g.stuckSeconds >= 10 || r.g.scale <= 0.751;
    if (!done) worstLate = Math.max(worstLate, late);
    const ok = neverUp(r) && r.scales.length <= 3 && changes <= 3 && r.tries <= 4 && (late <= 6 || done) && r.g.scale >= 0.75
      && (cost > 40 || Math.abs(drift(r)) < 200);
    if (!ok) bad.push(`${hz} Hz ${queue} ${cost} ms: late ${late.toFixed(1)}% ${path(r)}`);
  }
  check(`sweep of ${runs} devices: size never up, rate settles, time kept`, bad.length === 0, `worst late in the last minute ${worstLate.toFixed(1)}%\n${bad.join('\n')}`);
}

console.log(fails === 0 ? '\nALL PASS' : `\n${fails} FAILED`);
if (fails) process.exit(1);
