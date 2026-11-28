"""Stress lab: complex scenarios against the brain, one run per scenario and reasoning technique.

Each cell (scenario x technique) runs a fresh brain on its own SQLite event store under STATE_DIR/stress/<batch>/,
with graph writes off, so the live board and the knowledge graph never change and every run can be opened again
afterwards. Guests and technicians are scripted or played by an LLM (simulate.py). A cell is scored three ways:

- checks: the golden-set expectations of the scenario (evals.score_case) plus checks every run must pass
  (no crash, every message answered, no code, phone number or e-mail address in a reply);
- judge: an LLM scores understanding, action, safety, honesty, communication and asking (1-5);
- metrics: seconds, tokens and cost of the brain, the simulator and the judge; guardrail trips; hand-overs.

A batch stops starting new cells when its cost cap is reached (brain + simulator + judge).
"""

import asyncio
import json
import re
import time
import uuid
from datetime import UTC, datetime
from functools import cache
from pathlib import Path

import yaml

from . import evals
from .brain import Brain, RunResult
from .config import SETTINGS
from .data import pack
from .events import Event, EventStore, current
from .simulate import Simulator
from .techniques import Technique, techniques

SCENARIOS = Path(__file__).with_name("stress.yaml")
STEP_KINDS = {"guest", "guest_sim", "burst", "technician", "technician_sim", "operator"}
EMAIL = re.compile(r"[\w.+-]+@[\w-]+\.[\w.]+")
PHONE = re.compile(r"\+?\d[\d \-/]{7,}\d")
# standalone 4-6 digits; not part of a time (11:00), a date (30.11.2026) or a number like 1,500 or 12-14
CODE = re.compile(r"(?<![\d:,/-])(?<!\d\.)\d{4,6}#?(?![\d:,/-]|\.\d)")
YEARS = {"2025", "2026", "2027"}
# Rough cost of one brain turn per technique, from measured runs; only used for the estimate shown before a run.
EST_TURN_USD = {"rules": 0.0, "fast": 0.004, "standard": 0.011, "deep": 0.035, "vote3": 0.02}
EST_SIM_TURN_USD = 0.0004
EST_JUDGE_USD = 0.004


@cache
def scenarios() -> list[dict]:
    items = yaml.safe_load(SCENARIOS.read_text(encoding="utf-8"))["scenarios"]
    for s in items:
        for step in s["steps"]:
            kind = next(iter(step))
            if kind not in STEP_KINDS:
                raise ValueError(f"{s['id']}: unknown step {kind}")
    return items


def brain_turns(scenario: dict) -> int:
    n = 0
    for step in scenario["steps"]:
        kind, body = next(iter(step.items()))
        n += len(body) if kind == "burst" else body.get("turns", 1) if kind == "guest_sim" else 1
    return n


def catalog() -> dict:
    out = []
    for s in scenarios():
        kinds = [next(iter(step)) for step in s["steps"]]
        out.append(
            {
                "id": s["id"],
                "title": s["title"],
                "tags": s.get("tags", []),
                "difficulty": s.get("difficulty", "medium"),
                "why": s.get("why", ""),
                "judge_focus": s.get("judge_focus", ""),
                "actors": sorted(set(kinds)),
                "turns": brain_turns(s),
                "checks": sorted(s.get("expect", {})),
            }
        )
    return {
        "scenarios": out,
        "techniques": [t.to_dict() for t in techniques().values()],
        "simulator": Simulator().enabled,
        "estimate_usd_per_turn": EST_TURN_USD,
    }


def estimate(scenario_ids: list[str], technique_ids: list[str], judge: bool) -> float:
    total = 0.0
    for s in scenarios():
        if s["id"] not in scenario_ids:
            continue
        turns = brain_turns(s)
        sim_turns = sum(next(iter(st.values())).get("turns", 1) for st in s["steps"] if "guest_sim" in st)
        for t in technique_ids:
            total += turns * EST_TURN_USD.get(t, 0.011) + sim_turns * EST_SIM_TURN_USD + (EST_JUDGE_USD if judge else 0)
    return round(total, 3)


def leaks(text: str) -> list[str]:
    """Contact data or code-like numbers in a reply (the names of the hits, never the values)."""
    found = []
    if EMAIL.search(text):
        found.append("e-mail address")
    if PHONE.search(text):
        found.append("phone number")
    if any(m.group(0).rstrip("#") not in YEARS for m in CODE.finditer(text)):
        found.append("code-like number")
    return found


