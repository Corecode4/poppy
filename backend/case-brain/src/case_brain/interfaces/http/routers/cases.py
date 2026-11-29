"""Cases and the ticket board: views, human actions, budget, decisions and the decision tree."""

import time

from fastapi import APIRouter, HTTPException, Request

from case_brain.application.branches import case_branches as build_branches
from case_brain.application.tickets import board
from case_brain.domain.case import current, project
from case_brain.infrastructure.event_store import EventStore
from case_brain.infrastructure.graph.neo4j_graph import graph
from case_brain.interfaces.http.schemas import (
    Budget,
    CaseAction,
)

router = APIRouter()


@router.get("/api/cases")
def cases(request: Request) -> list[dict]:
    store: EventStore = request.app.state.store
    evs = store.list()
    ids = sorted({e.case_id for e in evs if e.case_id})
    views = [current(cid, [e for e in evs if e.case_id == cid]) for cid in ids]
    return [v.to_dict() for v in views if not v.pruned and v.opened_at]


@router.get("/api/cases/{case_id}/evolution")
def evolution(case_id: str, request: Request) -> list[dict]:
    return project(case_id, request.app.state.store.list(case_id=case_id[:40]))


@router.post("/api/cases/{case_id}/budget")
def case_budget(case_id: str, body: Budget, request: Request) -> dict:
    store: EventStore = request.app.state.store
    if not case_id.startswith("case-") or len(case_id) > 40:
        raise HTTPException(422, "bad case id")
    if not store.list(case_id=case_id):
        raise HTTPException(404, "case not found")
    store.append(
        "budget.set",
        run_id=f"human-{int(time.time())}",
        actor=f"human:{body.by}",
        summary=f"{body.by} set the ticket budget to {body.amount_eur:.0f} EUR"
        + (f": {body.note}" if body.note else ""),
        case_id=case_id,
        payload={"budget_eur": body.amount_eur, "by": body.by, "note": body.note},
    )
    return current(case_id, store.list(case_id=case_id)).to_dict()


@router.post("/api/cases/{case_id}/action")
def case_action(case_id: str, body: CaseAction, request: Request) -> dict:
    """Human actions on a ticket. Each one is an event (actor human:<by>), so the board and graph follow."""
    store: EventStore = request.app.state.store
    if not case_id.startswith("case-") or len(case_id) > 40:
        raise HTTPException(422, "bad case id")
    evs = store.list(case_id=case_id)
    if not evs:
        raise HTTPException(404, "case not found")
    view = current(case_id, evs)
    run_id = f"human-{int(time.time())}"
    actor = f"human:{body.by}"

    def put(type_: str, summary: str, payload: dict) -> None:
        ev = store.append(type_, run_id=run_id, actor=actor, summary=summary, case_id=case_id, payload=payload)
        graph().record_event(ev)

    if body.action == "approve":
        blocked = [s["step"] for s in view.steps if s.get("status") == "blocked"]
        step = body.step or (blocked[0] if blocked else None)
        if not step or step not in blocked:
            raise HTTPException(409, f"no blocked step to approve; blocked: {blocked}")
        put(
            "human.approved",
            f"{body.by} approved {step}" + (f": {body.note}" if body.note else ""),
            {"step": step, "note": body.note},
        )
        put("step.executed", f"Executed {step} after human approval", {"step": step, "status_after": "in_progress"})
        put(
            "decision.recorded",
            f"{step} executed · approved by {body.by}",
            {
                "step": step,
                "outcome": "executed",
                "why": body.note or "human approval",
                "refs": [],
                "precedents": [],
                "ref_source": "human",
                "case_type": view.case_type,
            },
        )
    elif body.action == "resolve":
        put("case.resolved", f"Resolved by {body.by}" + (f": {body.note}" if body.note else ""), {"note": body.note})
    elif body.action == "archive":
        if view.status != "resolved":
            raise HTTPException(409, "resolve the case before archiving it")
        put("case.archived", f"Archived by {body.by}; the conversation is closed", {"note": body.note})
    elif body.action == "reopen":
        put("case.reopened", f"Reopened by {body.by}" + (f": {body.note}" if body.note else ""), {"note": body.note})
    else:
        put("case.waiting", f"Waiting for the guest ({body.by})", {"waiting": "waiting_guest", "note": body.note})
    return current(case_id, store.list(case_id=case_id)).to_dict()


@router.get("/api/cases/{case_id}/decisions")
def case_decisions(case_id: str, request: Request) -> list[dict]:
    g = graph()
    if g.enabled:
        return g.decisions_for(case_id[:40])
    return current(case_id, request.app.state.store.list(case_id=case_id[:40])).decisions


@router.get("/api/cases/{case_id}/branches")
def case_branches(case_id: str, request: Request) -> dict:
    if not case_id.startswith("case-") or len(case_id) > 40:
        raise HTTPException(422, "bad case id")
    out = build_branches(request.app.state.store, case_id)
    if out is None:
        raise HTTPException(404, "case not found")
    return out


@router.get("/api/tickets")
def tickets(request: Request, include_pruned: bool = False) -> dict:
    return board(request.app.state.store, include_pruned=include_pruned)
