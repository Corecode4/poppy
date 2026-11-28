"""Scenarios written in the dashboard (custom) next to the golden set."""

from fastapi import APIRouter, HTTPException
from fastapi import Path as Path_

from case_brain.application import evals
from case_brain.infrastructure import scenario_store as scenarios
from case_brain.infrastructure.data_pack import pack
from case_brain.interfaces.http.schemas import (
    NewScenario,
)

router = APIRouter()


@router.get("/api/scenarios")
def scenarios_list() -> dict:
    """Golden scenarios (scored by `make eval`) and custom ones (written in the dashboard, not scored)."""
    return {"golden": evals.golden(), "custom": scenarios.load()}


@router.post("/api/scenarios", status_code=201)
def scenario_new(body: NewScenario) -> dict:
    for turn in body.turns:
        if turn.ask and turn.ask.reservation_id not in pack().reservations:
            raise HTTPException(422, f"unknown reservation {turn.ask.reservation_id}")
    try:
        return scenarios.save(body.model_dump(exclude_none=True))
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


@router.delete("/api/scenarios/{scenario_id}")
def scenario_delete(scenario_id: str = Path_(pattern=r"^C\d{2}$")) -> dict:
    if not scenarios.delete(scenario_id):
        raise HTTPException(404, "unknown custom scenario")
    return {"deleted": scenario_id}
