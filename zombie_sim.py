#!/usr/bin/env python3
"""Replication of the "100 years to prepare for zombies" agent simulation.

Four villages of 100 hunter-gatherers are told that 10,000 zombies will walk out
of the ocean in exactly 100 years. Belief decays as the years pass with nothing
happening, wooden walls rot, and the only thing that reliably carries the warning
across generations is a song. At year 100 the horde lands and the island either
holds or it doesn't.

Model summary
-------------
Village state: age[], belief[] (0-100), knows_song[], wall (m), stored food
(years of need), training. Each year:

  1. labour -> food first (soil quality), the rest is free labour
  2. free labour splits by mean belief: wall building, food storage, training
  3. wall decays (wood quality sets the rot rate)
  4. belief decays every year nothing happens, faster without a song
  5. 12-year-olds are told the story by people who may not believe it: belief
     is inherited at a fraction of the adult mean (generational decay)
  6. deaths by age hazard, births by food-adjusted rate

Songs are random cultural events (probability rises with belief): a believer
turns the warning into a song, which spreads to children, anchors belief with a
floor, and dies out when its last knower dies.

Scripted beats from the source video are kept as optional events: the year-80
drought, Forest's false alarm, the raids on Harbor's stored food, and the death
of the last person who heard the warning first-hand.

Invasion: 10,000 zombies start next to Forest and work through Hill, River and
Harbor. A wall at or above 1.5 m lets defenders fight from the top, below that it
is climbable and the village falls in a day. Killed defenders rise, zombies rot.

Run:  python3 zombie_sim.py --runs 1000 --workers 4 --out results/runs.json
"""

from __future__ import annotations

import argparse
import json
import math
import random
from dataclasses import dataclass, field, asdict
from pathlib import Path
from typing import Optional

import numpy as np

VILLAGES = ("Harbor", "River", "Hill", "Forest")


@dataclass
class Village:
    """One village: a population array plus its wooden wall and food store."""

    name: str
    soil: float          # food yield per worker relative to 1.0
    wood: float          # wall build efficiency (Forest has the most wood)
    rot: float           # upkeep drag per metre of wall squared (wood quality)
    age: np.ndarray = field(default_factory=lambda: np.zeros(0))
    belief: np.ndarray = field(default_factory=lambda: np.zeros(0))
    song: np.ndarray = field(default_factory=lambda: np.zeros(0, dtype=bool))
    wall: float = 0.0
    food: float = 0.0    # stored food in years of that village's need
    training: float = 0.0

    @property
    def pop(self) -> int:
        return int(self.age.size)

    def mean_belief(self) -> float:
        return float(self.belief.mean()) if self.age.size else 0.0

    def has_song(self) -> bool:
        return bool(self.song.any())

    def song_year(self) -> Optional[int]:
        return None


def make_world(cfg: "Config", rng: np.random.Generator) -> dict[str, Village]:
    villages = {}
    specs = {
        "Harbor": (1.00, 1.00, 0.045),
        "River": (1.00, 1.00, 0.045),
        "Hill": (0.88, 0.95, 0.048),    # worst soil
        "Forest": (1.02, 1.25, 0.040),  # most wood: builds and holds a bit longer
    }
    for name in VILLAGES:
        soil, wood, rot = specs[name]
        age = rng.integers(0, 61, size=100).astype(float)
        belief = np.clip(rng.normal(cfg.belief_start, 8.0, size=100), 0, 100)
        villages[name] = Village(name, soil, wood, rot, age=age, belief=belief,
                                 song=np.zeros(100, dtype=bool))
    return villages


def age_hazard(age: np.ndarray) -> np.ndarray:
    """Annual death probability by age: hunter-gatherer shape (high infant, late peak)."""
    h = np.full(age.shape, 0.0045)
    h = np.where(age < 1, 0.075, h)
    h = np.where((age >= 1) & (age < 12), 0.0085, h)
    h = np.where((age >= 55) & (age < 70), 0.020, h)
    h = np.where((age >= 70) & (age < 82), 0.055, h)
    h = np.where(age >= 82, 0.170, h)
    return h


