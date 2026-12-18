# 100 years to prepare for zombies — replication

A rebuild of the simulation in zerrynation's *"I Gave Humans 100 Years to Prepare for
Zombies"* (9:12), from the model as described in the video's own narration. The point is
to see whether the video's headline result — **the villages that survive are the ones still
singing, and the warning horizon barely matters past ~50 years** — falls out of an honest
model or was tuned in.

Files:

- `zombie_sim.py` — the model (villages, belief, walls, songs, invasion) and CLI
- `run_all.py` — the published run: 1,000 replicates, horizon sweep, ablation
- `calib.py` — one seed against the video's year-by-year checkpoints
- `results/` — JSON per run plus `summary.txt`
- `webapp/` — interactive web app (see below)

```bash
python3 run_all.py                  # ~2 minutes, writes results/
python3 calib.py 1                  # year 1..100 table for one seed
python3 zombie_sim.py --runs 200    # ad-hoc sweep
python3 webapp/server.py            # interactive app on http://0.0.0.0:8899
```

## Interactive web app

A FastAPI server (`webapp/server.py`) plus one self-contained HTML page
(`webapp/static/index.html`) for playing with the model live. No new
dependencies beyond fastapi/uvicorn; the model in `zombie_sim.py` is untouched.

- **Run** — play/pause the 100 years (Slow / Normal / Fast / Turbo), step by
  year, or **Skip** straight to the invasion; then watch the horde day by day
  until the island holds or every village falls. Horizon (5–100) and seed
  are set here.
- **Play god** — pick a village and intervene between years: set or nudge
  belief, Inspire (+25% +8), False alarm (belief ×0.45), teach or forget the
  song, kill one singer, set the wall height (and Raze it), set or blight the
  stored food, send +25 settlers, or a plague that culls 25%. Interventions
  show as markers on the charts and lines in the Chronicle. During the
  invasion only wall edits are allowed.
- **Parameters** — 23 sliders covering belief decay and transmission, song
  rules, village economy, invasion physics, and the scripted drought; plus
  the events toggle. They apply on **New game**.
- **Run ensemble** — Monte Carlo with the current parameters, horizon and
  seed: survival rate, by-song-count survival table, median population, mean
  survivors (200 runs ≈ 4 s on 4 workers).

Charts (drawn on `<canvas>`, no libraries): belief, wall height with the
unclimbable threshold line, population (year axis), then horde size and
village populations (day axis) during the invasion.

**3D island scene** (`webapp/static/scene3d.js`, three.js r180 vendored under
`webapp/static/vendor/three/` with OrbitControls and BufferGeometryUtils — MIT, no
CDN at runtime; loaded through an import map). A lit, flat-shaded low-poly diorama
after the video: island with a hill, a river and a harbour bay, pine forest, and four
villages with thatched huts that give way to red-roofed houses as they grow, farm
plots, a campfire and a palisade whose log height follows wall metres (drawn ×1.4).
Villagers wander, farmhands walk out through the gate to the fields and back, singers
gather round the fire (golden notes, pulse ring), and during the invasion they man the
wall (on top when it is ≥ 1.5 m). The horde (1 figure ≈ 7 zombies, max 1,400) wades out
of the sea by the landing village, rings the palisade without ever entering a standing
village, moves on along the route as villages fall, and topples as it dies; fallen
villages char and smoke. The camera follows the fight on its own until you drag/zoom
(double-click returns it to auto). `ZScene.setState(S, snap)` takes the same state as
the rest of the UI. Needs WebGL (falls back to a notice otherwise).

