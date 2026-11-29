"""Inference metrics over the event log: how long runs, stages and model calls take, and what they cost.

Built only from events (`run.completed`, `usage.recorded`, `agent.output`, `guardrail.tripped`), so the numbers are
the same whether they are read live, after a restart, or from a copied log. Latencies are seconds unless named _ms.
"""

from collections import defaultdict

from case_brain.domain.events import Event
from case_brain.domain.guardrails import Guardrails, price_for
from case_brain.domain.inference import summary, tokens_per_second


def recent_runs(events: list[Event], runs: int, reasoning: str = "") -> list[str]:
    """Run ids of the last `runs` completed runs, optionally of one reasoning profile."""
    done = [
        e for e in events if e.type == "run.completed" and (not reasoning or e.payload.get("reasoning") == reasoning)
    ]
    return [e.run_id for e in done[-runs:]]


def inference_report(events: list[Event], rails: Guardrails, *, runs: int = 50, reasoning: str = "") -> dict:
    ids = set(recent_runs(events, runs, reasoning))
    mine = [e for e in events if e.run_id in ids]
    completed = [e for e in mine if e.type == "run.completed"]

    by_mode: dict[str, list[float]] = defaultdict(list)
    by_profile: dict[str, list[float]] = defaultdict(list)
    stages: dict[str, list[float]] = defaultdict(list)
    for e in completed:
        seconds = (e.payload.get("duration_ms") or 0) / 1000
        by_mode[e.payload.get("mode") or "?"].append(seconds)
        by_profile[e.payload.get("reasoning") or "unrecorded"].append(seconds)
        for stage, s in (e.payload.get("stages") or {}).items():
            stages[stage].append(float(s))

    calls: dict[tuple[str, str], list[dict]] = defaultdict(list)
    for e in mine:
        if e.type == "usage.recorded" and e.payload.get("agent"):
            calls[(e.payload["agent"], e.payload.get("model") or "")].append(e.payload)

    agents = []
    total_cost = 0.0
    for (agent, model), rows in sorted(calls.items()):
        price = price_for(model, rails)
        inp = sum(int(r.get("input_tokens") or 0) for r in rows)
        out = sum(int(r.get("output_tokens") or 0) for r in rows)
        think = sum(int(r.get("thinking_tokens") or 0) for r in rows)
        model_s = sum(float(r.get("model_seconds", r.get("seconds")) or 0) for r in rows)
        first = [float(r["first_response_ms"]) for r in rows if r.get("first_response_ms")]
        cost = (inp * price.input + (out + think) * price.output) / 1e6
        total_cost += cost
        agents.append(
            {
                "agent": agent,
                "model": model,
                "calls": len(rows),
                "llm_calls": sum(int(r.get("llm_calls") or 1) for r in rows),
                "latency": summary([float(r.get("seconds") or 0) for r in rows]),
                "model_seconds": summary([float(r.get("model_seconds", r.get("seconds")) or 0) for r in rows]),
                "tool_seconds": summary([float(r.get("tool_seconds") or 0) for r in rows]),
                "first_response_ms": summary(first, 0),
                "tokens_per_second": tokens_per_second(out, think, model_s),
                "input_tokens": inp,
                "output_tokens": out,
                "thinking_tokens": think,
                "tokens_per_call": round((inp + out + think) / len(rows)),
                "cost_usd": round(cost, 6),
            }
        )

    triage = [e for e in mine if e.type == "agent.output" and str(e.actor).startswith("triage")]
    tripped: dict[str, int] = defaultdict(int)
    for e in mine:
        if e.type == "guardrail.tripped":
            tripped[str(e.payload.get("agent") or e.payload.get("limit") or "?")] += 1

    return {
        "runs": len(completed),
        "reasoning_filter": reasoning or None,
        "run_seconds": summary([s for v in by_mode.values() for s in v]),
        "by_mode": {k: summary(v) for k, v in by_mode.items()},
        "by_reasoning": {k: summary(v) for k, v in by_profile.items()},
        "stages": {k: summary(v) for k, v in sorted(stages.items(), key=lambda kv: -sum(kv[1]))},
        "agents": sorted(agents, key=lambda a: -a["latency"]["mean"] * a["calls"]),
        "cost_usd": {
            "total": round(total_cost, 6),
            "per_run": round(total_cost / len(completed), 6) if completed else 0,
        },
        "triage": {
            "model": sum(1 for e in triage if e.actor == "triage_agent"),
            "jev_fast_path": sum(1 for e in triage if e.actor == "triage(jev)"),
            "fallback": sum(1 for e in triage if e.actor == "triage(fallback)"),
        },
        "guardrails_tripped": dict(tripped),
    }
