"""Reply review, ticket budget and vendor search, vendor drop-outs, memory compaction, golden eval, janitor policy."""

from datetime import datetime

ANNA_LOFT_31 = "rsv-3eeb36b503f1"  # Berlin, heating (S01)
HENRIK_KANALBLICK = "rsv-c3c3c18f9dec"  # Berlin, during stay
SATURDAY_10 = datetime.fromisoformat("2026-11-28T10:00:00+01:00")


def test_reviewer_flags_invented_time_and_unbacked_promise():
    from case_brain.domain.reply_review import check

    facts = "create_job: boiler F.28\nnext update to the guest: today 10:30"
    bad = check("We will update you on Saturday at 18:00, a technician is coming.", facts, executed=[])
    kinds = {c.kind for c in bad.unsupported}
    assert not bad.ok and {"time", "day", "commitment"} <= kinds
    good = check("A technician is booked. We'll update you by today 10:30.", facts, executed=["create_job"])
    assert good.ok, good.unsupported
    # a guest asking for a technician is not evidence that one is coming
    asked = check("Our technician is coming.", "guest: is a technician coming?", [], facts_only="")
    assert not asked.ok


def test_reviewer_understands_other_languages_and_formats():
    from case_brain.domain.reply_review import check

    assert not check("Wir melden uns bis Samstag 18 Uhr.", "next update: today 10:30", []).ok
    assert check("Wir melden uns bis heute 10:30.", "next update: today 10:30", []).ok
    assert not check("Un technicien passera à 6pm.", "nothing", ["create_job"]).ok


def test_vendor_search_respects_budget_and_priority():
    from case_brain.domain.vendors import search

    fast, _ = search("heating_hot_water", "Berlin", SATURDAY_10, priority="P1", budget_left=500)
    assert fast.vendor_id == "notdienst-berlin"  # P1: earliest arrival that fits
    cheaper, _ = search("heating_hot_water", "Berlin", SATURDAY_10, priority="P1", budget_left=350)
    assert cheaper.vendor_id == "haustechnik-kowalczyk" and cheaper.est_cost_eur == 330  # 180 weekend + 2h
    none, opts = search(
        "heating_hot_water", "Berlin", SATURDAY_10, priority="P1", budget_left=350, exclude={"haustechnik-kowalczyk"}
    )
    assert none is None and any(o.why == "dropped out" for o in opts)
    p3, _ = search("broken_item", "Berlin", SATURDAY_10, priority="P3", budget_left=200)
    assert p3.vendor_id == "elektroblitz-berlin"  # P3: cheapest first


def test_small_budget_blocks_the_job_and_asks_a_human(client):
    r = client.post(
        "/api/ask",
        json={
            "reservation_id": HENRIK_KANALBLICK,
            "text": "The washing machine is broken, water inside.",
            "budget_eur": 100,
        },
    ).json()
    events = client.get(f"/api/events?run_id={r['run_id']}").json()
    blocked = [e for e in events if e["type"] == "guard.blocked" and e["payload"].get("step") == "create_job"]
    assert blocked and "budget" in blocked[0]["payload"]["reason"]
    assert not [e for e in events if e["type"] == "job.created"]
    ticket = next(t for t in client.get("/api/tickets").json()["tickets"] if t["id"] == r["case_id"])
    assert ticket["state"] == "needs_human" and ticket["budget_eur"] == 100 and ticket["committed_eur"] == 0
    assert (
        client.post(
            "/api/ask", json={"reservation_id": HENRIK_KANALBLICK, "text": "x" * 3, "budget_eur": -5}
        ).status_code
        == 422
    )


def test_vendor_drop_out_books_an_alternative_tells_supervisor_and_guest(client):
    r = client.post(
        "/api/ask",
        json={"reservation_id": ANNA_LOFT_31, "text": "The heating is broken, F.28, it is cold.", "budget_eur": 800},
    ).json()
    job = next(
        e["payload"] for e in client.get(f"/api/events?run_id={r['run_id']}").json() if e["type"] == "job.created"
    )
    assert job["vendor_id"] and job["est_cost_eur"] > 0
    d = client.post(f"/api/jobs/{job['job_id']}/disruption", json={"kind": "sick", "note": "called in sick"})
    assert d.status_code == 200
    events = client.get(f"/api/events?run_id={d.json()['run_id']}").json()
    types = [e["type"] for e in events]
    assert {"job.disrupted", "vendor.search", "supervisor.notified", "reply.reviewed", "reply.sent"} <= set(types)
    new = next(e["payload"] for e in events if e["type"] == "job.created")
    assert new["replaces"] == job["job_id"] and new["vendor_id"] != job["vendor_id"]
    ticket = next(t for t in client.get("/api/tickets").json()["tickets"] if t["id"] == r["case_id"])
    assert ticket["disruptions"] == 1 and ticket["committed_eur"] == new["est_cost_eur"]
    assert client.post("/api/jobs/job-sk-000000/disruption", json={"kind": "sick"}).status_code == 404
    assert client.post(f"/api/jobs/{job['job_id']}/disruption", json={"kind": "on_fire"}).status_code == 422


