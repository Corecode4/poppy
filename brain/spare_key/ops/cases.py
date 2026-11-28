"""Cases (Arbio's word for tickets) that know who still has to do what, and change when something happens.

Rules from HOW_WE_WORK.md that this module enforces:
- Guest Communication owns every case and stays responsible for the guest; other teams get jobs, not the case.
- A case closes only when the fix is confirmed AND the guest has been told. A refund alone does not close it.
- Response times: urgent at once, high 2 h, medium same day, low 24 h.
"""

from __future__ import annotations

import itertools
from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta

from .scan import RANK, SLA_HOURS, Finding
from .world import World

OWNER = "guest_comm_de_at"
# Internal follow-ups that do not need the case's response time: they get the low (24 h) one.
BACKGROUND = (
    "make the automatic reply",
    "rewrite the knowledge",
    "send the owner",
    "order replacements",
    "correct the unit notes",
    "send the quote",
    "update the knowledge",
)


@dataclass
class Job:
    id: str
    team: str
    task: str
    due: str | None = None
    assignee: str | None = None
    status: str = "todo"  # todo | doing | done | blocked
    rule: str | None = None  # the finding that created it
    vendor: str | None = None  # external company (technician, pest control)
    start: str | None = None  # planned by dispatch
    end: str | None = None
    options: dict | None = None  # move options for move jobs
    done_at: str | None = None
    note: str = ""


@dataclass
class Entry:
    at: str
    kind: str  # finding | guest_message | device_event | email | job | reply | note | status
    text: str
    by: str = "system"
    source: dict | None = None


@dataclass
class Case:
    id: str
    title: str
    priority: str
    opened_at: str
    due_at: str
    unit_id: str | None = None
    unit_ids: list[str] = field(default_factory=list)  # every flat the case touches
    reservation_ids: list[str] = field(default_factory=list)
    rules: list[str] = field(default_factory=list)
    situations: list[str] = field(default_factory=list)
    status: str = "open"  # open | waiting_team | fix_unconfirmed | closed
    owner: str = OWNER
    jobs: list[Job] = field(default_factory=list)
    timeline: list[Entry] = field(default_factory=list)
    evidence: list[dict] = field(default_factory=list)
    fix_confirmed: bool = False
    guest_told: bool = False
    proactive: bool = False  # opened by the morning check, before a guest reported it
    options: dict | None = None  # move options (optimize.plan_moves)

    def to_dict(self) -> dict:
        return asdict(self)

    def open_jobs(self) -> list[Job]:
        return [j for j in self.jobs if j.status != "done"]

    def can_close(self) -> tuple[bool, str]:
        if self.open_jobs():
            return False, f"{len(self.open_jobs())} job(s) still open"
        if not self.fix_confirmed:
            return False, "fix not confirmed"
        if not self.guest_told:
            return False, "guest not told"
        return True, "ok"


# Playbook: which jobs a finding creates. Teams and steps come from HOW_WE_WORK.md; the wording is ours.
def _pm(w: World, f: Finding) -> str:
    u = w.units.get(f.unit_id) if f.unit_id else None
    return (
        "property_management_at"
        if u and w.address(u).get("country") == "AT"
        else f.team
        if f.team.startswith("property")
        else "property_management_de"
    )


def _topic_jobs(w: World, f: Finding) -> list[tuple[str, str]]:
    """Extra jobs from what the guest wrote (topics in the evidence), following HOW_WE_WORK.md."""
    from . import lexicon as lx

    text = " ".join(
        e["text"] for e in f.evidence if e["source"] == "conversations.json" and not e["text"].startswith("auto-reply")
    )
    tps, safety, pm = set(lx.topics(text)), bool(lx.find(text, lx.SAFETY)), _pm(w, f)
    stays = [w.reservations[r] for r in f.reservation_ids if r in w.reservations]
    if stays and all(w.stay(r)[1] <= w.snapshot - timedelta(days=1) for r in stays):
        # a guest who left days ago: the repair belongs to the current guest's case; here only the gesture
        return (
            [("guest_experience", "Decide the compensation within the limits")]
            if "compensation" in tps or "heating" in tps
            else []
        )
    jobs = []
    if "smoke_detector" in tps:
        jobs += [
            (pm, "Bring a spare smoke detector and replace the beeping one"),
            (OWNER, "Tell the guest they may twist the smoke detector off its mount until it is replaced"),
        ]
    if "pests" in tps:
        jobs += [
            (pm, "Call the owner first, then a pest control company; block the flat"),
            ("central_ops", "Move the next guest to another flat"),
            ("guest_experience", "Refund the nights lost and the hotel the guest paid"),
        ]
    if "mould" in tps and safety:
        jobs += [("central_ops", "Hold another flat and offer the family a move (child's health)")]
    if "heating" in tps or "hot_water" in tps:
        jobs += [(pm, "Get a technician (heating) and decide: now with surcharge or next working day")]
        if safety:
            jobs += [("central_ops", "Hold another flat or a hotel in case the heating is not fixed tonight")]
    if "internet" in tps:
        jobs += [(OWNER, "Send the right router steps and network name; check the provider's outage page")]
    if "extension" in tps:
        jobs += [("central_ops", "Check availability for the requested dates: same flat first, then alternatives")]
    if "baby_item" in tps or "parking" in tps:
        jobs += [(OWNER, "Check the building storage and parking; plan the item with the cleaning partner")]
    if "compensation" in tps:
        jobs += [("guest_experience", "Decide the compensation within the limits")]
    return jobs


