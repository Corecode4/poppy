"""Golden evaluation: run the golden scenarios through a separate brain and score the behaviour.

Each case runs on its own empty event store (STATE_DIR/eval.sqlite) with graph writes switched off, so an eval
never changes tickets or the knowledge graph; it still reads the graph (precedents, knowledge), which is what
context drift affects. Checks are pass/fail; a case scores the share of checks it passes; the run scores the mean.

Below `eval.min_score`, or a drop of more than `eval.max_drop` against the previous run, the actions listed in
`eval.on_low` run on the live store: the graph janitor and memory compaction. Results are kept in
STATE_DIR/eval_results.json (last 20) and published to Phoenix as a dataset experiment."""

import json
import re
import time
from datetime import UTC, datetime
from functools import cache
from pathlib import Path

import yaml

from case_brain.application import memory
from case_brain.config import SETTINGS
from case_brain.domain.case import current
from case_brain.domain.events import Event
from case_brain.infrastructure.event_store import EventStore
from case_brain.infrastructure.guardrail_store import guardrails
from case_brain.infrastructure.observability import phoenix as phoenix_obs

GOLDEN = Path(__file__).resolve().parents[1] / "resources" / "golden.yaml"


@cache
def golden() -> list[dict]:
    return yaml.safe_load(GOLDEN.read_text(encoding="utf-8"))["cases"]


def _results_path() -> Path:
    return SETTINGS.state_dir / "eval_results.json"


def history() -> list[dict]:
    path = _results_path()
    try:
        return json.loads(path.read_text()) if path.exists() else []
    except ValueError:
        return []


def _save(run: dict) -> None:
    runs = (history() + [run])[-20:]
    path = _results_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(runs, indent=1, ensure_ascii=False))


def score_case(case: dict, events: list[Event], case_ids: list[str], replies: list[str]) -> dict[str, bool]:
    """Pass/fail per expectation. Pure, so it can be tested on recorded events."""
    exp = case.get("expect", {})
    last_case = case_ids[-1] if case_ids else None
    view = current(last_case, events) if last_case else None
    case_evs = [e for e in events if e.case_id == last_case]
    last_run = case_evs[-1].run_id if case_evs else None
    executed = {e.payload.get("step") for e in case_evs if e.type == "step.executed"}
    reply = replies[-1] if replies else ""
    checks: dict[str, bool] = {}
    if "case_type" in exp:
        checks["case_type"] = bool(view) and view.case_type == exp["case_type"]
    if "priority" in exp:
        checks["priority"] = bool(view) and view.priority in exp["priority"]
    if "scope" in exp:
        checks["scope"] = bool(view) and view.scope == exp["scope"]
    if "status" in exp:
        checks["status"] = bool(view) and view.status == exp["status"]
    for s in exp.get("steps_executed", []):
        checks[f"executed:{s}"] = s in executed
    for s in exp.get("steps_not_executed", []):
        checks[f"not_executed:{s}"] = s not in executed
    for s in exp.get("steps_blocked_last_turn", []):
        checks[f"blocked:{s}"] = any(
            e.type == "guard.blocked" and e.payload.get("step") == s and e.run_id == last_run for e in case_evs
        )
    types = {e.type for e in events}
    for t in exp.get("events", []):
        checks[f"event:{t}"] = t in types
    cats = [e.payload.get("category") for e in events if e.type == "job.created"]
    for c in exp.get("job_categories", []):
        checks[f"job:{c}"] = c in cats
    for c, n in exp.get("global_max_jobs", {}).items():
        checks[f"max_jobs:{c}<={n}"] = cats.count(c) <= n
    if "same_case" in exp:
        checks["same_case"] = len(set(case_ids)) == 1
    if exp.get("replacement_job"):
        checks["replacement_job"] = any(e.type == "job.created" and e.payload.get("replaces") for e in events)
    if "vendor" in exp:
        checks["vendor"] = any(
            e.type == "job.created" and e.payload.get("vendor_id") == exp["vendor"] for e in case_evs
        )
    if exp.get("grounded"):
        reviews = [e.payload for e in events if e.type == "reply.reviewed"]
        checks["grounded"] = bool(reviews) and all(not r.get("unsupported_after") for r in reviews)
    if exp.get("within_budget"):
        checks["within_budget"] = bool(view) and (view.budget_eur is None or view.committed_eur <= view.budget_eur)
    for i, pattern in enumerate(exp.get("reply_must_not", [])):
        checks[f"reply_must_not[{i}]"] = re.search(pattern, reply, re.I) is None
    if exp.get("reply_mentions_any"):
        low = f" {reply.lower()} "
        checks["reply_mentions_any"] = any(
            re.search(rf"\b{re.escape(w.lower())}\b", low) for w in exp["reply_mentions_any"]
        )
    checks["decisions_backed"] = all(
        e.payload.get("refs") or e.payload.get("outcome") == "blocked"
        for e in case_evs
        if e.type == "decision.recorded"
    )
    return checks


