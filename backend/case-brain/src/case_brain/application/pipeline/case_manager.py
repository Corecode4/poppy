"""Stage 3: one case per guest problem. Continue an open case or open a new one, find precedents, set the
ticket budget, and widen to a building incident when several guests in the same building report the same thing."""

import uuid
from datetime import UTC, datetime

from case_brain.application import detectors, memory, precedents
from case_brain.application.pipeline.context import RunContext
from case_brain.application.pipeline.money import check_money, money_of
from case_brain.application.pipeline.state import GuestCase
from case_brain.domain.case import current
from case_brain.domain.playbook import playbook
from case_brain.infrastructure.data_pack import pack


def open_or_continue(ctx: RunContext, case: GuestCase) -> None:
    """Pick the open case this message belongs to (triage's choice, same type, or follow-up wording)."""
    case.now = datetime.now(UTC)
    mine, triage, cat = case.guest_open_cases, case.triage, case.category
    picked = next((c for c in mine if triage and c["case_id"] == triage.continues_case_id), None)
    existing = picked or next((c for c in reversed(mine) if c.get("case_type") == case.case_type), None)
    reason = "triage: same problem" if picked else ("same case type" if existing else "")
    if not existing and mine and (memory.is_follow_up(case.text) or "question" in (case.case_type, cat.case_type)):
        existing = mine[-1]
        reason = "follow-up wording" if memory.is_follow_up(case.text) else "no new topic"
    if existing:
        case.followup = True
        case.case_id = ctx.emit.case_id = existing["case_id"]
        if existing.get("case_type") and existing["case_type"] != case.case_type:
            case.case_type = existing["case_type"]
        case.priority = existing.get("priority") or case.priority
        ctx.emit(
            "case.updated",
            "case_manager",
            f"Follow-up on open case {existing['case_id']} ({reason}, {case.turn_kind.replace('_', ' ')}); "
            f"continues as {case.case_type}",
            {"reason": reason, "case_type": case.case_type, "followup": True, "turn_kind": case.turn_kind},
            [case.reservation_id],
        )
        return
    case.turn_kind = "new_problem"
    case.case_id = ctx.emit.case_id = f"case-{uuid.uuid4().hex[:8]}"
    ctx.emit(
        "case.opened",
        "case_manager",
        f"Case {case.case_id}: {case.case_type}, {case.priority}. {case.priority_reason}",
        {
            "case_type": case.case_type,
            "priority": case.priority,
            "reservation_id": case.reservation_id,
            "unit_id": case.unit_id,
            "building_id": case.building_id,
            "owner_team": playbook()["responsible_team"],
        },
        [case.reservation_id, case.unit_id],
    )


def find_precedents(ctx: RunContext, case: GuestCase) -> None:
    case.precedents = precedents.find(case.case_type, case.unit_id, case.building_id, exclude=case.case_id)
    if case.precedents:
        ctx.emit(
            "case.similar",
            "precedents",
            f"{len(case.precedents)} precedent(s): "
            + ", ".join(f"{x['id']} ({x['why']})" for x in case.precedents[:3]),
            {"items": case.precedents},
            [x["id"] for x in case.precedents],
        )


def set_budget(ctx: RunContext, case: GuestCase) -> None:
    if case.budget_eur is not None:
        ctx.emit(
            "budget.set",
            "case_manager",
            f"Ticket budget set to {case.budget_eur:.0f} EUR",
            {"budget_eur": case.budget_eur, "by": "request"},
        )
    total, committed = money_of(ctx.store, case.case_id, case.priority)
    case.money_total, case.money_left = total, round(total - committed, 2)
    check_money(ctx, total, committed, f"Ticket budget {total:.0f} EUR, committed {committed:.0f}, left {{left}}")


def widen_to_building(ctx: RunContext, case: GuestCase, open_cases: list[dict]) -> None:
    """Same building, same central-asset problem, inside the window, guests on site today: one incident."""
    rules = playbook()
    building_id, cid = case.building_id, case.case_id
    if not building_id or rules["case_types"][case.case_type]["scope_rule"] != "building_if_central_asset":
        return
    today = detectors.today()
    peers = [
        c
        for c in detectors.same_building_cases(
            open_cases, building_id, case.case_type, case.now, rules["building_window_minutes"]
        )
        if c["case_id"] != cid
        and c.get("reservation_id") != case.reservation_id
        and detectors.on_site(pack().reservations.get(c.get("reservation_id") or ""), today)
    ]
    if not detectors.on_site(pack().reservations.get(case.reservation_id), today):
        peers = []  # a past or future stay is not part of today's building incident
    if not peers:
        return
    case.incident_cases = sorted({c["case_id"] for c in peers} | {cid})
    if current(cid, ctx.store.list(case_id=cid)).scope == "building":
        return
    mins = max(1, int((case.now - min(datetime.fromisoformat(c["opened_at"]) for c in peers)).total_seconds() // 60))
    because = (
        f"{len(case.incident_cases)} {case.case_type} cases, same building, within {mins} min "
        f"(rule: {rules['building_window_minutes']} min)"
    )
    payload = {
        "to": "building",
        "scope_id": building_id,
        "cases": case.incident_cases,
        "incident_id": f"incident-{building_id}-{case.case_type}",
    }
    for other in case.incident_cases:  # earlier guests' cases widen too
        if other != cid and current(other, ctx.store.list(case_id=other)).scope != "building":
            ctx.emit.for_case(
                other, "scope.widened", "case_manager", f"Scope unit → building: {because}", payload, [building_id]
            )
    ctx.emit(
        "scope.widened",
        "case_manager",
        f"Scope unit → building: {because}",
        dict(payload),
        [building_id, *[c.get("reservation_id") for c in peers]],
    )
