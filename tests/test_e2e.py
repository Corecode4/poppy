"""End-to-end through the HTTP API with the deterministic path (no keys, no containers)."""

SARAH_BALCONY_21 = "rsv-03585cf0370c"  # S04, Lindenhof front building
DANIEL_STUDIO_11 = "rsv-198d6c3f0eda"  # S02, same front building


def test_two_guests_same_building_become_one_incident_without_a_second_job(client):
    first = client.post(
        "/api/ask",
        json={
            "role": "guest",
            "reservation_id": SARAH_BALCONY_21,
            "text": "The shower is cold, no hot water since this morning",
        },
    ).json()
    second = client.post(
        "/api/ask",
        json={
            "role": "guest",
            "reservation_id": DANIEL_STUDIO_11,
            "text": "No hot water in the shower, it's cold",
        },
    ).json()
    assert first["case_id"] and second["case_id"] and first["case_id"] != second["case_id"]
    cases = {c["id"]: c for c in client.get("/api/cases").json()}
    assert cases[second["case_id"]]["scope"] == "building"
    assert cases[first["case_id"]]["scope"] == "building"
    jobs = [j for c in cases.values() for j in c["jobs"]]
    heating = [j for j in jobs if j["category"] == "heating_hot_water"]
    assert len(heating) == 1, "the building incident must have exactly one heating job"
    daniel = cases[second["case_id"]]["jobs"]
    assert [j["category"] for j in daniel] == ["access"], "Daniel's 9% lock gets its own battery job, not swallowed"
    events = client.get(f"/api/events?run_id={second['run_id']}").json()
    types = [e["type"] for e in events]
    assert "scope.widened" in types and "guard.blocked" in types and types[-1] == "run.completed"
    assert second["answer"]


def test_guest_message_needs_a_reservation_and_rejects_bad_ids(client):
    assert client.post("/api/ask", json={"role": "guest", "text": "hello"}).status_code == 422
    assert client.post("/api/ask", json={"role": "guest", "text": "hi", "reservation_id": "x; DROP"}).status_code == 422


def test_operator_question_answers_without_opening_a_case(client):
    res = client.post("/api/ask", json={"role": "operator", "text": "What is wrong in unt-01c572fed84c?"}).json()
    assert res["case_id"] is None and "get_unit_context" in res["answer"]