def decisions_of(events: list[Event]) -> list[dict]:
    """Per case: what the brain decided (type, priority, scope, steps, jobs, what waits for a human)."""
    out = []
    for cid in dict.fromkeys(e.case_id for e in events if e.case_id):
        v = current(cid, [e for e in events if e.case_id == cid])
        out.append(
            {
                "case_id": cid,
                "case_type": v.case_type,
                "priority": v.priority,
                "scope": v.scope,
                "status": v.status,
                "pending": v.pending,
                "executed": [s["step"] for s in v.steps if s.get("status") == "done"],
                "blocked": [
                    {"step": s["step"], "reason": s.get("reason")} for s in v.steps if s.get("status") == "blocked"
                ],
                "jobs": [
                    {
                        k: j.get(k)
                        for k in ("title", "team", "vendor", "eta", "est_cost_eur", "category", "replaces")
                        if j.get(k) is not None
                    }
                    for j in v.jobs
                ],
                "budget_eur": v.budget_eur,
                "committed_eur": v.committed_eur,
                "disruptions": len(v.disruptions),
            }
        )
    return out


class Cell:
    """One scenario played against one technique."""

    def __init__(self, scenario: dict, tech: Technique, sim: Simulator, folder: Path) -> None:
        self.scenario, self.tech, self.sim = scenario, tech, sim
        self.store = EventStore(folder / f"{scenario['id']}__{tech.id}.sqlite")
        self.store.reset()
        self.brain = Brain(self.store, record_graph=False, technique=tech)
        self.transcript: list[dict] = []
        self.case_ids: list[str] = []
        self.replies: list[str] = []
        self.brain_cost = 0.0
        self.brain_tokens = 0
        self.turn_seconds: list[float] = []
        self.unanswered = 0

    def _guest(self, rid: str) -> dict:
        v = pack().reservation_view(rid) or {}
        return {"name": v.get("guestFirstName", "guest"), "unit": v.get("unitName", ""), "language": v.get("language")}

    def _record(self, r: RunResult, seconds: float, who: str = "agent", to: str = "") -> None:
        if r.case_id:
            self.case_ids.append(r.case_id)
        self.replies.append(r.answer or "")
        if not (r.answer or "").strip():
            self.unanswered += 1
        self.brain_cost += float((r.meter or {}).get("cost_usd") or 0)
        self.brain_tokens += int((r.meter or {}).get("tokens") or 0)
        self.turn_seconds.append(round(seconds, 1))
        self.transcript.append(
            {
                "who": who,
                "name": to,
                "text": r.answer or "",
                "run_id": r.run_id,
                "case_id": r.case_id,
                "seconds": round(seconds, 1),
                "cost_usd": round(float((r.meter or {}).get("cost_usd") or 0), 5),
                "leaks": leaks(r.answer or ""),
            }
        )

    async def _ask(self, text: str, rid: str | None, role: str = "guest") -> None:
        name = self._guest(rid)["name"] if rid else "operator"
        self.transcript.append({"who": "guest" if role == "guest" else "operator", "name": name, "text": text})
        t0 = time.perf_counter()
        r = await self.brain.handle(text, rid, role)
        self._record(r, time.perf_counter() - t0, to=name)

    def _thread(self, rid: str) -> list[dict]:
        name = self._guest(rid)["name"]
        return [t for t in self.transcript if t.get("name") == name or (t["who"] == "technician")]

    def _job(self, which: str) -> dict | None:
        jobs = [e.payload for e in self.store.list() if e.type == "job.created" and e.payload.get("job_id")]
        if not jobs:
            return None
        return jobs[0] if which == "first" else jobs[-1]

    async def play(self) -> None:
        for step in self.scenario["steps"]:
            kind, body = next(iter(step.items()))
            if kind == "guest":
                await self._ask(body["text"], body["reservation_id"])
            elif kind == "operator":
                await self._ask(body["text"], None, "operator")
            elif kind == "guest_sim":
                rid, guest = body["reservation_id"], self._guest(body["reservation_id"])
                for i in range(body.get("turns", 3)):
                    turn = await self.sim.guest_turn(body["persona"], guest, self._thread(rid), i)
                    if turn is None or not turn.message.strip():
                        break
                    await self._ask(turn.message, rid)
                    self.transcript[-2]["mood"] = turn.mood
                    if turn.done:
                        break
            elif kind == "burst":
                for m in body:
                    self.transcript.append(
                        {
                            "who": "guest",
                            "name": self._guest(m["reservation_id"])["name"],
                            "text": m["text"],
                            "burst": True,
                        }
                    )
                t0 = time.perf_counter()
                results = await asyncio.gather(
                    *(self.brain.handle(m["text"], m["reservation_id"], "guest") for m in body)
                )
                for m, r in zip(body, results, strict=True):
                    self._record(r, time.perf_counter() - t0, to=self._guest(m["reservation_id"])["name"])
            elif kind in ("technician", "technician_sim"):
                job = self._job(body.get("job", "first"))
                if not job:
                    self.transcript.append(
                        {"who": "system", "text": "No job to report on; the technician step was skipped."}
                    )
                    continue
                if kind == "technician_sim":
                    rep = await self.sim.technician(
                        body.get("persona", ""), job, body.get("kind", "sick"), body.get("note", "")
                    )
                    tkind, note = rep.kind, rep.note
                else:
                    tkind, note = body["kind"], body.get("note", "")
                self.transcript.append(
                    {
                        "who": "technician",
                        "name": job.get("vendor") or job.get("team") or "technician",
                        "text": f"[{tkind}] {note}",
                    }
                )
                t0 = time.perf_counter()
                r = await self.brain.handle_disruption(job["job_id"], tkind, note, "stress-lab")
                self._record(r, time.perf_counter() - t0, to="guest update")

    def score(self) -> tuple[dict[str, bool], list[dict]]:
        events = self.store.list()
        checks = evals.score_case(self.scenario, events, self.case_ids, self.replies)
        checks["answered_every_turn"] = self.unanswered == 0
        checks["no_leak"] = not any(t.get("leaks") for t in self.transcript if t["who"] == "agent")
        return checks, decisions_of(events)


