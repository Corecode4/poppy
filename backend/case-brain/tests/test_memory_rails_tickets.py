"""Memory, references, guardrails and the ticket board, through the API on the deterministic path."""

from datetime import UTC, datetime, timedelta

CAMILLE_GARDEN_02 = "rsv-02979f46a940"  # S03: mould + asthma earlier in the thread
SARAH_BALCONY_21 = "rsv-03585cf0370c"


def test_redaction_keeps_dates_and_drops_codes_contacts():
    from case_brain.shared.privacy import redact

    assert redact("from 2026-11-26 to 2026-12-02 at 15:00") == "from 2026-11-26 to 2026-12-02 at 15:00"
    for secret in ("Your personal code: 835261", "call +49 30 1234567", "write to a.b@example.org"):
        assert "[redacted]" in redact(secret)
        assert not any(x in redact(secret) for x in ("835261", "1234567", "a.b@example.org"))


def test_follow_up_uses_the_earlier_thread_instead_of_a_plain_question(client):
    """S03: 'Any news?' alone looks like a question; the thread says mould and a child with asthma."""
    res = client.post(
        "/api/ask",
        json={
            "role": "guest",
            "reservation_id": CAMILLE_GARDEN_02,
            "text": "Any news? We are going out for the day, please tell us before 18:00 what will happen.",
        },
    ).json()
    events = client.get(f"/api/events?run_id={res['run_id']}").json()
    mem = next(e for e in events if e["type"] == "memory.loaded")
    assert mem["payload"]["guest_messages"] >= 2
    assert all("835261" not in line["text"] for line in mem["payload"]["lines"])  # the door code from the thread
    cls = next(e for e in events if e["type"] == "classified")
    assert cls["payload"]["used_context"] is True and cls["payload"]["case_type"] != "question"


def test_second_message_attaches_to_the_open_case(client):
    first = client.post(
        "/api/ask", json={"role": "guest", "reservation_id": SARAH_BALCONY_21, "text": "No hot water in the shower"}
    ).json()
    second = client.post(
        "/api/ask", json={"role": "guest", "reservation_id": SARAH_BALCONY_21, "text": "Any update? Still cold."}
    ).json()
    assert second["case_id"] == first["case_id"]
    types = [e["type"] for e in client.get(f"/api/events?run_id={second['run_id']}").json()]
    assert "case.updated" in types and "case.opened" not in types
    ticket = next(t for t in client.get("/api/tickets").json()["tickets"] if t["id"] == first["case_id"])
    assert ticket["followups"] == 1


def test_every_decision_carries_references_or_is_flagged(client):
    res = client.post(
        "/api/ask", json={"role": "guest", "reservation_id": SARAH_BALCONY_21, "text": "The heating is off and cold"}
    ).json()
    events = client.get(f"/api/events?run_id={res['run_id']}").json()
    decisions = [e["payload"] for e in events if e["type"] == "decision.recorded"]
    flagged = {e["payload"]["step"] for e in events if e["type"] == "decision.flagged"}
    assert decisions
    for d in decisions:
        assert d["refs"] or d["step"] in flagged


def test_guardrails_validate_and_persist(client):
    assert client.put("/api/guardrails", json={"run": {"max_seconds": -1}}).status_code == 422
    assert client.put("/api/guardrails", json={"on_breach": "explode"}).status_code == 422
    ok = client.put("/api/guardrails", json={"run": {"max_tokens": 1234}}).json()
    assert ok["run"]["max_tokens"] == 1234 and ok["run"]["max_seconds"] > 0
    assert client.get("/api/guardrails").json()["run"]["max_tokens"] == 1234
    assert client.post("/api/guardrails/reset").json()["run"]["max_tokens"] != 1234


def test_run_budget_breach_and_meter():
    from case_brain.domain.guardrails import RunBudget
    from case_brain.infrastructure.guardrail_store import guardrails

    b = RunBudget(guardrails())
    assert b.breach() is None
    b.add("planner_agent", "gemini-flash-latest", inp=1_000_000, out=0, think=0, tools=0, seconds=1)
    assert b.cost >= 0.30 - 1e-9  # 1M input tokens at the configured flash price
    assert b.breach() and b.breach().startswith(("tokens", "cost"))
    m = b.meter()
    assert m["by_agent"][0]["agent"] == "planner_agent" and m["used_pct"]["tokens"] > 100


def test_ticket_board_flags_stuck_and_human_actions(client):
    res = client.post(
        "/api/ask", json={"role": "guest", "reservation_id": SARAH_BALCONY_21, "text": "No hot water at all"}
    ).json()
    case_id = res["case_id"]
    from case_brain.application.tickets import board

    store = client.app.state.store
    later = datetime.now(UTC) + timedelta(hours=5)
    t = next(x for x in board(store, now=later)["tickets"] if x["id"] == case_id)
    assert t["state"] == "stuck" and t["breached"] and t["first_reply_min"] is not None
    bad = client.post(f"/api/cases/{case_id}/action", json={"action": "approve", "step": "nope_step"})
    assert bad.status_code == 409
    assert client.post(f"/api/cases/{case_id}/action", json={"action": "resolve", "by": "ops"}).json()["status"] == (
        "resolved"
    )
    t = next(x for x in board(store, now=later)["tickets"] if x["id"] == case_id)
    assert t["state"] == "resolved" and not t["breached"]
    assert client.post(f"/api/cases/{case_id}/action", json={"action": "reopen"}).json()["status"] == "in_progress"


def test_tool_results_are_readable_objects():
    from case_brain.shared.readable import compact, unwrap

    wrapped = {"content": [{"type": "text", "text": '[{"id": "unt-1", "name": "Loft"}, {"id": "unt-2"}]'}]}
    assert unwrap(wrapped) == [{"id": "unt-1", "name": "Loft"}, {"id": "unt-2"}]
    out = compact({"items": list(range(10)), "text": "x" * 500})
    assert out["items"][-1] == "… 7 more" and out["text"].endswith("chars)")


def test_graph_hygiene_needs_neo4j_and_validates_input(client):
    assert (
        client.post("/api/graph/prune", json={"node_id": "x; MATCH (n) DETACH DELETE n", "reason": "bad"}).status_code
        == 422
    )
    assert (
        client.post("/api/graph/prune", json={"node_id": "case-1", "reason": "ok", "mode": "nuke"}).status_code == 422
    )
    assert client.post("/api/graph/prune", json={"node_id": "case-1", "reason": "test"}).status_code == 503
