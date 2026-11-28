"""Precedents for a decision: earlier brain cases (graph) and past jobs from Arbio's history (data pack).

Every plan step must be backed by references. Precedents show what was done before in the same unit,
building or case type and how it ended, so the planner can repeat what worked and the reviewer can check.
"""

from case_brain.domain.playbook import case_types
from case_brain.infrastructure.data_pack import pack
from case_brain.infrastructure.graph.neo4j_graph import graph


def _history_jobs(case_type: str, unit_id: str | None, building_id: str | None) -> list[dict]:
    p = pack()
    words = [k.lower() for k in case_types().get(case_type, {}).get("keywords", []) if len(k) > 3]
    out = []
    for j in p.jobs:
        text = f"{j.get('name', '')} {j.get('notes', '')}".lower()
        if not any(w in text for w in words):
            continue
        uid = j.get("unitResourceId")
        if uid == unit_id:
            score, why = 3, "same unit (history)"
        elif building_id and (p.ancestor(uid, "building") or {}).get("resourceId") == building_id:
            score, why = 2, "same building (history)"
        else:
            continue
        out.append(
            {
                "id": f"job-{j['jobId']}",
                "kind": "job",
                "score": score,
                "why": why,
                "summary": f"{j.get('name', '')} · {j.get('status', '')} · {j.get('scheduledDate', '')}",
                "outcome": (j.get("notes") or "")[:160],
            }
        )
    return sorted(out, key=lambda x: -x["score"])[:4]


def find(case_type: str, unit_id: str | None, building_id: str | None, exclude: str = "") -> list[dict]:
    pruned = graph().pruned_ids()
    cases = [
        {
            "id": c["id"],
            "kind": "case",
            "score": c["score"] + 1,  # the brain's own cases carry their decisions
            "why": c["why"],
            "summary": f"{c['case_type']} · {c['priority']} · {c['status']}",
            "outcome": "executed: "
            + ", ".join(s for s in c["steps"] if s)
            + ("; blocked: " + ", ".join(s for s in c["blocked"] if s) if any(c["blocked"]) else ""),
        }
        for c in graph().similar_cases(case_type, unit_id, building_id, exclude)
    ]
    items = [x for x in cases + _history_jobs(case_type, unit_id, building_id) if x["id"] not in pruned]
    return sorted(items, key=lambda x: -x["score"])[:6]
