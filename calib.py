#!/usr/bin/env python3
"""Calibration view: the video's checkpoints against this model, one seed."""
import sys
from zombie_sim import Config, simulate, VILLAGES

CHECKPOINTS = {5: {"Harbor": 1.5, "River": 1.5, "Forest": 1.5, "Hill": 0.4},
               20: {"Forest": 3.8},
               100: {"Harbor": 4.0, "River": 1.6, "Forest": 0.9, "Hill": 0.15}}

seed = int(sys.argv[1]) if len(sys.argv) > 1 else 1
cfg = Config()
out = simulate(cfg, seed, horizon=100, record=True)
hist = out["history"]

print(f"seed {seed}: population {out['population']}  songs {out['songs']} {out['song_villages']}")
print(f"survived={out['survived']} survivors={out['survivors']} fall_days={out['fall_days']}")
print(f"\n{'yr':>4} " + " ".join(f"{n:>16}" for n in VILLAGES))
print(f"{'':>4} " + " ".join(f"{'pop wall belief s':>16}" for _ in VILLAGES))
for year in (1, 5, 9, 20, 30, 47, 50, 80, 94, 100):
    row = {r["village"]: r for r in hist if r["year"] == year}
    cells = []
    for n in VILLAGES:
        r = row.get(n)
        if not r:
            cells.append(f"{'-':>16}")
            continue
        mark = "S" if r["song"] else "-"
        cells.append(f"{r['pop']:>4}{r['wall']:>6.2f}{r['belief']:>6.1f} {mark}".rjust(16))
    print(f"{year:>4} " + " ".join(cells))

print("\nvideo checkpoints")
for year, expect in CHECKPOINTS.items():
    row = {r["village"]: r for r in hist if r["year"] == year}
    for name, target in expect.items():
        got = row.get(name, {}).get("wall")
        print(f"  year {year:>3} {name:<7} target {target:>5.2f} m  got {got if got is not None else 'n/a'}")