PLAYBOOK = {
    "lock_battery": lambda w, f: [
        (_pm(w, f), "Change the lock batteries (on-call field person) before the arrival"),
        (OWNER, "Send the guest the backup key way in today (location + correct code)"),
        (OWNER, "Brief the night phone: guest, arrival time, backup key"),
    ],
    "fact_conflict": lambda w, f: [
        (_pm(w, f), "Check the keybox on site and report the real code"),
        (OWNER, "Correct the unit notes, check-in step and knowledge to one code"),
    ],
    "double_booking": lambda w, f: [
        ("central_ops", "Hold a replacement flat (same building first, same beds) before telling the guest"),
        (OWNER, "Offer the guest one option, honest apology, say any downgrade clearly"),
        ("central_ops", "Move the booking, fix both cleanings, block the flat"),
    ],
    "building_outage": lambda w, f: [
        (OWNER, "Tell every guest in the building what happens and until when"),
        (_pm(w, f), "Call the building management emergency line; log every call"),
        (OWNER, "Check heat and hot water are back before the next arrival"),
    ],
    "door_code_change": lambda w, f: [
        (OWNER, "Update the knowledge entry and the check-in guide with the new code"),
        (OWNER, "Send the new code to guests in house before the change"),
    ],
    "building_complaint": lambda w, f: [
        (OWNER, "Talk to the guests in house today: quiet hours, max guests, no visitors after 22:00"),
        (_pm(w, f), "Answer the building management and inform the owner"),
    ],
    "repair_quote": lambda w, f: [
        (_pm(w, f), "Send the quote and the fault history to the owner, ask for written consent")
    ],
    "auto_reply_wrong": lambda w, f: [
        (OWNER, "Correct the wrong answer with the guest and offer an alternative"),
        (OWNER, "Make the automatic reply read the equipment status"),
    ],
    "stale_knowledge": lambda w, f: [
        (OWNER, "Rewrite the knowledge entry from the repair note; mark not AI eligible until then")
    ],
    "recurring_fault": lambda w, f: (
        [
            (_pm(w, f), "Get the fault fixed now (technician), within budget"),
            (_pm(w, f), "Send the owner the fault history for a lasting repair"),
        ]
        + _topic_jobs(w, f)
    ),
    "guest_waiting": lambda w, f: (
        [(OWNER, "Answer the guest with a concrete next step and a time")] + _topic_jobs(w, f)
    ),
    "broken_promise": lambda w, f: [
        ("guest_experience", "Decide the compensation from the case history"),
        (OWNER, "Tell the guest today, keep the promise"),
    ],
    "turnover": lambda w, f: [
        ("cleaning_partner", "Confirm the real cleaning start time"),
        (OWNER, "Answer both guests with times that fit"),
    ],
    "cleaning_plan": lambda w, f: [("central_ops", "Fix the cleaning plan")],
    "pet_policy": lambda w, f: [
        (OWNER, "Answer: no pets in this building; offer a pet-friendly flat or free cancellation")
    ],
    "pet_fee": lambda w, f: [("finops", "Send the pet fee payment link before arrival")],
    "arrival_access": lambda w, f: [
        (_pm(w, f), "Arrange the key handover (owner or field person) for the closed day"),
        (OWNER, "Tell the guest exactly how the key handover works"),
    ],
    "health_next_guest": lambda w, f: [
        (_pm(w, f), "Decide today whether the flat can be let"),
        ("central_ops", "If not: move the next guest before arrival"),
    ],
    "end_of_life": lambda w, f: [(_pm(w, f), "Order replacements for every flat in the building")],
    "payment": lambda w, f: [("finops", "Contact the guest with a payment link")],
}


