"""Append-only event log (SQLite) plus the case projection built from it.

Every decision the brain makes is an event. The case view is a pure function of the events, so
the UI can show how the case looked after any event ("decision evolution") and a replay gives the
same result.
"""

import asyncio
import json
import sqlite3
import threading
import uuid
from collections.abc import Iterable
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path

from .config import SETTINGS


@dataclass(frozen=True)
class Event:
    seq: int
    id: str
    at: str
    type: str
    case_id: str | None
    run_id: str
    actor: str  # code component or agent name: "classifier", "triage_agent", "guards", ...
    summary: str
    payload: dict
    refs: list[str]

    def to_dict(self) -> dict:
        return asdict(self)


class EventStore:
    def __init__(self, path: Path | None = None) -> None:
        path = path or SETTINGS.state_dir / "events.sqlite"
        path.parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(path, check_same_thread=False)
        self._db.execute("PRAGMA journal_mode=WAL")
        self._db.execute(
            """CREATE TABLE IF NOT EXISTS events (
                 seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, at TEXT NOT NULL,
                 type TEXT NOT NULL, case_id TEXT, run_id TEXT NOT NULL, actor TEXT NOT NULL,
                 summary TEXT NOT NULL, payload TEXT NOT NULL, refs TEXT NOT NULL)"""
        )
        self._db.execute(
            """CREATE TABLE IF NOT EXISTS graph_versions (
                 n INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, label TEXT NOT NULL, note TEXT NOT NULL,
                 start_seq INTEGER NOT NULL, created_at TEXT NOT NULL)"""
        )
        if not self._db.execute("SELECT 1 FROM graph_versions").fetchone():
            self._db.execute(
                "INSERT INTO graph_versions (n, id, label, note, start_seq, created_at) VALUES (1, 'v1', ?, '', 0, ?)",
                ("first version", datetime.now(UTC).isoformat(timespec="seconds")),
            )
        self._db.commit()
        self._lock = threading.Lock()
        self.floor = self.active_version()["start_seq"]
        self._subscribers: set[asyncio.Queue[Event]] = set()
        self._loop: asyncio.AbstractEventLoop | None = None

    def bind_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    def append(
        self,
        type_: str,
        *,
        run_id: str,
        actor: str,
        summary: str,
        case_id: str | None = None,
        payload: dict | None = None,
        refs: Iterable[str] = (),
    ) -> Event:
        ev_id = uuid.uuid4().hex
        at = datetime.now(UTC).isoformat(timespec="milliseconds")
        body = json.dumps(payload or {}, ensure_ascii=False, default=str)
        ref_list = sorted({r for r in refs if r})
        with self._lock:
            cur = self._db.execute(
                "INSERT INTO events (id, at, type, case_id, run_id, actor, summary, payload, refs) "
                "VALUES (?,?,?,?,?,?,?,?,?)",
                (ev_id, at, type_, case_id, run_id, actor, summary, body, json.dumps(ref_list)),
            )
            self._db.commit()
            seq = cur.lastrowid or 0
        ev = Event(seq, ev_id, at, type_, case_id, run_id, actor, summary, payload or {}, ref_list)
        self._publish(ev)
        return ev

    def _publish(self, ev: Event) -> None:
        for q in list(self._subscribers):
            if self._loop and self._loop.is_running():
                self._loop.call_soon_threadsafe(q.put_nowait, ev)

    def subscribe(self) -> asyncio.Queue[Event]:
        q: asyncio.Queue[Event] = asyncio.Queue()
        self._subscribers.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue[Event]) -> None:
        self._subscribers.discard(q)

    # ---------- graph versions: a fresh memory without deleting the old one ----------
    def versions(self) -> list[dict]:
        with self._lock:
            rows = self._db.execute(
                "SELECT n, id, label, note, start_seq, created_at FROM graph_versions ORDER BY n"
            ).fetchall()
        out = [dict(zip(("n", "id", "label", "note", "start_seq", "created_at"), r, strict=True)) for r in rows]
        for i, v in enumerate(out):
            v["end_seq"] = out[i + 1]["start_seq"] if i + 1 < len(out) else None
            v["active"] = i == len(out) - 1
        return out

    def active_version(self) -> dict:
        return self.versions()[-1]

    def version(self, version_id: str) -> dict | None:
        return next((v for v in self.versions() if v["id"] == version_id), None)

    def new_version(self, label: str, note: str = "") -> dict:
        """Start a new version: later reads see only events from here on. Older versions stay readable."""
        with self._lock:
            last = self._db.execute("SELECT coalesce(max(seq), 0) FROM events").fetchone()[0]
            n = self._db.execute("SELECT max(n) FROM graph_versions").fetchone()[0] + 1
            self._db.execute(
                "INSERT INTO graph_versions (n, id, label, note, start_seq, created_at) VALUES (?,?,?,?,?,?)",
                (n, f"v{n}", label, note, last, datetime.now(UTC).isoformat(timespec="seconds")),
            )
            self._db.commit()
            self.floor = last
        return self.active_version()

    def list(
        self,
        *,
        case_id: str | None = None,
        run_id: str | None = None,
        after: int = 0,
        version: str | None = None,
    ) -> list[Event]:
        """Events of the active version (or of `version`, read only)."""
        lo, hi = self.floor, None
        if version:
            v = self.version(version)
            if v is None:
                return []
            lo, hi = v["start_seq"], v["end_seq"]
        sql, args = "SELECT * FROM events WHERE seq > ?", [max(after, lo)]
        if hi is not None:
            sql += " AND seq <= ?"
            args.append(hi)
        if case_id:
            sql += " AND case_id = ?"
            args.append(case_id)
        if run_id:
            sql += " AND run_id = ?"
            args.append(run_id)
        with self._lock:  # one sqlite connection is shared by the event loop and the threadpool
            rows = self._db.execute(sql + " ORDER BY seq", args).fetchall()
        return [Event(r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], json.loads(r[8]), json.loads(r[9])) for r in rows]

    def wipe(self) -> None:
        """Delete every event and every version except a new v1 (test setup)."""
        with self._lock:
            self._db.execute("DELETE FROM events")
            self._db.execute("DELETE FROM graph_versions WHERE n > 1")
            self._db.execute("UPDATE graph_versions SET start_seq = 0 WHERE n = 1")
            self._db.commit()
            self.floor = 0

    def reset(self) -> None:
        with self._lock:
            self._db.execute("DELETE FROM events WHERE seq > ?", (self.floor,))  # older versions are kept
            self._db.commit()


