"""Availability parsing, dispatch and move search."""

from datetime import datetime

import pytest

from spare_key.ops.cases import Board
from spare_key.ops.optimize import dispatch, earliest, parse_availability, plan_moves
from spare_key.ops.scan import morning_check
from spare_key.ops.world import load


@pytest.fixture(scope="module")
def planned():
    w = load()
    b = Board(w)
    b.from_findings(morning_check(w))
    dispatch(b)
    plan_moves(b)
    return w, b


def at(w, s):
    return datetime.fromisoformat(s).replace(tzinfo=w.tz)


def test_parse_night_phone_and_surcharge():
    night = parse_availability("Night phone 23:00 to 07:00, Fri to Sun")
    assert len(night) == 1 and night[0].kind == "on_call" and night[0].days == {5, 6, 7}
    k = parse_availability(
        "Mon to Fri 07:00 to 16:00. Weekend emergency service with surcharge (call out 180 EUR plus hours)."
    )
    assert [x.kind for x in k] == ["shift", "surcharge"]
    assert (
        parse_availability("Mon to Fri. On call this weekend: Sophie")[-1].kind == "shift"
    )  # Sophie is on call, not Jonas


def test_earliest_follows_the_week(planned):
    w, _ = planned
    p = {x["name"]: x for x in w.people}
    assert earliest(w, p["Marek Nowak"], w.snapshot)[0].hour == 23  # night phone starts at 23:00
    assert earliest(w, p["Stefan Huber"], w.snapshot)[0].isoweekday() == 1  # not reachable on weekends
    assert earliest(w, p["Haustechnik Kowalczyk"], w.snapshot)[1] == "surcharge"


def test_nobody_works_two_jobs_at_once(planned):
    _, b = planned
    by = {}
    for c in b.cases:
        for j in c.jobs:
            if j.assignee and j.start:
                by.setdefault(j.assignee, []).append((j.start, j.end))
    for slots in by.values():
        slots.sort()
        assert all(a[1] <= b[0] for a, b in zip(slots, slots[1:], strict=False))


def test_moves_respect_capacity_and_free_dates(planned):
    w, b = planned
    for c in b.cases:
        for j in c.jobs:
            for f in (j.options or {}).get("flats", []):
                r = w.reservations[j.options["reservation_id"]]
                assert w.units[f["unit_id"]]["maxOccupancy"] >= r["guest"]["composition"]["numberOfGuests"]
                others = [
                    x
                    for x in w.in_house(f["unit_id"], at(w, f["from"][:19]), at(w, f["to"][:19]))
                    if x["resourceId"] != r["resourceId"]
                ]
                assert not others, (f, others)


def test_double_booking_moves_the_later_booking_in_the_same_building(planned):
    w, b = planned
    j = next(j for c in b.cases if "double_booking" in c.rules for j in c.jobs if j.options)
    later = max(
        (
            w.reservations[r]
            for c in b.cases
            if "double_booking" in c.rules
            for r in c.reservation_ids
            if w.reservations[r]["unitResourceId"] == "unt-467bd4d4d64f"
        ),
        key=lambda r: r["reservationCreatedAt"],
    )
    assert j.options["reservation_id"] == later["resourceId"]
    assert j.options["flats"][0]["tier_label"].startswith("same building")
