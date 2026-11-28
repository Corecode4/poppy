"""Morning check through the API, and the new MCP tools."""

import json
import re

from spare_key import tools_impl as t

DANIEL = "rsv-198d6c3f0eda"
ROBERT = "rsv-e4c67947410e"  # Kanalblick 1.2, booked twice for 4-5 Dec
MOREAU = "rsv-02979f46a940"  # family of 4, mould, Berlin


def test_morning_check_opens_cases_with_assigned_jobs_before_anyone_writes(client):
    res = client.post("/api/morning-check").json()
    assert res["cases"] >= 15 and res["jobs"] >= 50 and res["people"] >= 6
    cases = client.get("/api/cases").json()
    lock = next(c for c in cases if any("lock batteries" in j["title"] for j in c["jobs"]))
    assert lock["priority"] == "P1" and lock["case_type"] == "access"
    battery = next(j for j in lock["jobs"] if "lock batteries" in j["title"])
    assert battery["assignee"] == "Sophie Wendt" and battery["start"] < "2026-11-28T15:00"  # before Daniel arrives
    flats = {f["flat"] for c in cases for j in c["jobs"] for f in (j.get("move_options") or [])}
    assert {"Kanalblick Loft", "Hofgarten Penthouse"} <= flats  # the double booking and the bed-bug flat
    assert client.post("/api/morning-check").json().get("skipped")  # no duplicate cases on a second click


def test_morning_check_never_shows_codes(client):
    client.post("/api/morning-check")
    blob = json.dumps(client.get("/api/events").json())
    for code in ("1937", "2580", "4471", "8124"):  # keybox, building door and the new December code
        # as a number on its own: random hex ids such as "e8d6382580a2" may contain the digits by chance
        assert not re.search(rf"(?<![0-9A-Za-z]){code}(?![0-9A-Za-z])", blob), code


def test_who_can_act_reads_the_shift_text():
    assert [p["name"] for p in t.who_can_act("property_management_de")["now"]] == ["Sophie Wendt"]
    assert t.who_can_act("guest_experience")["now"] == []  # nobody decides compensation on the weekend
    night = t.who_can_act("guest_comm_de_at", "2026-11-28T23:47:00+01:00")
    assert [p["name"] for p in night["now"]] == ["Marek Nowak"]
    assert "Marek Nowak" not in [p["name"] for p in night["next"]]


def test_free_flats_follow_arbios_order():
    robert = t.free_flats(ROBERT)["flats"]
    assert robert and robert[0]["flat"] == "Kanalblick Loft" and robert[0]["how"].startswith("same building")
    assert t.free_flats(MOREAU)["flats"] == []  # no Berlin flat for four is free: hotel or free cancellation