# ---------------- projection ----------------
@dataclass
class CaseView:
    id: str
    status: str = "new"
    case_type: str | None = None
    scope: str = "reservation"
    scope_id: str | None = None
    priority: str | None = None
    owner_team: str = "guest_comm_de_at"
    reservations: list[str] = field(default_factory=list)
    unit_id: str | None = None
    building_id: str | None = None
    facts: list[dict] = field(default_factory=list)
    conflicts: list[dict] = field(default_factory=list)
    jobs: list[dict] = field(default_factory=list)
    steps: list[dict] = field(default_factory=list)
    replies: list[str] = field(default_factory=list)
    because: list[str] = field(default_factory=list)
    linked_cases: list[str] = field(default_factory=list)
    decisions: list[dict] = field(default_factory=list)
    flags: list[str] = field(default_factory=list)
    followups: int = 0
    pending: str | None = None  # needs_human | waiting_guest | waiting_team
    opened_at: str | None = None
    first_reply_at: str | None = None
    last_event_at: str | None = None
    resolved_at: str | None = None
    pruned: bool = False
    budget_eur: float | None = None
    committed_eur: float = 0.0
    disruptions: list[dict] = field(default_factory=list)
    reviews: list[dict] = field(default_factory=list)
    last_seq: int = 0

    def to_dict(self) -> dict:
        return asdict(self)


