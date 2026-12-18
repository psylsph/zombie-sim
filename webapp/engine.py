#!/usr/bin/env python3
"""Steppable session engine for the zombie-sim web app.

Wraps the replication model in zombie_sim.py without changing it: a Session
holds a live world (villages, rng, year) that can be advanced one year at a
time, nudged by "play god" actions between years, and then handed to a
day-by-day stepper of the invasion. Stepping a Session through a full horizon
and the invasion reproduces zombie_sim.simulate() exactly for the same seed
(checked by `python3 engine.py`).
"""

from __future__ import annotations

import copy
import os
import secrets
import sys
from typing import Any, Optional

import numpy as np

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(_HERE)
if _ROOT not in sys.path:
    sys.path.insert(0, _ROOT)

import zombie_sim as z  # noqa: E402
import rules  # noqa: E402
import dataclasses  # noqa: E402

ORDER = ("Forest", "Hill", "River", "Harbor")          # invasion order (the video's: lands by Forest)
ARRIVAL = {"Forest": 0, "Hill": 6, "River": 11, "Harbor": 17}
ARRIVAL_GAPS = (0, 6, 11, 17)                         # arrival day of the 1st..4th village on the route
# Where the horde can come ashore, and the route it then takes across the island.
# "Forest" is the video's run and the default; it reproduces zombie_sim.invade() exactly.
ROUTES = {
    "Forest": ("Forest", "Hill", "River", "Harbor"),
    "Hill":   ("Hill", "Forest", "River", "Harbor"),
    "River":  ("River", "Forest", "Hill", "Harbor"),
    "Harbor": ("Harbor", "River", "Hill", "Forest"),
}
LANDINGS = ("Forest", "Hill", "River", "Harbor", "random")

# Parameter metadata for the frontend sliders: name -> (label, min, max, step, group)
PARAMS: list[dict] = [
    # belief
    dict(name="belief_start", label="Starting belief", min=0, max=100, step=1, group="Belief"),
    dict(name="belief_decay_base", label="Decay per quiet year (flat)", min=0, max=3, step=0.05, group="Belief"),
    dict(name="belief_decay_slope", label="Decay per point of belief", min=0, max=0.1, step=0.005, group="Belief"),
    dict(name="transmission", label="Child inherits (× adult belief)", min=0.5, max=1.1, step=0.01, group="Belief"),
    # song
    dict(name="song_protection", label="Song cancels decay", min=0, max=1, step=0.05, group="Song"),
    dict(name="song_floor", label="Song belief floor", min=0, max=100, step=1, group="Song"),
    dict(name="song_rate", label="Chance a song starts / yr", min=0, max=0.2, step=0.002, group="Song"),
    dict(name="song_belief_min", label="Min belief for a song", min=0, max=100, step=1, group="Song"),
    dict(name="song_learning", label="Child learns the song", min=0, max=1, step=0.05, group="Song"),
    # village
    dict(name="yield_per_worker", label="Food yield per worker", min=1, max=6, step=0.1, group="Village"),
    dict(name="birth_rate", label="Birth rate", min=0, max=0.15, step=0.001, group="Village"),
    dict(name="build_per_worker", label="Wall metres per worker-yr", min=0, max=0.05, step=0.001, group="Village"),
    dict(name="defense_share", label="Free labour → walls", min=0, max=1, step=0.05, group="Village"),
    dict(name="storage_share", label="Free labour → stored food", min=0, max=1, step=0.05, group="Village"),
    # invasion
    dict(name="zombie_count", label="Horde size", min=1000, max=30000, step=500, group="Invasion"),
    dict(name="kill_rate", label="Kills / fighter / day", min=0.1, max=3, step=0.05, group="Invasion"),
    dict(name="wall_damage", label="Wall lost / zombie / day (m)", min=0, max=2e-5, step=5e-7, group="Invasion"),
    dict(name="harass", label="Defenders lost / zombie / day", min=0, max=5e-4, step=5e-6, group="Invasion"),
    dict(name="wall_threshold", label="Wall height that is unclimbable (m)", min=0, max=4, step=0.1, group="Invasion"),
    dict(name="rot_start", label="Day the horde starts to rot", min=0, max=100, step=1, group="Invasion"),
    # scripted beats
    dict(name="drought_year", label="Drought / false-alarm year", min=1, max=100, step=1, group="Events"),
    dict(name="drought_factor", label="Drought harvest factor", min=0.1, max=1.5, step=0.05, group="Events"),
    dict(name="events", label="Scripted beats on (the video's year-80 drought etc.)", min=0, max=1, step=1, group="Events", bool=True),
    # extended rules (rules.py)
    dict(name="extended", label="Extended rules (weapons, trade, raids, weather, ages, waves)", min=0, max=1, step=1, group="World", bool=True),
    dict(name="wave_interval", label="Override: years between hordes (0 = every horizon)", min=0, max=200, step=5, group="World"),
    dict(name="wave_growth", label="Each horde bigger by ×", min=1, max=2, step=0.05, group="World"),
    dict(name="weather", label="Random weather", min=0, max=1, step=1, group="World", bool=True),
    dict(name="tech_rate", label="Speed of progress", min=0, max=4, step=0.1, group="World"),
    dict(name="invent_rate", label="Weapon invention rate", min=0, max=4, step=0.1, group="World"),
    dict(name="arrow_rate", label="Arrows per fletcher-year", min=0, max=200, step=5, group="World"),
    dict(name="arrows_per_fighter_day", label="Arrows shot / fighter / day", min=1, max=40, step=1, group="World"),
    dict(name="trade_rate", label="Trade rate", min=0, max=1, step=0.05, group="World"),
    dict(name="raid_aggression", label="Raid aggression", min=0, max=4, step=0.1, group="World"),
]


