"""Replay the day: every timed event from the situations, in order, against the board.

Two runs are compared:
- "plan": the morning check opened cases with jobs at 10:00;
- "no plan": no cases at 10:00, a case opens only when an event arrives (how it works when nobody reads ahead).

Conditional events ("If ...") follow data/conditions.json (our reading). A job counts as done in time when its due
time is before the event: this assumes the teams do the planned jobs on time, and the summary says so.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, field

from . import lexicon as lx
from .cases import Board, Case
from .optimize import dispatch, plan_moves
from .scan import RANK, morning_check
from .world import World, parse_dt

# Rules that fire from the data alone, without any guest having written about the problem.
SILENT_RULES = {
    "double_booking",
    "lock_battery",
    "building_outage",
    "door_code_change",
    "stale_knowledge",
    "fact_conflict",
    "arrival_access",
    "end_of_life",
    "cleaning_plan",
    "repair_quote",
    "building_complaint",
    "pet_fee",
}
PROBLEM_KINDS = {"guest_message", "device_event", "partner_update", "technician_note", "email", "review"}


@dataclass
class Record:
    at: str
    situation: str
    index: int
    kind: str
    by: str
    text: str
    condition: str | None = None  # if_done | if_not_done | decision
    happened: bool = True
    covered_by: list[str] = field(default_factory=list)  # job ids that decided the condition
    case_id: str | None = None
    routed_by: str | None = None
    planned: bool = False  # landed in a case that existed at 10:00
    same_topic: bool = False  # ... whose 10:00 plan covers the event's topic
    silent: bool = False  # ... found from the data alone, before any guest wrote about it
    by_rules: list[str] = field(default_factory=list)
    done_before: list[dict] = field(default_factory=list)  # plan jobs on this topic finished before the event
    lead_hours: float | None = None  # time between the case opening and this event


def load_conditions() -> dict[tuple[str, int], dict]:
    from .assumptions import CONDITIONS as raw

    return {(c["situation"], c["index"]): c for c in raw["conditions"]}


def events(w: World) -> list[dict]:
    out = []
    for s in w.situations:
        for i, e in enumerate(s["whatCanStillHappen"]):
            out.append({**e, "situation": s["id"], "index": i, "sit_refs": s["refs"]})
    return sorted(out, key=lambda e: e["at"])


def rule_topics(c: Case) -> dict[str, set[str]]:
    """Topics each rule's finding and jobs cover in this case."""
    out: dict[str, set[str]] = {}
    for t in c.timeline:
        if t.kind == "finding" and t.source:
            out.setdefault(t.source["rule"], set()).update(lx.topics(t.text))
    for j in c.jobs:
        if j.rule:
            out.setdefault(j.rule, set()).update(lx.topics(j.task))
    return out


def _overlap(c: Case, text: str) -> int:
    tps = set(lx.topics(text))
    return sum(len(tps & ts) for ts in rule_topics(c).values())


def _covering_jobs(board: Board, e: dict, words: list[str], at: str) -> list[str]:
    units = set(e["sit_refs"].get("unitResourceIds", []))
    res = set(e["sit_refs"].get("reservationResourceIds", []))
    out = []
    for c in board.cases:
        if c.unit_id in units or set(c.reservation_ids) & res:
            # done in time = the dispatch plan finishes it before the event (or, without a plan, its due time)
            out += [
                j.id for j in c.jobs if any(wd in j.task.lower() for wd in words) and ((j.end or j.due) or "") <= at
            ]
    return out


def _best(cands: list[Case], text: str) -> Case | None:
    """Among candidate cases: same topic first, then the case the conversation last went to, then priority."""
    if not cands:
        return None
    cands = list({c.id: c for c in cands}.values())

    def last(c: Case) -> str:
        return max((t.at for t in c.timeline if t.kind not in ("finding", "job")), default="")

    best_overlap = max(_overlap(c, text) for c in cands)
    top = [c for c in cands if _overlap(c, text) == best_overlap]
    latest = max(last(c) for c in top)
    top = [c for c in top if last(c) == latest]
    return min(top, key=lambda c: (RANK[c.priority], c.id))


def route(board: Board, w: World, e: dict) -> tuple[Case | None, str]:
    """Find the case for an event from the event's own data; the situation label is the last resort."""
    rid = (e.get("refs") or {}).get("reservationResourceId")
    text = e["text"].lower()
    if rid:
        cands = [c for c in board.cases if c.status != "closed" and rid in c.reservation_ids]
        r = w.reservations.get(rid)
        if not cands and r:
            cands = board.cases_for(r["unitResourceId"], [rid])
        if cands:
            return _best(cands, text), "reservation"
    for d in w.devices.values():  # "Apartment smart lock Lindenhof 11"
        if d["name"].lower() in text:
            cands = [
                c
                for u in w.units.values()
                if any(lk[1]["resourceId"] == d["resourceId"] for lk in _locks(w, u))
                for c in board.cases_for(u["resourceId"], [])
            ]
            if cands:
                return _best(cands, text), "device name"
    for u in w.units.values():  # "Hofgarten Penthouse (Top 12)", "Top 7", "Studio 11"
        p = u["profile"]
        named = p["name"].lower() in text or (
            p["unitNumber"].lower().startswith("top") and p["unitNumber"].lower() in text
        )
        if named and (cands := board.cases_for(u["resourceId"], [])):
            return _best(cands, text), "flat name"
    sres = set(e["sit_refs"].get("reservationResourceIds", []))
    cands = [c for c in board.cases if c.status != "closed" and sres & set(c.reservation_ids)]
    cands = cands or [c for uid in e["sit_refs"].get("unitResourceIds", []) for c in board.cases_for(uid, [])]
    return _best(cands, text), "situation label"