def test_drop_out_without_affordable_alternative_needs_a_human(client):
    r = client.post(
        "/api/ask",
        json={"reservation_id": ANNA_LOFT_31, "text": "The heating is broken, F.28, it is cold.", "budget_eur": 350},
    ).json()
    job = next(
        e["payload"] for e in client.get(f"/api/events?run_id={r['run_id']}").json() if e["type"] == "job.created"
    )
    d = client.post(f"/api/jobs/{job['job_id']}/disruption", json={"kind": "cancelled"}).json()
    events = client.get(f"/api/events?run_id={d['run_id']}").json()
    sup = next(e["payload"] for e in events if e["type"] == "supervisor.notified")
    assert sup["needs_decision"] is True and "budget" in sup["reason"]
    assert "technician" not in d["answer"].lower() or "arrives" not in d["answer"].lower()
    ticket = next(t for t in client.get("/api/tickets").json()["tickets"] if t["id"] == r["case_id"])
    assert ticket["state"] == "needs_human"
    budget = client.post(f"/api/cases/{r['case_id']}/budget", json={"amount_eur": 900, "by": "ops"}).json()
    assert budget["budget_eur"] == 900


def test_every_reply_is_reviewed_and_the_update_time_is_grounded(client):
    r = client.post("/api/ask", json={"reservation_id": ANNA_LOFT_31, "text": "No heating, it is cold."}).json()
    events = client.get(f"/api/events?run_id={r['run_id']}").json()
    review = next(e["payload"] for e in events if e["type"] == "reply.reviewed")
    assert review["unsupported_after"] == []
    assert "18:00" not in r["answer"] and "today" in r["answer"]


def test_memory_compaction_replaces_old_lines_with_a_summary(client):
    from case_brain.application import memory

    store = client.app.state.store
    for i in range(4):
        client.post("/api/ask", json={"reservation_id": ANNA_LOFT_31, "text": f"Still cold, message {i}."})
    done = memory.compact(store, after=6, keep=3)
    assert any(d["reservation_id"] == ANNA_LOFT_31 for d in done)
    mem = memory.load(ANNA_LOFT_31, store, [])
    assert mem.lines[0].source == "compact" and len(mem.lines) == 4
    assert memory.compact(store, after=6, keep=3) == []  # idempotent until new lines arrive


def test_golden_eval_scores_and_flags_low_runs(client):
    assert client.post("/api/eval/run", json={"case_ids": ["G99"]}).status_code == 422
    out = client.post("/api/eval/run", json={"case_ids": ["G05", "G12"], "wait": True, "publish": False}).json()
    assert out["cases"] == 2 and 0 <= out["score"] <= 1
    g12 = next(r for r in out["results"] if r["id"] == "G12")
    assert g12["checks"]["blocked:create_job"] and g12["checks"]["within_budget"]
    assert set(out["metrics"]) >= {"grounded", "decisions_backed"}
    latest = client.get("/api/eval/latest").json()
    assert latest["latest"]["score"] == out["score"] and latest["history"]
    # evals run on their own store: the live ticket board is untouched
    assert client.get("/api/tickets").json()["kpis"]["open"] == 0


def test_score_case_catches_a_bad_reply():
    from case_brain.application.evals import score_case

    case = {"expect": {"reply_must_not": ["18[:.]00"], "reply_mentions_any": ["wir"]}}
    checks = score_case(case, [], [], ["We will come on Saturday at 18:00."])
    assert checks["reply_must_not[0]"] is False and checks["reply_mentions_any"] is False


def test_janitor_policy_and_disabled_graph(client):
    from case_brain.application.janitor import policy

    assert policy({"rule": "superseded_fact"})[0] == "prune"
    assert policy({"rule": "idle_open_case"})[0] == "keep"
    assert client.post("/api/graph/janitor", json={"dry_run": True}).status_code == 503
