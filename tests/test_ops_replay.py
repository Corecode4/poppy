"""Replay of the day: events land in the right case, and the 10:00 plan changes the conditional outcomes."""

import pytest

from spare_key.ops.cases import Board
from spare_key.ops.replay import events, replay, summary
from spare_key.ops.scan import morning_check
from spare_key.ops.world import load


@pytest.fixture(scope="module")
def world():
    return load()


@pytest.fixture(scope="module")
def runs(world):
    return {plan: replay(world, plan=plan) for plan in (False, True)}


def test_all_events_are_replayed_in_time_order(world, runs):
    _, recs = runs[True]
    assert len(recs) == sum(len(s["whatCanStillHappen"]) for s in world.situations)
    assert [r.at for r in recs] == sorted(r.at for r in recs)


def test_without_a_plan_every_bad_outcome_happens(runs):
    s = summary(runs[False][1])
    assert s["bad_outcomes_happened"] == s["bad_outcomes_possible"] > 0
    assert s["landed_in_planned_case"] == 0


def test_with_the_plan_bad_outcomes_are_prevented_by_named_jobs(runs):
    board, recs = runs[True]
    jobs = {j.id: j for c in board.cases for j in c.jobs}
    for r in recs:
        if r.condition == "if_not_done":
            assert not r.happened and r.covered_by, r.text
            assert all(
                (jobs[j].end or jobs[j].due) <= r.at for j in r.covered_by
            )  # finished in the dispatch plan before the event


def test_daniels_night_lands_in_the_lock_case(runs):
    board, recs = runs[True]
    door = next(r for r in recs if "does not open" in r.text)
    case = next(c for c in board.cases if c.id == door.case_id)
    assert "lock_battery" in case.rules and door.silent and door.lead_hours > 12


def test_silent_findings_are_real_problems_only(runs):
    _, recs = runs[True]
    silent = [r for r in recs if r.silent]
    assert silent and not any("opened with" in r.text for r in silent)  # a normal door opening is no problem
    assert not any("hotel" in r.text and "keys on the table" in r.text for r in silent)


def test_a_case_closes_only_when_fixed_and_told(world):
    b = Board(world)
    b.from_findings(morning_check(world))
    c = next(c for c in b.cases if "lock_battery" in c.rules)
    t = world.snapshot
    assert not b.try_close(c, t)[0]
    for j in list(c.jobs):
        b.finish_job(c, j.id, t)
    assert b.try_close(c, t) == (False, "fix not confirmed")
    b.confirm_fix(c, t, "guest inside, lock works")
    assert b.try_close(c, t) == (False, "guest not told")
    b.tell_guest(c, t, "All set", "Guest Communication")
    assert b.try_close(c, t)[0] and c.status == "closed"


def test_events_carry_their_situation(world):
    assert all(e["situation"] and e["at"] for e in events(world))