**Extended rules** (`webapp/rules.py`, on by default; Parameters → World → "Extended
rules" off gives the pure replication, which `engine.py --selftest` checks 75/75):

- *Characters* — each village is dealt one at the start (usually one of each): builders
  (defense ×1.35), farmers (defense ×0.6, storage ×1.5), traders (trade ×2, more
  inventions, low walls), raiders (raid ×2.5, weapons first). Shown on the cards.
- *Weapons* — each village invents spears / slings / bows on its own timetable (chance
  rises with belief). Bows need an earlier weapon, kill most, and use arrows: fletched in
  peacetime (scaled by belief, stock rots 3%/yr), spent every siege day until they run out.
- *Mining* — from the Tools age each village digs a mine inside its palisade. Ore depends on
  the ground (Hill rich, Harbor poor): stone strengthens walls, copper is needed for Bronze and
  iron for Iron, so poor villages trade for ore. In a siege the children and old hide in the
  shaft; if the village falls most of them survive. Mines occasionally collapse.
- *Seasons* (scene only) — each year plays spring → summer → autumn → winter; floods show in
  spring, droughts in summer, storms in autumn, hard winters as snow. Farmers stay in in winter.
- *Ages* — know-how from workers, trade and surviving sieges: Tools (+harvest) → Masonry
  (stone walls, build ×1.15, rot ×0.8) → Bronze (+kills) → Irrigation (bad weather halved)
  → Iron.
- *Trade* — friendly neighbours swap food and arrows, sometimes weapon ideas and
  know-how, and carry the warning a little. *Pillage* — a village low on food raids the
  best-stocked unfriendly neighbour; walls and weapons decide it, both sides lose people,
  relations sour for years.
- *Weather* — random droughts, floods (River, Harbor), storms (Harbor), hard winters and
  bountiful years replace the scripted year-80 beats (those are off in extended mode).
- *Hordes keep coming* — every "Horde every" years (default 100; `wave_interval` > 0 overrides the gap after the first). There is no last year: the chronicle runs until the last person dies (`max_years` > 0 sets a cap). If every village falls and the horde is still on the island, it hunts through the mines
  (default 30), each ×`wave_growth` (1.25) bigger, landing at a random village each time.
  Villages that fought it off jump to belief 88 and come out with walls battered to 55%;
  villages the horde never reached only move halfway to 75. Empty sites are resettled.
  The chronicle ends when everyone is dead or at `max_years` (400).
- The ensemble plays the first horde under the same rules (random landing).

The scene shows all of it: farmhands, trade caravans with sacks, raiding parties,
settlers, stone walls from Masonry, drought/flood/snow/rain, ruins, arrow volleys.

**Landing site.** "Horde lands at" (Run panel; `landing` in `POST /api/session`):
Random (default — a fresh pick for every horde), or Forest (the video's route Forest → Hill → River → Harbor, identical to
`zombie_sim.invade()`), Hill, River, Harbor, or Random (picked from the seed with its
Arrival days keep the video's spacing (0, 6, 11, 17).

**Wide screens** (≥ 1600 px): controls | island (fills the viewport, sticky) | charts.

`webapp/engine.py` contains the steppable session state and god actions.
`python3 webapp/engine.py --selftest` checks that stepping a session through
the horizon and the invasion reproduces `simulate()` exactly for 75 runs
(seeds 1–25 × horizons 10/50/100).

## The model

Four villages of 100 hunter-gatherers (Harbor, River, Hill, Forest) are told once, at year
zero, that 10,000 zombies will walk out of the ocean in 100 years. Each person carries a
belief score 0–100, starting at 75 ± 8.

Every year, per village:

1. **Food first.** Labour goes into the harvest; soil quality differs (Hill worst). A bad
   harvest eats the store, then kills people.
2. **Free labour splits by belief.** The share of labour not needed for food is spent on the
   wall, on stored food and on training, in proportion to mean belief.
3. **Walls.** Building is cheap (`build_per_worker`), upkeep is not: a wall loses
   `upkeep × height²` per year, so a neglected tall wall collapses and a maintained one
   settles at `sqrt(labour × build / upkeep)`. Forest has the best wood.
4. **Belief decays every quiet year** at `0.6 + 0.02 × belief`, which is the saturating
   curve that reproduces the video's own numbers (75 start, ~28 at year 30, ~9 at year 50).
5. **Children are told the story** by people who believe it a bit less: newborns inherit
   `0.97 ×` the adult mean.
6. **Deaths by age hazard** (hunter-gatherer shape), **births by food-adjusted rate**, with
   crowding slowing growth.

**Songs.** A village with enough belief can turn the warning into a song (probability rises
with belief). Children of a singing village learn it; it dies when its last knower dies. A
living song cancels 90% of the belief decay and sets a belief floor of 56 — that is the whole
mechanism, and the ablation below shows everything depends on it.

**Invasion.** At year 100, 10,000 zombies land next to Forest and work through Hill, River
then Harbor. A wall at or above 1.5 m lets defenders fight from the top (≈1.15 kills per
fighter per day, wall losing 5.4e-6 m per zombie per day); below that it is climbable and
the village is overrun in days. Everyone killed has a 50% chance of getting back up. From
day 35 the horde rots, faster each day after.

Scripted beats from the video are kept: the year-80 drought, Forest's false alarm and the
raids on Harbor's food store, and the last eyewitness dying.

## Results: 1,000 replicates, invasion at year 100

| villages still singing | runs | survived |
|---|---|---|
| 0 | 238 (23.8%) | **0.0%** |
| 1 | 411 (41.1%) | **49.4%** |
| 2 | 245 (24.5%) | **95.9%** |
| 3+ | 106 (10.6%) | **100%** |

Overall **54.4%** survived (video: 49.6%). Population median 1,269 (video: 1,364).

Horizon — when the horde arrives:

| warning given | survival | population |
|---|---|---|
| 10 years | 0% → **13.4%** | 572 |
| 50 years | **52%** → **58.8%** | 1,175 |
| 100 years | 49.6% → **54.8%** | 1,270 |

The video's claim that 50 years is worth as much as 100 reproduces (59% vs 55%, well inside
noise); 10 years is near-hopeless in both.

Ablation — same runs, but the song protects nothing (no decay relief, no floor):

| | runs | survived |
|---|---|---|
| 0 / 1 / 2 / 3+ songs | 500 | **0.0% in every bucket** |

So the result is not "villages that sing are lucky". Take away the song's hold on belief and
the early singers die exactly like everyone else: the song matters only as a carrier of the
warning, which is the video's actual thesis.

## Walls, and the year the horde lands

Mean wall at year 100 in a village that still has its song: Harbor 3.18 m, River 3.17 m,
Hill 2.69 m, Forest 3.72 m. Without a song: 0.36–0.45 m — the walls rot back to ankle height,
as in the video.

In the 238 runs with no song anywhere, every village falls in every run, on median days
**5, 11, 16, 22** for Forest → Harbor. The video's run: days 0, 6, 11, 17, 22, with 367
survivors behind Harbor's 4 m wall.

## Where this diverges from the video

- **10-year horizon: 13.4% here vs "everybody dies every time" there.** A wall that reaches
  ~2 m in a decade is already above the climb threshold, and the horde's rot clock is fixed,
  so a thin-but-standing wall occasionally squeaks through. Fixing it would mean a
  construction ramp the video never describes, so it is left as a known gap.
- **Population spread.** 1,250–1,290 in the middle 80% of runs; the video's 1,367 is a single
  draw. The model's crowding term pins growth tighter than his did.
- **2-song bucket, 96% vs 92%** — same story, one more wall than the horde can chew through.
- **Which village sings.** Stochastic here (any of the four); the video scripted Harbor at
  year 9 and River at year 47. The correlation does not depend on which village it is.
- **Wall ladder.** Song villages top out at 2.7–3.7 m here against the video's 4 m Harbor,
  because belief sits at the song floor (56) rather than his 60.

None of the divergences touch the headline: what predicts survival is how many villages were
still singing at year 100, and the reason is that a song is the only thing that keeps a wall
maintained across generations.

## License

MIT — see [LICENSE](LICENSE). three.js (in `webapp/static/vendor/three/`) is MIT-licensed by its authors.
