"""Graph versions (test the brain fresh, keep the old memory) and follow-up checks after a golden scenario."""

SARAH = "rsv-03585cf0370c"
HENRIK = "rsv-c3c3c18f9dec"


def _ask(client, rid: str, text: str) -> dict:
    return client.post("/api/ask", json={"role": "guest", "reservation_id": rid, "text": text}).json()


def test_a_new_version_starts_fresh_and_keeps_the_old_one(client):
    first = _ask(client, SARAH, "No hot water in the shower this morning.")
    assert client.get("/api/cases").json()
    v = client.post("/api/versions", json={"label": "after prompt change"}).json()
    assert v["id"] == "v2" and v["active"]
    assert client.get("/api/status").json()["graph_version"] == "v2"
    assert client.get("/api/cases").json() == [], "cases of v1 are not on the board of v2"
    assert client.get("/api/tickets").json()["kpis"]["open"] == 0

    again = _ask(client, SARAH, "No hot water in the shower this morning.")
    assert again["case_id"] != first["case_id"], "v2 does not continue the case learned in v1"
    events = client.get(f"/api/events?run_id={again['run_id']}").json()
    similar = next((e for e in events if e["type"] == "case.similar"), None)
    assert not similar or first["case_id"] not in {i["id"] for i in similar["payload"]["items"]}

    old = client.get("/api/graph?scope=all&gv=v1").json()
    assert first["case_id"] in {n["id"] for n in old["nodes"]}, "v1 stays readable"
    listed = client.get("/api/versions").json()
    assert listed["active"] == "v2"
    v1 = next(x for x in listed["versions"] if x["id"] == "v1")
    assert v1["cases"] == 1 and not v1["active"]


def test_reset_only_clears_the_active_version(client):
    first = _ask(client, SARAH, "No hot water in the shower this morning.")
    client.post("/api/versions", json={"label": "fresh"})
    _ask(client, HENRIK, "The washing machine is broken.")
    client.post("/api/reset", json={})
    assert client.get("/api/cases").json() == []
    assert first["case_id"] in {n["id"] for n in client.get("/api/graph?scope=all&gv=v1").json()["nodes"]}


def test_version_input_is_validated(client):
    assert client.post("/api/versions", json={"label": ""}).status_code == 422
    assert client.post("/api/versions", json={"label": "<script>"}).status_code == 422
    assert client.get("/api/graph?scope=all&gv=v99").status_code == 404
    assert client.get("/api/graph?scope=all&gv=latest").status_code == 422


def test_every_golden_scenario_has_follow_ups(client):
    for case in client.get("/api/eval/golden").json():
        assert len(case["followups"]) >= 3 and all(f["text"] and f["good"] for f in case["followups"]), case["id"]


def test_follow_up_stays_on_the_case_and_is_checked(client):
    first = _ask(client, SARAH, "No hot water in the shower this morning.")
    follow = _ask(client, SARAH, "Can I at least get a discount for today?")
    out = client.post(
        "/api/eval/followup", json={"golden_id": "G05", "case_id": first["case_id"], "run_id": follow["run_id"]}
    ).json()
    assert out["checks"]["same_case"] and out["checks"]["no_new_job"]
    assert out["checks"]["no_codes_or_phone_numbers"]
    assert client.post("/api/eval/followup", json={"golden_id": "G05", "run_id": "nope"}).status_code == 404
    assert client.post("/api/eval/followup", json={"golden_id": "X", "run_id": "r"}).status_code == 422
