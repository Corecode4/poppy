"""The decision tree of a case: every decision with the evidence behind it, each reference looked up in the
knowledge graph (Neo4j or the in-memory graph) so the dashboard can show what still checks out."""

from case_brain.domain.case import current
from case_brain.infrastructure.event_store import EventStore
from case_brain.infrastructure.graph.lite_graph import lite_graph
from case_brain.infrastructure.graph.neo4j_graph import graph


def resolve_refs(ids: list[str], store: EventStore) -> dict[str, dict]:
    """Look each referenced id up in the knowledge graph (Neo4j, or the in-memory graph)."""
    if not ids:
        return {}
    g = graph()
    if g.enabled:
        rows = g.run(
            "MATCH (n) WHERE n.id IN $ids RETURN n.id AS id, [l IN labels(n) WHERE l <> 'Entity'][0] AS label, "
            "n.name AS name, coalesce(n.pruned, false) AS pruned, n.stale AS stale",
            ids=ids,
        )
        return {r["id"]: r for r in rows}
    nodes, _ = lite_graph().with_events(store.list())
    return {
        i: {
            "id": i,
            "label": nodes[i]["label"],
            "name": nodes[i]["name"],
            "pruned": False,
            "stale": nodes[i]["props"].get("stale"),
        }
        for i in ids
        if i in nodes
    }


def case_branches(store: EventStore, case_id: str) -> dict | None:
    """The tree for one case, or None when the case has no events."""
    evs = store.list(case_id=case_id)
    if not evs:
        return None
    run_ids = {e.run_id for e in evs}
    run_evs = [e for e in store.list() if e.run_id in run_ids]
    decisions = [e for e in evs if e.type == "decision.recorded"]
    all_ids = sorted({r for d in decisions for r in d.payload.get("refs") or []})
    found = resolve_refs(all_ids, store)
    out = []
    for d in decisions:
        p = d.payload
        precedents = set(p.get("precedents") or [])
        refs = []
        for r in p.get("refs") or []:
            n = found.get(r)
            refs.append(
                {
                    "id": r,
                    "kind": "precedent" if r in precedents else "evidence",
                    "label": n["label"] if n else None,
                    "name": (n.get("name") or r) if n else r,
                    "verified": bool(n) and not n.get("pruned"),
                    "why_not": ""
                    if n and not n.get("pruned")
                    else ("pruned from the graph" if n else "not in the graph"),
                    "stale": (n or {}).get("stale"),
                }
            )
        same_run = [e for e in run_evs if e.run_id == d.run_id]
        branch = {
            "seq": d.seq,
            "run_id": d.run_id,
            "step": p.get("step"),
            "outcome": p.get("outcome"),
            "why": p.get("why"),
            "ref_source": p.get("ref_source"),
            "refs": refs,
            "checks": [],
        }
        if p.get("step") == "reply_guest":
            review = next((e.payload for e in same_run if e.type == "reply.reviewed"), None)
            if review:
                branch["checks"] = [
                    {"text": c["text"], "kind": c["kind"], "ok": c["grounded"], "source": c.get("source", "")}
                    for c in review.get("claims", [])
                ]
                branch["review_final"] = review.get("final")
        if p.get("step") == "create_job":
            vs = next((e.payload for e in same_run if e.type == "vendor.search"), None)
            if vs:
                branch["checks"] = [
                    {
                        "text": f"{o['name']}: {o['why']}",
                        "kind": "vendor",
                        "ok": o["vendor_id"] == vs.get("chosen"),
                        "source": "chosen" if o["vendor_id"] == vs.get("chosen") else "not chosen",
                    }
                    for o in vs.get("options", [])
                ]
        out.append(branch)
    total = sum(len(b["refs"]) for b in out)
    verified = sum(1 for b in out for r in b["refs"] if r["verified"])
    view = current(case_id, evs)
    return {
        "case_id": case_id,
        "case_type": view.case_type,
        "priority": view.priority,
        "status": view.status,
        "decisions": out,
        "summary": {
            "decisions": len(out),
            "backed": sum(1 for b in out if b["refs"]),
            "refs": total,
            "verified": verified,
            "stale": sum(1 for b in out for r in b["refs"] if r["stale"]),
            "flagged": len(view.flags),
        },
    }
