"""Extended rules on top of the replication model: weapons, trade and pillage.

zombie_sim.py stays the video replication. These rules run after each village's
one_year() when `cfg.extended` is on, with their own random stream, and feed the
invasion a per-village kill multiplier (and an arrow supply that runs out).

Weapons   Each village may invent spears, slings and bows on its own timetable; the
          chance rises with belief (people who expect the horde think about fighting
          it). Bows need one earlier weapon first. Bows are the strongest, but only
          while there are arrows: bow villages fletch arrows in peacetime (labour
          scales with belief, stock rots slowly) and burn them every day of a siege.
Trade     Neighbours on good terms trade: food flows from the fuller store to the
          emptier, arrows from the better-stocked bow village, weapon ideas can
          spread, and the warning travels a little with the traders.
Pillage   A village whose store is nearly empty may raid the best-stocked neighbour it
          is not friendly with. Walls and weapons decide it; both sides lose people,
          a successful raid takes half the store, and relations sour for years.
Weather   Random droughts (island-wide), floods (River and Harbor, by the water),
          coastal storms (Harbor), hard winters and good years replace the single
          scripted drought of the replication.
Progress  Each village accumulates know-how (more workers, more trade, surviving a
          siege) and climbs through Tools → Masonry (stone walls) → Bronze →
          Irrigation → Iron, each improving harvests, walls or fighting.
Mining    From the Tools age a village digs a mine. Ore depends on the ground (Hill's rock
          is rich, the lowlands poor): stone strengthens walls, copper is needed for the
          Bronze age and iron for the Iron age, so poor villages must trade for ore. The
          shaft is inside the palisade: in a siege the children and the old hide in it,
          and if the village falls most of them come out alive when the horde has gone.
          Mines sometimes collapse.
Waves     The horde comes back every `horizon` years (or `wave_interval` if set), a little bigger each time.
          Survivors carry on; a fallen village's site can be resettled by neighbours.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Optional

import numpy as np

import zombie_sim as z

VILLAGES = z.VILLAGES
# who borders whom (River sits in the middle; Harbor and Forest are far apart)
NEIGHBOURS = (("Harbor", "River"), ("Harbor", "Hill"), ("River", "Hill"),
              ("River", "Forest"), ("Hill", "Forest"))

WEAPONS = {
    #          extra kills/fighter   needs a wall to throw from   uses arrows
    "spears": dict(kill=0.20, wall=False, ammo=False, label="spears"),
    "slings": dict(kill=0.30, wall=True,  ammo=False, label="slings"),
    "bows":   dict(kill=0.80, wall=True,  ammo=True,  label="bows"),
}


@dataclass
class XConfig(z.Config):
    extended: bool = True            # weapons, trade and pillage on
    invent_rate: float = 1.0         # × base yearly chance of inventing a weapon
    arrow_rate: float = 60.0         # arrows per fletcher-year
    arrow_cap: float = 30000.0
    arrows_per_fighter_day: float = 10.0
    trade_rate: float = 0.25         # yearly chance a friendly pair trades
    raid_aggression: float = 1.0     # × chance a hungry village raids
    weather: bool = True             # random droughts, floods, storms, winters
    tech_rate: float = 1.0           # × speed of progress through the ages
    wave_interval: int = 0           # years between hordes; 0 = the same as the first (the horizon)
    wave_growth: float = 1.25        # each horde is this much bigger
    max_years: int = 0                # 0 = no end: the chronicle runs until the last person dies
    events: bool = False             # the replication's scripted beats (weather replaces them)
    mine_rate: float = 1.0           # × labour put into mining
    mine_shelter: bool = True        # non-fighters hide in the mine during a siege


# ore in each site's ground: (stone, copper, iron)
ORE_RICH = {"Hill": (1.0, 0.8, 0.7), "Forest": (0.5, 0.25, 0.45), "River": (0.35, 0.4, 0.1), "Harbor": (0.25, 0.1, 0.15)}
ORE_KINDS = ("stone", "copper", "iron")
ORE_NEED = {3: ("copper", 40.0), 5: ("iron", 60.0)}     # tech level -> ore needed to reach it


# Each village gets a character at the start: how it spends spare hands and treats neighbours.
#   defense / storage scale the replication's defense_share / storage_share for that village.
CULTURES = {
    "builders": dict(defense=1.35, storage=0.85, trade=0.8, raid=0.7, invent=1.0, mine=1.3,
                     text="builders — walls first"),
    "farmers":  dict(defense=0.6,  storage=1.5,  trade=1.0, raid=0.5, invent=0.8, mine=0.7,
                     text="farmers — full granaries, low walls"),
    "traders":  dict(defense=0.75, storage=1.0,  trade=2.0, raid=0.4, invent=1.3, mine=0.9,
                     text="traders — friends and ideas over walls"),
    "raiders":  dict(defense=0.85, storage=0.6,  trade=0.5, raid=2.5, invent=1.4, mine=1.2,
                     text="raiders — weapons, and other people's food"),
}

# know-how thresholds: (points, name, effects)
TECH = [
    (0,   "Stone age",  {}),
    (8,   "Tools",      {"yield": 0.15}),
    (22,  "Masonry",    {"build": 0.15, "rot": -0.20}),
    (40,  "Bronze",     {"kill": 0.25}),
    (62,  "Irrigation", {"yield": 0.10, "weather": 0.5}),
    (90,  "Iron",       {"kill": 0.40, "yield": 0.10}),
]


def tech_level(points: float) -> int:
    lvl = 0
    for i, (need, _, _) in enumerate(TECH):
        if points >= need:
            lvl = i
    return lvl


def tech_effects(points: float) -> dict:
    eff = {"yield": 0.0, "build": 0.0, "rot": 0.0, "kill": 0.0, "weather": 1.0}
    for i in range(tech_level(points) + 1):
        for k, val in TECH[i][2].items():
            if k == "weather":
                eff["weather"] *= val
            else:
                eff[k] += val
    return eff


def _pair(a: str, b: str) -> tuple:
    return (a, b) if VILLAGES.index(a) < VILLAGES.index(b) else (b, a)


def _workers(v) -> int:
    return int(((v.age >= 12) & (v.age <= 65)).sum())


def _kill(v, k: int, rng) -> int:
    k = int(min(max(0, k), max(0, v.pop - 1)))
    if k:
        keep = rng.permutation(v.pop)[: v.pop - k]
        v.age, v.belief, v.song = v.age[keep], v.belief[keep], v.song[keep]
    return k


class Ext:
    """Per-session state for the extended rules."""

    def __init__(self, seed: int):
        self.rng = np.random.default_rng(seed * 7907 + 3)
        self.weapons: dict[str, list[str]] = {n: [] for n in VILLAGES}
        self.arrows: dict[str, float] = {n: 0.0 for n in VILLAGES}
        self.rel: dict[tuple, float] = {_pair(a, b): 0.3 for a, b in NEIGHBOURS}
        self.events: list[dict] = []          # for the scene and the chronicle
        self.logs: list[tuple] = []           # (text, village) waiting for the session log
        self.trades = 0
        self.raids = 0
        self._eid = 0
        self.out_of_arrows: set[str] = set()
        self.tech: dict[str, float] = {n: 0.0 for n in VILLAGES}
        self.mine: dict[str, float] = {n: 0.0 for n in VILLAGES}          # depth, metres
        self.ore: dict[str, dict] = {n: {k: 0.0 for k in ORE_KINDS} for n in VILLAGES}
        self.base: dict[str, tuple] = {}
        self.weather: dict = {"kind": "fair", "villages": []}
        # characters: a shuffled draw so the island usually has a mix
        names = list(CULTURES)
        self.rng.shuffle(names)
        self.culture = {n: names[i % len(names)] if self.rng.random() < 0.8 else
                        names[int(self.rng.integers(0, len(names)))] for i, n in enumerate(VILLAGES)}
        self._vcfg: dict = {}
        for n in VILLAGES:
            self._log(f"{n} are {CULTURES[self.culture[n]]['text']}.", n)

    def village_cfg(self, name: str, cfg):
        """This village's view of the config: its character scales its labour split."""
        c = CULTURES[self.culture[name]]
        key = (id(cfg), name)
        vc = self._vcfg.get(key)
        if vc is None:
            import dataclasses
            vc = dataclasses.replace(cfg,
                                     defense_share=min(1.0, cfg.defense_share * c["defense"]),
                                     storage_share=min(1.0, cfg.storage_share * c["storage"]))
            if vc.defense_share + vc.storage_share > 1.0:
                vc.storage_share = 1.0 - vc.defense_share
            self._vcfg = {key: vc, **{k: v for k, v in self._vcfg.items() if k[0] == id(cfg)}}
        return vc

    def bind(self, villages: dict) -> None:
        """Remember each site's natural soil/wood/rot so tech and weather can scale them."""
        for n in VILLAGES:
            v = villages[n]
            self.base[n] = (v.soil, v.wood, v.rot)

    # -- before the harvest: technology and weather set this year's conditions ----------
    def pre_year(self, year: int, villages: dict, cfg) -> None:
        rng = self.rng
        harvest = {n: 1.0 for n in VILLAGES}
        kind, hit = "fair", []
        if getattr(cfg, "weather", True):
            r = rng.random()
            if r < 0.05:
                kind, hit = "drought", list(VILLAGES)
                for n in hit: harvest[n] = 0.55
            elif r < 0.11:
                kind, hit = "flood", ["River", "Harbor"]
                for n in hit:
                    v = villages[n]
                    harvest[n] = 0.6
                    v.food *= 0.6
                    v.wall *= 0.75
            elif r < 0.15:
                kind, hit = "storm", ["Harbor"]
                v = villages["Harbor"]
                harvest["Harbor"] = 0.8
                v.food *= 0.8
                v.wall *= 0.8
            elif r < 0.19:
                kind, hit = "winter", list(VILLAGES)
                for n in hit:
                    v = villages[n]
                    if v.pop > 10:
                        frail = np.flatnonzero((v.age < 4) | (v.age > 60))
                        k = int(round(len(frail) * 0.15))
                        if k:
                            drop = rng.choice(frail, size=k, replace=False)
                            keep = np.ones(v.pop, dtype=bool); keep[drop] = False
                            v.age, v.belief, v.song = v.age[keep], v.belief[keep], v.song[keep]
            elif r < 0.30:
                kind, hit = "bountiful", list(VILLAGES)
                for n in hit: harvest[n] = 1.2
        self.weather = {"kind": kind, "villages": hit, "year": year}
        if kind != "fair":
            self._event(type="weather", year=year, kind=kind, villages=hit)
            text = {"drought": "Drought across the island: harvests fail.",
                    "flood": "The river floods: River and Harbor lose crops, stores and wall.",
                    "storm": "A storm batters the coast: Harbor's wall and store are hit.",
                    "winter": "A hard winter takes the very young and the old.",
                    "bountiful": "A bountiful year: harvests are good everywhere."}[kind]
            if kind != "bountiful" or rng.random() < 0.3:
                self._log(text)
        for n in VILLAGES:
            v = villages[n]
            if not self.base:
                self.bind(villages)
            soil, wood, rot = self.base[n]
            eff = tech_effects(self.tech[n])
            h = harvest[n]
            if h < 1.0:                       # irrigation softens bad years
                h = 1.0 - (1.0 - h) * eff["weather"]
            v.soil = soil * (1.0 + eff["yield"]) * h
            stone = min(1.0, self.ore[n]["stone"] / 200.0)       # stone-faced walls
            v.wood = wood * (1.0 + eff["build"]) * (1.0 + 0.25 * stone)
            v.rot = rot * (1.0 + eff["rot"]) * (1.0 - 0.2 * stone)

    def after_wave(self, villages: dict, inv, cfg) -> list[str]:
        """Apply a finished invasion to the real village arrays; survivors believe again."""
        rng = self.rng
        notes = []
        for n in VILLAGES:
            v = villages[n]
            target = int(round(max(0.0, inv.fighting.get(n, v.pop))))
            if target < v.pop:
                keep = rng.permutation(v.pop)[:target]
                v.age, v.belief, v.song = v.age[keep], v.belief[keep], v.song[keep]
            elif target > v.pop and v.pop > 0:          # refugees took shelter here
                extra = target - v.pop
                pick = rng.integers(0, v.pop, size=extra)
                v.age = np.concatenate([v.age, v.age[pick]])
                v.belief = np.concatenate([v.belief, v.belief[pick]])
                v.song = np.concatenate([v.song, v.song[pick]])
            st = inv.status.get(n)
            if v.pop:
                if st in ("held", "fighting"):            # fought it off at the wall
                    v.belief = np.maximum(v.belief, 88.0)
                    self.tech[n] += 3.0                   # war teaches
                elif st == "fallen":                       # came up out of the mine into the ruins
                    v.belief = np.maximum(v.belief, 95.0)
                    v.wall *= 0.2
                    self.tech[n] += 2.0
                elif st == "spared":                       # only heard about it
                    v.belief = np.clip(v.belief + (75.0 - v.belief) * 0.5, 0, 100)
                    self.tech[n] += 1.0
                if st in ("held", "fighting"):
                    v.wall *= 0.55                         # battered by the siege
            else:
                v.food = 0.0
                v.wall *= 0.3
            self.out_of_arrows.discard(n)
        return notes

    def _gate_tech(self, n: str) -> None:
        """Bronze needs copper and Iron needs iron: without the ore, know-how waits at the door."""
        for lvl, (kind, need) in ORE_NEED.items():
            if self.ore[n][kind] < need and self.tech[n] >= TECH[lvl][0]:
                self.tech[n] = TECH[lvl][0] - 0.01
                if not getattr(self, "_gated", {}).get((n, lvl)):
                    self._gated = {**getattr(self, "_gated", {}), (n, lvl): True}
                    self._log(f"{n} could enter the {TECH[lvl][1]} age but has no {kind} — it must mine or trade for it.", n)

    def shelter(self, name: str, pop: float, cfg) -> float:
        """How many non-fighters hide in the mine when the horde reaches this village."""
        if not getattr(cfg, "mine_shelter", True) or self.mine[name] < 5:
            return 0.0
        return min(pop * 0.38, self.mine[name] * 3.0, 400.0)

    # -- helpers -------------------------------------------------------------
    def _event(self, **kw) -> dict:
        self._eid += 1
        kw["id"] = self._eid
        self.events.append(kw)
        if len(self.events) > 200:
            self.events = self.events[-200:]
        return kw

    def _log(self, text: str, village: Optional[str] = None) -> None:
        self.logs.append((text, village))

    def drain_logs(self) -> list[tuple]:
        out, self.logs = self.logs, []
        return out

    def neighbours(self, n: str) -> list[str]:
        return [b if a == n else a for a, b in NEIGHBOURS if n in (a, b)]

    def strength(self, v, name: str) -> float:
        """Fighting strength for raids: workers, weapons, and the wall if defending."""
        k = 1.0 + sum(WEAPONS[w]["kill"] for w in self.weapons[name] if not WEAPONS[w]["ammo"] or self.arrows[name] > 0)
        return _workers(v) * 0.3 * k

    # -- the year --------------------------------------------------------------
    def year(self, year: int, villages: dict, cfg: XConfig) -> None:
        rng = self.rng
        alive = [n for n in VILLAGES if villages[n].pop > 0]

        # 1. inventions
        for n in alive:
            v = villages[n]
            share = max(0.0, min(1.0, v.mean_belief() / 100.0))
            p = 0.022 * cfg.invent_rate * (0.25 + share) * CULTURES[self.culture[n]]["invent"]
            unknown = [w for w in WEAPONS if w not in self.weapons[n]]
            if "bows" in unknown and not self.weapons[n]:
                unknown.remove("bows")           # bows come after a first weapon
            if unknown and rng.random() < p:
                w = unknown[int(rng.integers(0, len(unknown)))]
                self.weapons[n].append(w)
                self._event(type="invent", year=year, village=n, weapon=w)
                self._log(f"{n} invents {WEAPONS[w]['label']}"
                          + (" — now they need arrows." if w == "bows" else "."), n)

        # 2. fletching: bow villages make arrows; the stock rots a little
        for n in VILLAGES:
            v = villages[n]
            if "bows" in self.weapons[n] and v.pop > 0:
                share = max(0.0, min(1.0, v.mean_belief() / 100.0))
                self.arrows[n] += _workers(v) * 0.12 * share * cfg.arrow_rate
            self.arrows[n] = min(cfg.arrow_cap, self.arrows[n] * 0.97)

        # 2b. know-how grows with hands to spare; a new age is announced
        for n in alive:
            v = villages[n]
            before = tech_level(self.tech[n])
            self.tech[n] += _workers(v) / 100.0 * 0.25 * getattr(cfg, "tech_rate", 1.0)
            self._gate_tech(n)
            after = tech_level(self.tech[n])
            if after > before:
                name = TECH[after][1]
                extra = {"Tools": "better harvests", "Masonry": "stone walls that barely rot",
                         "Bronze": "bronze blades", "Irrigation": "bad years hurt half as much",
                         "Iron": "iron weapons and ploughs"}.get(name, "")
                self._log(f"{n} enters the {name} age — {extra}.", n)
                self._event(type="age", year=year, village=n, age=name, level=after)

        # 2b'. mining: from the Tools age, ore depends on the ground
        for n in alive:
            if tech_level(self.tech[n]) < 1:
                continue
            v = villages[n]
            miners = _workers(v) * 0.05 * CULTURES[self.culture[n]]["mine"] * getattr(cfg, "mine_rate", 1.0)
            if miners <= 0:
                continue
            if self.mine[n] == 0:
                self._log(f"{n} starts digging a mine.", n)
                self._event(type="mine", year=year, village=n)
            self.mine[n] += miners * 0.25 / (1.0 + self.mine[n] / 60.0)
            rich = ORE_RICH[n]
            depth_k = 0.5 + min(1.0, self.mine[n] / 30.0)
            self.ore[n]["stone"] += miners * rich[0] * 3.0 * depth_k
            self.ore[n]["copper"] += miners * rich[1] * 0.8 * depth_k
            if self.mine[n] > 20:
                self.ore[n]["iron"] += miners * rich[2] * 0.5 * depth_k
            self.ore[n]["stone"] *= 0.97                         # used up in building
            self.ore[n]["copper"] *= 0.95                        # tools and blades wear out
            self.ore[n]["iron"] *= 0.95
            if rng.random() < 0.006:
                k = _kill(v, int(rng.integers(2, 7)), rng)
                if k:
                    self._log(f"The {n} mine collapses: {k} miners are killed.", n)
                    self._event(type="collapse", year=year, village=n, dead=k)

        # 2c. an abandoned site is resettled from its biggest neighbour
        for n in VILLAGES:
            if villages[n].pop > 0:
                continue
            src = max(self.neighbours(n), key=lambda m: villages[m].pop)
            sv = villages[src]
            if sv.pop >= 70 and rng.random() < 0.25:
                k = 20
                pick = rng.permutation(sv.pop)[:k]
                v = villages[n]
                v.age, v.belief, v.song = sv.age[pick].copy(), sv.belief[pick].copy(), sv.song[pick].copy()
                keep = np.ones(sv.pop, dtype=bool); keep[pick] = False
                sv.age, sv.belief, sv.song = sv.age[keep], sv.belief[keep], sv.song[keep]
                v.food = 0.2
                self.tech[n] = self.tech[src] * 0.8
                self.weapons[n] = list(self.weapons[src])
                self._log(f"Settlers from {src} rebuild {n}.", n)
                self._event(type="settle", year=year, a=src, b=n)

        # 3. relations heal slowly toward neutral
        for k in self.rel:
            self.rel[k] += (0.3 - self.rel[k]) * 0.06

        # 4. trade between friendly neighbours
        for a, b in NEIGHBOURS:
            va, vb = villages[a], villages[b]
            if va.pop == 0 or vb.pop == 0:
                continue
            r = self.rel[_pair(a, b)]
            tmult = (CULTURES[self.culture[a]]["trade"] + CULTURES[self.culture[b]]["trade"]) / 2
            if r <= 0.05 or rng.random() >= cfg.trade_rate * (0.4 + r) * tmult:
                continue
            what = []
            # food: a quarter of the gap in stored food (absolute units) changes hands
            fa, fb = va.food * va.pop, vb.food * vb.pop
            gap = (fa / max(1, va.pop) - fb / max(1, vb.pop))
            if abs(gap) > 0.08:
                src, dst = (va, vb) if gap > 0 else (vb, va)
                units = abs(gap) * 0.25 * min(src.pop, dst.pop)
                src.food -= units / src.pop
                dst.food = min(cfg.food_cap, dst.food + units / dst.pop)
                what.append("food")
            # ore: from the richer store to the poorer (Hill's copper and iron are prized)
            for kind in ORE_KINDS:
                d = (self.ore[a][kind] - self.ore[b][kind]) * 0.08
                if abs(d) > 2:
                    self.ore[a][kind] -= d
                    self.ore[b][kind] += d
                    if kind != "stone":
                        what.append(kind)
            # arrows between two bow villages
            if "bows" in self.weapons[a] and "bows" in self.weapons[b]:
                d = (self.arrows[a] - self.arrows[b]) * 0.25
                if abs(d) > 200:
                    self.arrows[a] -= d
                    self.arrows[b] += d
                    what.append("arrows")
            # ideas travel: one weapon may be learned from the other village
            for x, y in ((a, b), (b, a)):
                new = [w for w in self.weapons[x] if w not in self.weapons[y]]
                if new and rng.random() < 0.06:
                    w = new[int(rng.integers(0, len(new)))]
                    if w == "bows" and not self.weapons[y]:
                        continue
                    self.weapons[y].append(w)
                    what.append(f"{w} to {y}")
                    self._log(f"{y} learns {WEAPONS[w]['label']} from {x} traders.", y)
            # the warning travels with the traders (a little)
            ma, mb = va.mean_belief(), vb.mean_belief()
            if abs(ma - mb) > 5:
                lo = vb if ma > mb else va
                lo.belief = np.clip(lo.belief + abs(ma - mb) * 0.015, 0, 100)
            # know-how spreads from the more advanced partner
            ta, tb = self.tech[a], self.tech[b]
            if abs(ta - tb) > 1:
                lo = b if ta > tb else a
                self.tech[lo] += abs(ta - tb) * 0.15
            self.rel[_pair(a, b)] = min(1.0, r + 0.05)
            self.trades += 1
            self._event(type="trade", year=year, a=a, b=b, goods=what)

        # 5. pillage: a hungry village raids the fullest neighbour it is not friendly with
        for n in VILLAGES:
            v = villages[n]
            if v.pop < 15:
                continue
            hunger = max(0.0, min(1.0, (0.4 - v.food) / 0.4))     # stores below ~5 months
            greed = 0.012 * CULTURES[self.culture[n]]["raid"]      # the odd raid for spoils
            if hunger <= 0 and rng.random() >= greed * cfg.raid_aggression:
                continue
            cands = [m for m in self.neighbours(n)
                     if villages[m].pop > 0 and villages[m].food > v.food + 0.15 and self.rel[_pair(n, m)] < 0.6]
            if not cands:
                continue
            m = max(cands, key=lambda c: villages[c].food * villages[c].pop)
            if hunger > 0 and rng.random() >= 0.35 * cfg.raid_aggression * hunger * min(1.5, CULTURES[self.culture[n]]["raid"]):
                continue
            t = villages[m]
            att = self.strength(v, n)
            dfn = self.strength(t, m) * (1.0 + 0.6 * min(t.wall, 4.0) / max(0.5, cfg.wall_threshold))
            p_win = att / max(1e-6, att + dfn)
            won = rng.random() < p_win
            if won:
                units = t.food * t.pop * 0.5
                t.food -= units / t.pop
                v.food = min(cfg.food_cap, v.food + units / v.pop)
                la = _kill(v, round(v.pop * 0.015), rng)
                ld = _kill(t, round(t.pop * 0.035), rng)
                self._log(f"Hungry {n} raids {m} and carries off half its store "
                          f"({ld} of {m} and {la} of {n} killed).", n)
            else:
                la = _kill(v, round(v.pop * 0.04), rng)
                ld = _kill(t, round(t.pop * 0.01), rng)
                self._log(f"Hungry {n} raids {m} and is driven off ({la} of {n} killed).", n)
            self.rel[_pair(n, m)] = -0.6
            self.raids += 1
            self._event(type="raid", year=year, attacker=n, target=m, won=bool(won), dead=int(la + ld))

    # -- the invasion -----------------------------------------------------------
    def kill_mult(self, name: str, wall: float, fighters: float, cfg) -> float:
        """Extra killing power for one siege day; uses up arrows."""
        mult = 1.0 + tech_effects(self.tech[name])["kill"]
        for w in self.weapons[name]:
            spec = WEAPONS[w]
            if spec["wall"] and wall < cfg.wall_threshold:
                continue                    # nothing to shoot from
            if spec["ammo"]:
                if self.arrows[name] <= 0:
                    continue
                need = fighters * getattr(cfg, "arrows_per_fighter_day", 10.0)
                frac = min(1.0, self.arrows[name] / max(1.0, need))
                self.arrows[name] = max(0.0, self.arrows[name] - need)
                mult += spec["kill"] * frac
                if self.arrows[name] <= 0 and name not in self.out_of_arrows:
                    self.out_of_arrows.add(name)
                    self._log(f"{name} has run out of arrows.", name)
                    self._event(type="no_arrows", village=name)
            else:
                mult += spec["kill"]
        return mult

    def view(self, name: str) -> dict:
        lvl = tech_level(self.tech[name])
        nxt = TECH[lvl + 1][0] if lvl + 1 < len(TECH) else None
        return {"weapons": list(self.weapons[name]), "arrows": int(round(self.arrows[name])),
                "culture": self.culture[name],
                "mine": round(self.mine[name], 1),
                "shelter": int(min(self.mine[name] * 3.0, 400.0)) if self.mine[name] >= 5 else 0,
                "ore": {k: int(round(v)) for k, v in self.ore[name].items()},
                "age": TECH[lvl][1], "age_level": lvl, "tech": round(self.tech[name], 1), "tech_next": nxt}

    def relations(self) -> dict:
        return {f"{a}-{b}": round(r, 2) for (a, b), r in self.rel.items()}
