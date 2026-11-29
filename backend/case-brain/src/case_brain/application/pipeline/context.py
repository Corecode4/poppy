"""What every pipeline stage shares during one run: the event emitter, the run budget and the agents."""

import time
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field

from case_brain.agents.classifier import Category
from case_brain.agents.runner import AgentRunner
from case_brain.agents.schemas import OnEvent
from case_brain.config import SETTINGS
from case_brain.domain.events import Event
from case_brain.domain.guardrails import RunBudget
from case_brain.infrastructure.event_store import EventStore
from case_brain.infrastructure.graph.neo4j_graph import graph


@dataclass
class RunResult:
    run_id: str
    case_id: str | None
    answer: str
    trace_id: str | None
    events: int
    mode: str
    llm: bool
    notes: list[str] = field(default_factory=list)
    meter: dict = field(default_factory=dict)
    reasoning: str = ""  # the reasoning profile the run used
    photo: dict | None = None  # what the vision agent saw in the guest's photo (id, finding, related, note)


class Emitter:
    """Appends events for one run, chains them with `_prev_seq` and mirrors them into the knowledge graph."""

    def __init__(self, store: EventStore, run_id: str, case_id: str | None, *, record_graph: bool) -> None:
        self.store = store
        self.run_id = run_id
        self.case_id = case_id  # set once the case manager has opened or picked a case
        self.record_graph = record_graph
        self._last_seq = -1

    def __call__(
        self, type_: str, actor: str, summary: str, payload: dict | None = None, refs: Iterable[str] = ()
    ) -> Event:
        body = dict(payload or {})
        body["_prev_seq"] = self._last_seq
        ev = self.store.append(
            type_, run_id=self.run_id, actor=actor, summary=summary, case_id=self.case_id, payload=body, refs=refs
        )
        self._last_seq = ev.seq
        self.mirror(ev)
        return ev

    def for_case(self, case_id: str, type_: str, actor: str, summary: str, payload: dict, refs: list[str]) -> Event:
        """An event of this run that belongs to another case (a peer case widened into a building incident)."""
        ev = self.store.append(
            type_, run_id=self.run_id, actor=actor, summary=summary, case_id=case_id, payload=payload, refs=refs
        )
        self.mirror(ev)
        return ev

    def mirror(self, ev: Event) -> None:
        if self.record_graph:  # golden evals read the graph but never write to it
            graph().record_event(ev)


@dataclass
class RunContext:
    store: EventStore
    agents: AgentRunner
    emit: Emitter
    budget: RunBudget

    @property
    def run_id(self) -> str:
        return self.emit.run_id

    @contextmanager
    def timed(self, stage: str) -> Iterator[None]:
        """Measure one pipeline stage into the run meter (`meter.stages`)."""
        t0 = time.perf_counter()
        try:
            yield
        finally:
            self.budget.record_stage(stage, time.perf_counter() - t0)

    def on_agent_event(self) -> OnEvent:
        """Callback the agent runner and the fallbacks use to log their turns and tool calls."""

        def cb(type_: str, actor: str, summary: str, payload: dict, refs: list[str]) -> None:
            self.emit(type_, actor, summary, payload, refs)

        return cb

    def may_call(self, agent: str) -> bool:
        """Ask the budget before a model step. A breach writes `guardrail.tripped` and the step falls back."""
        if not SETTINGS.use_llm:
            return False
        if self.budget.tripped and self.budget.rails.on_breach == "stop":
            return False
        reason = self.budget.breach()
        if reason:
            self.budget.tripped.append(f"{agent}: {reason}")
            self.emit(
                "guardrail.tripped",
                "guardrails",
                f"{agent} skipped: {reason}; using the fallback",
                {"agent": agent, "limit": reason.split()[0], "detail": reason},
            )
            return False
        return True

    def meter_classifier(self, cat: Category) -> None:
        """Jev calls cost money: record them in the run meter like an agent call."""
        if not cat.method.startswith("jev"):
            return
        u = self.budget.add(
            "classifier",
            SETTINGS.jev_model,
            inp=cat.input_tokens,
            out=0,
            think=0,
            tools=0,
            seconds=cat.latency_ms / 1000,
            cost=cat.cost_usd,
        )
        self.emit(
            "usage.recorded",
            "meter",
            f"classifier (Jev): {cat.input_tokens} tokens · ${u.cost_usd:.6f}",
            {
                "agent": "classifier",
                "model": SETTINGS.jev_model,
                "input_tokens": cat.input_tokens,
                "output_tokens": 0,
                "thinking_tokens": 0,
                "tool_calls": 0,
                "llm_calls": 1,
                "seconds": round(cat.latency_ms / 1000, 3),
                "model_seconds": round(cat.latency_ms / 1000, 3),
                "run_tokens": self.budget.tokens,
                "run_cost_usd": round(self.budget.cost, 6),
            },
        )


def agent_actor(agent: str) -> str:
    """Actor name in events: the agent when the LLM is on, its fallback otherwise."""
    return agent if SETTINGS.use_llm else agent.replace("_agent", "(fallback)")
