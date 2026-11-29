"""Ticket board: every case as a ticket with timers, SLA, and stuck / pending detection.

Computed from the event log only (the projection), so it shows exactly what the brain decided and when.

- pending: needs_human (a step waits for approval), waiting_guest (we asked the guest), waiting_team (a job
  is open with a team)
- stuck: not resolved and no event for `stuck_after_minutes`, unless we are waiting for the guest
- SLA: due = opened + the playbook's sla_minutes for the priority (P1 is "act now": the first-reply target
  is used as its due time); breached when unresolved past due
"""

from datetime import UTC, datetime
from statistics import median

from case_brain.domain.case import current
from case_brain.domain.playbook import playbook
from case_brain.infrastructure.data_pack import pack
from case_brain.infrastructure.event_store import EventStore
from case_brain.infrastructure.guardrail_store import guardrails


def _t(s: str | None) -> datetime | None:
    return datetime.fromisoformat(s) if s else None


def _mins(a: datetime | None, b: datetime | None) -> float | None:
    return round((b - a).total_seconds() / 60, 1) if a and b else None


def board(store: EventStore, now: datetime | None = None, include_pruned: bool = False) -> dict:
    now = now or datetime.now(UTC)
    rails = guardrails()
    sla = playbook()["sla_minutes"]
    events = store.list()
    case_ids = list(dict.fromkeys(e.case_id for e in events if e.type == "case.opened" and e.case_id))
    tickets, pruned = [], 0
    for cid in case_ids:
        v = current(cid, [e for e in events if e.case_id == cid])
        if v.pruned:
            pruned += 1
            if not include_pruned:
                continue
        res = pack().reservation_view(v.reservations[0]) if v.reservations else None
        opened, last = _t(v.opened_at), _t(v.last_event_at)
        sla_min = sla.get(v.priority or "P4", 1440) or rails.tickets.first_reply_target_minutes
        due = opened.timestamp() + sla_min * 60 if opened else None
        resolved = v.status in ("resolved", "archived")
        idle = _mins(last, now)
        stuck = (not resolved) and v.pending != "waiting_guest" and (idle or 0) >= rails.tickets.stuck_after_minutes
        state = "resolved" if resolved else "stuck" if stuck else (v.pending or "active")
        decisions = v.decisions
        backed = sum(1 for d in decisions if d.get("refs"))
        tickets.append(
            {
                "id": cid,
                "guest": (res or {}).get("guestFirstName"),
                "unit": (res or {}).get("unitName"),
                "case_type": v.case_type,
                "priority": v.priority,
                "status": v.status,
                "state": state,
                "pending": v.pending,
                "scope": v.scope,
                "owner_team": v.owner_team,
                "job_teams": sorted({j.get("team") for j in v.jobs if j.get("team")}),
                "jobs": [
                    {
                        k: j.get(k)
                        for k in (
                            "job_id",
                            "team",
                            "title",
                            "category",
                            "due",
                            "vendor",
                            "eta",
                            "est_cost_eur",
                            "status",
                            "replaces",
                        )
                    }
                    for j in v.jobs
                ],
                "budget_eur": v.budget_eur,
                "committed_eur": v.committed_eur,
                "disruptions": len(v.disruptions),
                "replies_reviewed": len(v.reviews),
                "replies_rewritten": sum(1 for r in v.reviews if r.get("final") != "writer"),
                "opened_at": v.opened_at,
                "age_min": _mins(opened, now),
                "idle_min": idle,
                "first_reply_min": _mins(opened, _t(v.first_reply_at)),
                "resolve_min": _mins(opened, _t(v.resolved_at)),
                "sla_minutes": sla_min,
                "sla_left_min": None if resolved or due is None else round((due - now.timestamp()) / 60, 1),
                "breached": (not resolved) and due is not None and now.timestamp() > due,
                "followups": v.followups,
                "decisions": len(decisions),
                "decisions_backed": backed,
                "flags": v.flags,
                "blocked": [s for s in v.steps if s.get("status") == "blocked"],
                "last_reason": v.because[-1] if v.because else "",
                "pruned": v.pruned,
            }
        )
    runs = [e.payload for e in events if e.type == "budget.status"]
    trips = [e for e in events if e.type == "guardrail.tripped"]
    open_t = [t for t in tickets if t["state"] != "resolved"]
    firsts = [t["first_reply_min"] for t in tickets if t["first_reply_min"] is not None]
    all_dec = sum(t["decisions"] for t in tickets)
    kpis = {
        "open": len(open_t),
        "p1_open": sum(1 for t in open_t if t["priority"] == "P1"),
        "stuck": sum(1 for t in tickets if t["state"] == "stuck"),
        "needs_human": sum(1 for t in open_t if t["pending"] == "needs_human"),
        "waiting_guest": sum(1 for t in open_t if t["pending"] == "waiting_guest"),
        "waiting_team": sum(1 for t in open_t if t["pending"] == "waiting_team"),
        "breached": sum(1 for t in tickets if t["breached"]),
        "resolved": sum(1 for t in tickets if t["state"] == "resolved"),
        "median_first_reply_min": round(median(firsts), 1) if firsts else None,
        "decisions": all_dec,
        "reference_coverage_pct": round(100 * sum(t["decisions_backed"] for t in tickets) / all_dec, 1)
        if all_dec
        else None,
        "flagged_decisions": sum(len(t["flags"]) for t in tickets),
        "disruptions": sum(t["disruptions"] for t in tickets),
        "replies_rewritten": sum(t["replies_rewritten"] for t in tickets),
        "over_budget": sum(1 for t in tickets if t["budget_eur"] and t["committed_eur"] > t["budget_eur"]),
        "runs": len(runs),
        "tokens": sum(r.get("tokens", 0) for r in runs),
        "cost_usd": round(sum(r.get("cost_usd", 0) for r in runs), 5),
        "avg_run_seconds": round(sum(r.get("seconds", 0) for r in runs) / len(runs), 1) if runs else None,
        "guardrail_trips": len(trips),
        "pruned_cases": pruned,
    }
    by_team: dict[str, dict] = {}
    for t in open_t:
        for team in t["job_teams"] or [t["owner_team"]]:
            b = by_team.setdefault(team, {"team": team, "open": 0, "stuck": 0, "breached": 0})
            b["open"] += 1
            b["stuck"] += t["state"] == "stuck"
            b["breached"] += t["breached"]
    return {
        "now": now.isoformat(timespec="seconds"),
        "rules": {**rails.tickets.model_dump(), "sla_minutes": sla},
        "kpis": kpis,
        "by_team": sorted(by_team.values(), key=lambda b: -b["open"]),
        "tickets": sorted(
            tickets,
            key=lambda t: (
                t["state"] == "resolved",
                {"stuck": 0, "needs_human": 1}.get(t["state"], 2),
                t["priority"] or "P9",
                -(t["age_min"] or 0),
            ),
        ),
    }
