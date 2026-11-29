"""Stage 2: fast classifier, then the triage agent; decide case type and priority.

Jev fast path: when the reasoning profile allows it and Jev (a typed-decision model, about a second) is confident
about a first message, the triage model is skipped. Jev already returns the case type and the urgency; the triage
agent would add facts, a vulnerable-guest flag and the link to an open case. So the fast path is taken only when
the guest has no open case (nothing to link), and a booking with children counts as a vulnerable guest (priority
can only go up). Everything after triage (playbook, guards, investigator, planner) runs as usual.
"""

import asyncio

from case_brain.agents import models
from case_brain.agents.classifier import Category, classify
from case_brain.agents.runner import parse
from case_brain.agents.schemas import Triage
from case_brain.application import memory
from case_brain.application.pipeline.context import RunContext
from case_brain.application.pipeline.state import GuestCase
from case_brain.config import SETTINGS
from case_brain.domain import conversation
from case_brain.domain.priority import decide_priority
from case_brain.infrastructure.observability import tracing


async def classify_message(ctx: RunContext, case: GuestCase) -> None:
    """Classify the message; a vague one ("question" or low confidence) is classified again with the thread."""
    with tracing.stage("classify"):
        cat = await asyncio.to_thread(classify, case.text)
        ctx.meter_classifier(cat)
        used_context = False
        if (cat.case_type == "question" or cat.confidence < 0.6) and case.memory.guest_lines:
            cat2 = await asyncio.to_thread(classify, memory.classifier_text(case.memory, case.text))
            ctx.meter_classifier(cat2)
            if cat2.case_type != "question":
                cat, used_context = cat2, True
    ctx.emit(
        "classified",
        "classifier",
        f"{cat.case_type} ({cat.method}, conf {cat.confidence}, {cat.latency_ms} ms)"
        + (" using the earlier conversation" if used_context else ""),
        cat.__dict__ | {"used_context": used_context},
    )
    case.category = cat


async def triage(ctx: RunContext, case: GuestCase, open_cases: list[dict]) -> None:
    """The triage agent confirms the type, extracts facts and says which open case the message continues."""
    res, cat = case.reservation, case.category
    case.guest_open_cases = [c for c in open_cases if c.get("reservation_id") == case.reservation_id]
    open_doc = (
        "; ".join(f"{c['case_id']} ({c.get('case_type')}, {c.get('priority')})" for c in case.guest_open_cases)
        or "none"
    )
    result: Triage | None = None
    fast = jev_fast_path(cat, case.guest_open_cases)
    if fast and SETTINGS.use_llm:
        _decide_from_jev(ctx, case, fast)
        return
    if ctx.may_call("triage_agent"):
        ctx.emit("agent.started", "triage_agent", "Triage agent checks the category and extracts facts", {})
        with tracing.stage("triage"):
            raw = await ctx.agents.run(
                "triage_agent",
                f"Conversation so far (oldest first):\n{case.memory.transcript(8)}\n\n"
                f"Latest guest message: {case.text}\n"
                f"Fast classifier suggestion: {cat.case_type} ({cat.confidence})\n"
                f"Guest language on booking: {res['language']}, children: {res['children']}\n"
                f"Open cases for this guest: {open_doc}",
                ctx.on_agent_event(),
                ctx.budget,
            )
        result = parse(Triage, raw)
    case.triage = result
    case.case_type = result.case_type if result else cat.case_type
    if case.guest_open_cases:
        case.turn_kind = conversation.settle_turn_kind(result.turn_kind if result else "", case.text)
    case.priority, case.priority_reason = decide_priority(
        case.case_type,
        case.text,
        jev_urgency=cat.urgency if cat.method == "jev" and cat.case_type == case.case_type else None,
        triage_urgency=result.urgency if result else None,
        vulnerable_guest=bool(result and result.vulnerable_guest),
        triage_reasoning=result.reasoning if result else "",
    )
    ctx.emit(
        "agent.output",
        "triage_agent" if result else "triage(fallback)",
        f"{case.case_type}, {case.priority}" + (" (model)" if result else " (classifier + playbook)"),
        {"triage": result.model_dump() if result else None, "priority_reason": case.priority_reason},
    )


def jev_fast_path(cat: Category, guest_open_cases: list[dict]) -> str:
    """Why the triage model can be skipped, or "" when it has to run."""
    threshold = SETTINGS.jev_fast_confidence
    if not (models.profile().jev_fast_triage and threshold > 0):
        return ""
    if not cat.method.startswith("jev") or cat.case_type == "question" or not cat.urgency:
        return ""
    if cat.confidence < threshold or guest_open_cases:
        return ""
    return f"Jev is {cat.confidence:.0%} sure ({cat.case_type}, {cat.urgency}) and the guest has no open case"


def _decide_from_jev(ctx: RunContext, case: GuestCase, why: str) -> None:
    cat = case.category
    case.case_type = cat.case_type
    case.priority, case.priority_reason = decide_priority(
        case.case_type,
        case.text,
        jev_urgency=cat.urgency,
        triage_urgency=None,
        vulnerable_guest=bool(case.reservation.get("children")),
    )
    ctx.emit(
        "agent.output",
        "triage(jev)",
        f"{case.case_type}, {case.priority} (Jev fast path, triage model skipped)",
        {"triage": None, "priority_reason": case.priority_reason, "fast_path": "jev", "why": why},
    )
