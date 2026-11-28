"""The bill for every case: staff time, travel, vendors, damages and AI tokens, each line with its basis.

Comparison rule (stated in every report): the same fixes happen with or without the 10:00 plan (a technician still
comes, batteries still get changed); what differs is the damage from 'if nothing is done' outcomes, the time people
spend writing replies, and the AI cost of the reasoning method.
"""

from __future__ import annotations

import copy
import json
import math
from collections import defaultdict
from dataclasses import asdict, dataclass
from datetime import datetime

from . import lexicon as lx
from .optimize import minutes_for
from .world import World, parse_dt


@dataclass
class Line:
    case_id: str | None
    situation: str | None
    category: str  # staff | travel | vendor | damage | ai
    item: str
    eur: float
    basis: str
    tokens_in: int = 0
    tokens_out: int = 0
    risk: str | None = None


def load_costs() -> dict:
    from .assumptions import COSTS

    return copy.deepcopy(COSTS)


def _km(a: tuple[float, float], b: tuple[float, float]) -> float:
    dx = (a[1] - b[1]) * 111.32 * math.cos(math.radians((a[0] + b[0]) / 2))
    return math.hypot(dx, (a[0] - b[0]) * 110.57)


def _rate(C: dict, team: str) -> float:
    return C["staff_eur_per_hour"].get(team, 30)


def _surcharge(C: dict, start: datetime | None, on_call: bool) -> float:
    s = C["surcharge"]
    f = s["on_call"] if on_call else 1.0
    if start and (start.hour >= s["night_from"] or start.hour < s["night_to"]):
        f *= s["night"]
    return f


def job_lines(w: World, case, C: dict) -> list[Line]:
    out = []
    sit = ",".join(case.situations) or None
    trips = set()  # one trip per person and day covers every on-site job of the case
    for j in case.jobs:
        start = parse_dt(j.start) if j.start else None
        on_call = "(on call)" in (j.note or "")
        mins = minutes_for(j.team, j.task)
        if j.team == "guest_comm_de_at" and "guest" in j.task.lower():
            continue  # guest replies are priced per message below
        rate = _rate(C, j.team) * _surcharge(C, start, on_call)
        out.append(
            Line(
                case.id,
                sit,
                "staff",
                f"{j.team}: {j.task}",
                round(mins / 60 * rate, 2),
                "assumption: minutes per job (optimize.minutes_for) x hourly cost",
            )
        )
        if mins >= 60 and j.team.startswith("property_management"):  # an on-site visit
            uid = case.unit_id or (case.unit_ids[0] if case.unit_ids else None)
            trip = (j.assignee, start.date() if start else None)
            if uid and trip not in trips:
                trips.add(trip)
                a = w.address(w.units[uid])
                g = a.get("geoLocation") or {}
                city = "Vienna" if a.get("country") == "AT" else "Berlin"
                if g:
                    km = 2 * _km(tuple(C["travel"]["bases"][city]), (g["lat"], g["lng"]))
                    eur_km = C["travel"]["eur_per_km"]["AT" if city == "Vienna" else "DE"]
                    minutes = km / C["travel"]["city_kmh"] * 60
                    out.append(
                        Line(
                            case.id,
                            sit,
                            "travel",
                            f"round trip {km:.1f} km to {w.name(uid)}",
                            round(km * eur_km + minutes / 60 * rate, 2),
                            f"mileage {eur_km} EUR/km + travel time at {C['travel']['city_kmh']} km/h",
                        )
                    )
        if j.vendor:
            v = C["vendors"]
            if "pest" in j.vendor.lower() or "schädling" in j.vendor.lower():
                p = v["pest_control_visit"]
                out.append(
                    Line(
                        case.id, sit, "vendor", f"{j.vendor}: {p['visits']} visits", p["eur"] * p["visits"], p["basis"]
                    )
                )
            else:
                weekend = start is not None and start.isoweekday() >= 6
                call = v["technician_callout_weekend" if weekend else "technician_callout_weekday"]
                out.append(
                    Line(
                        case.id,
                        sit,
                        "vendor",
                        f"{j.vendor}: call-out + 1 h",
                        call["eur"] + v["technician_hour"]["eur"],
                        f"{call['basis']}; hour: {v['technician_hour']['basis']}",
                    )
                )
    return out


def _draft_tokens(w: World, case, at: str) -> int:
    """Size of a reply-drafting request for this case: flats, knowledge, guests' messages, timeline (chars / 4)."""
    uids = sorted(({case.unit_id} | set(case.unit_ids)) - {None})
    parts = [
        json.dumps(
            {k: w.units[u].get(k) for k in ("profile", "equipmentAndAmenities", "operationalInfo", "accessInfo")}
        )
        for u in uids
    ]
    parts += [k["latestRevision"]["bodyMarkdown"] for u in uids for k in w.knowledge_for(w.units[u])]
    for rid in case.reservation_ids:
        c = w.conversation(rid)
        parts += [m["body"] for m in (c["messages"][-12:] if c else [])]
    parts += [t.text for t in case.timeline if t.at <= at]
    return sum(len(x) for x in parts) // 4 + 3100  # + the fixed rules text (~3.1k tokens)


