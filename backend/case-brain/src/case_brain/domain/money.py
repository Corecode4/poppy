"""Ticket money: the budget of a case and what is already committed, computed from its events."""

from case_brain.domain.events import Event


def ticket_money(events: list[Event], default_budget: float) -> tuple[float, float]:
    """(budget, committed). Budget: the latest `budget.set`, else the priority default.
    Committed: estimated cost of jobs that were not disrupted, plus executed compensation."""
    budget = float(default_budget)
    for e in events:
        if e.type == "budget.set":
            budget = float(e.payload["budget_eur"])
    disrupted = {e.payload.get("job_id") for e in events if e.type == "job.disrupted"}
    committed = sum(
        float(e.payload.get("est_cost_eur") or 0)
        for e in events
        if e.type == "job.created" and e.payload.get("job_id") not in disrupted
    )
    committed += sum(
        float((e.payload.get("args") or {}).get("amount_eur") or 0)
        for e in events
        if e.type == "step.executed" and e.payload.get("step") == "propose_compensation"
    )
    return budget, round(committed, 2)
