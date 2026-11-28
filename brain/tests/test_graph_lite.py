"""The knowledge graph without Neo4j: the same /api/graph answers from the in-memory graph."""

import json
import re

SARAH = "rsv-03585cf0370c"  # Lindenhof front building, no hot water


def _ask(client, rid: str, text: str) -> dict:
    return client.post("/api/ask", json={"role": "guest", "reservation_id": rid, "text": text}).json()


def _check_edges(g: dict) -> None:
    ids = {n["id"] for n in g["nodes"]}
    assert all(e["source"] in ids and e["target"] in ids for e in g["edges"]), "every edge joins two returned nodes"


def test_whole_portfolio_is_a_graph_without_neo4j(client):
    g = client.get("/api/graph?scope=all").json()
    assert g["backend"] == "memory"
    _check_edges(g)
    labels = {n["label"] for n in g["nodes"]}
    assert {"City", "Property", "Building", "Unit", "Reservation", "SmartLock", "Knowledge", "Email", "Team"} <= labels
    kinds = {e["type"] for e in g["edges"]}
    assert {"PART_OF", "STAYS_IN", "SECURES", "ABOUT", "CONCERNS"} <= kinds
    assert any(n["label"] == "Knowledge" and n["props"].get("stale") for n in g["nodes"]), "outdated notes are marked"


def test_a_guest_message_shows_its_case_and_what_it_touched(client):
    run = _ask(client, SARAH, "The shower is cold, no hot water since this morning")
    g = client.get(f"/api/graph?run_id={run['run_id']}").json()
    _check_edges(g)
    ids = {n["id"] for n in g["nodes"]}
    assert run["case_id"] in ids and SARAH in ids
    assert (run["case_id"], SARAH, "AFFECTS") in {(e["source"], e["target"], e["type"]) for e in g["edges"]}
    assert g["events"], "the run's events come back so the UI can highlight them"

    case = client.get(f"/api/graph?case_id={run['case_id']}").json()
    _check_edges(case)
    by_label = {n["label"] for n in case["nodes"]}
    assert {"Case", "Reservation", "Unit", "Building"} <= by_label, "the case sits in the building hierarchy"
    edges = {(e["type"]) for e in case["edges"]}
    assert {"AFFECTS", "PART_OF", "CLASSIFIED_AS"} <= edges


def test_jobs_from_the_morning_check_hang_off_their_cases_and_teams(client):
    client.post("/api/morning-check")
    g = client.get("/api/graph?scope=all").json()
    _check_edges(g)
    spawned = [e for e in g["edges"] if e["type"] == "SPAWNED"]
    assigned = {e["source"] for e in g["edges"] if e["type"] == "ASSIGNED_TO"}
    assert len(spawned) >= 50 and {e["target"] for e in spawned} <= assigned
    assert not any(n["label"] == "Event" for n in g["nodes"]), "the overview leaves single events out"


def test_decision_branches_check_every_reference(client):
    run = _ask(client, SARAH, "The shower is cold, no hot water since this morning")
    b = client.get(f"/api/cases/{run['case_id']}/branches").json()
    assert b["decisions"] and b["summary"]["decisions"] == len(b["decisions"])
    refs = [r for d in b["decisions"] for r in d["refs"]]
    assert refs and all("verified" in r for r in refs)
    assert any(r["verified"] for r in refs), "references resolve in the in-memory graph"
    reply = next(d for d in b["decisions"] if d["step"] == "reply_guest")
    assert reply["checks"], "the reply decision carries the reviewer's claim checks"
    assert client.get("/api/cases/nope/branches").status_code == 422
    assert client.get("/api/cases/case-000000/branches").status_code == 404


def test_golden_check_scores_a_dashboard_run(client):
    run = client.post(
        "/api/ask",
        json={"reservation_id": "rsv-c3c3c18f9dec", "text": "The washing machine is broken.", "budget_eur": 100},
    ).json()
    out = client.post("/api/eval/check", json={"golden_id": "G12", "run_ids": [run["run_id"]]}).json()
    assert 0 <= out["score"] <= 1 and out["checks"] and out["best_answer"]
    assert client.post("/api/eval/check", json={"golden_id": "X1", "run_ids": ["r"]}).status_code == 422


def test_graph_never_shows_codes(client):
    client.post("/api/morning-check")
    _ask(client, SARAH, "The shower is cold, no hot water since this morning")
    blob = json.dumps(client.get("/api/graph?scope=all").json())
    for code in ("1937", "2580", "4471", "8124"):
        assert not re.search(rf"(?<![0-9A-Za-z]){code}(?![0-9A-Za-z])", blob), code


def test_graph_rejects_an_unknown_scope(client):
    assert client.get("/api/graph?scope=everything").status_code == 422