def config_from_dict(d: dict | None) -> z.Config:
    """Build a Config from a (possibly partial) dict of overrides, coercing types."""
    cfg = rules.XConfig()
    for k, val in (d or {}).items():
        if not hasattr(cfg, k):
            continue
        cur = getattr(cfg, k)
        try:
            if isinstance(cur, bool):
                nv: Any = bool(val) if isinstance(val, bool) else str(val).lower() in ("1", "true")
            elif isinstance(cur, int):
                nv = int(round(float(val)))
            elif isinstance(cur, float):
                nv = float(val)
            elif isinstance(cur, tuple):
                nv = tuple(float(x) for x in val)
            else:
                continue
        except (TypeError, ValueError):
            continue
        setattr(cfg, k, nv)
    # sanity clamps on the few knobs that would otherwise lock the sim up
    cfg.zombie_count = max(0, cfg.zombie_count)
    cfg.song_protection = max(0.0, min(1.0, cfg.song_protection))
    cfg.defense_share = max(0.0, min(1.0, cfg.defense_share))
    cfg.storage_share = max(0.0, min(1.0, cfg.storage_share))
    if cfg.defense_share + cfg.storage_share > 1.0:
        cfg.storage_share = max(0.0, 1.0 - cfg.defense_share)
    cfg.transmission = max(0.0, min(1.2, cfg.transmission))
    cfg.drought_factor = max(0.0, cfg.drought_factor)
    return cfg


