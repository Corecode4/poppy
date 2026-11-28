"""The knowledge graph: views, node details and hygiene (tag, prune, restore, janitor), memory compaction."""

import time
from typing import Literal

from fastapi import APIRouter, HTTPException, Query, Request

from case_brain.application import janitor, memory
from case_brain.infrastructure.event_store import EventStore
from case_brain.infrastructure.graph.lite_graph import lite_graph
from case_brain.infrastructure.graph.neo4j_graph import graph
from case_brain.infrastructure.guardrail_store import guardrails
from case_brain.interfaces.http.schemas import (
    AutoPrune,
    JanitorRun,
    Prune,
    Tag,
)

router = APIRouter()


@router.get("/api/graph")
def graph_view(
    request: Request,
    run_id: str | None = Query(None, max_length=40),
    case_id: str | None = Query(None, max_length=40),
    scope: Literal["run", "all"] = "run",
    gv: str | None = Query(None, pattern=r"^v\d{1,4}$"),
) -> dict:
    g = graph()
    store: EventStore = request.app.state.store
    if gv and not store.version(gv):
        raise HTTPException(404, "unknown graph version")
    gv = gv or g.gv
    if not g.enabled:  # same answers from the in-memory graph when Neo4j is not running
        lite, evs_all = lite_graph(), store.list(version=gv)
        if scope == "all":
            return lite.overview(evs_all)
        if case_id:
            return lite.case_subgraph(case_id, evs_all)
        evs = [e for e in evs_all if e.run_id == run_id] if run_id else []
        ids = sorted({r for e in evs for r in e.refs} | {e.case_id for e in evs if e.case_id})
        return lite.subgraph(ids, evs)
    if scope == "all":
        ids = g.run(
            "MATCH (n:Entity) WHERE NOT n:Event AND NOT n:Message AND NOT coalesce(n.pruned, false) "
            "AND coalesce(n.gv, CASE WHEN n:Case OR n:Decision OR n:Fact THEN 'v1' ELSE $gv END) = $gv "
            "RETURN n.id AS id",
            gv=gv,
        )
        return g.subgraph([r["id"] for r in ids]) | {"backend": "neo4j"}
    if case_id:
        return g.case_subgraph(case_id)
    evs = store.list(run_id=run_id, version=gv) if run_id else []
    ids = sorted({r for e in evs for r in e.refs} | {e.case_id for e in evs if e.case_id})
    sub = g.subgraph(ids)
    sub["events"] = [e.id for e in evs]
    return sub


def _graph_or_503():
    g = graph()
    if not g.enabled:
        raise HTTPException(503, "Neo4j is not connected")
    return g


def _audit(request: Request, type_: str, actor: str, summary: str, payload: dict) -> None:
    node = payload.get("node_id", "")
    request.app.state.store.append(
        type_,
        run_id=f"graph-{int(time.time())}",
        actor=actor,
        summary=summary,
        case_id=node if str(node).startswith("case-") else None,
        payload=payload,
        refs=[node] if node else [],
    )


@router.get("/api/graph/stats")
def graph_stats() -> dict:
    return _graph_or_503().stats()


@router.get("/api/graph/node/{node_id}")
def graph_node(node_id: str) -> dict:
    g = _graph_or_503()
    rows = g.run(
        "MATCH (n {id: $id}) OPTIONAL MATCH (n)-[r]-(m) "
        "RETURN [l IN labels(n) WHERE l <> 'Entity'][0] AS label, properties(n) AS props, "
        "collect(DISTINCT {rel: type(r), id: m.id, name: m.name, out: startNode(r) = n})[..40] AS links",
        id=node_id[:80],
    )
    if not rows:
        raise HTTPException(404, "node not found")
    r = rows[0]
    return {
        "id": node_id,
        "label": r["label"],
        "props": {k: str(v) for k, v in r["props"].items()},
        "links": r["links"],
        "prunable": r["label"] in g.PRUNABLE,
        "hard_deletable": r["label"] in g.HARD_DELETABLE,
    }


@router.post("/api/graph/tag")
def graph_tag(body: Tag, request: Request) -> dict:
    out = _graph_or_503().tag(body.node_id, body.tag, body.by)
    if not out:
        raise HTTPException(404, "node not found")
    _audit(request, "graph.tagged", f"dev:{body.by}", f"{body.node_id} tagged {body.tag}", body.model_dump())
    return out


@router.post("/api/graph/prune")
def graph_prune(body: Prune, request: Request) -> dict:
    out = _graph_or_503().prune(body.node_id, body.reason, body.by, body.mode)
    if "error" in out:
        raise HTTPException(409, out["error"])
    _audit(
        request,
        "graph.pruned",
        f"dev:{body.by}",
        f"{body.mode} prune of {body.node_id} ({out['affected']} nodes): {body.reason}",
        body.model_dump() | {"affected": out["affected"]},
    )
    return out


@router.post("/api/graph/restore")
def graph_restore(body: Tag, request: Request) -> dict:
    out = _graph_or_503().restore(body.node_id)
    _audit(request, "graph.restored", f"dev:{body.by}", f"Restored {body.node_id}", {"node_id": body.node_id})
    return out


@router.get("/api/graph/candidates")
def graph_candidates() -> list[dict]:
    pol = guardrails().graph_policy
    return _graph_or_503().prune_candidates(pol.low_confidence_fact, pol.resolved_case_days, pol.prune_tags)


@router.post("/api/graph/prune/auto")
def graph_prune_auto(body: AutoPrune, request: Request) -> dict:
    g = _graph_or_503()
    pol = guardrails().graph_policy
    cands = g.prune_candidates(pol.low_confidence_fact, pol.resolved_case_days, pol.prune_tags)
    if body.dry_run:
        return {"dry_run": True, "candidates": cands}
    done = []
    for c in cands:
        out = g.prune(c["id"], f"policy {c['rule']}: {c['reason']}"[:200], body.by, "soft")
        if "error" not in out:
            done.append(c | {"affected": out["affected"]})
            _audit(
                request,
                "graph.pruned",
                body.by,
                f"soft prune of {c['id']} by policy {c['rule']}",
                {"node_id": c["id"], "mode": "soft", "reason": c["reason"][:200], "rule": c["rule"]},
            )
    return {"dry_run": False, "pruned": done}


@router.post("/api/graph/janitor")
async def graph_janitor(body: JanitorRun, request: Request) -> dict:
    _graph_or_503()
    return await janitor.run(request.app.state.store, request.app.state.brain.agents, dry_run=body.dry_run)


@router.post("/api/memory/compact")
def memory_compact(request: Request) -> dict:
    m = guardrails().memory
    done = memory.compact(request.app.state.store, after=m.compact_after_lines, keep=m.keep_recent_lines)
    return {"compacted": len(done), "threads": done}
