# Storm Passage

**Play it:** https://smbhvgpt.github.io/storm-passage/

Pilot a 14 m steel fishing boat through an evening gale. Everything — the sea, the boat, spray, rain, lightning, sound — is generated at runtime; there are no external assets.

```bash
npm install
npm run dev        # http://localhost:5317
```

```bash
npm run build      # typecheck + production bundle in dist/
```

Needs a browser with WebGL 2 and `EXT_color_buffer_float` (current Chrome, Edge, Firefox or Safari on a recent GPU). The page explains if they are missing. First frame appears in about 1.5 s.

## Share it (free hosting)

The game is a static site: the host only serves ~1 MB of files once; everything runs on each player's own GPU/CPU.

```bash
npm run build      # produces dist/
```

- **Netlify Drop** — drag the `dist` folder onto https://app.netlify.com/drop → you get a `*.netlify.app` link.
- **Cloudflare Pages** — `npx wrangler pages deploy dist` (or upload `dist` in the dashboard) → `*.pages.dev`, no bandwidth cap.
- **GitHub Pages** (used for the link above) — every push to `main` rebuilds and redeploys via `.github/workflows/pages.yml`.

## Comfort

The image and sound are tuned for long sessions: ~5 pm light under heavy overcast (a daily passage ends in a slow, still readable dusk), lightning as single soft flashes (no strobing; softer still if your system asks for reduced motion, or switch it off in the gear menu), light rain that stays off the lens, and a smooth wind-and-sea sound without sharp clicks or whistles.

## The daily passage

Every day brings a new storm, the same for every player: **Storm Passage #N** (#1 was 14 December 2026; `?storm=N` replays another). The start card shows today's orders: *make <lighthouse> before nightfall*, 3–6 km away. The boat starts pointing well off the course, so you have to find your way.