class Invasion:
    """Day-by-day stepper of the horde, matching zombie_sim.invade() exactly."""

    def __init__(self, villages: dict, cfg: z.Config, rng: np.random.Generator, landing: str = "Forest",
                 ext: "Optional[rules.Ext]" = None):
        self.ext = ext
        self.cfg = cfg
        self.villages = villages
        self.order = list(ROUTES.get(landing, ORDER))
        self.arrival = dict(zip(self.order, ARRIVAL_GAPS))
        self.fighting = {n: float(villages[n].pop) for n in self.order}
        self.pop = 0.0
        self.zombies = float(cfg.zombie_count) * rng.uniform(*cfg.spread_count)
        self.rot_mult = rng.uniform(*cfg.spread_rot)
        self.kill_mult = rng.uniform(*cfg.spread_kill)
        self.dmg_mult = rng.uniform(*cfg.spread_damage)
        self.day = 0
        self.idx = 0
        self.current: Optional[str] = None
        self.start_pop = 0.0
        self.fell: dict[str, int] = {}
        self.status = {n: "pending" for n in self.order}
        self.hidden = {n: 0.0 for n in self.order}       # extended rules: sheltering in the mine
        self.done = False
        self.result: Optional[dict] = None
        self.history: list[dict] = []

    # -- internals ---------------------------------------------------------
    def _finish(self, reason: str) -> None:
        if self.done:
            return
        if self.current is not None:
            self.fighting[self.current] = max(0.0, self.pop) + self.hidden.get(self.current, 0.0)
            self.status[self.current] = "held"
            self.current = None
        for n in self.order:
            if self.status[n] == "pending":
                self.status[n] = "spared"
        self.done = True
        survivors = int(round(sum(max(0.0, self.fighting[n]) for n in self.order)))
        self.result = {
            "survived": survivors > 0,
            "survivors": survivors,
            "fall_days": dict(self.fell),
            "zombies_end": int(max(0.0, self.zombies)),
            "reason": reason,
            "day": self.day,
        }
        self._record()

    def _record(self) -> None:
        snap = self._raw()
        self.history.append(snap)

    def _raw(self) -> dict:
        pops = {}
        for n in self.order:
            if n == self.current:
                pops[n] = int(round(max(0.0, self.pop) + self.hidden.get(n, 0.0)))
            elif self.status[n] == "fallen":
                pops[n] = int(round(max(0.0, self.fighting[n])))   # 0 unless some hid in the mine
            else:
                pops[n] = int(round(max(0.0, self.fighting[n])))
        return {
            "day": self.day,
            "order": list(self.order),
            "zombies": int(round(max(0.0, self.zombies))),
            "current": self.current,
            "pops": pops,
            "walls": {n: round(self.villages[n].wall, 2) for n in self.order},
            "status": dict(self.status),
            "arrows": {n: int(round(self.ext.arrows[n])) for n in self.order} if self.ext else None,
            "hidden": {n: int(round(h)) for n, h in self.hidden.items()},
            "fall_days": dict(self.fell),
            "done": self.done,
            "result": self.result,
        }

    def snapshot(self) -> dict:
        if self.history:
            return self.history[-1]
        return self._raw()

    def _start_next(self) -> bool:
        """Arrive at the next village that still has people. False if none left."""
        while self.idx < len(self.order):
            name = self.order[self.idx]
            pop = self.fighting[name]
            if pop <= 0:
                self.status[name] = "empty"
                self.idx += 1
                continue
            self.day = max(self.day, self.arrival[name])
            self.current = name
            if self.ext is not None:
                h = self.ext.shelter(name, pop, self.cfg)
                if h >= 1:
                    self.hidden[name] = h
                    pop -= h
                    self.ext._log(f"{int(h)} of {name}'s children and old people hide in the mine.", name)
            self.start_pop = pop
            self.pop = pop
            self.status[name] = "fighting"
            if self.day >= self.cfg.invasion_days:
                # the day window ran out before the horde got here
                self.status[name] = "held"
                self.current = None
                self.idx += 1
                continue
            return True
        return False

    # -- public ------------------------------------------------------------
    def step_day(self) -> dict:
        """Advance one day. Returns the day's snapshot (or final state if done)."""
        if self.done:
            return self.snapshot()
        cfg = self.cfg
        if self.current is None and not self._start_next():
            self._finish("horde rotted out" if self.zombies <= 1 else "no villages left")
            return self.snapshot()

        name = self.current
        v = self.villages[name]
        if self.day >= cfg.rot_start:
            rot = min(0.35, (cfg.rot_base + cfg.rot_accel * (self.day - cfg.rot_start)) * self.rot_mult)
            self.zombies *= 1.0 - rot
            if self.zombies <= 1:
                self._finish("horde rotted out")
                return self.snapshot()

        pop = self.pop
        fighters = pop * 0.62
        if self.hidden.get(name):
            fighters = min(pop, (pop + self.hidden[name]) * 0.62)   # the non-fighters are below
        if v.wall >= cfg.wall_threshold:
            kill = fighters * cfg.kill_rate * self.kill_mult * (0.55 + 0.45 * min(v.wall / 4.0, 1.0))
            losses = self.zombies * cfg.harass
            v.wall = max(0.0, v.wall - self.zombies * cfg.wall_damage * self.dmg_mult)
        else:  # climbable: the village is overrun
            kill = fighters * cfg.kill_rate * self.kill_mult * 0.30
            losses = pop * cfg.overrun_loss
        if self.ext is not None:
            kill *= self.ext.kill_mult(name, v.wall, fighters, cfg)
        self.zombies -= min(kill, self.zombies)
        losses = min(losses, pop)
        pop -= losses
        self.zombies += losses * 0.5
        self.day += 1
        self.pop = pop

        if pop <= max(2.0, self.start_pop * 0.03):
            self.fell[name] = self.day
            self.status[name] = "fallen"
            escaping = max(0.0, pop) * cfg.flee_share
            nxt = self.idx + 1
            if nxt < len(self.order):
                self.fighting[self.order[nxt]] += escaping * (1.0 - cfg.bitten_share)
            self.fighting[name] = 0.0
            if self.hidden.get(name) and self.ext is not None:
                found = float(self.ext.rng.uniform(0.05, 0.3))
                surv = self.hidden[name] * (1.0 - found)
                self.fighting[name] = surv
                self.hidden[name] = 0.0
                self.ext._log(f"{name} falls, but {int(round(surv))} survive hidden in the mine "
                              f"(the horde found {int(round(surv / (1 - found) * found))}).", name)
            self.current = None
            self.idx = nxt

        if self.zombies <= 1:
            self._finish("horde rotted out")
        elif self.day >= cfg.invasion_days and self.current is None:
            self._finish("day window ran out")
        self._record()
        return self.snapshot()


