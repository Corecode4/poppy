"""Building incidents only join guests who are in the building today."""

ANNA = "rsv-3eeb36b503f1"  # Lindenhof Loft 31, staying now
OWEN = "rsv-4008fed7aa7f"  # Lindenhof Loft 31, stayed 10 to 14 November
SARAH = "rsv-03585cf0370c"  # Lindenhof Balcony 21, staying now
DANIEL = "rsv-198d6c3f0eda"  # Lindenhof Studio 11, arrives tonight


def _ask(client, rid: str, text: str) -> dict:
    return client.post("/api/ask", json={"role": "guest", "reservation_id": rid, "text": text}).json()


def _types(client, run: dict) -> set[str]:
    return {e["type"] for e in client.get(f"/api/events?run_id={run['run_id']}").json()}


def test_a_past_guest_is_not_merged_into_todays_building_incident(client):
    _ask(client, ANNA, "No heating and no hot water, the boiler shows F.28.")
    owen = _ask(client, OWEN, "Two weeks ago we had a night without heating. I want 40% back.")
    assert "scope.widened" not in _types(client, owen)
    case = next(c for c in client.get("/api/cases").json() if c["id"] == owen["case_id"])
    assert case["scope"] != "building"


def test_guests_in_the_building_today_still_form_one_incident(client):
    _ask(client, SARAH, "No hot water in the shower, it is cold.")
    daniel = _ask(client, DANIEL, "No hot water in the shower, it is cold.")
    assert "scope.widened" in _types(client, daniel)
