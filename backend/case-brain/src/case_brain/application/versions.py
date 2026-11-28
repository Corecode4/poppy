"""Graph versions: a clean slate for testing. Earlier versions keep their cases and memory, read only."""

from case_brain.infrastructure.event_store import EventStore
from case_brain.infrastructure.graph.neo4j_graph import graph


# ---------------- graph versions: test the brain fresh, keep what it learned before ----------------
def new_version(store: EventStore, label: str, note: str) -> dict:
    old = store.active_version()["id"]
    v = store.new_version(label, note)
    graph().seal(old, v["id"])
    store.append(
        "graph.version_created",
        run_id=f"gv-{v['id']}",
        actor="ops",
        summary=f"Graph version {v['id']} started ({label}); {old} is kept read only",
        payload={"version": v["id"], "previous": old, "label": label, "note": note},
    )
    return v


def version_stats(store: EventStore, v: dict, evals_by_version: dict[str, list[dict]]) -> dict:
    evs = store.list(version=v["id"])
    runs = evals_by_version.get(v["id"], [])
    return {
        **v,
        "events": len(evs),
        "cases": len({e.case_id for e in evs if e.type == "case.opened"}),
        "decisions": sum(1 for e in evs if e.type == "decision.recorded"),
        "replies": sum(1 for e in evs if e.type == "reply.sent"),
        "evals": [{k: r.get(k) for k in ("at", "score", "passed", "cases", "cost_usd")} for r in runs][-5:],
    }
