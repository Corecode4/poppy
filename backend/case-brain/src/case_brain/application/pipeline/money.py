"""Ticket money as the pipeline sees it: budget and commitments of one case, logged as `budget.checked`."""

from case_brain.application.pipeline.context import RunContext
from case_brain.domain.money import ticket_money
from case_brain.infrastructure.event_store import EventStore
from case_brain.infrastructure.guardrail_store import guardrails


def money_of(store: EventStore, case_id: str, prio: str) -> tuple[float, float]:
    """(budget, committed) of a case; the default budget comes from the guardrails for its priority."""
    return ticket_money(store.list(case_id=case_id), guardrails().ticket_budget_eur.get(prio, 0))


def check_money(ctx: RunContext, total: float, committed: float, summary: str) -> None:
    """Log the money state. `summary` may contain `{left}`, filled with what is left in whole euros."""
    left = round(total - committed, 2)
    ctx.emit(
        "budget.checked",
        "guards",
        summary.format(left=f"{left:.0f}"),
        {"budget_eur": total, "committed_eur": committed, "left_eur": left},
    )
