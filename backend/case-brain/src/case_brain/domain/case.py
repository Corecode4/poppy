"""The case aggregate as a projection of events.

`current()` folds a case's events into a `CaseView`; `project()` returns the view after every event (the
"decision evolution"). Both are pure: replaying the same events gives the same result.
"""

import json
from dataclasses import asdict, dataclass, field

from case_brain.domain.events import Event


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
        case "case.archived":
            view.status, view.pending = "archived", None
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
