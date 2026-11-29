"""Last stage: the writer agent drafts the reply, the claim check and the reviewer agent remove anything the
facts do not back, and the leak filter stops contact data or codes. A template is the safe fallback."""

from dataclasses import dataclass

from case_brain.agents.fallbacks import fallback_reply
from case_brain.agents.runner import parse
from case_brain.agents.schemas import ReplyReview
from case_brain.application.memory import Memory
from case_brain.application.pipeline.context import RunContext
from case_brain.config import SETTINGS
from case_brain.domain import reply_review


@dataclass
class ReplyBrief:
    """Everything the writer may use. `facts` are the only statements it may make."""

    reservation: dict
    text: str
    memory: Memory
    executed: list[str]
    facts: list[str]
    evidence: str
    scope_note: str
    when: str
    first_turn: bool = True
    turn_kind: str = "new_problem"
    spoken: bool = False


async def write_reply(ctx: RunContext, b: ReplyBrief) -> str:
    lang = b.reservation["language"] or "en"
    name = b.reservation["guestFirstName"]
    template = fallback_reply(lang, name, b.executed, b.when, first=b.first_turn)
    turn = (
        "Turn: first message of this conversation; greet once."
        if b.first_turn
        else f"Turn: the conversation continues ({b.turn_kind.replace('_', ' ')}); no greeting, no name, answer "
        "the latest message directly."
    ) + (" Channel: live phone call, read aloud; plain spoken sentences only." if b.spoken else "")
    reply = ""
    if "reply_guest" in b.executed and ctx.may_call("writer_agent"):
        ctx.emit("agent.started", "writer_agent", "Writer drafts the guest reply", {})
        reply = await ctx.agents.run(
            "writer_agent",
            f"Guest first name: {name}, language: {lang}. {turn}\n"
            f"Conversation so far:\n{b.memory.transcript(6, 200)}\nLatest message: {b.text}\n"
            f"Executed steps: {b.executed}. Scope: {b.scope_note}.\n"
            "Facts you may state (nothing else):\n- "
            + "\n- ".join(b.facts)
            + f"\nInvestigator notes:\n{b.evidence[:1200]}",
            ctx.on_agent_event(),
            ctx.budget,
        )
    reply = reply.strip() or template
    team_text = "\n".join(x.text for x in b.memory.team_lines)
    facts_only = "\n".join(b.facts) + "\n" + team_text + "\n" + b.evidence[:3000]
    grounding = facts_only + "\n" + "\n".join(x.text for x in b.memory.guest_lines) + "\n" + b.text
    first = review = reply_review.check(reply, grounding, b.executed, facts_only)
    final = "writer"
    if not review.ok and ctx.may_call("reviewer_agent"):
        ctx.emit("agent.started", "reviewer_agent", "Reviewer checks unsupported claims", {})
        raw = await ctx.agents.run(
            "reviewer_agent",
            f"Draft reply:\n{reply}\nFacts you may state:\n- "
            + "\n- ".join(b.facts)
            + f"\nTeam messages so far:\n{team_text[-1200:]}"
            + "\nUnsupported claims found by the code check: "
            + "; ".join(f"{c.kind} '{c.text}'" for c in review.unsupported),
            ctx.on_agent_event(),
            ctx.budget,
        )
        rr = parse(ReplyReview, raw)
        if rr and rr.verdict == "revise" and rr.revised_reply.strip():
            second = reply_review.check(rr.revised_reply, grounding, b.executed, facts_only)
            if second.ok:
                reply, review, final = rr.revised_reply.strip(), second, "reviewer_agent"
    if not review.ok:
        reply = template
        review = reply_review.check(reply, grounding + "\n" + b.when, b.executed, facts_only + "\n" + b.when)
        final = "template"
    ctx.emit(
        "reply.reviewed",
        "reviewer",
        f"{len(first.claims)} claim(s) checked, {len(first.unsupported)} unsupported"
        + ("" if first.ok else f" → sent the {final.replace('_', ' ')} version"),
        {
            "checked": len(first.claims),
            "unsupported": [c.__dict__ for c in first.unsupported],
            "unsupported_after": [c.__dict__ for c in review.unsupported],
            "final": final,
            "claims": [c.__dict__ for c in first.claims][:20],
        },
    )
    if reply_review.leaks_contact_data(reply):
        ctx.emit("guard.blocked", "leak_filter", "Reply contained contact data or a code; replaced by template", {})
        reply = template
    ctx.emit(
        "reply.sent",
        "writer_agent" if final != "template" and SETTINGS.use_llm else "writer(fallback)",
        "Reply sent to the guest",
        {"text": reply, "reviewed": final},
        [b.reservation["id"]],
    )
    return reply
