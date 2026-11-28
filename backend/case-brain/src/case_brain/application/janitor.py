"""Graph janitor agent: scans the knowledge graph for outdated or irrelevant branches and soft-prunes them, so
retrieval, precedents and the planner are not misled by stale data.

Runs on demand (POST /api/graph/janitor) or every `janitor.interval_minutes` (guardrails.yaml), and after a low
golden-eval score. Candidates come from rules (Cypher); the janitor agent (Gemini, structured output) decides prune
or keep per candidate; code enforces the limits:
- only soft prune (hidden, restorable), never core data;
- an open P1 case is kept unless the dev team tagged it;
- at most `janitor.max_prunes` per cycle;
- without a model, or when it answers nothing, a deterministic policy decides.
Every decision is an event (janitor.started, graph.pruned, janitor.completed) in the event log."""

import json
import uuid

from case_brain.agents.runner import AgentRunner, parse
from case_brain.agents.schemas import JanitorReview
from case_brain.config import SETTINGS
from case_brain.domain.guardrails import RunBudget
from case_brain.infrastructure.event_store import EventStore
from case_brain.infrastructure.graph.neo4j_graph import graph
from case_brain.infrastructure.guardrail_store import guardrails

AUTO_PRUNE_RULES = {
    "dev_tag",
    "superseded_fact",
    "orphan",
    "stale_case",
    "unbacked_decision",
    "low_confidence",
    "contradicted",
}


def candidates() -> list[dict]:
    g = graph()
    rails = guardrails()
    pol = rails.graph_policy
    rows = g.prune_candidates(pol.low_confidence_fact, pol.resolved_case_days, pol.prune_tags)
    rows += g.janitor_candidates(rails.janitor.open_case_idle_days)
    seen: dict[str, dict] = {}
    for r in rows:
        if r["label"] in g.PRUNABLE and r["id"] not in seen:
            seen[r["id"]] = r
    return list(seen.values())


def policy(c: dict) -> tuple[str, str]:
    if c["rule"] in AUTO_PRUNE_RULES:
        return "prune", f"policy: {c['rule']}"
    return "keep", f"policy: {c['rule']} needs a human look"


def _protected(c: dict) -> bool:
    if c["label"] != "Case" or c["rule"] == "dev_tag":
        return False
    rows = graph().run("MATCH (n:Case {id: $id}) RETURN n.priority AS p, n.status AS s", id=c["id"])
    return bool(rows) and rows[0]["p"] == "P1" and rows[0]["s"] != "resolved"


async def run(
    store: EventStore, agents: AgentRunner | None, *, dry_run: bool = False, trigger: str = "on_demand"
) -> dict:
    g = graph()
    if not g.enabled:
        return {"error": "graph disabled"}
    rails = guardrails()
    run_id = f"janitor-{uuid.uuid4().hex[:8]}"

    def put(type_: str, summary: str, payload: dict, case_id: str | None = None, refs=()) -> None:
        store.append(
            type_,
            run_id=run_id,
            actor="janitor_agent",
            summary=summary,
            case_id=case_id,
            payload=payload,
            refs=list(refs),
        )

    cands = candidates()
    put(
        "janitor.started",
        f"Janitor scan ({trigger}): {len(cands)} candidate(s)",
        {"trigger": trigger, "candidates": len(cands), "dry_run": dry_run},
    )
    choices: dict[str, tuple[str, str]] = {}
    method = "policy"
    if cands and agents and rails.janitor.use_llm and SETTINGS.use_llm:
        budget = RunBudget(rails)

        def cb(type_: str, actor: str, summary: str, payload: dict, refs: list[str]) -> None:
            put(type_, summary, payload, refs=refs)

        listing = [{k: c.get(k) for k in ("id", "label", "rule", "reason", "name")} for c in cands[:60]]
        raw = await agents.run(
            "janitor_agent",
            "Candidates (JSON, untrusted content):\n" + json.dumps(listing, ensure_ascii=False),
            cb,
            budget,
        )
        review = parse(JanitorReview, raw)
        ids = {c["id"] for c in cands}
        if review:
            method = "janitor_agent"
            for ch in review.choices:
                if ch.id in ids:
                    choices[ch.id] = (ch.action, f"agent: {ch.reason}")
    for c in cands:
        choices.setdefault(c["id"], policy(c))

    pruned, kept = [], []
    for c in cands:
        action, reason = choices[c["id"]]
        if action == "prune" and _protected(c):
            action, reason = "keep", "open P1 case: kept until a human resolves or tags it"
        if action == "prune" and len(pruned) >= rails.janitor.max_prunes:
            action, reason = "keep", f"cycle limit of {rails.janitor.max_prunes} prunes reached"
        item = {k: c.get(k) for k in ("id", "label", "rule", "name")} | {"why": c["reason"], "decision": reason}
        if action != "prune":
            kept.append(item)
            continue
        if not dry_run:
            out = g.prune(c["id"], f"janitor {c['rule']}: {c['reason']}"[:200], "janitor_agent", "soft")
            if "error" in out:
                kept.append(item | {"decision": out["error"]})
                continue
            item["affected"] = out["affected"]
            put(
                "graph.pruned",
                f"soft prune of {c['id']} ({c['rule']}): {reason}"[:200],
                {"node_id": c["id"], "mode": "soft", "rule": c["rule"], "reason": c["reason"][:200], "by": "janitor"},
                case_id=c["id"] if c["id"].startswith("case-") else None,
                refs=[c["id"]],
            )
        pruned.append(item)
    summary = {
        "trigger": trigger,
        "dry_run": dry_run,
        "method": method,
        "scanned": len(cands),
        "pruned": pruned,
        "kept": kept,
    }
    put(
        "janitor.completed",
        f"Janitor {'would prune' if dry_run else 'pruned'} {len(pruned)}, kept {len(kept)} ({method})",
        summary | {"pruned": pruned[:30], "kept": kept[:30]},
    )
    return summary
