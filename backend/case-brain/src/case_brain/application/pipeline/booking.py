"""Vendor booking: search the directory for a job within what is left of the ticket budget."""

from case_brain.application.pipeline.context import RunContext
from case_brain.domain import vendors
from case_brain.infrastructure.data_pack import snapshot_now


def book_vendor(
    ctx: RunContext, category: str, city: str, prio: str, money_left: float, exclude: set[str]
) -> tuple[vendors.Option | None, str]:
    """(vendor or None, blocked reason or ''). No options at all means the internal team takes the job."""
    chosen, options = vendors.search(
        category, city, snapshot_now(), priority=prio, budget_left=money_left, exclude=exclude
    )
    if not options:
        return None, ""
    ctx.emit(
        "vendor.search",
        "dispatcher",
        f"{len(options)} option(s) for a {category} job, {money_left:.0f} EUR left: "
        + (f"chose {chosen.name} ({chosen.why})" if chosen else "none fits"),
        {
            "category": category,
            "budget_left_eur": money_left,
            "chosen": chosen.vendor_id if chosen else None,
            "options": [o.to_dict() for o in options],
        },
    )
    if chosen:
        return chosen, ""
    priced = [o for o in options if o.available and o.est_cost_eur is not None]
    if priced:
        cheapest = min(priced, key=lambda o: o.est_cost_eur)
        return None, (
            f"no vendor fits the ticket budget (cheapest {cheapest.name} about {cheapest.est_cost_eur:.0f} EUR, "
            f"{money_left:.0f} EUR left): needs human approval for more budget"
        )
    return None, "no vendor available in the next 7 days: needs a human decision"


def job_payload(job_id: str, team: str, category: str, title: str, vendor: vendors.Option | None, **extra) -> dict:
    """The `job.created` payload, with or without an external vendor."""
    return {
        "job_id": job_id,
        **({"replaces": extra.pop("replaces")} if "replaces" in extra else {}),
        "team": team,
        "category": category,
        "title": title,
        "sla_minutes": extra.pop("sla_minutes"),
        "due": extra.pop("due"),
        "vendor_id": vendor.vendor_id if vendor else None,
        "vendor": vendor.name if vendor else None,
        "eta": vendor.eta if vendor else None,
        "est_cost_eur": vendor.est_cost_eur if vendor else 0,
        "price_assumed": vendor.assumed_price if vendor else False,
        **extra,
    }