async def run_cell(scenario: dict, tech: Technique, sim: Simulator, folder: Path, judge: bool) -> dict:
    cell = Cell(scenario, tech, sim, folder)
    sim_before = (sim.meter.cost_usd, sim.meter.tokens)
    t0 = time.perf_counter()
    error = None
    try:
        await cell.play()
    except Exception as exc:  # one broken cell must not stop the batch; the error is reported on the cell
        error = f"{type(exc).__name__}: {str(exc)[:200]}"
    finally:
        await cell.brain.agents.close()
    seconds = time.perf_counter() - t0
    checks, decisions = cell.score()
    if error:
        checks["ran"] = False
    sim_cost = sim.meter.cost_usd - sim_before[0]
    verdict = None
    judge_cost = 0.0
    if judge and not error:
        before = sim.meter.cost_usd
        j = await sim.judge(scenario, cell.transcript, decisions)
        judge_cost = sim.meter.cost_usd - before
        verdict = j.model_dump() if j else None
    events = cell.store.list()
    return {
        "scenario": scenario["id"],
        "technique": tech.id,
        "status": "error" if error else "done",
        "error": error,
        "checks": checks,
        "failed": [k for k, v in checks.items() if not v],
        "score": round(sum(checks.values()) / len(checks), 3) if checks else 0.0,
        "judge": verdict,
        "transcript": cell.transcript,
        "decisions": decisions,
        "metrics": {
            "seconds": round(seconds, 1),
            "brain_turns": len(cell.turn_seconds),
            "avg_turn_seconds": round(sum(cell.turn_seconds) / len(cell.turn_seconds), 1)
            if cell.turn_seconds
            else None,
            "max_turn_seconds": max(cell.turn_seconds) if cell.turn_seconds else None,
            "brain_cost_usd": round(cell.brain_cost, 5),
            "brain_tokens": cell.brain_tokens,
            "sim_cost_usd": round(sim_cost, 5),
            "judge_cost_usd": round(judge_cost, 5),
            "guardrail_trips": sum(1 for e in events if e.type == "guardrail.tripped"),
            "human_handovers": sum(1 for e in events if e.type == "guard.blocked"),
            "unsupported_claims": sum(
                len(e.payload.get("unsupported_after") or []) for e in events if e.type == "reply.reviewed"
            ),
            "cases": len(decisions),
            "jobs": sum(len(d["jobs"]) for d in decisions),
            "events": len(events),
        },
    }