- **Start today's passage** (or click anywhere on the card): the clock runs from 17:00 to nightfall at 18:45, about 7–15 minutes of play depending on the distance. The light holds for the first 40% of the clock, then slowly falls to a dark blue dusk by 18:45, when the lamps and lighthouses take over.
- **Hull:** hard slams into the sea, green water on deck, the monster crest and rocks wear the hull down. Ordinary slams cost nothing; driving flat out into head seas can sink you. Ease the throttle into the seas. Striking rocks, the wreck or the platform costs more the faster you hit: a nudge is free, 6 knots about 4%, full speed about half the hull. The gauge at the top turns amber below 60% and red below 30%, and a short message says what cost you hull and what to do.
- **Endings:** you arrive within 260 m of the light, you are caught by nightfall, or you founder. The end card shows your time, the hull, the slams, what you met at sea and the marks you charted. **Copy result** gives a short, Wordle-style text to share. Your best result per storm and your streak of arrivals are kept in the browser.
- **Free sail:** no orders and no clock, with the same sea, compass and chart. Choose it on the start card or on the end card, where it keeps the boat where it is.
- **Pilot / Navigator** (toggle on the start card): *Pilot* is the default. The compass shows the live bearing and distance to the light, and the chart marks your position and track. *Navigator* shows only the plotted course from the start. The chart has no "you are here", so you fix your position by identifying lighthouses by their flash patterns (the chart lists each light's characteristic).

**Compass ribbon** (top centre): your heading, the destination (or the course in Navigator), the bearings of the marks you have charted, and warning triangles for approaching heavy seas.

**Chart** (M, or the map button under the gear): a paper chart of the approaches with every light, the pencilled course, and, in Pilot, your position and track.

**Radio:** a quiet VHF line at the lower left. The Coastguard calls at the start and warns of heavy sets and exceptional seas before they arrive. Whales announce themselves with a blow a few seconds before they surface, and the first one is guaranteed ahead of the bow in the first minute or so. The rhythm of encounters is seeded by the day's storm.

## Controls

| Input | Action |
| --- | --- |
| Click / tap | Take the helm (starts sound) |
| W / S or ↑ / ↓ | Throttle — hold to move the lever (stop → full in 1 s); it stays where you leave it |
| A / D or ← / → | Wheel to port / starboard (springs back when released) |
| X | Stop engine |
| Left-drag | Orbit around the boat (it always stays centred; the camera turns with the boat when you steer) |
| R | Reset the camera behind the boat |
| Wheel / pinch | Zoom |
| Touch (phones, iPad) | Left stick: throttle and wheel · drag: look · pinch: zoom |
| M | Chart (Esc closes it) |
| H | Instruments (HUD, compass, orders, radio) |
| Gear (top left) | Graphics, sound, lightning flashes (photosensitivity), encounters, instruments, frame rate, speed test |

Encounters (toggle in settings): whales surfacing and breaching near the boat, bioluminescent jellyfish and glowing plankton in the wake, and occasional rogue waves (12–16 m) that the boat has to ride.

**Monster waves:** on a passage, at most once, in deep water between halfway and four-fifths of the way. In free sail the first comes 5–7 minutes in, then one every 10–14 minutes. A 30–37 m wall builds on the horizon about 1.5 km off, takes about 90 s to arrive, and lifts the boat over its crest. The camera widens to frame it.

**Open world:** the sea has fixed landmarks 1.5–6 km from the start: six lighthouses, each with its own tower and light pattern (Skerrow, Duncarrow, Varra Ness, Black Sgeir, Corran Spit, Kilbrannan), plus the Old Mara sea stacks and arch, the wreck of the Hesper, and the abandoned Brenna Alpha gas platform. Their lights show from several kilometres away. Coming within 450 m charts the landmark (remembered between visits).

**Graphics:** on first play a picker offers Low / Medium / High / Ultra, with a recommendation for the device. Change it later in the gear menu. That menu also has a frame-rate readout. Ultra adds 4x anti-aliasing, which is costly; High and below are much faster.

**Frame rate:** the game draws at an even 60, 40 (120 Hz screens) or 30 frames per second, never in between, because an even rate looks smoother than a higher uneven one. If a device cannot hold 60, it first renders slightly smaller (never below 75% of the level's size, 70% on Low), then drops to the next even rate. The size never goes back up during play, so the sharpness does not breathe. If even that is too slow for 10 seconds, it offers to step down one level. If the device itself limits the page to 30 (Low Power Mode, heat), it says so once and changes nothing.

**Speed test:** open the game with `?perf=1`, or press *Run speed test* in the gear menu. It takes about a minute and a half and prints a short text to copy. It sends nothing anywhere. Run it once with the device cool and once after ten minutes of play.

Heading into the sea at speed makes the bow slam and take green water; running across or with it rolls the boat hard.

## How it works

The original design brief targeted WebGPU. This build uses **WebGL 2** through three.js 0.172 with hand-written GLSL, which runs everywhere WebGL 2 does; the techniques are the same.

| Area | Approach |
| --- | --- |
| Ocean | Directional JONSWAP spectrum (24 m/s wind sea plus a crossing swell, Hs ≈ 6 m), three 256² GPU inverse-FFT cascades (613 m, 89 m, 13.7 m) in fragment-shader passes, choppy displacement, CDLOD quadtree mesh with geomorphing that stays fine near the boat. Long waves modulate the short chop; slope variance drives roughness (LEAN). |
| Foam | Breaking from the displacement Jacobian, gated into patches that travel with the wave groups; persistent foam decays across frames; fresh white mats tear into lacework, wind streaks run downwind; foam is lit as a volume scatterer so it stays white under lightning. |
| Boat & water | A CPU twin of the big waves (128² FFT in a Web Worker) drives buoyancy probes on a 6-DOF hull with thrust, rudder, drag and wind. A wake/interaction map adds the bow wave, a broken hull collar, run-up along the topsides and a prop-driven stern boil. |
| Spray & deck | 65,536 GPU particles: slam bursts, bow wash, run-up and shedding off the hull, green water that lands on deck and drains through the freeing ports, drips, and spindrift torn off crests. A moving water sheet covers the deck when it is awash. |
| Light | Linear HDR. A shaded deck flood, a mast work flood that lights the sea around the hull, a searchlight with a volumetric beam, nav lights with correct sectors, all occluded by the hull and wheelhouse and shadowed by the waves. Lightning with multi-stroke timing, a branching channel, and lit cloud and rain curtains. Lamps light the rain and spume around them. |
| Camera & post | A game chase camera: the boat is always centred, the view follows your steering (not the waves), stays above the crests and never shakes except a small nod on big slams. Clean image built for long play: no film grain, no strobing, a mild vignette, steady exposure, soft storm haze, edge smoothing (FXAA). Ultra adds a light motion blur and depth of field. |
| Audio | Web Audio synthesis: wind and rigging, rain, sea, diesel, hull slams, green water, and thunder delayed by the strike distance (343 m/s). |

Tests for the ocean maths (FFT, spectrum, crest sharpening, CPU twin), the passage logic (orders, clock, damage, endings, share text, saved results) and the frame governor (made-up screens and GPUs):

```bash
npm test
```

For image comparisons, `?fixed=1` stops the clock: `storm.step(n)` in the console runs and draws n frames of 1/60 s, `storm.view('close')` or `storm.path(t)` hold the camera, `storm.effect('halos', false)` switches a part off.

`docs/ARCHITECTURE.md` describes the module boundaries.
