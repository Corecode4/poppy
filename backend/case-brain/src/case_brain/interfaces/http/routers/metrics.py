"""Inference metrics: latency, throughput and cost of recent runs, per agent, model and pipeline stage."""

from fastapi import APIRouter, Query, Request

from case_brain.agents import models
from case_brain.application.inference_metrics import inference_report
from case_brain.infrastructure.guardrail_store import guardrails

router = APIRouter()


@router.get("/api/metrics/inference")
def inference(
    request: Request,
    runs: int = Query(default=50, ge=1, le=1000),
    reasoning: str = Query(default="", pattern=r"^[a-z0-9]{0,12}$"),
) -> dict:
    """The last `runs` completed runs (optionally of one reasoning profile) and the active model setup."""
    report = inference_report(request.app.state.store.list(), guardrails(), runs=runs, reasoning=reasoning)
    return {"active": models.summary(), **report}