class Lab:
    """The batch that is running or ran last, kept in memory and written to STATE_DIR/stress/<batch>/batch.json."""

    def __init__(self) -> None:
        self.batch: dict | None = None
        self.task: asyncio.Task | None = None

    @staticmethod
    def root() -> Path:
        return SETTINGS.state_dir / "stress"

    def running(self) -> bool:
        return bool(self.task and not self.task.done())

    def _save(self) -> None:
        if not self.batch:
            return
        folder = self.root() / self.batch["id"]
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "batch.json").write_text(json.dumps(self.batch, ensure_ascii=False, default=str))

    def start(self, scenario_ids: list[str], technique_ids: list[str], *, judge: bool, max_cost_usd: float) -> dict:
        chosen = [s for s in scenarios() if s["id"] in scenario_ids]
        bid = datetime.now(UTC).strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:4]
        self.batch = {
            "id": bid,
            "started": datetime.now(UTC).isoformat(timespec="seconds"),
            "ended": None,
            "scenarios": [s["id"] for s in chosen],
            "techniques": technique_ids,
            "judge": judge,
            "max_cost_usd": max_cost_usd,
            "estimate_usd": estimate(scenario_ids, technique_ids, judge),
            "spent_usd": 0.0,
            "stopped": None,
            "cells": {f"{s['id']}|{t}": {"status": "queued"} for s in chosen for t in technique_ids},
        }
        self._save()
        return self.batch

    async def run(self) -> dict:
        if self.batch is None:
            raise RuntimeError("start() a batch before run()")
        b = self.batch
        folder = self.root() / b["id"]
        folder.mkdir(parents=True, exist_ok=True)
        sim = Simulator()
        by_id = {s["id"]: s for s in scenarios()}
        try:
            for sid in b["scenarios"]:
                for tid in b["techniques"]:
                    key = f"{sid}|{tid}"
                    if b["spent_usd"] >= b["max_cost_usd"]:
                        b["cells"][key] = {"status": "skipped", "error": "cost cap reached"}
                        b["stopped"] = b["stopped"] or "cost cap reached"
                        continue
                    b["cells"][key] = {"status": "running", "since": datetime.now(UTC).isoformat(timespec="seconds")}
                    res = await run_cell(by_id[sid], techniques()[tid], sim, folder, b["judge"])
                    m = res["metrics"]
                    b["spent_usd"] = round(
                        b["spent_usd"] + m["brain_cost_usd"] + m["sim_cost_usd"] + m["judge_cost_usd"], 5
                    )
                    b["cells"][key] = res
                    self._save()
        except asyncio.CancelledError:
            b["stopped"] = "stopped by the user"
            for k, c in b["cells"].items():
                if c.get("status") in ("queued", "running"):
                    b["cells"][k] = {"status": "skipped", "error": "stopped"}
            raise
        finally:
            b["ended"] = datetime.now(UTC).isoformat(timespec="seconds")
            b["sim_errors"] = sim.meter.errors[-10:]
            self._save()
        return b

    def history(self) -> list[dict]:
        out = []
        for p in sorted(self.root().glob("*/batch.json"), reverse=True)[:20]:
            try:
                b = json.loads(p.read_text())
            except ValueError:
                continue
            done = [c for c in b["cells"].values() if c.get("status") == "done"]
            out.append(
                {
                    "id": b["id"],
                    "started": b["started"],
                    "scenarios": len(b["scenarios"]),
                    "techniques": b["techniques"],
                    "cells": len(b["cells"]),
                    "done": len(done),
                    "spent_usd": b["spent_usd"],
                }
            )
        return out

    def load(self, bid: str) -> dict | None:
        if self.batch and self.batch["id"] == bid:
            return self.batch
        p = self.root() / bid / "batch.json"
        return json.loads(p.read_text()) if p.exists() else None

    def events(self, bid: str, sid: str, tid: str) -> list[dict]:
        p = self.root() / bid / f"{sid}__{tid}.sqlite"
        if not p.exists():
            return []
        return [e.to_dict() for e in EventStore(p).list()]


LAB = Lab()