def message_lines(w: World, case, recs, method: str, C: dict) -> list[Line]:
    """Each guest message in the case: a person's reply time, plus the AI cost of the method."""
    out = []
    m = C["methods"][method]
    tok = C["llm_tokens"]
    msgs = [r for r in recs if r.case_id == case.id and r.happened and r.kind == "guest_message"]
    sit = ",".join(case.situations) or None
    for r in msgs:
        at = parse_dt(r.at)
        minutes = C["reply_minutes"]["review_ai_draft" if m["steps"] else "write_from_scratch"]
        out.append(
            Line(
                case.id,
                sit,
                "staff",
                "reply to the guest",
                round(minutes / 60 * _rate(C, "guest_comm_de_at") * _surcharge(C, at, False), 2),
                "assumption: reply minutes (costs.json reply_minutes)",
            )
        )
        urgent = case.priority == "urgent" or bool(lx.find(r.text, lx.SAFETY))
        draft_in = _draft_tokens(w, case, r.at) if m["steps"] else 0
        for kind, model, effort, applies in m["steps"]:
            share = {
                "all": 1.0,
                "urgent": float(urgent),
                "not_urgent": float(not urgent),
                "fix_rate": m.get("fix_rate", 0),
            }[applies]
            if not share:
                continue
            if kind == "read":
                tin, tout = tok["read_message"]["in"], tok["read_message"]["out"]
            elif kind == "draft":
                tin, tout = draft_in, tok["draft_out"] + tok["thinking_out"][effort]
            else:
                tin, tout = draft_in + tok["check_fix_in_extra"], tok["check_fix_out"] + tok["thinking_out"][effort]
            pin, pout = C["llm_prices_per_mtok"][model]
            out.append(
                Line(
                    case.id,
                    sit,
                    "ai",
                    f"{kind} with {model} ({effort})",
                    round(share * (tin * pin + tout * pout) / 1e6, 5),
                    "input measured from the context builder; output and thinking assumed (costs.json)",
                    int(share * tin),
                    int(share * tout),
                )
            )
    return out


def damage_lines(w: World, recs, C: dict) -> list[Line]:
    out = []
    for r in recs:
        if r.condition != "if_not_done" or not r.happened:
            continue
        d = C["damages"].get(f"{r.situation}:{r.index}")
        if not d:
            continue
        sit = next(s for s in w.situations if s["id"] == r.situation)
        res = [w.reservations[x] for x in sit["refs"].get("reservationResourceIds", []) if x in w.reservations]
        r0 = res[0] if res else None
        eur, parts = 0.0, []
        if d.get("eur_staff_min"):
            v = d["eur_staff_min"] / 60 * _rate(C, "guest_comm_de_at") * _surcharge(C, parse_dt(r.at), False)
            eur += v
            parts.append(f"{d['eur_staff_min']} min extra staff time")
        if d.get("refund_nights") and r0:
            v = d["refund_nights"] * r0["pricing"]["nightlyRate"]
            eur += v
            parts.append(f"{d['refund_nights']} night(s) refunded")
        if d.get("refund_share") and r0:
            v = d["refund_share"] * r0["totalPrice"]
            eur += v
            parts.append(f"{int(d['refund_share'] * 100)}% of the stay")
        if d.get("refund_eur"):
            eur += d["refund_eur"]
            parts.append(f"{d['refund_eur']} EUR gesture")
        if d.get("hotel_eur"):
            eur += d["hotel_eur"]
            parts.append(f"hotel {d['hotel_eur']} EUR")
        out.append(
            Line(
                r.case_id,
                r.situation,
                "damage",
                "; ".join(parts) or "unpriced",
                round(eur, 2),
                d["basis"],
                risk=d.get("risk"),
            )
        )
    return out


def account(w: World, plan_board, recs, method: str, C: dict, plan: bool, reply_board=None) -> list[Line]:
    """All lines for one run.

    The fix work comes from the plan's jobs in both runs: the same fixes happen either way.
    """
    lines = [ln for c in plan_board.cases for ln in job_lines(w, c, C)]
    board = reply_board or plan_board
    for c in board.cases:
        lines += message_lines(w, c, recs, method if plan else "M0 no AI (people write every reply)", C)
    lines += damage_lines(w, recs, C)
    return lines


def totals(lines: list[Line]) -> dict:
    by = defaultdict(float)
    for ln in lines:
        by[ln.category] += ln.eur
    return {
        "total_eur": round(sum(by.values()), 2),
        **{k: round(v, 2) for k, v in sorted(by.items())},
        "tokens_in": sum(ln.tokens_in for ln in lines),
        "tokens_out": sum(ln.tokens_out for ln in lines),
        "risk_events": sorted({ln.risk for ln in lines if ln.risk}),
        "unpriced_risks": sum(1 for ln in lines if ln.risk),
    }


def per_situation(lines: list[Line]) -> dict:
    by = defaultdict(lambda: defaultdict(float))
    for ln in lines:
        for s in (ln.situation or "-").split(","):
            by[s][ln.category] += ln.eur / max(1, len((ln.situation or "-").split(",")))
    return {
        s: {k: round(v, 2) for k, v in cats.items()} | {"total": round(sum(cats.values()), 2)}
        for s, cats in sorted(by.items())
    }


def as_dicts(lines: list[Line]) -> list[dict]:
    return [asdict(ln) for ln in lines]