def one_year(v: Village, cfg: "Config", rng: np.random.Generator,
             year: int, drought: bool, growth: float = 1.0) -> dict:
    """Advance one village one year. Returns a per-year record."""
    if v.pop == 0:
        return {}
    n = v.pop
    workers = int(((v.age >= 12) & (v.age <= 65)).sum())

    # 1. food first: how much labour the harvest needs, then what is free
    yield_per_worker = cfg.yield_per_worker * v.soil
    need = float(n)
    produce = workers * yield_per_worker * max(0.35, rng.normal(1.0, cfg.harvest_noise))
    if drought:
        produce *= cfg.drought_factor
    food_workers = min(workers, need / yield_per_worker) if yield_per_worker else workers
    free = max(0.0, workers - food_workers)

    # 2. free labour splits by how much the village believes the warning
    share = max(0.0, min(1.0, v.mean_belief() / 100.0))
    defense_workers = free * cfg.defense_share * share
    storage_workers = free * cfg.storage_share * share
    comfort_workers = free - defense_workers - storage_workers

    # 3. building is cheap, upkeep is not: neglect pulls a wall down faster the
    #    taller it is (upkeep ~ height^2), which is what lets good walls rot away
    v.wall = max(0.0, v.wall + defense_workers * cfg.build_per_worker * v.wood
                 - v.rot * v.wall ** 2)
    v.training = min(1.0, v.training * 0.95
                     + defense_workers * cfg.train_per_worker * 0.10)

    # 4. stored food: cap at a year of need; eat into it on a short harvest
    food_ratio = (produce / need) if need else 1.0
    shortfall = max(0.0, need - produce)
    stored_units = storage_workers * yield_per_worker * cfg.storage_per_worker
    v.food = min(cfg.food_cap, v.food + stored_units / need)
    famine = 0
    if shortfall > 0:
        covered = min(shortfall, v.food * need)
        v.food -= covered / need
        shortfall -= covered
        if shortfall > 0:  # people starve
            famine = int(min(n - 1, round(shortfall * cfg.famine_deaths)))
            if famine:
                keep = rng.permutation(n)[: n - famine]
                v.age, v.belief, v.song = v.age[keep], v.belief[keep], v.song[keep]
                n = v.pop

    # 5. belief decays every year nothing happens; a song holds it up
    protection = cfg.song_protection if v.has_song() else 0.0
    v.belief -= (cfg.belief_decay_base + cfg.belief_decay_slope * v.belief) * (1.0 - protection)
    if v.has_song():
        v.belief = np.maximum(v.belief, cfg.song_floor)
    v.belief = np.clip(v.belief, 0.0, 100.0)

    # 6. deaths, then births and coming-of-age transmission
    hazard = age_hazard(v.age)
    alive = rng.random(n) >= hazard
    v.age, v.belief, v.song = v.age[alive], v.belief[alive], v.song[alive]
    n = v.pop
    v.age += 1.0

    births = int(round(n * cfg.birth_rate * growth * (0.85 + 0.30 * min(1.0, food_ratio)
                                                    + 0.10 * comfort_workers / max(1.0, n))))
    if n and births:
        adult_mean = float(v.belief[v.age >= 12].mean()) if (v.age >= 12).any() else 0.0
        inherited = np.clip(rng.normal(adult_mean * cfg.transmission, 5.0, size=births), 0, 100)
        learns_song = np.zeros(births, dtype=bool)
        if v.has_song():
            learns_song = rng.random(births) < cfg.song_learning
        v.age = np.concatenate([v.age, np.zeros(births)])
        v.belief = np.concatenate([v.belief, inherited])
        v.song = np.concatenate([v.song, learns_song])

    # 7. a song can start here: a believer turns the warning into a song
    if not v.has_song() and v.mean_belief() > cfg.song_belief_min:
        if rng.random() < cfg.song_rate * share ** 1.5:
            idx = int(rng.integers(0, v.pop)) if v.pop else None
            if idx is not None:
                v.song = v.song.copy()
                v.song[idx] = True

    return {
        "year": year,
        "pop": v.pop,
        "wall": round(v.wall, 3),
        "belief": round(v.mean_belief(), 1),
        "song": v.has_song(),
        "food": round(v.food, 3),
    }


