"""Where a brain run spent its time, from the run's own event log.

Every pipeline step appends an event with a millisecond timestamp, so the gap before an event is the time its
step took. Gaps are summed per stage (classifier, each agent, guards and actions, ...). Model time comes from
the meter's `usage.recorded` events. Pure function over events: no clocks, no I/O.
"""

from datetime import datetime

from case_brain.domain.events import Event

AGENTS = ("vision", "triage", "investigator", "planner", "writer")
LABELS = {
    "intake": "Find guest, stay and history",
    "vision": "Vision agent (guest photo)",
    "classifier": "Fast classifier",
    "triage": "Triage agent",
    "case": "Open case, run detectors",
    "investigator": "Investigator (evidence via tools)",
    "planner": "Planner (choose steps)",
    "actions": "Guards and actions",
    "writer": "Reply writer",
    "review": "Fact check and leak filter",
    "finish": "Wrap-up",
}


def _agent(name: str) -> str | None:
    base = name.split("(")[0].removesuffix("_agent")
    return base if base in AGENTS else None


def stage_of(ev: Event, current_agent: str | None) -> str:
    if ev.type == "usage.recorded":
        agent = str(ev.payload.get("agent") or "")
        return "classifier" if agent == "classifier" else (_agent(agent) or "finish")
    if ev.type == "tool.result" and current_agent:
        return current_agent  # tool results carry the tool's name as actor; the time belongs to the caller
    actor = ev.actor
    if actor in ("guest", "resolver", "memory"):
        return "intake"
    if actor == "classifier":
        return "classifier"
    if agent := _agent(actor):
        return agent
    if actor == "case_manager" or actor.startswith("detector"):
        return "case"
    if actor in ("guards", "actuator", "dispatcher"):
        return "actions"
    if actor in ("reviewer", "leak_filter"):
        return "review"
    return "finish"


def brain_timings(events: list[Event]) -> dict:
    """{"total_ms", "stages": [{"stage", "label", "ms", "model_ms", "tools", "events"}]} in order of first use."""
    if not events:
        return {"total_ms": 0, "stages": []}
    stages: dict[str, dict] = {}
    current_agent: str | None = None
    prev = datetime.fromisoformat(events[0].at)
    for ev in events:
        at = datetime.fromisoformat(ev.at)
        key = stage_of(ev, current_agent)
        if ev.type == "agent.started":
            current_agent = _agent(ev.actor)
        row = stages.setdefault(
            key, {"stage": key, "label": LABELS[key], "ms": 0, "model_ms": 0, "tools": 0, "events": 0}
        )
        row["ms"] += round((at - prev).total_seconds() * 1000)
        row["events"] += 1
        if ev.type == "tool.called":
            row["tools"] += 1
        if ev.type == "usage.recorded":
            row["model_ms"] = round(float(ev.payload.get("seconds") or 0) * 1000)
        prev = at
    total = round((datetime.fromisoformat(events[-1].at) - datetime.fromisoformat(events[0].at)).total_seconds() * 1000)
    return {"total_ms": total, "stages": list(stages.values())}