def _locks(w: World, unit: dict):
    from .scan import _unit_locks

    return _unit_locks(w, unit)


def replay(w: World, plan: bool = True) -> tuple[Board, list[Record]]:
    board = Board(w)
    if plan:
        board.from_findings(morning_check(w))
        dispatch(board)
        plan_moves(board)
    at10 = {c.id: c for c in board.cases}
    topics10 = {cid: rule_topics(c) for cid, c in at10.items()}
    conds = load_conditions()
    recs = []
    for e in events(w):
        rec = Record(e["at"], e["situation"], e["index"], e["kind"], e["by"], e["text"])
        cond = conds.get((e["situation"], e["index"]))
        if cond:
            rec.condition = cond["type"]
            if cond["type"] == "decision":
                rec.happened = False
            else:
                rec.covered_by = _covering_jobs(board, e, cond["match"], e["at"])
                rec.happened = bool(rec.covered_by) if cond["type"] == "if_done" else not rec.covered_by
        if not rec.happened:
            recs.append(rec)
            continue
        c, how = route(board, w, e)
        if c is None:  # nothing planned: the event opens a new case now
            units = e["sit_refs"].get("unitResourceIds", [])
            rid = (e.get("refs") or {}).get("reservationResourceId")
            prio = "high" if lx.find(e["text"], lx.SAFETY) else "medium"
            c = board._new(
                e["text"][:90],
                prio,
                parse_dt(e["at"]),
                unit_id=units[0] if units else None,
                reservation_ids=[rid] if rid else list(e["sit_refs"].get("reservationResourceIds", [])),
                situations=[e["situation"]],
            )
            how = how + " (new case)"
        rec.case_id, rec.routed_by = c.id, how
        rec.planned = c.id in at10
        if rec.planned:
            tps = set(lx.topics(e["text"]))
            rec.by_rules = sorted(r for r, ts in topics10[c.id].items() if tps & ts)
            rec.same_topic = bool(rec.by_rules)
            rid = (e.get("refs") or {}).get("reservationResourceId")
            about = {
                t.source["rule"]: set(t.source.get("reservations") or [])
                for t in at10[c.id].timeline
                if t.kind == "finding" and t.source
            }
            # the silent rule must be about this guest's booking (or about no booking in particular)
            rec.silent = bool(lx.find_exact(e["text"], lx.PROBLEM)) and any(
                r in SILENT_RULES and (not rid or not about.get(r) or rid in about[r]) for r in rec.by_rules
            )
            if rec.silent:
                rec.done_before = [
                    {"job": j.id, "task": j.task, "end": j.end}
                    for j in c.jobs
                    if j.rule in rec.by_rules and j.rule in SILENT_RULES and j.end and j.end <= e["at"]
                ]
        rec.lead_hours = round((parse_dt(e["at"]) - parse_dt(c.opened_at)).total_seconds() / 3600, 1)
        board.note(
            c, parse_dt(e["at"]), e["kind"], e["text"], e["by"], {"situation": e["situation"], "index": e["index"]}
        )
        if e["kind"] == "new_booking":  # a held move option may be gone now
            for oc in board.cases:
                for j in oc.jobs:
                    for f in (j.options or {}).get("flats", []):
                        if f["name"].split(" (")[0].lower() in e["text"].lower():
                            board.note(
                                oc,
                                parse_dt(e["at"]),
                                "status",
                                f"Move option {f['name']} for {j.options['guest']} is hit by a new booking: hold it "
                                "now or take the next option",
                            )
                            rec.by_rules = sorted(set(rec.by_rules) | {"move_conflict"})
        if e["kind"] == "guest_message" and lx.find(e["text"], lx.SAFETY) and RANK[c.priority] > RANK["urgent"]:
            c.priority = "urgent"
            board.note(c, parse_dt(e["at"]), "status", "priority raised to urgent (person at risk in the message)")
        recs.append(rec)
    return board, recs


def summary(recs: list[Record]) -> dict:
    happened = [r for r in recs if r.happened]
    problems = [r for r in happened if r.kind in PROBLEM_KINDS]
    bad = [r for r in recs if r.condition == "if_not_done"]
    lead = [r.lead_hours for r in problems if r.silent and r.lead_hours is not None]
    return {
        "events": len(recs),
        "conditional": sum(1 for r in recs if r.condition),
        "happened": len(happened),
        "problem_events": len(problems),
        "landed_in_planned_case": sum(r.planned for r in problems),
        "planned_on_same_topic": sum(r.same_topic for r in problems),
        "found_before_any_guest_wrote": sum(r.silent for r in problems),
        "median_lead_hours_of_those": sorted(lead)[len(lead) // 2] if lead else None,
        "bad_outcomes_possible": len(bad),
        "bad_outcomes_happened": sum(r.happened for r in bad),
        "routed_by": {k: sum(1 for r in happened if r.routed_by == k) for k in sorted({r.routed_by for r in happened})},
        "assumption": "planned jobs are done when the dispatch plan finishes them",
    }


def to_json(board: Board, recs: list[Record]) -> dict:
    return {"cases": [c.to_dict() for c in board.cases], "records": [asdict(r) for r in recs], "summary": summary(recs)}