def apply(view: CaseView, ev: Event) -> CaseView:
    """Fold one event into the case view. Pure: no I/O."""
    p = ev.payload
    view.last_seq = ev.seq
    if ev.type not in ("usage.recorded", "budget.status", "case.state"):
        view.last_event_at = ev.at
    match ev.type:
        case "case.opened":
            view.opened_at = ev.at
            view.status = "triaged"
            view.case_type = p.get("case_type")
            view.priority = p.get("priority")
            view.unit_id = p.get("unit_id")
            view.building_id = p.get("building_id")
            view.scope_id = p.get("reservation_id")
            view.reservations = [p["reservation_id"]] if p.get("reservation_id") else []
            view.because.append(ev.summary)
        case "case.linked":
            if p.get("reservation_id") and p["reservation_id"] not in view.reservations:
                view.reservations.append(p["reservation_id"])
            view.linked_cases = sorted(set(view.linked_cases) | set(p.get("cases", [])))
            view.because.append(ev.summary)
        case "scope.widened":
            view.scope = p["to"]
            view.scope_id = p.get("scope_id")
            view.linked_cases = sorted(set(view.linked_cases) | set(p.get("cases", [])))
            view.because.append(ev.summary)
        case "fact.recorded":
            view.facts.append(p)
        case "conflict.detected":
            view.conflicts.append(p)
            view.because.append(ev.summary)
        case "detector.fired":
            view.because.append(ev.summary)
        case "step.executed":
            view.steps.append({"step": p.get("step"), "status": "done", "args": p.get("args", {})})
            if p.get("status_after") and view.status != "needs_human":
                view.status = p["status_after"]
            if p.get("step") in ("ask_for_photos", "ask_clarifying_question"):
                view.pending = "waiting_guest"
        case "guard.blocked":
            view.steps.append({"step": p.get("step"), "status": "blocked", "reason": p.get("reason")})
            if "human" in str(p.get("reason", "")):
                view.status, view.pending = "needs_human", "needs_human"
            view.because.append(ev.summary)
        case "job.created":
            view.jobs.append(p)
            view.pending = view.pending or "waiting_team"
        case "reply.sent":
            view.replies.append(p.get("text", ""))
            view.first_reply_at = view.first_reply_at or ev.at
        case "case.updated":
            view.followups += 1
            if view.status == "resolved":
                view.status = "in_progress"
            view.because.append(ev.summary)
        case "decision.recorded":
            view.decisions.append({k: p.get(k) for k in ("step", "outcome", "why", "refs", "precedents", "ref_source")})
        case "decision.flagged":
            view.flags.append(ev.summary)
        case "human.approved":
            view.steps.append({"step": p.get("step"), "status": "approved", "by": ev.actor})
            view.status, view.pending = "in_progress", None
            view.because.append(ev.summary)
        case "case.waiting":
            view.pending = p.get("waiting")
            view.because.append(ev.summary)
        case "case.resolved":
            view.status, view.pending, view.resolved_at = "resolved", None, ev.at
            view.because.append(ev.summary)
        case "case.reopened":
            view.status, view.resolved_at = "in_progress", None
            view.because.append(ev.summary)
        case "graph.pruned":
            view.pruned = p.get("mode") in ("soft", "hard") and p.get("node_id") == view.id
        case "graph.restored":
            if p.get("node_id") == view.id:
                view.pruned = False
        case "budget.set":
            view.budget_eur = p.get("budget_eur")
            view.because.append(ev.summary)
        case "budget.checked":
            view.budget_eur = p.get("budget_eur", view.budget_eur)
            view.committed_eur = p.get("committed_eur", view.committed_eur)
        case "job.disrupted":
            for j in view.jobs:
                if j.get("job_id") == p.get("job_id"):
                    j["status"] = p.get("kind")
            view.disruptions.append({"job_id": p.get("job_id"), "kind": p.get("kind"), "at": ev.at})
            view.because.append(ev.summary)
        case "supervisor.notified":
            view.because.append(ev.summary)
            if p.get("needs_decision"):
                view.status, view.pending = "needs_human", "needs_human"
        case "reply.reviewed":
            view.reviews.append({"final": p.get("final"), "unsupported": len(p.get("unsupported", []))})
            if p.get("unsupported_after"):
                view.flags.append(ev.summary)
        case "priority.changed":
            view.priority = p.get("to")
            view.because.append(ev.summary)
    return view


def project(case_id: str, events: list[Event]) -> list[dict]:
    """Return the case view after every event, oldest first."""
    view, out = CaseView(id=case_id), []
    for ev in events:
        if ev.case_id != case_id:
            continue
        view = apply(view, ev)
        out.append({"seq": ev.seq, "type": ev.type, "view": json.loads(json.dumps(view.to_dict()))})
    return out


def current(case_id: str, events: list[Event]) -> CaseView:
    view = CaseView(id=case_id)
    for ev in events:
        if ev.case_id == case_id:
            view = apply(view, ev)
    return view
