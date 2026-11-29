"""Stage 1b: a guest photo becomes evidence.

`read` runs before anything classifies the message: it stores the photo, lets the vision agent describe it, matches
the finding with knowledge entries and earlier jobs in the flat, and appends the evidence note to the message so
every later stage (classifier, triage, investigator, planner, writer) sees what the photo shows.
`attach` runs once the case exists: it links the photo to the case and writes its facts, a photo-vs-message conflict
and its matches as events. The graph mirror turns those events into Photo nodes with SHOWS, FOUND, RELATES_TO and
HAS_PHOTO edges, so later runs can retrieve the photo through the knowledge graph.
"""

from dataclasses import dataclass, field

from case_brain.agents import vision
from case_brain.application import photo_evidence
from case_brain.application.pipeline.context import RunContext
from case_brain.application.pipeline.state import GuestCase
from case_brain.domain.photos import graph_id
from case_brain.infrastructure import photo_store
from case_brain.infrastructure.data_pack import pack
from case_brain.infrastructure.observability import tracing

MAX_FACTS = 6


@dataclass
class Photo:
    """A guest photo during one run: its bytes in, what the vision agent made of it out."""

    data: bytes
    mime: str
    meta: dict = field(default_factory=dict)
    finding: dict | None = None
    related: dict | None = None
    note: str = ""

    @property
    def photo_id(self) -> str:
        return self.meta["photo_id"]

    def result(self) -> dict:
        """What the API returns about the photo (never the bytes)."""
        return {
            "photo_id": self.photo_id,
            "meta": self.meta,
            "finding": self.finding,
            "related": self.related,
            "note": self.note,
        }


async def read(ctx: RunContext, case: GuestCase, photo: Photo) -> None:
    with tracing.stage("vision"):
        await _read(ctx, case, photo)
    if photo.note:
        case.text = f"{case.text}\n[{photo.note}]"


async def _read(ctx: RunContext, case: GuestCase, photo: Photo) -> None:
    res, rid = case.reservation, case.reservation_id
    photo.meta = photo_store.save(photo.data, photo.mime)
    pid = photo.photo_id
    ctx.emit(
        "photo.received",
        "guest",
        f"{res['guestFirstName']} sent a photo ({photo.meta['bytes'] // 1024} KB)",
        photo.meta,
        [rid],
    )
    if not (vision.available() and ctx.may_call(vision.AGENT)):
        ctx.emit(
            "photo.unread",
            vision.AGENT,
            "Photo stored; no model to describe it, a person has to look at it",
            {"photo_id": pid},
            [rid],
        )
        return
    ctx.emit("agent.started", vision.AGENT, "Vision agent reads the photo", {"photo_id": pid})
    finding, usage = await vision.extract(
        photo.data, photo.mime, case.text, context=f"Flat: {res['unitName']}", budget=ctx.budget
    )
    tokens = usage["input_tokens"] + usage["output_tokens"] + usage["thinking_tokens"]
    ctx.emit(
        "usage.recorded",
        "meter",
        f"{vision.AGENT}: {tokens} tokens · ${usage['cost_usd']:.5f}",
        {"agent": vision.AGENT, **usage, "run_tokens": ctx.budget.tokens, "run_cost_usd": round(ctx.budget.cost, 6)},
    )
    if finding is None:
        ctx.emit(
            "photo.unread",
            vision.AGENT,
            f"The photo could not be read ({usage.get('error', 'no answer')}); a person has to look at it",
            {"photo_id": pid, "error": usage.get("error")},
            [rid],
        )
        return
    rel = photo_evidence.related(finding, pack(), case.unit_id, case.chain_ids)
    photo.finding, photo.related, photo.note = finding.model_dump(), rel, photo_evidence.note(finding, rel)
    ctx.emit(
        "photo.analysed",
        vision.AGENT,
        f"{finding.description[:140]} · matches the message: {finding.matches_text}",
        {"photo_id": pid, **photo.finding, "related": rel},
        [rid, case.unit_id],
    )


def attach(ctx: RunContext, case: GuestCase, photo: Photo) -> None:
    """Once the case exists: link the photo, record its facts, flag a mismatch, link what it matches."""
    pid, f = photo.photo_id, photo.finding
    ctx.emit(
        "photo.attached",
        vision.AGENT,
        f"Photo {pid} added to the case",
        {"photo_id": pid, "read": bool(f)},
        [case.reservation_id],
    )
    if not f:
        return
    for fact in f["facts"][:MAX_FACTS]:
        ctx.emit(
            "fact.recorded",
            vision.AGENT,
            f"{fact['predicate']} = {fact['value']} (photo)",
            {**fact, "source": graph_id(pid)},
            [case.unit_id],
        )
    if f["matches_text"] == "no":
        ctx.emit(
            "conflict.detected",
            vision.AGENT,
            f"The photo does not show what the message says: {f['match_reason'][:160]}",
            {"kind": "photo_vs_message", "photo_id": pid, "reason": f["match_reason"]},
            [case.unit_id],
        )
    rel = photo.related or {}
    ids = [k["id"] for k in rel.get("knowledge", [])] + [j["id"] for j in rel.get("jobs", [])]
    if ids:
        ctx.emit(
            "photo.matched",
            vision.AGENT,
            f"Photo relates to {len(rel.get('knowledge', []))} knowledge entr(ies) and "
            f"{len(rel.get('jobs', []))} earlier job(s) in this flat",
            {"photo_id": pid, **rel},
            ids,
        )