class Session:
    """A live world that the API can step, inspect and interfere with."""

    def __init__(self, cfg: z.Config, seed: int, horizon: int = 100, landing: str = "random"):
        self.id = secrets.token_urlsafe(6)
        self.landing_choice = landing if (landing in ROUTES or landing == "random") else "random"
        self.landing = self._pick_landing()
        self.cfg = cfg
        self.seed = seed
        self.horizon = max(1, min(200, int(horizon)))
        self.rng = np.random.default_rng(seed)
        self.villages = z.make_world(cfg, self.rng)
        self.year = 0
        self.phase = "prepare"        # prepare -> ready -> invasion -> done
        self.inv: Optional[Invasion] = None
        self.result: Optional[dict] = None
        self.log: list[dict] = []
        self.created = None
        # extended rules: weapons, trade, raids, weather, ages and repeated hordes
        self.ext: Optional[rules.Ext] = rules.Ext(seed) if getattr(cfg, "extended", False) else None
        if self.ext:
            self.ext.bind(self.villages)
            for text, vil in self.ext.drain_logs():
                self.log_event(text, vil)
        self.wave = 1
        self.next_wave = self.horizon
        self.waves: list[dict] = []

    def _pick_landing(self) -> str:
        if self.landing_choice == "random":
            # a fresh pick every game and every wave (not tied to the seed)
            return secrets.choice(list(ROUTES))
        return self.landing_choice

    def _target_year(self) -> int:
        if self.ext:
            cap = int(getattr(self.cfg, "max_years", 0) or 0)
            return min(self.next_wave, cap) if cap > 0 else self.next_wave
        return self.horizon

    # -- reading -----------------------------------------------------------
    def _village_view(self, name: str) -> dict:
        v = self.villages[name]
        workers = int(((v.age >= 12) & (v.age <= 65)).sum())
        return {
            "name": name,
            "pop": v.pop,
            "belief": round(v.mean_belief(), 1),
            "wall": round(v.wall, 3),
            "food": round(v.food, 3),
            "training": round(v.training, 3),
            "song": v.has_song(),
            "song_knowers": int(v.song.sum()),
            "workers": workers,
            "soil": v.soil,
            "wood": v.wood,
            **(self.ext.view(name) if self.ext else {}),
        }

    def snapshot(self) -> dict:
        return {
            "id": self.id,
            "phase": self.phase,
            "landing": self.landing,
            "landing_choice": self.landing_choice,
            "year": self.year,
            "horizon": self._target_year() if self.ext else self.horizon,
            "extended": bool(self.ext),
            "wave": self.wave,
            "next_wave": self.next_wave if self.ext else self.horizon,
            "waves": self.waves,
            "weather": self.ext.weather if self.ext else None,
            "relations": self.ext.relations() if self.ext else None,
            "events": self.ext.events[-60:] if self.ext else [],
            "stats": {"trades": self.ext.trades, "raids": self.ext.raids} if self.ext else None,
            "seed": self.seed,
            "villages": [self._village_view(n) for n in z.VILLAGES],
            "threshold": self.cfg.wall_threshold,
            "invasion": self.inv.snapshot() if self.inv else None,
            "invasion_days_so_far": len(self.inv.history) if self.inv else 0,
            "result": self.result,
            "log": self.log[-300:],
        }

    def log_event(self, text: str, village: Optional[str] = None) -> None:
        self.log.append({"year": self.year, "phase": self.phase, "village": village, "text": text})

    # -- stepping ----------------------------------------------------------
    def step(self, years: int = 1) -> list[dict]:
        """Advance the preparation phase by up to `years` years. Returns yearly records."""
        recs: list[dict] = []
        if self.phase not in ("prepare",):
            return recs
        years = max(1, int(years))
        for _ in range(years):
            if self.phase != "prepare" or self.year >= self._target_year():
                break
            self.year += 1
            year = self.year
            drought = self.cfg.events and year == self.cfg.drought_year
            if self.ext:
                self.ext.pre_year(year, self.villages, self.cfg)
            for name in z.VILLAGES:
                v = self.villages[name]
                if v.pop == 0:
                    recs.append({"year": year, "village": name, "pop": 0,
                                 "wall": round(v.wall, 3), "belief": 0.0,
                                 "song": False, "food": round(v.food, 3), "extinct": True})
                    continue
                growth = max(0.12, 1.0 - min(0.88, v.pop / 420.0))
                vcfg = self.ext.village_cfg(name, self.cfg) if self.ext else self.cfg
                rec = z.one_year(v, vcfg, self.rng, year, drought, growth)
                if rec:
                    rec["village"] = name
                    recs.append(rec)
            if self.cfg.events and year == self.cfg.drought_year:
                # scripted beats, verbatim from simulate()
                self.villages["Forest"].belief *= 0.45
                self.villages["Harbor"].food *= 0.45
                for name in ("Hill", "Forest"):
                    v = self.villages[name]
                    if v.pop > 25:
                        keep = self.rng.permutation(v.pop)[: v.pop - 12]
                        v.age, v.belief, v.song = v.age[keep], v.belief[keep], v.song[keep]
                self.log_event(f"Year {year}: drought. Forest's false alarm halves its belief, "
                               "raids halve Harbor's store, Hill and Forest lose 12 people each.")
                # patch this year's records so the chart shows the after-effects
                for rec in recs:
                    if rec["year"] != year:
                        continue
                    v = self.villages[rec["village"]]
                    rec["pop"] = v.pop
                    rec["belief"] = round(v.mean_belief(), 1)
                    rec["food"] = round(v.food, 3)
                    rec["song"] = v.has_song()
            if self.ext:
                self.ext.year(year, self.villages, self.cfg)
                for text, vil in self.ext.drain_logs():
                    self.log_event(f"Year {year}: {text}", vil)
                for rec in recs:
                    if rec["year"] == year:
                        v = self.villages[rec["village"]]
                        rec.update(pop=v.pop, belief=round(v.mean_belief(), 1), food=round(v.food, 3),
                                   song=v.has_song(), wall=round(v.wall, 3))
            alive_now = sum(v.pop for v in self.villages.values())
            if self.ext and alive_now <= 0:
                self.phase = "done"
                self.result = {"survived": False, "survivors": 0, "fall_days": {},
                               "zombies_end": 0, "reason": f"year {self.year}: the last person died"}
                self.log_event(f"Year {self.year}: the last person on the island dies. The chronicle ends "
                               f"after {len(self.waves)} hordes.")
            elif self.ext and int(getattr(self.cfg, "max_years", 0) or 0) > 0 and self.year >= int(self.cfg.max_years):
                self.phase = "done"
                alive = sum(v.pop for v in self.villages.values())
                self.result = {"survived": alive > 0, "survivors": alive, "fall_days": {},
                               "zombies_end": 0, "reason": f"year {self.year}: the chronicle ends"}
                self.log_event(f"Year {self.year}: the chronicle ends with {alive} people alive after {len(self.waves)} hordes.")
            elif self.year >= self._target_year():
                self.phase = "ready"
                self.log_event(f"Year {self.year}: horde #{self.wave} is on the horizon"
                               + (f" ({self._wave_size():,} strong)." if self.ext else "."))
        return recs

    def _wave_size(self) -> int:
        g = float(getattr(self.cfg, "wave_growth", 1.0)) ** (self.wave - 1)
        return int(self.cfg.zombie_count * g)

    def start_invasion(self) -> None:
        if self.phase == "ready":
            cfg = self.cfg
            if self.ext:
                cfg = dataclasses.replace(self.cfg, zombie_count=self._wave_size())
                if self.wave > 1:
                    self.landing = self._pick_landing()
            self.inv = Invasion(self.villages, cfg, self.rng, self.landing, ext=self.ext)
            self.phase = "invasion"
            self.log_event(f"The horde comes out of the ocean next to {self.landing}: " + " → ".join(self.inv.order) + ".")

    def invade_days(self, days: int = 1) -> list[dict]:
        """Advance the invasion by `days` days. Returns snapshots for those days."""
        if self.phase == "ready":
            self.start_invasion()
        if self.phase != "invasion" or self.inv is None:
            return []
        snaps: list[dict] = []
        for _ in range(max(1, int(days))):
            if self.inv.done:
                break
            snaps.append(self.inv.step_day())
        if self.ext:
            for text, vil in self.ext.drain_logs():
                self.log_event(f"Day {self.inv.day}: {text}", vil)
        if self.inv.done:
            self.phase = "done"
            self.result = self.inv.result
            self._dump_invasion_into_log()
            if self.ext:
                self._end_wave()
        return snaps

    def _end_wave(self) -> None:
        """Extended rules: survivors carry on and the next horde is scheduled."""
        r = dict(self.result or {})
        left = float(r.get("zombies_end") or 0)
        hid = sum(self.inv.fighting.values())
        if left > 0 and hid > 0:
            # every village fell and the horde is still on the island: it hunts through the
            # mines. A big horde finds nearly everyone; a dying one gives up.
            keep = float(np.exp(-left / 15000.0))
            for n in self.inv.fighting:
                self.inv.fighting[n] = float(np.floor(self.inv.fighting[n] * keep))
            after = int(sum(self.inv.fighting.values()))
            self.log_event(f"Day {self.inv.day}: {int(left):,} zombies roam the empty island and dig through "
                           f"the mines: {int(hid) - after} of those hiding are found, {after} still live.")
            r["survivors"] = after
            r["survived"] = after > 0
            self.result = {**(self.result or {}), "survivors": after, "survived": after > 0}
        r.update(wave=self.wave, year=self.year, landing=self.landing, horde=self._wave_size())
        self.waves.append(r)
        self.ext.after_wave(self.villages, self.inv, self.cfg)
        alive = sum(v.pop for v in self.villages.values())
        if alive <= 0:
            self.log_event(f"Horde #{self.wave} has killed everyone on the island.")
            return                                   # phase stays "done": game over
        self.wave += 1
        self.next_wave = self.year + (int(getattr(self.cfg, "wave_interval", 0) or 0) or self.horizon)
        self.phase = "prepare"
        self.result = None
        self.log_event(f"{alive} people survive horde #{self.wave - 1}. The survivors rebuild; "
                       f"the next horde is due in year {self.next_wave}.")

    def _dump_invasion_into_log(self) -> None:
        r = self.result or {}
        parts = [f"{n} fell on day {d}" for n, d in r.get("fall_days", {}).items()]
        if parts:
            self.log_event("Invasion: " + "; ".join(parts) + f". Survivors: {r.get('survivors', 0)}.")

    # -- playing god -------------------------------------------------------
    def act(self, village: str, action: str, value: Any = None) -> dict:
        """Apply a god intervention. Returns {ok, text} (or {ok: False, error})."""
        if village not in self.villages:
            return {"ok": False, "error": f"unknown village {village!r}"}
        v = self.villages[village]
        rng = np.random.default_rng(int(self.rng.integers(0, 2**31 - 1)))
        text: str

        def num(x, default=0.0):
            try:
                return float(x)
            except (TypeError, ValueError):
                return default

        if action == "set_belief":
            b = max(0.0, min(100.0, num(value, 0.0)))
            v.belief = np.full(v.pop, b) if v.pop else v.belief
            text = f"Belief set to {b:.0f}"
        elif action == "nudge_belief":
            d = num(value, 0.0)
            v.belief = np.clip(v.belief + d, 0.0, 100.0)
            text = f"Belief {'+' if d >= 0 else ''}{d:.0f}"
        elif action == "doubt":
            v.belief = v.belief * 0.45
            text = "A false alarm: belief cut to 45%"
        elif action == "inspire":
            v.belief = np.clip(v.belief * 1.25 + 8.0, 0.0, 100.0)
            text = "Inspired: belief boosted 25% + 8"
        elif action == "teach_song":
            if v.pop == 0:
                return {"ok": False, "error": "nobody left to teach"}
            if v.has_song():
                return {"ok": False, "error": "already singing"}
            idx = int(np.argmax(v.belief))
            v.song = v.song.copy()
            v.song[idx] = True
            text = "The warning became a song"
        elif action == "forget_song":
            if not v.has_song():
                return {"ok": False, "error": "no song to forget"}
            v.song = np.zeros(v.pop, dtype=bool)
            text = "The song is forgotten"
        elif action == "set_wall":
            w = max(0.0, min(20.0, num(value, 0.0)))
            v.wall = w
            text = f"Wall raised/lowered to {w:.1f} m"
        elif action == "raze_wall":
            v.wall = 0.0
            text = "Wall razed to the ground"
        elif action == "set_food":
            f = max(0.0, min(2.0, num(value, 0.0)))
            v.food = f
            text = f"Store set to {f:.2f} years"
        elif action == "blight":
            v.food = round(v.food * 0.4, 3)
            text = "Blight: stored food cut to 40%"
        elif action == "add_people":
            n = int(max(1, min(200, num(value, 25))))
            ages = rng.uniform(15, 45, size=n)
            mean_b = v.mean_belief() if v.pop else 50.0
            belief = np.clip(rng.normal(mean_b, 8.0, size=n), 0, 100)
            song = np.zeros(n, dtype=bool)
            if v.has_song():
                song = rng.random(n) < self.cfg.song_learning
            v.age = np.concatenate([v.age, ages])
            v.belief = np.concatenate([v.belief, belief])
            v.song = np.concatenate([v.song, song])
            text = f"{n} settlers arrive"
        elif action == "cull":
            n = int(max(1, min(v.pop - 1, int(round(v.pop * num(value, 0.25))))) if v.pop > 1 else 0)
            if n <= 0:
                return {"ok": False, "error": "nobody to cull"}
            keep = rng.permutation(v.pop)[: v.pop - n]
            v.age, v.belief, v.song = v.age[keep], v.belief[keep], v.song[keep]
            text = f"Plague: {n} died"
        elif action == "kill_song_holder":
            if not v.has_song():
                return {"ok": False, "error": "no song to forget"}
            holders = np.flatnonzero(v.song)
            idx = int(rng.choice(holders))
            keep = np.ones(v.pop, dtype=bool)
            keep[idx] = False
            v.age, v.belief, v.song = v.age[keep], v.belief[keep], v.song[keep]
            text = "The song-holder died"
        else:
            return {"ok": False, "error": f"unknown action {action!r}"}

        self.log.append({"year": self.year, "phase": self.phase, "village": village,
                         "text": f"{village}: {text}", "god": True})
        return {"ok": True, "text": text}