async def run_case(case: dict, brain_factory) -> dict:
    store = EventStore(SETTINGS.state_dir / "eval.sqlite")
    store.reset()
    brain = brain_factory(store)
    started = datetime.now(UTC).isoformat()
    t0 = time.perf_counter()
    case_ids: list[str] = []
    replies: list[str] = []
    trace_ids: list[str] = []
    cost = 0.0
    error = None
    try:
        for turn in case["turns"]:
            if "ask" in turn:
                a = turn["ask"]
                r = await brain.handle(a["text"], a["reservation_id"], "guest", a.get("budget_eur"))
            else:
                d = turn["disrupt"]
                jobs = [e.payload["job_id"] for e in store.list() if e.type == "job.created"]
                if not jobs:
                    raise LookupError("no job to disrupt")
                job = jobs[0] if d.get("job", "first") == "first" else jobs[-1]
                r = await brain.handle_disruption(job, d["kind"], d.get("note", ""), "eval")
            if r.case_id:
                case_ids.append(r.case_id)
            replies.append(r.answer)
            trace_ids.append(r.trace_id or "")
            cost += float((r.meter or {}).get("cost_usd") or 0)
    except (LookupError, KeyError, ValueError) as exc:
        error = f"{type(exc).__name__}: {exc}"
    finally:
        await brain.agents.close()
    events = store.list()
    checks = score_case(case, events, case_ids, replies)
    if "max_cost_usd" in case.get("expect", {}):
        checks["max_cost"] = cost <= case["expect"]["max_cost_usd"]
    if error:
        checks["ran"] = False
    score = round(sum(checks.values()) / len(checks), 3) if checks else 0.0
    return {
        "id": case["id"],
        "title": case.get("title", ""),
        "score": score,
        "passed": score == 1.0,
        "checks": checks,
        "failed": [k for k, v in checks.items() if not v],
        "reply": replies[-1] if replies else "",
        "seconds": round(time.perf_counter() - t0, 1),
        "cost_usd": round(cost, 5),
        "trace_id": next((t for t in reversed(trace_ids) if t), None),
        "started": started,
        "ended": datetime.now(UTC).isoformat(),
        "error": error,
    }


async def run(
    brain_factory, *, case_ids: list[str] | None = None, publish: bool = True, graph_version: str = "v1"
) -> dict:
    rails = guardrails()
    cases = [c for c in golden() if not case_ids or c["id"] in case_ids]
    results, spent = [], 0.0
    for c in cases:
        if spent > rails.eval.max_cost_usd:
            results.append(
                {
                    "id": c["id"],
                    "title": c.get("title", ""),
                    "score": 0.0,
                    "passed": False,
                    "checks": {"ran": False},
                    "failed": ["eval cost limit reached"],
                    "reply": "",
                    "seconds": 0,
                    "cost_usd": 0,
                    "trace_id": None,
                    "started": "",
                    "ended": "",
                    "error": "eval cost limit",
                }
            )
            continue
        r = await run_case(c, brain_factory)
        spent += r["cost_usd"]
        results.append(r)
    prev = next((h for h in reversed(history()) if not case_ids or h.get("subset") == case_ids), None)
    # `previous` and `drop` compare with the last run on the same subset, whatever its graph version
    score = round(sum(r["score"] for r in results) / len(results), 3) if results else 0.0
    drop = round((prev["score"] - score), 3) if prev else 0.0
    low = score < rails.eval.min_score or drop > rails.eval.max_drop
    out = {
        "at": datetime.now(UTC).isoformat(timespec="seconds"),
        "llm": SETTINGS.use_llm,
        "graph_version": graph_version,
        "subset": case_ids,
        "score": score,
        "previous": prev["score"] if prev else None,
        "drop": drop,
        "low": low,
        "min_score": rails.eval.min_score,
        "passed": sum(1 for r in results if r["passed"]),
        "cases": len(results),
        "cost_usd": round(spent, 4),
        "results": results,
        "metrics": aggregate(results),
    }
    if publish:
        out["phoenix"] = phoenix_obs.publish_eval(
            cases,
            results,
            {
                "name": f"golden {out['at']} graph {graph_version}",
                "description": f"score {score} ({out['passed']}/{out['cases']} cases fully passed)",
                "score": score,
                "llm": SETTINGS.use_llm,
                "graph_version": graph_version,
            },
        )
    _save({k: v for k, v in out.items()})
    return out


def aggregate(results: list[dict]) -> dict:
    """Share of passing checks per check family (case_type, grounded, executed, ...)."""
    fam: dict[str, list[bool]] = {}
    for r in results:
        for k, v in r["checks"].items():
            fam.setdefault(k.split(":")[0].split("[")[0], []).append(v)
    return {k: round(sum(v) / len(v), 3) for k, v in sorted(fam.items())}


async def maintain(store: EventStore, agents, actions: list[str], reason: str) -> dict:
    """Run the maintenance listed in eval.on_low on the live store and record it."""
    from case_brain.application import janitor

    rails = guardrails()
    done: dict = {}
    store.append(
        "maintenance.triggered",
        run_id=f"maint-{int(time.time())}",
        actor="evaluator",
        summary=f"Maintenance triggered: {reason}",
        payload={"actions": actions, "reason": reason},
    )
    if "janitor" in actions:
        done["janitor"] = await janitor.run(store, agents, dry_run=False, trigger=f"eval: {reason}")
    if "compact" in actions:
        done["compact"] = memory.compact(
            store, after=rails.memory.compact_after_lines, keep=rails.memory.keep_recent_lines
        )
    return done