class Board:
    """All cases plus the routing of new events."""

    def __init__(self, w: World):
        self.w = w
        self.cases: list[Case] = []
        self._ids = itertools.count(1)
        self._jobs = itertools.count(1)

    # ---------- creation
    def _new(self, title: str, priority: str, at: datetime, **kw) -> Case:
        c = Case(
            id=f"C{next(self._ids):03d}",
            title=title,
            priority=priority,
            opened_at=at.isoformat(),
            due_at=(at + timedelta(hours=SLA_HOURS[priority])).isoformat(),
            **kw,
        )
        self.cases.append(c)
        return c

    def add_job(
        self, c: Case, team: str, task: str, at: datetime, due: datetime | None = None, rule: str | None = None
    ) -> Job:
        if any(j.task == task and j.team == team for j in c.jobs):
            return next(j for j in c.jobs if j.task == task and j.team == team)
        prio = "low" if task.lower().startswith(BACKGROUND) else c.priority
        j = Job(
            id=f"J{next(self._jobs):03d}",
            team=team,
            task=task,
            rule=rule,
            due=(due or at + timedelta(hours=SLA_HOURS[prio])).isoformat(),
        )
        c.jobs.append(j)
        c.timeline.append(Entry(at.isoformat(), "job", f"{team}: {task}"))
        if c.status == "open" and team != OWNER:
            c.status = "waiting_team"
        return j

    def cases_for(self, unit_id: str | None, reservation_ids: list[str]) -> list[Case]:
        """Open cases on this unit that share a reservation (or where either side has none)."""
        rs, out = set(reservation_ids), []
        for c in self.cases:
            if c.status == "closed" or unit_id is None or unit_id not in ({c.unit_id} | set(c.unit_ids)):
                continue
            if not rs or not c.reservation_ids or rs & set(c.reservation_ids):
                out.append(c)
        return out

    def case_for(self, unit_id: str | None, reservation_ids: list[str]) -> Case | None:
        """Single-flat case to merge a new finding into (multi-flat cases stay separate)."""
        return next((c for c in self.cases_for(unit_id, reservation_ids) if c.unit_id == unit_id), None)

    def from_findings(self, findings: list[Finding]) -> list[Case]:
        at = self.w.snapshot
        for f in findings:
            c = self.case_for(f.unit_id, f.reservation_ids)
            if c is None:
                units = sorted(
                    {e["id"] for e in f.evidence if e["source"] == "units.json" and e["id"] in self.w.units}
                    | {self.w.reservations[r]["unitResourceId"] for r in f.reservation_ids if r in self.w.reservations}
                )
                c = self._new(
                    f.title,
                    f.severity,
                    at,
                    unit_id=f.unit_id,
                    unit_ids=units or ([f.unit_id] if f.unit_id else []),
                    proactive=f.rule not in ("guest_waiting",),
                )
            elif RANK[f.severity] < RANK[c.priority]:
                c.priority, c.title = f.severity, f.title
                c.due_at = (at + timedelta(hours=SLA_HOURS[f.severity])).isoformat()
            c.reservation_ids = sorted(set(c.reservation_ids) | set(f.reservation_ids))
            c.rules.append(f.rule)
            c.situations = sorted(set(c.situations) | set(f.situations))
            c.evidence += f.evidence
            c.timeline.append(
                Entry(
                    at.isoformat(),
                    "finding",
                    f"[{f.rule}] {f.title}",
                    source={"rule": f.rule, "reservations": f.reservation_ids},
                )
            )
            due = datetime.fromisoformat(f.when) if f.when and datetime.fromisoformat(f.when) > at else None
            for team, task in PLAYBOOK.get(f.rule, lambda w, f: [(f.team, f.action)])(self.w, f):
                self.add_job(c, team, task, at, due, rule=f.rule)
        return self.cases

    # ---------- changes
    def note(self, c: Case, at: datetime, kind: str, text: str, by: str = "system", source: dict | None = None):
        c.timeline.append(Entry(at.isoformat(), kind, text, by, source))

    def finish_job(self, c: Case, job_id: str, at: datetime, note: str = ""):
        j = next(j for j in c.jobs if j.id == job_id)
        j.status, j.done_at, j.note = "done", at.isoformat(), note
        self.note(c, at, "job", f"done: {j.task}" + (f" ({note})" if note else ""))
        if not c.open_jobs() and c.status == "waiting_team":
            c.status = "fix_unconfirmed"

    def confirm_fix(self, c: Case, at: datetime, how: str):
        c.fix_confirmed = True
        self.note(c, at, "status", f"fix confirmed: {how}")
        if not c.open_jobs():
            c.status = "fix_unconfirmed" if not c.guest_told else c.status

    def tell_guest(self, c: Case, at: datetime, text: str, by: str):
        c.guest_told = True
        self.note(c, at, "reply", text, by)

    def try_close(self, c: Case, at: datetime) -> tuple[bool, str]:
        ok, why = c.can_close()
        if ok:
            c.status = "closed"
            self.note(c, at, "status", "closed")
        return ok, why

    def reopen(self, c: Case, at: datetime, why: str):
        if c.status == "closed":
            c.status, c.fix_confirmed = "open", False
            self.note(c, at, "status", f"reopened: {why}")