# -- ensembles ---------------------------------------------------------------

def _batch_one(args: tuple) -> dict:
    cfg_d, seed, horizon = args
    cfg = config_from_dict(cfg_d)
    if not getattr(cfg, "extended", False):
        return z.simulate(cfg, seed, horizon=horizon)
    # extended rules: play the first horde out through a Session (random landing)
    s = Session(cfg, seed, horizon, landing="random")
    s.step(horizon)
    pops = {n: s.villages[n].pop for n in z.VILLAGES}
    songs = sum(s.villages[n].has_song() for n in z.VILLAGES)
    s.invade_days(100000)
    r = s.waves[0] if s.waves else (s.result or {"survived": False, "survivors": 0})
    return {"seed": seed, "songs": songs, "survived": bool(r.get("survived")),
            "survivors": int(r.get("survivors", 0)), "population": sum(pops.values())}


def run_batch(cfg_d: dict | None, runs: int = 200, horizon: int = 100,
              seed: int = 1, workers: int = 4) -> dict:
    """Monte Carlo replicates with the given config. Returns a summary plus per-run rows."""
    from concurrent.futures import ProcessPoolExecutor

    runs = max(1, min(2000, int(runs)))
    horizon = max(1, min(200, int(horizon)))
    jobs = [(cfg_d or {}, int(seed) + i, horizon) for i in range(runs)]
    results: list[dict] = []
    if runs >= 20 and (workers or 1) > 1:
        try:
            with ProcessPoolExecutor(max_workers=workers) as ex:
                results = list(ex.map(_batch_one, jobs, chunksize=max(1, runs // (workers * 4))))
        except Exception:
            results = []
    if not results:
        results = [_batch_one(j) for j in jobs]
    summary = z.summarise(results)
    rows = [{"seed": r["seed"], "songs": r["songs"], "survived": r["survived"],
             "survivors": r["survivors"], "population": r["population"]} for r in results]
    return {"summary": summary, "runs": runs, "horizon": horizon, "seed": seed, "rows": rows}


# -- self-test ---------------------------------------------------------------

def _selftest(n: int = 25) -> None:
    """Stepped sessions must reproduce simulate() exactly."""
    bad = 0
    for seed in range(1, n + 1):
        for horizon in (100, 50, 10):
            cfg = z.Config()
            ref = z.simulate(cfg, seed, horizon=horizon)
            s = Session(copy.deepcopy(cfg), seed, horizon, landing="Forest")
            recs = s.step(horizon)
            last = {}
            for r in recs:
                if r["year"] == horizon:
                    last[r["village"]] = r
            # capture exact pre-invasion state (invasion mutates village walls)
            pre_walls = {n_: round(s.villages[n_].wall, 2) for n_ in z.VILLAGES}
            pre_pops = {n_: s.villages[n_].pop for n_ in z.VILLAGES}
            pre_beliefs = {n_: round(s.villages[n_].mean_belief(), 1) for n_ in z.VILLAGES}
            s.invade_days(10000)
            got = {
                "survived": s.result["survived"],
                "survivors": s.result["survivors"],
                "fall_days": s.result["fall_days"],
                "zombies_end": s.result["zombies_end"],
            }
            ok = (pre_walls == ref["walls"] and pre_pops == ref["pops"]
                  and pre_beliefs == ref["beliefs"]
                  and got["survived"] == ref["survived"]
                  and got["survivors"] == ref["survivors"]
                  and got["fall_days"] == ref["fall_days"]
                  and got["zombies_end"] == ref["zombies_end"])
            if not ok:
                bad += 1
                print(f"MISMATCH seed={seed} horizon={horizon}")
                print("  ref walls", ref["walls"], "got", pre_walls)
                print("  ref pops", ref["pops"], "got", pre_pops)
                print("  ref beliefs", ref["beliefs"], "got", pre_beliefs)
                print("  ref result", {k: ref[k] for k in ("survived", "survivors", "fall_days", "zombies_end")})
                print("  got result", got)
    print(f"selftest: {n * 3 - bad}/{n * 3} identical" + (" — OK" if bad == 0 else f" — {bad} MISMATCHES"))


if __name__ == "__main__":
    if "--selftest" in sys.argv:
        _selftest()
    else:
        cfg = z.Config()
        print("params:", len(PARAMS), "config fields:", len(cfg.__dataclass_fields__))
