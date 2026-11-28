"""Morning-check rules: they find the hidden problems in the pack, and they follow the data, not IDs."""

import copy

import pytest

from spare_key.ops import scan
from spare_key.ops.world import load


@pytest.fixture(scope="module")
def world():
    return load()


def rules(fs):
    return {f.rule for f in fs}


def titles(fs, rule):
    return [f.title for f in fs if f.rule == rule]


def test_pack_hidden_problems_are_found(world):
    fs = scan.morning_check(world)
    assert any("Robert Kline" in t and "Mei Tanaka" in t for t in titles(fs, "double_booking"))
    assert any("9%" in t and "23:30" in t for t in titles(fs, "lock_battery"))
    assert any("1937" in t and "2580" in t for t in titles(fs, "fact_conflict"))
    assert any("nobody told them" in t for t in titles(fs, "building_outage"))
    assert any("8124#" in t for t in titles(fs, "door_code_change"))
    assert any("washing machine" in t for t in titles(fs, "auto_reply_wrong"))
    assert any("Vodafone Station" in t for t in titles(fs, "stale_knowledge"))
    assert any("Owen Garrity" in t for t in titles(fs, "broken_promise"))
    assert any("Sunday" in t for t in titles(fs, "arrival_access"))
    assert any("Pests" in t and "Mateusz" in t for t in titles(fs, "health_next_guest"))


def test_every_situation_is_touched(world):
    fs = scan.morning_check(world)
    assert {s for f in fs for s in f.situations} == {s["id"] for s in world.situations}


def test_every_finding_has_evidence_from_the_files(world):
    files = {
        "units.json",
        "reservations.json",
        "conversations.json",
        "knowledge.json",
        "people.json",
        "cleaning_and_repairs.json",
        "smart_locks.json",
        "emails.json",
    }
    for f in scan.morning_check(world):
        assert f.evidence, f.title
        assert all(e["source"] in files for e in f.evidence), f.title


def test_waiting_guests_are_only_real_ones(world):
    waiting = {t.split(" (")[0] for t in titles(scan.morning_check(world), "guest_waiting")}
    # closing messages ("Danke, war super!") and bot answers the guest accepted are not waiting
    assert not waiting & {"Reto Brunner", "Lucas Martin", "Marie Lange", "Daniel Okafor", "Rhys Pendlebury"}
    assert {"Markus Hoffmann", "Emma Berger", "Chloé Laurent", "Laura Bianchi", "Henrik Lund"} <= waiting


# ---- the rules follow the data: change a fact, the finding follows it
def test_double_booking_follows_the_dates(world):
    w = copy.deepcopy(world)
    mei = next(r for r in w.reservations.values() if r["guest"]["fullName"] == "Mei Tanaka")
    mei["arrivalDate"] = "2026-12-06"
    assert "double_booking" not in rules(scan.double_bookings(w))


def test_lock_battery_follows_the_level(world):
    w = copy.deepcopy(world)
    for d in w.devices.values():
        if d.get("batteryLevel") is not None:
            d["batteryLevel"] = scan.POLICY["lock_battery_low_pct"] + 1
    assert scan.lock_batteries(w) == []
    target = next(d for d in w.devices.values() if d["name"] == "Hofgarten Top 3")
    target["batteryLevel"] = 5
    assert [f.title.split(" lock")[0] for f in scan.lock_batteries(w)] == ["Hofgarten Top 3"]


def test_renamed_ids_change_nothing(world):
    """No rule keys on an ID: give one unit a new ID everywhere and the findings are the same."""
    w = copy.deepcopy(world)
    old, new = "unt-04d1cfc2733a", "unt-000000000001"
    w.units[new] = w.units.pop(old)
    w.units[new]["resourceId"] = new
    for r in w.reservations.values():
        if r["unitResourceId"] == old:
            r["unitResourceId"] = new
    for j in w.jobs:
        if j["unitResourceId"] == old:
            j["unitResourceId"] = new
    for k in w.knowledge:
        for lk in k["links"]:
            if lk["resourceId"] == old:
                lk["resourceId"] = new
    w.situations = []
    before = sorted(f.title for f in scan.morning_check(copy.deepcopy(world)))
    after = sorted(f.title for f in scan.morning_check(w))
    assert before == after


def test_email_linking_uses_the_address(world):
    w = copy.deepcopy(world)
    e = next(x for x in w.emails if "Vorderhaus" in x["subject"])
    prop, units = scan.link_email(w, e)
    assert prop["profile"]["name"] == "Lindenhof"
    assert {u["profile"]["unitNumber"] for u in units} == {"11", "21"}  # front building only
    e["body"] = e["body"].replace("Lindenhofer Str. 38", "Musterweg 1")
    e["subject"] = "Wartungsarbeiten Heizung"
    assert scan.link_email(w, e)[0] is None


def test_acknowledgements_need_no_answer():
    from spare_key.ops.lexicon import is_ack

    assert is_ack("Danke, war super!") and is_ack("Got the keys at the kiosk, all good.")
    assert not is_ack("Thanks, but the heating is still cold") and not is_ack("Danke, aber geht das?")
