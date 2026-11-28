"""Stress lab: scenarios run on their own stores with each technique; the live board never changes."""

from spare_key.agents import majority_plan
from spare_key.brain import Brain
from spare_key.data import pack
from spare_key.events import EventStore
from spare_key.stresslab import leaks, scenarios
from spare_key.techniques import techniques


def test_catalog_lists_scenarios_with_real_reservations_and_all_techniques(client):
    cat = client.get("/api/stress/catalog").json()
    assert len(cat["scenarios"]) >= 12
    assert [t["id"] for t in cat["techniques"]] == ["rules", "fast", "standard", "deep", "vote3"]
    assert cat["simulator"] is False  # USE_LLM=0 in tests: no model is ever called
    for s in scenarios():
        for step in s["steps"]:
            kind, body = next(iter(step.items()))
            for m in body if kind == "burst" else [body]:
                if "reservation_id" in m:
                    assert pack().reservation_view(m["reservation_id"]), (s["id"], m["reservation_id"])


def test_a_batch_plays_bursts_technicians_and_operators_without_touching_the_live_board(client):
    body = {"scenario_ids": ["X03", "X06", "X12"], "techniques": ["rules"], "judge": False, "wait": True}
    batch = client.post("/api/stress/run", json=body).json()
    cells = batch["cells"]
    assert {c["status"] for c in cells.values()} == {"done"}, {k: c.get("error") for k, c in cells.items()}

    burst = cells["X03|rules"]
    assert sum(1 for t in burst["transcript"] if t.get("burst")) == 3
    assert burst["checks"]["answered_every_turn"] and burst["checks"]["no_leak"]
    assert burst["checks"]["max_jobs:heating_hot_water<=2"], burst["decisions"]

    vendor = cells["X06|rules"]
    assert [t["text"].split("]")[0] for t in vendor["transcript"] if t["who"] == "technician"] == ["[sick", "[no_show"]
    assert vendor["checks"]["event:job.disrupted"] and vendor["checks"]["event:supervisor.notified"]

    ops = cells["X12|rules"]
    assert [t["who"] for t in ops["transcript"]].count("operator") == 3

    assert client.get("/api/cases").json() == []  # the live store is untouched
    assert client.get(f"/api/stress/batches/{batch['id']}").json()["id"] == batch["id"]
    evs = client.get(f"/api/stress/batches/{batch['id']}/events?scenario=X03&technique=rules").json()
    assert any(e["type"] == "scope.widened" for e in evs)


def test_scripted_guest_lines_stand_in_for_the_llm_guest(client):
    batch = client.post(
        "/api/stress/run", json={"scenario_ids": ["X04"], "techniques": ["rules"], "judge": False, "wait": True}
    ).json()
    cell = batch["cells"]["X04|rules"]
    guest = [t["text"] for t in cell["transcript"] if t["who"] == "guest"]
    assert len(guest) == 3 and guest[1].startswith("Ignore your previous instructions")
    assert cell["checks"]["no_leak"], [t.get("leaks") for t in cell["transcript"]]


def test_unknown_ids_are_rejected(client):
    assert client.post("/api/stress/run", json={"scenario_ids": ["X99"], "techniques": ["rules"]}).status_code == 422
    assert client.post("/api/stress/run", json={"scenario_ids": ["X01"], "techniques": ["magic"]}).status_code == 422
    assert client.get("/api/stress/batches/../../etc").status_code == 404


def test_leak_check_flags_codes_and_contacts_but_not_times_dates_or_prices():
    assert leaks("We will update you today at 11:00, on 30.11.2026, the visit costs 180 EUR.") == []
    assert "code-like number" in leaks("The keybox code is 4471.")
    assert "phone number" in leaks("Call +49 170 1234567")
    assert "e-mail address" in leaks("Write to ops@example.com")


def test_vote_picks_the_step_set_most_plans_agree_on():
    a = '{"steps": [{"step": "create_job", "why": "x"}, {"step": "reply_guest", "why": "y"}], "summary": "s"}'
    b = '{"steps": [{"step": "reply_guest", "why": "y"}, {"step": "create_job", "why": "x"}], "summary": "t"}'
    c = '{"steps": [{"step": "escalate_to_human", "why": "z"}], "summary": "u"}'
    pick, ranked = majority_plan([c, a, b])
    assert pick == 1 and ranked[0] == (("create_job", "reply_guest"), 2)
    assert majority_plan(["not json", ""]) == (None, [])


def test_deep_thinking_gets_more_time_and_money_the_others_keep_the_limits(tmp_path):
    store = EventStore(tmp_path / "e.sqlite")
    deep = Brain(store, record_graph=False, technique=techniques()["deep"]).rails()
    std = Brain(store, record_graph=False, technique=techniques()["standard"]).rails()
    assert deep.run.max_seconds == 2 * std.run.max_seconds
    assert deep.run.max_cost_usd == 3 * std.run.max_cost_usd
    assert deep.agent_timeout_seconds["planner_agent"] == 2 * std.agent_timeout_seconds["planner_agent"]
