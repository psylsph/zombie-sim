#!/usr/bin/env python3
"""Full replication run: 1,000 replicates, horizons, and an event ablation.

Writes results/*.json and a markdown summary of the tables.
"""
from __future__ import annotations

import json
from dataclasses import asdict
from pathlib import Path

from zombie_sim import Config, simulate, summarise

HERE = Path(__file__).parent
OUT = HERE / "results"


def sweep(cfg: Config, runs: int, horizon: int, seed0: int = 1) -> dict:
    results = [simulate(cfg, seed0 + i, horizon=horizon) for i in range(runs)]
    summary = summarise(results)
    summary["horizon"] = horizon
    summary["config"] = asdict(cfg)
    return {"summary": summary, "results": results}


def main() -> None:
    OUT.mkdir(exist_ok=True)
    cfg = Config()

    main_run = sweep(cfg, 1000, 100)
    (OUT / "runs-1000.json").write_text(json.dumps(main_run, indent=1))
    print("1000 runs:", {k: main_run["summary"][k] for k in
                         ("survival_rate", "mean_songs", "population_median", "mean_survivors")})

    horizons = {}
    for h in (10, 50, 100):
        run = sweep(cfg, 500, h)
        horizons[h] = run["summary"]
        print(f"horizon {h:>3}: {run['summary']['survival_rate']}")
    (OUT / "horizons.json").write_text(json.dumps(horizons, indent=1))

    quiet = Config()
    quiet.events = False
    inherit = Config()
    inherit.song_protection = 0.0          # a song with no protective effect at all
    inherit.song_floor = 0.0
    no_song_effect = sweep(inherit, 500, 100)
    (OUT / "no-song-effect.json").write_text(json.dumps(no_song_effect, indent=1))
    print("song with no effect:", no_song_effect["summary"]["survival_rate"])

    rows = [("# 1,000 replicates, invasion at year 100", main_run["summary"]),
            ("# Horizon comparison (500 replicates each)",
             {str(k): v for k, v in horizons.items()}),
            ("# Ablation: song that protects nothing", no_song_effect["summary"])]
    lines = []
    for title, summary in rows:
        if "by_song" in summary:
            lines.append(title)
            lines.append(f"survival {summary['survival_rate']*100:.1f}%  "
                         f"mean songs {summary['mean_songs']}  "
                         f"population(median) {summary['population_median']}  "
                         f"mean survivors {summary['mean_survivors']}")
            for k, v in summary["by_song"].items():
                lines.append(f"  songs {k:>2}: {v['runs']:>4} runs  survived {v['rate']*100:>5.1f}%")
            lines.append("")
        else:
            lines.append(title)
            for h, s in summary.items():
                lines.append(f"  {h:>3} years: survival {s['survival_rate']*100:5.1f}%  "
                             f"pop {s['population_median']}  songs {s['mean_songs']}")
            lines.append("")
    (OUT / "summary.txt").write_text("\n".join(lines))
    print("\n".join(lines))


if __name__ == "__main__":
    main()