@dataclass
class Config:
    # demography and belief
    belief_start: float = 75.0
    belief_decay_base: float = 0.60    # points per quiet year, constant part
    belief_decay_slope: float = 0.020  # plus this share of current belief
    transmission: float = 0.97         # share of adult belief a child inherits
    birth_rate: float = 0.057
    yield_per_worker: float = 2.7
    defense_share: float = 0.60
    storage_share: float = 0.22
    build_per_worker: float = 0.0140    # metres of wall per worker-year
    train_per_worker: float = 0.05
    storage_per_worker: float = 0.22    # fraction of a worker-year of food kept
    food_cap: float = 1.0               # years of need
    famine_deaths: float = 0.9
    harvest_noise: float = 0.07       # year-to-year harvest variation
    # song
    song_rate: float = 0.038
    song_belief_min: float = 30.0    # mean belief needed for a song to start
    song_protection: float = 0.90       # how much of the decay a song cancels
    song_floor: float = 56.0
    song_learning: float = 0.80
    # scripted beats
    events: bool = True
    drought_year: int = 80
    drought_factor: float = 0.55
    # invasion
    zombie_count: int = 10_000
    wall_threshold: float = 1.5         # climbable below this
    kill_rate: float = 1.15             # zombies per fighter per day
    wall_damage: float = 5.4e-6         # metres of wall per zombie per day
    harass: float = 1.1e-4              # defenders lost per zombie per day (walled)
    overrun_loss: float = 0.55          # share of the village lost per day (climbable)
    rot_start: int = 35
    rot_base: float = 0.085
    rot_accel: float = 0.010
    flee_share: float = 0.11
    bitten_share: float = 0.45
    invasion_days: int = 100
    # per-run uncertainty ranges (multiples of the base values)
    spread_count: tuple = (0.80, 1.30)
    spread_rot: tuple = (0.70, 1.35)
    spread_kill: tuple = (0.75, 1.25)
    spread_damage: tuple = (0.45, 2.30)


def simulate(cfg: Config, seed: int, horizon: int = 100, record: bool = False) -> dict:
    rng = np.random.default_rng(seed)
    villages = make_world(cfg, rng)
    history = []

    for year in range(1, horizon + 1):
        drought = cfg.events and year == cfg.drought_year
        for name in VILLAGES:
            v = villages[name]
            growth = max(0.12, 1.0 - min(0.88, v.pop / 420.0))   # crowding slows growth
            rec = one_year(v, cfg, rng, year, drought, growth)
            if record and rec:
                rec["village"] = name
                history.append(rec)

        if cfg.events and year == cfg.drought_year:
            # Forest's false alarm, then raids on Harbor's stored food
            villages["Forest"].belief *= 0.45
            villages["Harbor"].food *= 0.45
            for name in ("Hill", "Forest"):
                v = villages[name]
                if v.pop > 25:
                    keep = rng.permutation(v.pop)[: v.pop - 12]
                    v.age, v.belief, v.song = v.age[keep], v.belief[keep], v.song[keep]

    songs_at_invasion = {n: villages[n].has_song() for n in VILLAGES}
    walls = {n: round(villages[n].wall, 2) for n in VILLAGES}
    pops = {n: villages[n].pop for n in VILLAGES}
    beliefs = {n: round(villages[n].mean_belief(), 1) for n in VILLAGES}

    outcome = invade(villages, cfg, rng)
    out = {
        "seed": seed,
        "horizon": horizon,
        "population": sum(pops.values()),
        "pops": pops,
        "walls": walls,
        "beliefs": beliefs,
        "songs": sum(songs_at_invasion.values()),
        "song_villages": [n for n, s in songs_at_invasion.items() if s],
        "survived": outcome["survived"],
        "survivors": outcome["survivors"],
        "fall_days": outcome["fall_days"],
        "zombies_end": outcome["zombies_end"],
    }
    if record:
        out["history"] = history
    return out


