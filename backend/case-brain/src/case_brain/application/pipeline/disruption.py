"""A booked vendor drops out: release its money, book a replacement within the budget (never a vendor that
already dropped out on this ticket), tell the supervisor in every case, and update the guest with facts only."""

import uuid
from datetime import datetime

from case_brain.application import memory
from case_brain.application.pipeline.booking import book_vendor, job_payload
from case_brain.application.pipeline.context import RunContext
from case_brain.application.pipeline.money import check_money, money_of
from case_brain.application.pipeline.reply import ReplyBrief, write_reply
from case_brain.domain import vendors
from case_brain.domain.case import current
from case_brain.domain.disruption import DISRUPTION_WORDS
from case_brain.domain.events import Event
from case_brain.domain.schedule import next_update, when_text
from case_brain.infrastructure.data_pack import pack, snapshot_now


async def replace_vendor(ctx: RunContext, job_ev: Event, kind: str, note: str, by: str, open_cases: list[dict]) -> str:
    job, case_id, job_id = job_ev.payload, job_ev.case_id, job_ev.payload["job_id"]
    view = current(case_id, ctx.store.list(case_id=case_id))
    rid = view.reservations[0] if view.reservations else ""
    res = pack().reservation_view(rid) or {"id": rid, "guestFirstName": "", "language": "en", "unitId": ""}
    chain = pack().chain(res["unitId"]) if res.get("unitId") else []
    city = next((n.get("city") for n in chain if n["layer"] == "city"), "") or ""
    prio = view.priority or "P2"
    who = job.get("vendor") or job.get("team")
    ctx.emit(
        "job.disrupted",
        f"human:{by}",
        f"{who} {DISRUPTION_WORDS[kind]}" + (f": {note}" if note else ""),
        {
            "job_id": job_id,
            "kind": kind,
            "vendor_id": job.get("vendor_id"),
            "note": note,
            "released_eur": job.get("est_cost_eur") or 0,
        },
        [rid] if rid else [],
    )
    failed = {
        e.payload.get("vendor_id")
        for e in ctx.store.list(case_id=case_id)
        if e.type == "job.disrupted" and e.payload.get("vendor_id")
    }
    total, committed = money_of(ctx.store, case_id, prio)
    left = round(total - committed, 2)
    check_money(
        ctx,
        total,
        committed,
        f"Released {float(job.get('est_cost_eur') or 0):.0f} EUR; {{left}} of {total:.0f} EUR left",
    )
    category = job.get("category") or view.case_type or "broken_item"
    vendor, blocked_why = book_vendor(ctx, category, city, prio, left, failed)
    refs = [job_id, *[x for x in [job.get("vendor_id")] if x]]
    ctx.emit(
        "step.proposed",
        "dispatcher",
        f"create_job: replace {who} ({kind})",
        {
            "step": "create_job",
            "why": f"replacement for {job_id}",
            "refs": refs,
            "ref_source": "disruption",
            "category": category,
        },
        refs,
    )
    executed: list[str] = []
    if vendor or not blocked_why:
        team = vendor.team if vendor else job.get("team")
        ctx.emit(
            "job.created",
            "actuator",
            f"Replacement job for {team}: {job.get('title')}"
            + (f" → {vendor.name}, {vendor.why}" if vendor else " (internal team)"),
            job_payload(
                f"job-sk-{uuid.uuid4().hex[:6]}",
                team,
                category,
                job.get("title"),
                vendor,
                replaces=job_id,
                sla_minutes=job.get("sla_minutes"),
                due=job.get("due"),
                budget_left_eur=round(left - float(vendor.est_cost_eur or 0), 2) if vendor else left,
            ),
            [res["unitId"]] if res.get("unitId") else [],
        )
        ctx.emit(
            "step.executed",
            "actuator",
            "Executed create_job (replacement)",
            {"step": "create_job", "status_after": "in_progress"},
        )
        outcome, why = "executed", f"replacement for {job_id}" + (f": {vendor.name}" if vendor else "")
        executed.append("create_job")
    else:
        ctx.emit(
            "guard.blocked",
            "guards",
            f"Blocked create_job: {blocked_why}",
            {"step": "create_job", "reason": blocked_why, "category": category},
        )
        outcome, why = "blocked", blocked_why
    ctx.emit(
        "decision.recorded",
        "guards",
        f"create_job {outcome} · {len(refs)} reference(s) (disruption)",
        {
            "step": "create_job",
            "outcome": outcome,
            "why": why,
            "refs": refs,
            "precedents": [],
            "ref_source": "disruption",
            "case_type": view.case_type,
        },
        refs,
    )
    total, committed = money_of(ctx.store, case_id, prio)
    check_money(ctx, total, committed, f"After the replacement search: {committed:.0f} of {total:.0f} EUR committed")
    needs_decision = outcome == "blocked"
    _tell_supervisor(ctx, job, job_id, who, kind, vendor, needs_decision, blocked_why)
    executed += ["notify_team", "reply_guest"]
    snap = snapshot_now()
    upd = next_update(prio, snap)
    facts = [f"the planned {category.replace('_', ' ')} visit by {who} cannot happen ({kind})"]
    if vendor and vendor.eta:
        facts.append(f"technician {vendor.name} arrives {vendors.fmt_when(datetime.fromisoformat(vendor.eta), snap)}")
    elif needs_decision:
        facts.append("no replacement is booked yet; a supervisor is deciding")
    facts.append(f"next update to the guest: {vendors.fmt_when(upd, snap)}")
    mem = memory.load(rid, ctx.store, open_cases) if rid else memory.Memory(rid)
    return await write_reply(
        ctx,
        ReplyBrief(
            res,
            "(no new guest message: update about the disruption)",
            mem,
            executed,
            facts,
            "",
            "this flat",
            when_text(upd, snap, res["language"] or "en"),
        ),
    )


def _tell_supervisor(ctx, job, job_id, who, kind, vendor, needs_decision: bool, blocked_why: str) -> None:
    sup = vendors.supervisor_for(job.get("team") or "")
    outcome = f"replacement {vendor.name}" if vendor else "decision needed" if needs_decision else "internal team"
    ctx.emit(
        "supervisor.notified",
        "actuator",
        f"Told {sup['name']} (on call: {sup['on_call']}): {who} {DISRUPTION_WORDS[kind]}; {outcome}",
        {
            "supervisor": sup["name"],
            "on_call": sup["on_call"],
            "job_id": job_id,
            "replacement": vendor.vendor_id if vendor else None,
            "needs_decision": needs_decision,
            "reason": blocked_why or "",
        },
    )
    ctx.emit("step.executed", "actuator", "Executed notify_team (supervisor)", {"step": "notify_team"})
