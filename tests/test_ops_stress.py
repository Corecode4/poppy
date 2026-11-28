"""Stress scenarios and the cost model.

Copies are clean, every cost line has a basis, and the plan's effect is measured.
"""

from spare_key.ops.costs import account, load_costs, totals
from spare_key.ops.replay import replay
from spare_key.ops.scan import morning_check
from spare_key.ops.scenarios import cold_weekend, extra_staff, scale, staff_out
from spare_key.ops.world import build, load


def test_scale_copies_everything_with_unique_ids():
    w = build(scale(3))
    base = load()
    assert len(w.units) == 3 * len(base.units) and len(w.reservations) == 3 * len(base.reservations)
    assert len(morning_check(w)) == 3 * len(morning_check(base))  # each copy finds the same problems


def test_copied_emails_link_to_their_own_copy():
    from spare_key.ops.scan import link_email

    w = build(scale(2))
    props = {link_email(w, e)[0]["resourceId"] for e in w.emails if link_email(w, e)[0]}
    assert len(props) == 2 * len(
        {
            link_email(base_w, e)[0]["resourceId"]
            for base_w in [load()]
            for e in base_w.emails
            if link_email(base_w, e)[0]
        }
    )


def test_staff_and_weather_change_the_plan():
    sick = build(staff_out(["Lena Hartmann"]))
    pb, _ = replay(sick, plan=True)
    assert all(j.assignee != "Lena Hartmann" for c in pb.cases for j in c.jobs)
    assert len(morning_check(build(cold_weekend()))) > len(morning_check(load()))
    more = build(extra_staff(1))
    assert sum(p["name"].endswith("extra 1") for p in more.people) == 4


def test_every_cost_line_has_a_basis_and_the_plan_saves_damage():
    w, C = load(), load_costs()
    pb, prec = replay(w, plan=True)
    nb, nrec = replay(w, plan=False)
    lines = account(w, pb, prec, "M4 cascade: cheap read, mid draft, strong if urgent", C, plan=True)
    assert lines and all(lk.basis for lk in lines)
    no, yes = totals(account(w, pb, nrec, None, C, plan=False, reply_board=nb)), totals(lines)
    assert no.get("damage", 0) > 0 and yes.get("damage", 0) == 0
    assert yes["ai"] > 0 and yes["tokens_in"] > 0
