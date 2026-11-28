"""Vendor search under a ticket budget. Deterministic: the planner says *that* a job is needed, this module says
*who* can do it, *when* and *for how much*, and refuses options that do not fit the money left on the ticket.

Sorting: P1/P2 earliest arrival first, then price; P3/P4 cheapest first, then arrival. Every option considered is
returned with the reason it was kept or dropped, so the trace shows the search, not only the winner."""

from dataclasses import asdict, dataclass
from datetime import datetime, timedelta
from functools import cache
from pathlib import Path

import yaml

PATH = Path(__file__).resolve().parents[1] / "resources" / "vendors.yaml"
DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]


@cache
def directory() -> dict:
    return yaml.safe_load(PATH.read_text(encoding="utf-8"))


def supervisor_for(team: str) -> dict:
    sup = directory()["supervisors"]
    key = next((k for k in sup if team and team.startswith(k)), None)
    return sup.get(key or "default", sup["default"])


@dataclass
class Option:
    vendor_id: str
    name: str
    team: str
    available: bool
    eta: str | None
    est_cost_eur: float | None
    fits_budget: bool
    assumed_price: bool
    why: str

    def to_dict(self) -> dict:
        return asdict(self)


def _hm(s: str) -> tuple[int, int]:
    h, m = s.split(":")
    return int(h), int(m)


def _next_slot(windows: list[dict], now: datetime, travel: int) -> tuple[datetime, dict] | None:
    """Earliest arrival within 7 days: now + travel if inside a window, else the next window start."""
    for day in range(8):
        d = now + timedelta(days=day)
        for w in windows:
            if DAYS[d.weekday()] not in w["days"]:
                continue
            start = d.replace(hour=_hm(w["from"])[0], minute=_hm(w["from"])[1], second=0, microsecond=0)
            end = d.replace(hour=_hm(w["to"])[0], minute=_hm(w["to"])[1], second=0, microsecond=0)
            arrive = max(start, now + timedelta(minutes=travel)) if day == 0 else start
            if arrive <= end:
                return arrive, w
    return None


def price(vendor: dict, category: str, window: dict) -> float:
    hours = directory()["estimated_hours"].get(category, directory()["estimated_hours"]["default"])
    call_out = window.get("surcharge_call_out_eur", vendor["call_out_eur"])
    return round(float(call_out) + hours * float(vendor["hourly_eur"]), 2)


def fmt_when(t: datetime, now: datetime) -> str:
    day = "today" if t.date() == now.date() else "tomorrow" if t.date() == (now + timedelta(days=1)).date() else None
    return f"{day} {t:%H:%M}" if day else f"{t:%a %d %b %H:%M}"


def search(
    category: str,
    city: str,
    now: datetime,
    *,
    priority: str,
    budget_left: float | None,
    exclude: set[str] = frozenset(),
) -> tuple[Option | None, list[Option]]:
    options: list[tuple[datetime | None, Option]] = []
    for v in directory()["vendors"]:
        if category not in v["categories"] or v["city"].lower() != (city or "").lower():
            continue
        if v["id"] in exclude:
            options.append(
                (None, Option(v["id"], v["name"], v["team"], False, None, None, False, v["assumed"], "dropped out"))
            )
            continue
        slot = _next_slot(v["windows"], now, v["travel_minutes"])
        if not slot:
            options.append(
                (None, Option(v["id"], v["name"], v["team"], False, None, None, False, v["assumed"], "no slot"))
            )
            continue
        arrive, window = slot
        cost = price(v, category, window)
        fits = budget_left is None or cost <= budget_left
        why = (
            f"arrives {fmt_when(arrive, now)}, about {cost:.0f} EUR"
            + (" (price assumed)" if v["assumed"] else "")
            + ("" if fits else f"; over the {budget_left:.0f} EUR left on the ticket")
        )
        options.append(
            (arrive, Option(v["id"], v["name"], v["team"], True, arrive.isoformat(), cost, fits, v["assumed"], why))
        )
    usable = [(t, o) for t, o in options if o.available and o.fits_budget]
    if priority in ("P1", "P2"):
        usable.sort(key=lambda x: (x[0], x[1].est_cost_eur))
    else:
        usable.sort(key=lambda x: (x[1].est_cost_eur, x[0]))
    chosen = usable[0][1] if usable else None
    return chosen, [o for _, o in options]
