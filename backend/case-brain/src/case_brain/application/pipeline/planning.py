"""Stage 6: the planner agent chooses steps from the playbook's allowed set; code then adds what the playbook
requires and what the detectors demand (a lock battery job before tonight's arrival)."""

from collections.abc import Callable

from case_brain.agents.fallbacks import fallback_plan
from case_brain.agents.runner import parse
from case_brain.agents.schemas import Plan, PlannedStep
from case_brain.application.pipeline.context import RunContext, agent_actor
from case_brain.application.pipeline.state import GuestCase
from case_brain.domain import vendors
from case_brain.domain.events import Event
from case_brain.domain.playbook import allowed_steps, playbook, required_steps
from case_brain.infrastructure.data_pack import pack, snapshot_now
from case_brain.infrastructure.observability import tracing

Emit = Callable[..., Event | None]


async def plan(ctx: RunContext, case: GuestCase) -> None:
    steps = allowed_steps(case.case_type)
    result: Plan | None = None
    if ctx.may_call("planner_agent"):
        ctx.emit("agent.started", "planner_agent", f"Planner picks from {len(steps)} allowed steps", {"allowed": steps})
        with tracing.stage("plan"):
            raw = await ctx.agents.run(
                "planner_agent", _prompt(case, steps, _done_on_case(ctx, case)), ctx.on_agent_event(), ctx.budget
            )
        result = parse(Plan, raw)
        if result:  # job category is set by code only (lock detector, case type); drop what the model wrote
            result = result.model_copy(
                update={"steps": [s.model_copy(update={"category": None}) for s in result.steps]}
            )
    result = result or fallback_plan(case.case_type, case.priority, case.findings)
    job_team = playbook()["case_types"][case.case_type]["job_team"]
    result = with_required_steps(result, case.case_type, job_team, ctx.emit)
    result = with_lock_job(result, case.lock_alerts, case.evidence_index, ctx.emit)
    result = with_team_for_request(result, case, steps, ctx.emit)
    ctx.emit("agent.output", agent_actor("planner_agent"), result.summary[:200], {"plan": result.model_dump()})
    case.plan = result


def _done_on_case(ctx: RunContext, case: GuestCase) -> list[str]:
    if not case.followup:
        return []
    events = ctx.store.list(case_id=case.case_id)
    return sorted({str(e.payload.get("step")) for e in events if e.type == "step.executed"})


def with_team_for_request(plan: Plan, case: GuestCase, allowed: list[str], emit: Emit) -> Plan:
    """A guest asking for something new (a call back, a time) on an open case: the team always gets it."""
    if not (case.followup and case.turn_kind == "request") or "notify_team" not in allowed:
        return plan
    if any(s.step == "notify_team" for s in plan.steps):
        return plan
    step = PlannedStep(step="notify_team", why="The guest asked for something new on the open case")
    rest = [s for s in plan.steps if s.step != "reply_guest"]
    tail = [s for s in plan.steps if s.step == "reply_guest"]
    emit("plan.amended", "guards", "Added notify_team: the guest made a new request", {"added": ["notify_team"]})
    return plan.model_copy(update={"steps": [*rest, step, *tail]})


def _prompt(case: GuestCase, steps: list[str], done: list[str] | None = None) -> str:
    _, options = vendors.search(
        case.case_type, case.city, snapshot_now(), priority=case.priority, budget_left=case.money_left
    )
    vendor_hint = "\n".join(f"- {o.name}: {o.why}" for o in options) or "- none (internal team)"
    precedents = "\n".join(f"- {x['id']} [{x['why']}] {x['summary']} → {x['outcome']}" for x in case.precedents)
    return (
        f"Case type: {case.case_type}, priority {case.priority}, scope "
        f"{'building incident' if case.incident_cases else 'unit'}.\nAllowed steps: {steps}\n"
        + (
            f"This message continues the open case ({case.turn_kind.replace('_', ' ')}). Already done on it: "
            f"{done or 'nothing'}; do not repeat those, plan only what this message adds.\n"
            if case.followup
            else ""
        )
        + f"Required steps: {required_steps(case.case_type)}\n"
        f"Teams: {[t['name'] for t in pack().teams()]}\nFindings: {case.findings}\n"
        f"Evidence ids (cite in refs):\n"
        + "\n".join(f"- {k}: {v}" for k, v in list(case.evidence_index.items())[:24])
        + "\nPrecedents (cite in refs when you follow one):\n"
        + (precedents or "- none")
        + f"\nTicket budget: {case.money_total:.0f} EUR, {case.money_left:.0f} EUR left. "
        + "Vendor options for a job (code books the best one that fits the budget):\n"
        + vendor_hint
        + f"\nConversation so far:\n{case.memory.transcript(6, 200)}\nEvidence:\n{case.evidence[:2500]}"
    )


def with_required_steps(plan: Plan, case_type: str, job_team: str, emit: Emit) -> Plan:
    """Code owns the minimum: insert required playbook steps the planner left out."""
    have = {s.step for s in plan.steps}
    missing = [s for s in required_steps(case_type) if s not in have]
    if not missing:
        return plan
    added = [
        PlannedStep(
            step=s,
            why="Required by the playbook for this case type",
            team=job_team if s == "create_job" else None,
            job_title=f"{case_type.replace('_', ' ')}: inspect and fix" if s == "create_job" else None,
        )
        for s in missing
    ]
    steps = [
        *(a for a in added if a.step != "reply_guest"),
        *plan.steps,
        *(a for a in added if a.step == "reply_guest"),
    ]
    emit("plan.amended", "guards", f"Added required step(s): {', '.join(missing)}", {"added": missing})
    return plan.model_copy(update={"steps": steps})


def with_lock_job(plan: Plan, lock_alerts: list[dict], ev_index: dict[str, str], emit: Emit) -> Plan:
    """A lock below 15% with an arrival tonight always gets its own battery job (category lock_battery)."""
    urgent = [a for a in lock_alerts if a["tonight"] and a["battery"] < 15]
    if not urgent or any(s.category == "lock_battery" for s in plan.steps):
        return plan
    a = urgent[0]
    lock_ref = [r for r in ev_index if r == a["lock_id"] or ev_index[r].startswith("battery")][:3]
    planner_lock = next(
        (s for s in plan.steps if s.step == "create_job" and "lock" in f"{s.job_title} {s.why}".lower()), None
    )
    if planner_lock:  # the planner already planned it: tag it so the incident dedupe leaves it alone
        steps = [
            s.model_copy(update={"category": "lock_battery", "refs": list(dict.fromkeys(s.refs + lock_ref))[:8]})
            if s is planner_lock
            else s
            for s in plan.steps
        ]
        return plan.model_copy(update={"steps": steps})
    job = PlannedStep(
        step="create_job",
        team="maintenance",
        job_title=f"Replace smart lock battery ({a['battery']}%) before tonight's arrival",
        why="Lock battery below 15% and a guest arrives tonight",
        refs=lock_ref,
        category="lock_battery",
    )
    emit(
        "plan.amended",
        "guards",
        f"Added lock battery job ({a['battery']}%, arrival tonight) as its own ticket",
        {"added": ["create_job:lock_battery"], "lock_id": a["lock_id"]},
        [a["lock_id"]],
    )
    return plan.model_copy(update={"steps": [job, *plan.steps]})
