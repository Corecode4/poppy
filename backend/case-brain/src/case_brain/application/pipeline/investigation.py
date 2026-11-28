"""Stage 5: the investigator agent collects evidence through the MCP tools (data, graph, mailbox, web), and
the evidence index lists every id the planner may cite."""

from case_brain.agents.fallbacks import fallback_investigate
from case_brain.application.pipeline.context import RunContext, agent_actor
from case_brain.application.pipeline.state import GuestCase
from case_brain.infrastructure.event_store import EventStore
from case_brain.infrastructure.observability import tracing


async def investigate(ctx: RunContext, case: GuestCase) -> None:
    evidence = ""
    with tracing.stage("investigate", mode="case"):
        if ctx.may_call("investigator_agent"):
            ctx.emit("agent.started", "investigator_agent", "Investigator collects evidence via MCP", {})
            evidence = await ctx.agents.run(
                "investigator_agent",
                f"Case {case.case_id} ({case.case_type}, {case.priority}). Latest guest message: {case.text}\n"
                f"Conversation so far:\n{case.memory.transcript(6, 200)}\n"
                f"reservation_id={case.reservation_id} unit_id={case.unit_id} building_id={case.building_id}\n"
                f"Detector findings so far: {case.findings or 'none'}\n"
                f"Precedents already found: {[x['id'] for x in case.precedents] or 'none'} "
                "(similar_cases has details)",
                ctx.on_agent_event(),
                ctx.budget,
            )
        if not evidence:
            evidence = fallback_investigate(
                {
                    "text": case.text,
                    "unit_id": case.unit_id,
                    "building_id": case.building_id,
                    "chain_ids": case.chain_ids,
                },
                ctx.on_agent_event(),
            )
    case.evidence = evidence
    case.evidence_index = evidence_index(ctx.store, ctx.run_id, case.knowledge, case.precedents)
    ctx.emit(
        "agent.output",
        agent_actor("investigator_agent"),
        "Evidence collected",
        {"evidence": evidence[:3000], "evidence_ids": len(case.evidence_index)},
        [case.unit_id],
    )


def evidence_index(store: EventStore, run_id: str, knowledge: list[dict], prec: list[dict]) -> dict[str, str]:
    """Ids the planner may cite, with a short description: facts, knowledge, mail, locks, tool hits, precedents."""
    idx: dict[str, str] = {}
    for ev in store.list(run_id=run_id):
        if ev.type == "fact.recorded":
            idx[f"fact:{ev.id}"] = ev.summary[:90]
        elif ev.type == "detector.fired":
            for r in ev.refs:
                idx.setdefault(r, f"{ev.actor}: {ev.summary[:70]}")
            if ev.payload.get("email_id"):
                idx[ev.payload["email_id"]] = ev.summary[:90]
        elif ev.type == "tool.result":
            for r in ev.refs[:6]:
                idx.setdefault(r, f"returned by {ev.payload.get('tool')}")
    for k in knowledge[:6]:
        idx[k["id"]] = f"knowledge: {k.get('title') or k.get('excerpt', '')[:70]}"
    for x in prec:
        idx[x["id"]] = f"precedent ({x['why']}): {x['summary']}"
    return idx
