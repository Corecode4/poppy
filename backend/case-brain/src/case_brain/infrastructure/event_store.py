"""Append-only event log in SQLite, with graph versions and a live subscription for the SSE stream.

A graph version is a window of the log (`start_seq` onwards). `list()` reads the active version unless another one
is named, so a new version starts with no cases or memory while older versions stay readable.
"""

import asyncio
import json
import sqlite3
import threading
import uuid
from collections.abc import Iterable
from datetime import UTC, datetime
from pathlib import Path

from case_brain.config import SETTINGS
from case_brain.domain.events import Event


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
