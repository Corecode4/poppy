"""Conversation memory per reservation.

A follow-up such as "Any news?" only makes sense with what came before. The thread merges two sources:
the reservation's conversation in the data pack (up to the snapshot time) and the brain's own earlier
runs for that reservation (guest messages and replies from the event log). Access codes, e-mail
addresses and phone numbers are redacted before the text reaches a model, a trace or the UI.
"""

import re
from dataclasses import dataclass, field

from .data import pack, snapshot_now
from .events import EventStore

# e-mail, phone number, or a standalone 4-8 digit number (door codes); digits inside dates (2026-11-26) stay
REDACT = re.compile(
    r"[\w.+-]+@[\w-]+\.[\w.]+|\+\d[\d \-/]{7,}\d|\b0\d{2,4}[ /-]?\d{4,}\b|(?<![\d\-.:])\d{4,8}#?(?![\d\-.:])"
)
FOLLOW_UP = re.compile(
    r"\b(any (news|update)|still|again|update\??|what (will|is) happen|no answer|nothing yet|as i (said|wrote)|"
    r"gibt es neuigkeiten|immer noch|noch nicht|ancora|toujours|des nouvelles|novità)\b",
    re.I,
)
MAX_LINES = 10


def redact(text: str) -> str:
    return REDACT.sub("[redacted]", text or "")


@dataclass
class Line:
    at: str
    who: str  # guest | team | automation
    text: str
    source: str  # pack | brain


@dataclass
class Memory:
    reservation_id: str
    lines: list[Line] = field(default_factory=list)
    open_cases: list[dict] = field(default_factory=list)

    @property
    def guest_lines(self) -> list[Line]:
        return [x for x in self.lines if x.who == "guest"]

    @property
    def team_lines(self) -> list[Line]:
        return [x for x in self.lines if x.who != "guest"]

    def transcript(self, limit: int = MAX_LINES, width: int = 280) -> str:
        return (
            "\n".join(f"[{x.at[:16]}] {x.who}: {x.text[:width]}" for x in self.lines[-limit:])
            or "(no earlier messages)"
        )

    def to_payload(self) -> dict:
        return {
            "lines": [x.__dict__ | {"text": x.text[:240]} for x in self.lines[-MAX_LINES:]],
            "guest_messages": len(self.guest_lines),
            "team_messages": len(self.team_lines),
            "open_cases": [c["case_id"] for c in self.open_cases],
        }


def load(reservation_id: str, store: EventStore, open_cases: list[dict], *, raw: bool = False) -> Memory:
    """The thread for one reservation. Unless `raw`, lines covered by the latest memory.compacted event are
    replaced by its summary line."""
    mem = Memory(reservation_id)
    compacted: dict | None = None
    cutoff = snapshot_now().isoformat()
    conv = pack().conversations.get(reservation_id) or {}
    for m in conv.get("messages", []):
        at = m.get("date") or ""
        if at and at > cutoff:
            continue
        who = "guest" if m.get("isIncoming") else ("automation" if m.get("isAutomation") else "team")
        mem.lines.append(Line(at, who, redact(m.get("body", "")).strip(), "pack"))
    for ev in store.list():
        if ev.type == "message.received" and ev.payload.get("reservation_id") == reservation_id:
            mem.lines.append(Line(ev.at, "guest", redact(ev.payload.get("text", "")), "brain"))
        elif ev.type == "reply.sent" and reservation_id in ev.refs:
            mem.lines.append(Line(ev.at, "team", redact(ev.payload.get("text", "")), "brain"))
        elif ev.type == "memory.compacted" and ev.payload.get("reservation_id") == reservation_id:
            compacted = ev.payload
    mem.lines.sort(key=lambda x: x.at)
    if compacted and not raw:
        upto = compacted["upto_at"]
        newer = [x for x in mem.lines if x.at > upto]
        n_old = len(mem.lines) - len(newer)
        mem.lines = [
            Line(upto, "automation", f"Summary of {n_old} earlier messages: {compacted['summary']}", "compact"),
            *newer,
        ]
    mem.open_cases = [c for c in open_cases if c.get("reservation_id") == reservation_id]
    return mem


def is_follow_up(text: str) -> bool:
    return bool(FOLLOW_UP.search(text))


def classifier_text(mem: Memory, text: str, earlier: int = 3) -> str:
    """Latest message with the guest's earlier messages in front, for a context-aware second pass."""
    prev = [x.text[:300] for x in mem.guest_lines if x.text and x.text != text][-earlier:]
    if not prev:
        return text
    return "Earlier guest messages:\n- " + "\n- ".join(prev) + f"\nLatest message: {text}"


def summarise(lines: list[Line]) -> str:
    """Deterministic summary of compacted lines: what the guest raised and the team's last answer."""
    guest = [x.text.replace("\n", " ")[:140] for x in lines if x.who == "guest" and x.text][:4]
    team = [x.text.replace("\n", " ")[:160] for x in lines if x.who == "team" and x.text]
    parts = []
    if guest:
        parts.append("guest raised: " + " | ".join(guest))
    if team:
        parts.append("last team answer: " + team[-1])
    return "; ".join(parts) or "no content"


def compact(store: EventStore, *, after: int, keep: int, run_id: str = "compact") -> list[dict]:
    """Write a memory.compacted event for every thread longer than `after` lines; keeps the newest `keep`."""
    rids = set(pack().conversations) | {
        e.payload.get("reservation_id") for e in store.list() if e.type == "message.received"
    }
    done = []
    for rid in sorted(r for r in rids if r):
        mem = load(rid, store, [], raw=True)
        if len(mem.lines) <= after:
            continue
        old = mem.lines[:-keep]
        upto = old[-1].at
        prev = [e for e in store.list() if e.type == "memory.compacted" and e.payload.get("reservation_id") == rid]
        if prev and prev[-1].payload.get("upto_at") == upto:
            continue
        payload = {"reservation_id": rid, "upto_at": upto, "lines_compacted": len(old), "summary": summarise(old)}
        store.append(
            "memory.compacted",
            run_id=run_id,
            actor="memory",
            summary=f"Compacted {len(old)} earlier message(s) of {rid}",
            payload=payload,
            refs=[rid],
        )
        done.append(payload)
    return done
