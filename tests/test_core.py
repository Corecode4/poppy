"""Behaviour of the deterministic core: data, playbook guards, detectors, events, projection."""

from datetime import UTC, datetime, timedelta

from spare_key import detectors
from spare_key.classifier import keyword_classify
from spare_key.data import pack
from spare_key.events import EventStore, current, project
from spare_key.playbook import guard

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
