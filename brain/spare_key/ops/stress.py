"""Run every stress scenario with and without the 10:00 plan, for every reasoning method, and collect the bill."""

from __future__ import annotations

import time
from collections import Counter
from datetime import datetime, timedelta

from .costs import account, as_dicts, load_costs, per_situation, totals
from .optimize import windows
from .replay import replay, summary
from .scan import morning_check
from .scenarios import SCENARIOS, world


def extra_shift_cost(w, C) -> float:
    """Weekend shifts of people added by a scenario.

    Shift hours at the hourly cost, on-call hours at a standby share.
    """
    eur = 0.0
    sat = w.snapshot.replace(hour=0, minute=0)
    for p in w.people:
        if " extra " not in p["name"]:
            continue
        team = (
            "guest_comm_de_at"
            if (p.get("description") or "").startswith("Guest Communication")
            else "property_management_at"
            if "Vienna" in (p.get("description") or "")
            else "property_management_de"
        )
        for q in range(2 * 96):
            t = sat + timedelta(minutes=15 * q)
            kinds = [x.kind for x in windows(w, p) if x.covers(t)]
            if kinds:
                share = 1.0 if "shift" in kinds else C["surcharge"]["on_call_standby_share"]
                eur += 0.25 * C["staff_eur_per_hour"][team] * share
    return round(eur, 2)


def run(names: list[str] | None = None) -> dict:
    C = load_costs()
    methods = [k for k in C["methods"] if not k.startswith("_")]
    out = {"assumptions": C, "methods": methods, "scenarios": {}}
    for name in names or list(SCENARIOS):
        t0 = time.time()
        w = world(name)
        pb, prec = replay(w, plan=True)
        nb, nrec = replay(w, plan=False)
        secs = time.time() - t0
        jobs = [j for c in pb.cases for j in c.jobs]
        busy = Counter()
        for j in jobs:
            if j.assignee and j.start and j.end:
                busy[j.assignee] += (datetime.fromisoformat(j.end) - datetime.fromisoformat(j.start)).seconds / 3600
        s_plan, s_no = summary(prec), summary(nrec)
        row = {
            "flats": len(w.units),
            "bookings": len(w.reservations),
            "events": s_plan["events"],
            "findings": len(morning_check(w)),
            "cases": len(pb.cases),
            "jobs": len(jobs),
            "late_jobs": sum(1 for j in jobs if j.end and j.due and j.end > j.due),
            "unassigned_jobs": sum(1 for j in jobs if not j.assignee),
            "pipeline_seconds": round(secs, 1),
            "bad_outcomes": {
                "no_plan": s_no["bad_outcomes_happened"],
                "plan": s_plan["bad_outcomes_happened"],
                "possible": s_plan["bad_outcomes_possible"],
            },
            "found_before_any_guest_wrote": s_plan["found_before_any_guest_wrote"],
            "busy_hours": dict(busy.most_common(6)),
            "cost": {"no plan (people write)": totals(account(w, pb, nrec, None, C, plan=False, reply_board=nb))},
        }
        for m in methods:
            row["cost"][f"plan + {m}"] = totals(account(w, pb, prec, m, C, plan=True))
        extra = extra_shift_cost(w, C)  # paid weekend shifts of added people (not only their jobs)
        if extra:
            for key, t in row["cost"].items():
                if key.startswith("plan"):
                    t["extra staff shifts"] = extra
                    t["total_eur"] = round(t["total_eur"] + extra, 2)
        if name.startswith("base"):
            out["base_per_situation"] = {
                "no plan": per_situation(account(w, pb, nrec, None, C, plan=False, reply_board=nb)),
                "plan + cascade": per_situation(account(w, pb, prec, methods[4], C, plan=True)),
            }
            out["base_lines"] = as_dicts(account(w, pb, prec, methods[4], C, plan=True))
        out["scenarios"][name] = row
    return out
