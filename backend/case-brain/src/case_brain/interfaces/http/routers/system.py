"""Service status, reservations for pickers, run limits, and resetting the active graph version."""

from fastapi import APIRouter, HTTPException, Request

from case_brain.agents import models
from case_brain.config import SETTINGS
from case_brain.infrastructure.data_pack import pack
from case_brain.infrastructure.graph.neo4j_graph import graph
from case_brain.infrastructure.guardrail_store import guardrails, reset_guardrails, save_guardrails
from case_brain.interfaces.http.schemas import (
    GuardrailPatch,
)

router = APIRouter()


@router.get("/api/status")
def status() -> dict:
    from case_brain.agents.classifier import _failed, _model

    jev_on = SETTINGS.classifier_backend == "jev" and bool(SETTINGS.openrouter_api_key)

    return {
        "llm": SETTINGS.use_llm,
        "model": SETTINGS.gemini_model if SETTINGS.use_llm else None,
        "reasoning": models.summary(),
        "graph": graph().enabled,
        "tavily": bool(SETTINGS.tavily_api_key),
        "classifier": (f"jev ({SETTINGS.jev_model}), local fallback " if jev_on else "")
        + ("embedding" if _model else ("keywords" if _failed or not SETTINGS.classifier_enabled else "not loaded yet")),
        "phoenix": bool(SETTINGS.phoenix_endpoint),
        "snapshot": SETTINGS.snapshot_at,
        "graph_version": graph().gv,
    }


@router.get("/api/reservations")
def reservations() -> dict:
    p = pack()
    sit_by_rsv: dict[str, list[dict]] = {}
    for s in p.situations:
        prompt = next(
            (
                e.get("text")
                for e in s.get("whatCanStillHappen", [])
                if e.get("kind") == "guest_message" and e.get("text")
            ),
            None,
        )
        for r in s["refs"].get("reservationResourceIds", []):
            sit_by_rsv.setdefault(r, []).append({"id": s["id"], "title": s["title"], "prompt": prompt})
    rows = []
    for rid, r in p.reservations.items():
        if r.get("lifecycleState") in ("during_stay", "pre_checkin", "confirmed") or rid in sit_by_rsv:
            v = p.reservation_view(rid)
            rows.append({**v, "situations": sit_by_rsv.get(rid, [])})
    rows.sort(key=lambda x: (not x["situations"], x["arrival"]))
    return {"reservations": rows[:60]}


@router.post("/api/reset")
def reset(request: Request) -> dict:
    request.app.state.store.reset()
    graph().reset_cases()
    return {"ok": True}


@router.get("/api/guardrails")
def get_guardrails() -> dict:
    return guardrails().model_dump()


@router.put("/api/guardrails")
def put_guardrails(body: GuardrailPatch) -> dict:
    try:
        return save_guardrails(body.model_dump(exclude_none=True)).model_dump()
    except ValueError as exc:
        raise HTTPException(422, str(exc)[:400]) from exc


@router.post("/api/guardrails/reset")
def post_guardrails_reset() -> dict:
    return reset_guardrails().model_dump()