def invade(villages: dict[str, Village], cfg: Config, rng: np.random.Generator) -> dict:
    """The horde lands next to Forest and works through the island."""
    order = ["Forest", "Hill", "River", "Harbor"]
    arrival = {"Forest": 0, "Hill": 6, "River": 11, "Harbor": 17}
    fighting = {n: float(villages[n].pop) for n in order}
    # the run-to-run spread: the source video admits it picked a strength and a
    # build cost where the fight "could go either way", so these are the knobs
    # that make a single walled village a coin flip rather than a certainty
    zombies = float(cfg.zombie_count) * rng.uniform(*cfg.spread_count)
    rot_mult = rng.uniform(*cfg.spread_rot)
    kill_mult = rng.uniform(*cfg.spread_kill)
    dmg_mult = rng.uniform(*cfg.spread_damage)
    day = 0
    fall_days: dict[str, int] = {}

    for i, name in enumerate(order):
        pop = fighting[name]
        if pop <= 0:
            continue
        day = max(day, arrival[name])
        v = villages[name]
        start_pop = pop
        fell = False
        while day < cfg.invasion_days and zombies > 1 and pop > 0:
            if day >= cfg.rot_start:
                rot = min(0.35, (cfg.rot_base + cfg.rot_accel * (day - cfg.rot_start)) * rot_mult)
                zombies *= (1.0 - rot)
                if zombies <= 1:
                    break
            fighters = pop * 0.62
            if v.wall >= cfg.wall_threshold:
                kill = fighters * cfg.kill_rate * kill_mult * (0.55 + 0.45 * min(v.wall / 4.0, 1.0))
                losses = zombies * cfg.harass
                v.wall = max(0.0, v.wall - zombies * cfg.wall_damage * dmg_mult)
            else:                       # wall climbable: the village is overrun
                kill = fighters * cfg.kill_rate * kill_mult * 0.30
                losses = pop * cfg.overrun_loss
            zombies -= min(kill, zombies)
            losses = min(losses, pop)
            pop -= losses
            zombies += losses * 0.5     # the dead get back up
            day += 1
            if pop <= max(2.0, start_pop * 0.03):
                fell = True
                fall_days[name] = day
                break

        if not fell:
            fighting[name] = pop        # still standing when the horde rotted out
        else:
            escaping = max(0.0, pop) * cfg.flee_share   # the ones who got out in time
            if i + 1 < len(order):
                fighting[order[i + 1]] += escaping * (1.0 - cfg.bitten_share)
            fighting[name] = 0.0
        if zombies <= 1:
            break

    survivors = int(round(sum(max(0.0, fighting[n]) for n in order)))
    return {
        "survived": survivors > 0,
        "survivors": survivors,
        "fall_days": fall_days,
        "zombies_end": int(max(0.0, zombies)),
    }


def add_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--runs", type=int, default=1000)
    p.add_argument("--horizon", type=int, default=100)
    p.add_argument("--seed", type=int, default=1)
    p.add_argument("--out", type=Path, default=None)
    p.add_argument("--record", action="store_true", help="keep a year-by-year history for one run")
    p.add_argument("--detail", action="store_true", help="print per-village year-100 state")
    return p


def summarise(results: list[dict]) -> dict:
    n = len(results)
    survived = sum(r["survived"] for r in results)
    by_song: dict[str, dict] = {}
    for count in sorted({r["songs"] for r in results}):
        group = [r for r in results if r["songs"] == count]
        key = f"{count}" if count < 3 else "3+"
        bucket = by_song.setdefault(key, {"runs": 0, "survived": 0})
        bucket["runs"] += len(group)
        bucket["survived"] += sum(g["survived"] for g in group)
    for bucket in by_song.values():
        bucket["rate"] = round(bucket["survived"] / bucket["runs"], 3) if bucket["runs"] else 0.0
    pops = sorted(r["population"] for r in results)
    return {
        "runs": n,
        "survival_rate": round(survived / n, 3) if n else 0.0,
        "survived": survived,
        "population_median": pops[n // 2] if n else 0,
        "population_p10_90": [pops[int(0.1 * (n - 1))], pops[int(0.9 * (n - 1))]] if n else [],
        "by_song": dict(sorted(by_song.items())),
        "mean_songs": round(sum(r["songs"] for r in results) / n, 2) if n else 0.0,
        "mean_survivors": round(sum(r["survivors"] for r in results) / n, 1) if n else 0.0,
    }


def main() -> None:
    args = add_parser().parse_args()
    cfg = Config()
    if args.record:
        out = simulate(cfg, args.seed, horizon=args.horizon, record=True)
        print(json.dumps({k: v for k, v in out.items() if k != "history"}, indent=2))
        for rec in out["history"][-40:]:
            print(rec)
        return
    results = [simulate(cfg, args.seed + i, horizon=args.horizon) for i in range(args.runs)]
    summary = summarise(results)
    print(json.dumps(summary, indent=2))
    if args.detail:
        print(json.dumps(results[0], indent=2))
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps({"config": asdict(cfg), "horizon": args.horizon,
                                        "summary": summary, "results": results}, indent=1))
        print(f"wrote {args.out}")


if __name__ == "__main__":
    main()
