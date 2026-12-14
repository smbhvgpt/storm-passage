// Passage game-mode logic: plain node assertions (bundled with esbuild, like ocean.test.ts).
// npx esbuild tests/game.test.ts --bundle --platform=node --format=esm --outfile=node_modules/.cache/game.test.mjs --log-level=warning && node node_modules/.cache/game.test.mjs

// Minimal localStorage stub (Passage persists results).
const store = new Map<string, string>();
(globalThis as unknown as { localStorage: unknown }).localStorage = {
  getItem: (k: string) => (store.has(k) ? (store.get(k) as string) : null),
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
};

import { Passage, planPassage, slamDamage, monsterDamage, destinationCandidates, timeLimitFor, ARRIVAL_RADIUS } from '../src/game/Passage';
import { stormNumberFor, stormSeed } from '../src/game/seed';
import { bearingDeg, bearingDiff, headingToBearingDeg } from '../src/game/nav';

let fails = 0;
const check = (name: string, ok: boolean, info = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${info}`); if (!ok) fails++; };

// 1. Storm numbers.
check('storm #1 = 14 Dec 2026', stormNumberFor(new Date(2026, 11, 14, 9, 0)) === 1);
check('storm #2 = 15 Dec 2026', stormNumberFor(new Date(2026, 11, 15, 23, 59)) === 2);
check('storm #19 = 1 Jan 2027', stormNumberFor(new Date(2027, 0, 1, 12)) === 19);
check('before epoch clamps to 1', stormNumberFor(new Date(2026, 0, 1)) === 1);
check('seeds differ', stormSeed(1) !== stormSeed(2));

// 2. Plans: deterministic, in range, start yaw off course.
{
  const a = planPassage(7), b = planPassage(7);
  check('planPassage deterministic', JSON.stringify(a) === JSON.stringify(b));
  const cands = destinationCandidates().map((l) => l.id);
  check('candidates exclude skerrow', !cands.includes('skerrow') && cands.length >= 4, cands.join(','));
  const seen = new Set<string>();
  let okDist = true, okYaw = true, okLimit = true, okBearing = true, repeats = 0;
  let prev = '';
  let minOff = 999, maxOff = 0;
  for (let s = 1; s <= 400; s++) {
    const p = planPassage(s);
    seen.add(p.destId);
    if (p.destId === prev) repeats++;
    prev = p.destId;
    if (!(p.distance >= 3300 && p.distance <= 6000)) okDist = false;
    if (!(p.timeLimit >= 420 && p.timeLimit <= 900)) okLimit = false;
    const off = Math.abs(bearingDiff(headingToBearingDeg(p.startYaw), p.courseBearing));
    minOff = Math.min(minOff, off); maxOff = Math.max(maxOff, off);
    if (!(off >= 59.9 && off <= 150.1)) okYaw = false;
    if (Math.abs(bearingDiff(p.courseBearing, bearingDeg(p.dest.x - p.start.x, p.dest.z - p.start.z))) > 1e-9) okBearing = false;
  }
  check('destination 3.3-6 km', okDist);
  check('time limit 7-15 min', okLimit);
  check('start yaw 60-150 deg off course', okYaw, `${minOff.toFixed(1)}..${maxOff.toFixed(1)}`);
  check('course bearing matches', okBearing);
  check('all candidates used', seen.size === cands.length, `${seen.size}/${cands.length}`);
  check('no same destination two days running', repeats === 0, `${repeats}`);
  check('time limit formula', Math.abs(timeLimitFor(3400) - (3400 / 6.3 + 90)) < 1e-9 && timeLimitFor(9000) === 900 && timeLimitFor(100) === 420);
}

// 3. Clock, daylight, progress, arrival.
{
  const plan = planPassage(3);
  const p = new Passage(plan, 'daily', 'navigator');
  check('clock 17:00 at start', p.clockText === '17:00');
  p.update(1, 0, 0, 0);
  check('ready: clock does not run', p.elapsed === 0);
  p.start();
  const dir = { x: plan.dest.x / plan.distance, z: plan.dest.z / plan.distance };
  let mono = true, last = 0;
  // Sail toward the destination with a wiggle backwards half way.
  for (let i = 0; i < 200; i++) {
    const f = i < 100 ? i / 200 : 0.5 - (i - 100) / 400;
    p.update(0.5, dir.x * plan.distance * f, dir.z * plan.distance * f, 9);
    if (p.progress < last - 1e-12) mono = false;
    last = p.progress;
  }
  check('progress monotonic', mono && p.progress > 0.49 && p.progress < 0.51, p.progress.toFixed(3));
  check('daylight 1 in first 40%', p.daylight === 1, `t=${p.timeFraction.toFixed(2)}`);
  const ended: string[] = [];
  p.onEnd = (q) => ended.push(q.state);
  const d = plan.distance - ARRIVAL_RADIUS + 5;
  p.update(0.5, dir.x * d, dir.z * d, 9);
  check('arrives within 260 m', p.state === 'arrived' && ended.length === 1 && p.progress === 1);
  p.update(0.5, 0, 0, 9);
  check('ended state sticks, onEnd once', p.state === 'arrived' && ended.length === 1);
  const r = Passage.resultFor(3);
  check('result persisted', !!r && r.outcome === 'arrived' && r.difficulty === 'navigator');
}
{
  const plan = planPassage(4);
  const p = new Passage(plan, 'daily');
  p.start();
  while (p.elapsed < plan.timeLimit * 0.7) p.update(0.25, 10, 10, 9);
  const mid = p.daylight;
  // dt is clamped per call; step to nightfall.
  let n = 0;
  while (p.state === 'underway' && n++ < 100000) p.update(0.2, 10, 10, 9);
  check('nightfall at time limit', p.state === 'nightfall' && Math.abs(p.elapsed - plan.timeLimit) < 0.3);
  check('clock ~18:45 at nightfall', p.clockText === '18:45' || p.clockText === '18:44', p.clockText);
  check('daylight eases to 0', mid > 0 && mid < 1 && p.daylight < 0.01, `mid=${mid.toFixed(2)}`);
  check('nightfall share line', /^Nightfall, \d+\.\d nm short of /.test(p.shareText('').split('\n')[1]), p.shareText('').split('\n')[1]);
}

// 4. Damage model.
{
  check('ordinary slams are free', slamDamage(0.7) === 0 && slamDamage(0.3) === 0 && slamDamage(1.5) > 0.01 && slamDamage(1.5) < 0.013);
  check('slam damage increasing', slamDamage(0.5) < slamDamage(0.8) && slamDamage(0.8) < slamDamage(1.2) && slamDamage(1.2) < slamDamage(1.5));
  check('monster 20-35% badly', monsterDamage(0.8) >= 0.19 && monsterDamage(2.0) <= 0.35, `${monsterDamage(0.8).toFixed(3)}..${monsterDamage(2).toFixed(3)}`);
  check('monster bow-on slow is much less', monsterDamage(1.4, 2, 1) < 0.5 * monsterDamage(1.4, 10, 0));

  // Grace: a burst of three slams inside a second counts as the hardest one.
  const p = new Passage(planPassage(5), 'daily');
  p.start();
  p.addSlam(0.9); p.addSlam(0.9); p.addSlam(1.1);
  check('burst counted once (hardest)', Math.abs(1 - p.hull - slamDamage(1.1)) < 1e-9, `${(1 - p.hull).toFixed(4)}`);
  for (let i = 0; i < 5; i++) p.update(0.25, 0, 0, 9);
  p.addSlam(0.9);
  check('after grace counts again', Math.abs(1 - p.hull - slamDamage(1.1) - slamDamage(0.9)) < 1e-9);

  // Simulated 10-minute passages. Slam streams mimic the headless BoatPhysics measurements:
  // ~40 slams/min at any heading; strength grows with throttle (see the comment in Passage.ts).
  const run = (perMin: number, strength: (r: () => number) => number, seconds: number, greenPerS: number, monster?: [number, number?, number?]) => {
    const q = new Passage(planPassage(6), 'free');
    q.start();
    let x = 12345;
    const rnd = () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return (x >>> 0) / 4294967296; };
    const dt = 0.05;
    for (let t = 0; t < seconds; t += dt) {
      q.update(dt, 0, 0, 9);
      if (rnd() < (perMin / 60) * dt) q.addSlam(strength(rnd));
      if (rnd() < greenPerS * dt) q.addGreenWater(0.3);
    }
    if (monster) q.addMonsterImpact(...monster);
    return q.hull;
  };
  const careful = run(22, (r) => (r() < 0.04 ? 1.5 : 0.3 + 0.65 * r()), 600, 0);
  const average = run(41, (r) => (r() < 0.02 ? 1.5 : 0.3 + 0.85 * r()), 600, 0.05, [1.3]);
  const careless = run(42, (r) => (r() < 0.45 ? 1.5 : 0.5 + r()), 600, 6, [1.4, 12, 0.6]);
  check('careful passage keeps most hull', careful > 0.85, `${(careful * 100).toFixed(0)}%`);
  check('average passage ends ~45-85%', average > 0.45 && average < 0.85, `${(average * 100).toFixed(0)}%`);
  check('careless full-throttle founders', careless <= 0, `${(careless * 100).toFixed(0)}%`);

  const f = new Passage(planPassage(8), 'daily');
  let endState = '';
  f.onEnd = (q) => (endState = q.state);
  f.start();
  for (let i = 0; i < 2000 && f.state === 'underway'; i++) { for (let j = 0; j < 5; j++) f.update(0.25, 0, 0, 12); f.addSlam(1.5); }
  check('daily founders at hull 0', f.state === 'foundered' && endState === 'foundered' && f.hull === 0);
  check('foundered share line', /^Lost at sea/.test(f.shareText('').split('\n')[1]), f.shareText('').split('\n')[1]);
}

// 5. Share text.
{
  const plan = planPassage(3);
  const p = new Passage(plan, 'daily', 'navigator');
  p.start();
  p.note({ kind: 'whale', phase: 'start' });
  p.note({ kind: 'whale', phase: 'start' });
  p.note({ kind: 'rogue', phase: 'warn' });
  p.note({ kind: 'rogue', phase: 'start' });
  p.note({ kind: 'rogue', phase: 'end' });
  p.note({ kind: 'monster', phase: 'warn' });
  p.note({ kind: 'monster', phase: 'start' });
  p.addMonsterImpact(1.0);
  p.note({ kind: 'monster', phase: 'end' });
  p.charted('skerrow'); p.charted('skerrow'); p.charted('mara');
  p.update(582, 0, 0, 9); // dt is clamped to 0.25 per call
  for (let i = 0; i < 2327; i++) p.update(0.25, 0, 0, 9);
  p.update(0.1, plan.dest.x, plan.dest.z, 9);
  const txt = p.shareText('https://example.org/sp');
  console.log(txt);
  const lines = txt.split('\n');
  check('share: header', lines[0] === 'Storm Passage #3 ⛈');
  check('share: outcome line', lines[1] === `Made ${plan.destName} · 9:41 · navigator` || lines[1] === `Made ${plan.destName} · 9:42 · navigator`, lines[1]);
  check('share: hull bar', /^Hull [▰▱]{10} \d+%$/.test(lines[2]) && [...lines[2].matchAll(/▰/g)].length === Math.round(Math.round(p.hull * 100) / 10), lines[2]);
  check('share: encounters', lines[3] === '🐋×2  🌊 rogue survived  🌊🌊 the wall', lines[3]);
  check('share: url last, <= 6 lines', lines[lines.length - 1] === 'https://example.org/sp' && lines.length <= 6);
  check('stats', p.stats.whales === 2 && p.stats.rogues === 1 && p.stats.monster === 'survived' && p.stats.charted.length === 2);
}

// 5b. One monster wall is charged once (its hardest crest); stats and position freeze at the ending.
{
  const plan = planPassage(4);
  const p = new Passage(plan, 'daily', 'pilot');
  p.start();
  p.note({ kind: 'monster', phase: 'warn' });
  p.addMonsterImpact(1.2, 2, 1);
  p.addMonsterImpact(1.0, 2, 1);
  p.addMonsterImpact(1.6, 2, 1);
  const once = 1 - p.hull;
  check('monster: hardest crest only', Math.abs(once - monsterDamage(1.6, 2, 1)) < 1e-9, `${(once * 100).toFixed(1)}%`);
  p.note({ kind: 'monster', phase: 'warn' });
  p.addMonsterImpact(1.0, 2, 1);
  check('monster: next wall charged again', Math.abs(1 - p.hull - once - monsterDamage(1.0, 2, 1)) < 1e-9);
  p.note({ kind: 'rogue', phase: 'start' });
  for (let i = 0; i < 4000 && p.state === 'underway'; i++) p.update(0.25, 0, 0, 9);
  const card = p.shareText('');
  p.note({ kind: 'rogue', phase: 'end' });
  p.note({ kind: 'whale', phase: 'start' });
  p.charted('mara');
  p.update(0.25, 300, 300, 9);
  check('after the ending: share text unchanged', p.state === 'nightfall' && p.shareText('') === card, card.split('\n')[1]);
}

// 6. Results and streak.
{
  store.clear();
  const finish = (storm: number, arrive: boolean) => {
    const plan = planPassage(storm);
    const p = new Passage(plan, 'daily');
    p.start();
    if (arrive) p.update(0.1, plan.dest.x, plan.dest.z, 9);
    else while (p.state === 'underway') p.update(0.25, 0, 0, 9);
    return p;
  };
  finish(1, true); finish(2, true); finish(3, false); finish(4, true); finish(5, true); finish(6, true);
  check('streak counts back from current', Passage.streak(6) === 3, `${Passage.streak(6)}`);
  check('unplayed today keeps streak', Passage.streak(7) === 3);
  check('broken by a missed day', Passage.streak(8) === 0);
  finish(3, true);
  check('best result kept (retry arrives)', Passage.resultFor(3)?.outcome === 'arrived' && Passage.streak(6) === 6);
  finish(3, false);
  check('worse retry does not overwrite', Passage.resultFor(3)?.outcome === 'arrived');
  const free = new Passage(planPassage(9), 'free');
  free.start();
  for (let i = 0; i < 5000; i++) free.update(0.25, 0, 0, 9);
  for (let i = 0; i < 200; i++) { for (let j = 0; j < 5; j++) free.update(0.25, 0, 0, 9); free.addSlam(1.5); }
  check('free mode never ends', free.state === 'underway' && free.daylight === 1);
  check('free mode stores nothing', Passage.resultFor(9) === null);
}

console.log(fails === 0 ? '\nALL PASS' : `\n${fails} FAILED`);
if (fails) process.exit(1);
