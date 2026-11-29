"""One case is one conversation: follow-ups stay on it, are not greeted again, do not repeat actions, and status
questions are answered from the case. The conversation ends only when the case is archived. No model calls."""

from case_brain.domain.conversation import answer_from_state, is_once_per_case, settle_turn_kind, turn_kind_from_text

SARAH = "rsv-03585cf0370c"


def _ask(client, text: str, **extra) -> dict:
    body = {"role": "guest", "reservation_id": SARAH, "text": text} | extra
    r = client.post("/api/ask", json=body)
    assert r.status_code == 200, r.text
    return r.json()


def _events(client, run_id: str) -> list[dict]:
    return client.get(f"/api/events?run_id={run_id}").json()


def _case(client, cid: str) -> dict:
    return next(c for c in client.get("/api/cases").json() if c["id"] == cid)


def test_turn_kinds_and_a_request_is_never_answered_from_the_case_alone():
    assert turn_kind_from_text("When does the technician arrive?") == "status_question"
    assert turn_kind_from_text("It is the bathroom, not the bedroom") == "correction"
    assert turn_kind_from_text("ok thanks, bye") == "closing"
    assert settle_turn_kind("closing", "okay call me, do not forget me") == "request"
    assert settle_turn_kind("status_question", "any news?") == "status_question"
    assert settle_turn_kind("nonsense", "thank you") == "closing"
    assert answer_from_state(True, "status_question") and not answer_from_state(False, "status_question")
    assert not answer_from_state(True, "request")
    assert is_once_per_case("give_safety_instructions") and not is_once_per_case("reply_guest")
    assert not is_once_per_case("notify_team", "request") and is_once_per_case("notify_team", "status_question")


def test_a_status_question_is_answered_from_the_case_without_a_new_plan_or_greeting(client):
    first = _ask(client, "No hot water in the shower this morning.")
    jobs_before = _case(client, first["case_id"])["jobs"]
    follow = _ask(client, "When will the technician arrive?")
    assert follow["case_id"] == first["case_id"]
    types = [e["type"] for e in _events(client, follow["run_id"])]
    assert "conversation.turn" in types
    assert "step.proposed" not in types and "job.created" not in types
    assert not follow["answer"].startswith(("Thanks", "Hi", "Hello"))
    assert _case(client, first["case_id"])["jobs"] == jobs_before


def test_more_details_do_not_repeat_actions_already_taken_on_the_case(client):
    first = _ask(client, "No hot water in the shower this morning.")
    done = [e for e in _events(client, first["run_id"]) if e["type"] == "step.executed"]
    again = _ask(client, "Also the kitchen tap is only lukewarm.")
    evs = _events(client, again["run_id"])
    executed = [e["payload"]["step"] for e in evs if e["type"] == "step.executed"]
    repeated = {e["payload"]["step"] for e in done} & set(executed) - {"reply_guest"}
    assert not repeated, repeated
    assert not [e for e in evs if e["type"] == "job.created"]


def test_the_conversation_stays_open_until_the_case_is_archived(client):
    first = _ask(client, "No hot water in the shower this morning.")
    cid = first["case_id"]
    act = lambda action: client.post(f"/api/cases/{cid}/action", json={"action": action, "by": "ops"})  # noqa: E731
    assert act("archive").status_code == 409  # resolve first
    assert act("resolve").status_code == 200
    back = _ask(client, "It is cold again, any news?")
    assert back["case_id"] == cid  # a resolved case is still the conversation; the message reopens it
    assert _case(client, cid)["status"] != "resolved"
    act("resolve")
    assert act("archive").json()["status"] == "archived"
    assert _ask(client, "The heating is off in the bedroom.")["case_id"] != cid


def test_a_call_does_not_greet_twice(client):
    out = _ask(client, "No hot water in the shower this morning.", channel="voice")
    assert not out["answer"].startswith(("Thanks", "Hi", "Hello"))
    assert (
        client.post(
            "/api/ask", json={"role": "guest", "reservation_id": SARAH, "text": "hi", "channel": "fax"}
        ).status_code
        == 422
    )
