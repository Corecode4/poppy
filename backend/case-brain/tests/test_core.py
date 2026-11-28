"""Behaviour of the deterministic core: data, playbook guards, detectors, events, projection."""

from datetime import UTC, datetime, timedelta

from case_brain.agents.classifier import keyword_classify
from case_brain.application import detectors
from case_brain.domain.case import current, project
from case_brain.domain.playbook import guard
from case_brain.infrastructure.data_pack import pack
from case_brain.infrastructure.event_store import EventStore

LOFT_31 = "unt-a80ad179fd0b"
STUDIO_11 = "unt-04d1cfc2733a"
KANALBLICK_LOFT = "unt-01c572fed84c"
KANALBLICK_12 = "unt-467bd4d4d64f"


def test_hierarchy_resolves_unit_to_city():
    layers = [n["layer"] for n in pack().chain(STUDIO_11)]
    assert layers == ["unit", "building", "property", "city"]


def test_guest_views_drop_contact_data():
    view = pack().reservation_view("rsv-3eeb36b503f1")
    assert view["guestFirstName"] == "Anna"
    assert "email" not in str(view).lower() and "phone" not in str(view).lower()


def test_guard_blocks_steps_outside_the_playbook_and_money_above_limit():
    assert not guard("propose_relocation", "question", {}).allowed
    assert not guard("propose_compensation", "heating_hot_water", {"amount_eur": 180}).allowed
    assert guard("propose_compensation", "heating_hot_water", {"amount_eur": 30}).allowed
    assert guard("create_job", "heating_hot_water", {}).allowed


def test_keyword_classifier_handles_german_and_italian():
    assert keyword_classify("Die Heizung ist kalt und kein Warmwasser").case_type == "heating_hot_water"
    assert keyword_classify("Non funziona la chiave della porta").case_type == "access"


def test_lock_battery_detector_finds_lindenhof_11():
    found = detectors.low_lock_battery(pack(), STUDIO_11)
    assert any(f.payload["battery"] == 9 for f in found)


def test_amenity_conflict_for_out_of_order_washing_machine():
    found = detectors.amenity_conflicts(pack(), KANALBLICK_LOFT, "Where is the washing machine?")
    assert found and found[0].payload["status"] != "operational"


def test_double_booking_detector_flags_kanalblick_12():
    found = detectors.double_bookings(pack(), KANALBLICK_12)
    assert any({"rsv-e4c67947410e", "rsv-35d51096e409"} <= set(f.refs) for f in found)


def test_projection_follows_events(tmp_path):
    store = EventStore(tmp_path / "e.sqlite")
    store.append(
        "case.opened",
        run_id="r",
        actor="t",
        summary="open",
        case_id="case-1",
        payload={"case_type": "heating_hot_water", "priority": "P2", "reservation_id": "rsv-x"},
    )
    store.append(
        "scope.widened",
        run_id="r",
        actor="t",
        summary="widen",
        case_id="case-1",
        payload={"to": "building", "scope_id": "bld-1", "cases": ["case-1", "case-2"]},
    )
    store.append("job.created", run_id="r", actor="t", summary="job", case_id="case-1", payload={"job_id": "j"})
    view = current("case-1", store.list())
    assert (view.scope, view.status, len(view.jobs)) == ("building", "triaged", 1)
    assert [s["view"]["scope"] for s in project("case-1", store.list())] == [
        "reservation",
        "building",
        "building",
    ]


def test_same_building_window():
    now = datetime.now(UTC)
    cases = [
        {
            "case_id": "a",
            "building_id": "b",
            "case_type": "heating_hot_water",
            "opened_at": (now - timedelta(minutes=40)).isoformat(),
        },
        {
            "case_id": "old",
            "building_id": "b",
            "case_type": "heating_hot_water",
            "opened_at": (now - timedelta(minutes=200)).isoformat(),
        },
    ]
    hits = detectors.same_building_cases(cases, "b", "heating_hot_water", now, 90)
    assert [c["case_id"] for c in hits] == ["a"]


def test_jev_decision_is_parsed_and_refusals_fall_through(monkeypatch):
    """Jev via OpenRouter's Decisions API: a typed choice is used; a refusal is 'not answered'."""
    from dataclasses import replace

    import httpx

    from case_brain.agents import classifier

    monkeypatch.setattr(classifier, "SETTINGS", replace(classifier.SETTINGS, openrouter_api_key="test-key"))
    seen = {}

    def answer(request: httpx.Request) -> httpx.Response:
        seen["body"] = request.read().decode()
        return httpx.Response(
            200,
            json={
                "answers": {
                    "case_type": {
                        "type": "choice",
                        "choice": "heating_hot_water",
                        "confidence": 0.93,
                        "probabilities": {"heating_hot_water": 0.93, "safety": 0.05, "question": 0.02},
                    },
                    "urgency": {"type": "choice", "choice": "P1", "confidence": 0.8, "probabilities": {"P1": 0.8}},
                }
            },
        )

    cat = classifier.jev_classify("No heating, my toddler is cold", httpx.Client(transport=httpx.MockTransport(answer)))
    assert (cat.case_type, cat.urgency, cat.method, cat.runner_up) == ("heating_hot_water", "P1", "jev", "safety")
    assert '"questions"' in seen["body"] and '"typesafe/jev-1.13"' in seen["body"]

    def refuse(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"answers": {"case_type": {"type": "refusal"}}})

    assert classifier.jev_classify("x", httpx.Client(transport=httpx.MockTransport(refuse))) is None

    def down(request: httpx.Request) -> httpx.Response:
        return httpx.Response(502, json={"error": {"code": 502, "message": "upstream"}})

    assert classifier.jev_classify("x", httpx.Client(transport=httpx.MockTransport(down))) is None


def test_required_steps_are_added_when_the_planner_omits_them():
    from case_brain.agents.schemas import Plan, PlannedStep
    from case_brain.application.pipeline import planning

    emitted = []
    plan = Plan(steps=[PlannedStep(step="offer_heater", why="cold room")], summary="heater only")
    out = planning.with_required_steps(
        plan, "heating_hot_water", "property_management", lambda *a, **k: emitted.append(a)
    )
    assert [s.step for s in out.steps] == ["create_job", "offer_heater", "reply_guest"]
    assert out.steps[0].team == "property_management"
    assert emitted and emitted[0][0] == "plan.amended"


def test_planner_lock_job_is_adopted_not_duplicated():
    from case_brain.agents.schemas import Plan, PlannedStep
    from case_brain.application.pipeline import planning

    plan = Plan(
        steps=[
            PlannedStep(step="create_job", job_title="Replace smart lock battery", why="9% battery"),
            PlannedStep(step="reply_guest", why="tell the guest"),
        ],
        summary="lock",
    )
    alerts = [{"lock_id": "sml-a8eb8ee4c426", "battery": 9, "tonight": True}]
    out = planning.with_lock_job(plan, alerts, {"sml-a8eb8ee4c426": "lock"}, lambda *a, **k: None)
    jobs = [s for s in out.steps if s.step == "create_job"]
    assert len(jobs) == 1 and jobs[0].category == "lock_battery" and "sml-a8eb8ee4c426" in jobs[0].refs
