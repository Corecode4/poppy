"""Reasoning profiles, the Jev fast path and the inference metrics (no model calls)."""

import pytest

from case_brain.agents import models
from case_brain.agents.classifier import Category
from case_brain.application.inference_metrics import inference_report
from case_brain.application.pipeline import triage
from case_brain.domain import reasoning
from case_brain.domain.guardrails import RunBudget, scaled
from case_brain.domain.inference import percentile, summary, tokens_per_second
from case_brain.infrastructure.event_store import EventStore
from case_brain.infrastructure.guardrail_store import guardrails


def test_every_profile_is_valid_and_balanced_plans_and_reads_photos_on_the_main_model():
    known = reasoning.profiles()
    assert {"rules", "fast", "balanced", "standard", "deep"} <= set(known)
    assert reasoning.default_profile() == "balanced"
    for p in known.values():
        assert set(p.agents) <= set(reasoning.AGENTS)
    b = known["balanced"]
    main = [a for a in reasoning.AGENTS if b.choice(a).tier == "main"]
    assert main == ["planner_agent", "vision_agent"]
    assert all(c.tier == "fast" for c in known["fast"].agents.values())
    assert not known["rules"].llm


def test_models_resolve_from_the_tier_and_an_override_wins():
    b = reasoning.profiles()["balanced"]
    kw = {"fast_model": "lite", "main_model": "flash"}
    assert reasoning.resolve(b, "investigator_agent", overrides={}, **kw) == "lite"
    assert reasoning.resolve(b, "planner_agent", overrides={}, **kw) == "flash"
    over = reasoning.parse_overrides("planner_agent=lite, writer_agent=flash")
    assert reasoning.resolve(b, "planner_agent", overrides=over, **kw) == "lite"
    with pytest.raises(ValueError):
        reasoning.parse_overrides("chef_agent=flash")
    with pytest.raises(ValueError):
        reasoning.parse_overrides("planner_agent=")


def test_deep_thinking_scales_the_run_limits_and_timeouts():
    rails = guardrails()
    deep = scaled(rails, time_scale=2.0, cost_scale=3.0)
    assert deep.run.max_seconds == min(600, rails.run.max_seconds * 2)
    assert deep.run.max_cost_usd == pytest.approx(min(10, rails.run.max_cost_usd * 3))
    assert deep.agent_timeout_seconds["planner_agent"] == rails.agent_timeout_seconds["planner_agent"] * 2
    assert scaled(rails) is rails


def test_throughput_and_percentiles():
    assert tokens_per_second(100, 50, 3.0) == 50.0
    assert tokens_per_second(100, 0, 0) == 0.0
    assert percentile([1, 2, 3, 4, 100], 50) == 3 and percentile([1, 2, 3, 4, 100], 95) == 100
    assert summary([])["count"] == 0
    s = summary([1.0, 3.0])
    assert s["mean"] == 2.0 and s["max"] == 3.0


def test_the_run_meter_reports_model_time_throughput_and_stages():
    b = RunBudget(guardrails())
    b.add(
        "investigator_agent",
        "gemini-flash-lite-latest",
        inp=9000,
        out=300,
        think=100,
        tools=4,
        seconds=3.0,
        model_seconds=2.0,
        llm_calls=3,
    )
    b.record_stage("investigate", 3.1)
    m = b.meter()
    agent = m["by_agent"][0]
    assert agent["llm_calls"] == 3 and agent["model_seconds"] == 2.0 and agent["tokens_per_second"] == 200.0
    assert m["stages"] == {"investigate": 3.1} and m["llm_calls"] == 3


def _cat(conf: float, method: str = "jev", case_type: str = "heating_hot_water", urgency: str | None = "P2"):
    return Category(case_type, conf, method, 180.0, None, urgency)


def test_the_jev_fast_path_only_skips_triage_for_a_confident_first_message(monkeypatch):
    monkeypatch.setattr(models, "profile", lambda: reasoning.profiles()["balanced"])
    assert triage.jev_fast_path(_cat(0.95), [])
    assert not triage.jev_fast_path(_cat(0.6), [])  # not sure enough
    assert not triage.jev_fast_path(_cat(0.95), [{"case_id": "case-1"}])  # may continue an open case
    assert not triage.jev_fast_path(_cat(0.95, method="embedding"), [])  # only Jev's typed decision
    assert not triage.jev_fast_path(_cat(0.95, case_type="question"), [])
    assert not triage.jev_fast_path(_cat(0.95, urgency=None), [])
    monkeypatch.setattr(models, "profile", lambda: reasoning.profiles()["standard"])
    assert not triage.jev_fast_path(_cat(0.95), [])  # the profile does not allow it


def test_the_inference_report_aggregates_runs_agents_stages_and_the_fast_path(tmp_path):
    store = EventStore(tmp_path / "m.sqlite")
    for i, (seconds, actor) in enumerate([(4.0, "triage(jev)"), (8.0, "triage_agent")]):
        run = f"run{i}"
        store.append("agent.output", run_id=run, actor=actor, summary="t", payload={})
        store.append(
            "usage.recorded",
            run_id=run,
            actor="meter",
            summary="u",
            payload={
                "agent": "planner_agent",
                "model": "gemini-flash-latest",
                "input_tokens": 2000,
                "output_tokens": 200,
                "thinking_tokens": 100,
                "seconds": seconds - 1,
                "model_seconds": seconds - 1,
                "llm_calls": 1,
                "first_response_ms": 900,
            },
        )
        store.append(
            "run.completed",
            run_id=run,
            actor="brain",
            summary="done",
            payload={
                "duration_ms": seconds * 1000,
                "mode": "case",
                "reasoning": "balanced",
                "stages": {"plan": seconds - 1, "classify": 0.2},
            },
        )
    r = inference_report(store.list(), guardrails(), runs=10)
    assert r["runs"] == 2 and r["run_seconds"]["max"] == 8.0
    assert r["by_reasoning"]["balanced"]["count"] == 2
    assert list(r["stages"])[0] == "plan"  # the stage that costs the most time comes first
    planner = r["agents"][0]
    assert planner["calls"] == 2 and planner["tokens_per_second"] == pytest.approx(600 / 10, abs=0.1)
    assert planner["cost_usd"] > 0
    assert r["triage"] == {"model": 1, "jev_fast_path": 1, "fallback": 0}
    assert inference_report(store.list(), guardrails(), runs=10, reasoning="fast")["runs"] == 0


def test_status_and_the_metrics_api_show_the_active_profile(client):
    status = client.get("/api/status").json()["reasoning"]
    assert status["reasoning"] == "balanced" and "fast" in status["available"]
    client.post("/api/ask", json={"role": "guest", "reservation_id": "rsv-3eeb36b503f1", "text": "The heating is off"})
    m = client.get("/api/metrics/inference?runs=5").json()
    assert m["runs"] == 1 and m["active"]["reasoning"] == "balanced"
    assert set(m["stages"]) >= {"classify", "triage", "investigate", "plan", "reply"}
    assert client.get("/api/metrics/inference?reasoning=../x").status_code == 422
