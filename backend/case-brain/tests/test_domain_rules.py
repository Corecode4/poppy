"""Pure domain rules: no store, no graph, no network."""

from datetime import datetime

from case_brain.domain.events import Event
from case_brain.domain.money import ticket_money
from case_brain.domain.priority import decide_priority
from case_brain.domain.reply_review import leaks_contact_data
from case_brain.domain.schedule import next_update, when_text


def ev(type_: str, **payload) -> Event:
    return Event(0, "e", "2026-11-28T10:00:00+00:00", type_, "case-1", "run", "test", "", payload, [])


def test_priority_is_only_ever_raised_and_names_its_source():
    prio, why = decide_priority(
        "wifi", "the wifi is slow", jev_urgency="P4", triage_urgency="P4", vulnerable_guest=False
    )
    assert prio != "P1" and "triage" not in why, "lower suggestions never lower the playbook priority"
    prio, why = decide_priority(
        "heating_hot_water", "no heating", jev_urgency=None, triage_urgency=None, vulnerable_guest=True
    )
    assert prio == "P1" and "vulnerable" in why
    prio, why = decide_priority(
        "wifi", "slow", jev_urgency=None, triage_urgency="P1", vulnerable_guest=False, triage_reasoning="guest works"
    )
    assert prio == "P1" and why.startswith("P1 from triage")


def test_disrupted_jobs_release_their_money_and_compensation_counts():
    events = [
        ev("budget.set", budget_eur=400),
        ev("job.created", job_id="job-sk-1", est_cost_eur=300),
        ev("job.disrupted", job_id="job-sk-1"),
        ev("job.created", job_id="job-sk-2", est_cost_eur=120),
        ev("step.executed", step="propose_compensation", args={"amount_eur": 50}),
    ]
    assert ticket_money(events, default_budget=200) == (400.0, 170.0)
    assert ticket_money([], default_budget=200) == (200.0, 0.0)


def test_guest_updates_stay_inside_the_communication_shift():
    late = datetime(2026, 11, 28, 22, 50)
    assert next_update("P1", late) == datetime(2026, 11, 29, 7, 30)
    assert next_update("P2", datetime(2026, 11, 28, 10, 0)) == datetime(2026, 11, 28, 11, 0)
    assert when_text(datetime(2026, 11, 29, 7, 30), late, "de") == "morgen 07:30"


def test_leak_filter_catches_contact_data_and_codes_but_not_times():
    assert leaks_contact_data("Call +49 170 1234567")
    assert leaks_contact_data("Mail ops@example.com")
    assert leaks_contact_data("Your door code is 4711")
    assert not leaks_contact_data("The technician arrives at 16:00.")
