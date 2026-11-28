"""Operator questions: classify, let the investigator answer from the tools, no case is opened."""

import asyncio
import re

from case_brain.agents.classifier import classify
from case_brain.agents.fallbacks import fallback_investigate
from case_brain.application.pipeline.context import RunContext, agent_actor
from case_brain.config import SETTINGS
from case_brain.infrastructure.observability import tracing

KNOWN_ID = re.compile(r"\b(?:rsv|unt|bld|prp)-[0-9a-f]{12}\b")


async def answer_question(ctx: RunContext, text: str) -> str:
    ctx.emit("message.received", "operator", "Operator question", {"text": text[:1000]})
    cat = await asyncio.to_thread(classify, text)
    ctx.meter_classifier(cat)
    ctx.emit(
        "classified",
        "classifier",
        f"Topic looks like {cat.case_type} ({cat.method}, {cat.latency_ms} ms)",
        cat.__dict__,
    )
    ids = KNOWN_ID.findall(text)
    answer = ""
    with tracing.stage("investigate", mode="question"):
        if ctx.may_call("investigator_agent"):
            ctx.emit("agent.started", "investigator_agent", "Investigator answers with MCP tools", {})
            prompt = (
                f"Operator question: {text}\nKnown ids in the question: {ids or 'none'}\n"
                f"Snapshot time: {SETTINGS.snapshot_at}. Answer the question."
            )
            answer = await ctx.agents.run("investigator_agent", prompt, ctx.on_agent_event(), ctx.budget)
        if not answer:
            unit = next((i for i in ids if i.startswith("unt-")), None)
            answer = fallback_investigate({"text": text, "question_mode": True, "unit_id": unit}, ctx.on_agent_event())
    ctx.emit("answer.sent", agent_actor("investigator_agent"), "Answer to the operator", {"text": answer[:3000]}, ids)
    return answer
