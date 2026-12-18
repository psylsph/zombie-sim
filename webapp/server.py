#!/usr/bin/env python3
"""FastAPI server for the zombie-sim interactive web app.

Run:  python3 server.py            (binds 0.0.0.0:8899)
or:   python3 -m uvicorn server:app --host 0.0.0.0 --port 8899
"""

from __future__ import annotations

import threading
import time
from dataclasses import asdict
from pathlib import Path
from typing import Any, Optional

import uvicorn
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

import engine

HERE = Path(__file__).resolve().parent
STATIC = HERE / "static"

app = FastAPI(title="Zombie Sim", docs_url="/api/docs")
app.mount("/static", StaticFiles(directory=str(STATIC)), name="static")

_lock = threading.Lock()
_sessions: dict[str, engine.Session] = {}
_session_created: dict[str, float] = {}
MAX_SESSIONS = 120
SESSION_TTL = 6 * 3600


def _prune() -> None:
    now = time.time()
    for sid in list(_sessions):
        if now - _session_created.get(sid, 0) > SESSION_TTL:
            _sessions.pop(sid, None)
            _session_created.pop(sid, None)
    while len(_sessions) > MAX_SESSIONS:
        oldest = min(_session_created, key=_session_created.get)
        _sessions.pop(oldest, None)
        _session_created.pop(oldest, None)


def _get(sid: str) -> engine.Session:
    with _lock:
        s = _sessions.get(sid)
        if s is None:
            raise HTTPException(404, "session not found (expired or server restarted)")
        return s


class NewSessionBody(BaseModel):
    config: dict[str, Any] = Field(default_factory=dict)
    seed: int = 1
    horizon: int = 100
    landing: str = "random"      # random (new pick each horde) | Forest (the video) | Hill | River | Harbor


class StepBody(BaseModel):
    years: int = 1


class InvadeBody(BaseModel):
    days: int = 1


class ActBody(BaseModel):
    village: str
    action: str
    value: Any = None


class BatchBody(BaseModel):
    config: dict[str, Any] = Field(default_factory=dict)
    runs: int = 200
    horizon: int = 100
    seed: int = 1
    workers: int = 4


@app.get("/")
def index() -> FileResponse:
    return FileResponse(STATIC / "index.html")


@app.get("/api/params")
def params() -> dict:
    cfg = engine.rules.XConfig()
    return {
        "params": engine.PARAMS,
        "defaults": asdict(cfg),
        "villages": list(engine.z.VILLAGES),
        "order": list(engine.ORDER),
        "arrival": dict(engine.ARRIVAL),
    }


@app.post("/api/session")
def new_session(body: NewSessionBody) -> dict:
    cfg = engine.config_from_dict(body.config)
    s = engine.Session(cfg, body.seed, body.horizon, body.landing)
    with _lock:
        _sessions[s.id] = s
        _session_created[s.id] = time.time()
        _prune()
    return {"state": s.snapshot(), "config": asdict(cfg)}


@app.post("/api/session/{sid}/step")
def step(sid: str, body: StepBody) -> dict:
    s = _get(sid)
    with _lock:
        recs = s.step(body.years)
        return {"state": s.snapshot(), "records": recs}


@app.post("/api/session/{sid}/invade")
def invade(sid: str, body: InvadeBody) -> dict:
    s = _get(sid)
    with _lock:
        snaps = s.invade_days(body.days)
        return {"state": s.snapshot(), "snapshots": snaps}


@app.post("/api/session/{sid}/act")
def act(sid: str, body: ActBody) -> dict:
    s = _get(sid)
    with _lock:
        res = s.act(body.village, body.action, body.value)
        return {"state": s.snapshot(), **res}


@app.post("/api/batch")
def batch(body: BatchBody) -> dict:
    return engine.run_batch(body.config, body.runs, body.horizon, body.seed, body.workers)


@app.get("/api/health")
def health() -> dict:
    with _lock:
        return {"ok": True, "sessions": len(_sessions)}


if __name__ == "__main__":
    uvicorn.run(app, host="0.0.0.0", port=8899)
