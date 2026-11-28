"""Regression tests for the fixes on feat/case-brain-ops. Each one fails on feat/case-brain-agent."""

from datetime import datetime

from spare_key import detectors
from spare_key.brain import leaks
from spare_key.data import pack

ANNA = "rsv-3eeb36b503f1"  # Lindenhof Loft 31, back building (own boiler), son of 2
SARAH = "rsv-03585cf0370c"  # Lindenhof Balcony 21, front building (central heating)
CARLOS = "rsv-7d4f21c4d58c"  # Kanalblick Loft, washing machine out of order
HENRIK = "rsv-c3c3c18f9dec"  # Kanalblick 1.2, router replaced on 15 Nov
OWEN = "rsv-4008fed7aa7f"  # Loft 31 two weeks ago, promised a gesture
DANIEL = "rsv-198d6c3f0eda"  # Lindenhof Studio 11, arrives tonight


def _unit(rid: str) -> str:
    return pack().reservations[rid]["unitResourceId"]


def test_agents_see_the_party_size():
    view = pack().reservation_view(ANNA)
    assert (view["guests"], view["adults"], view["children"]) == (3, 2, 1)
    assert "2 years old" in view["guestNotes"]


def test_mailbox_reaches_the_right_building_only():
    back = [f.payload["subject"] for f in detectors.building_emails(pack(), _unit(ANNA), "heating_hot_water")]
    front = [f.payload["subject"] for f in detectors.building_emails(pack(), _unit(SARAH), "heating_hot_water")]
    assert back == ["Angebot Gastherme Lindenhofer Str. 38, HH 3. OG"]  # the boiler quote for this flat only
    assert front == ["WG: Wartungsarbeiten Heizung Vorderhaus"]  # the front building's heating works only


def test_repeat_failures_use_the_case_type_words():
    machine = detectors.repeat_failures(pack(), _unit(CARLOS), "broken_item")
    assert {j["name"] for j in machine} >= {"Washing machine does not spin"}
    mould = detectors.repeat_failures(pack(), _unit("rsv-02979f46a940"), "safety")
    assert any("mould" in j["name"].lower() for j in mould)


def test_leak_filter_blocks_codes_and_contacts_not_dates_or_prices():
    assert leaks("Your keybox code is 1937, see you soon") != []
    assert leaks("Write to ops@arbio.example or call +49 30 1234 5678") != []
    assert leaks("We update you on Saturday 28.11.2026. The new boiler costs 4380 EUR, 12047 Berlin.") == []


def test_outdated_knowledge_is_flagged_and_ranked_last():
    hits = pack().knowledge_for("internet is down, restart the router", [_unit(HENRIK)])
    router = [k for k in pack().knowledge_for("Vodafone Station router internet", [_unit(HENRIK)]) if k["stale"]]
    assert router and "FRITZ!Box" in router[0]["stale"]
    assert not hits[0]["stale"]


def test_chat_history_detectors():
    promised = detectors.auto_reply_conflicts(pack(), CARLOS, _unit(CARLOS))
    assert promised and promised[0].payload["amenity"] == "Washing machine"
    broken = detectors.broken_promises(pack(), OWEN, datetime.fromisoformat("2026-11-28T10:00:00+01:00"))
    assert broken and broken[0].payload["by"] == "Tomás Ribeiro"
    chat = pack().conversation_view(CARLOS, last=50)
    assert not any("4471" in m["text"] for m in chat)  # the building door code never reaches an agent


def test_message_time_drives_night_and_due_times(client):
    late = client.post(
        "/api/ask",
        json={
            "role": "guest",
            "reservation_id": DANIEL,
            "text": "The door of the apartment does not open, the keypad blinks red",
            "at": "2026-11-28T23:47:00+01:00",
        },
    ).json()
    # the update time follows the message time (23:47), moved into Guest Communication's shift (07:00-23:00);
    # from the 10:00 snapshot it would have been "today 11:00"
    assert "07:30" in late["answer"] and "11:00" not in late["answer"], late["answer"]
    case = next(c for c in client.get("/api/cases").json() if c["id"] == late["case_id"])
    assert any(j["category"] == "access" for j in case["jobs"])
    bad = client.post(
        "/api/ask", json={"role": "guest", "reservation_id": DANIEL, "text": "hi there", "at": "2026-11-28T23:47"}
    )
    assert bad.status_code == 422  # a time without a timezone is rejected


def test_template_reply_names_each_kind_of_step_once():
    from spare_key.agents import fallback_reply

    reply = fallback_reply("en", "Daniel", ["create_job", "create_job", "reply_guest"], "tomorrow 07:30")
    assert reply.count("A technician request is open.") == 1, reply
