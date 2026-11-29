"""The case brain: one pipeline run per message or vendor drop-out, every step an event.

guest message → intake (reservation, flat, building, thread) → vision agent (guest photo) → classifier → triage
agent → case manager (open or continue, precedents, budget, building incident) → photo attached → detectors →
investigator agent (MCP tools) → planner agent → guards and actions → writer agent → claim review → leak filter →
reply.
Operator questions skip the case part: classifier → investigator agent → answer.
"""

import time
import uuid
from collections.abc import Awaitable, Callable
from datetime import datetime

from case_brain.agents import models
from case_brain.agents.runner import AgentRunner
from case_brain.application.pipeline import case_manager, detection, intake, investigation, photo, planning, triage
from case_brain.application.pipeline.context import Emitter, RunContext, RunResult
from case_brain.application.pipeline.disruption import replace_vendor
from case_brain.application.pipeline.execution import StepExecutor
from case_brain.application.pipeline.money import check_money, money_of
from case_brain.application.pipeline.photo import Photo
from case_brain.application.pipeline.question import answer_question
from case_brain.application.pipeline.reply import ReplyBrief, write_reply
from case_brain.application.pipeline.state import GuestCase
from case_brain.config import SETTINGS
from case_brain.domain import conversation, vendors
from case_brain.domain.case import current
from case_brain.domain.guardrails import RunBudget, scaled
from case_brain.domain.schedule import next_update, when_text
from case_brain.infrastructure.data_pack import snapshot_now
from case_brain.infrastructure.event_store import EventStore
from case_brain.infrastructure.guardrail_store import guardrails
from case_brain.infrastructure.observability import phoenix, tracing


class Brain:
    def __init__(self, store: EventStore, *, record_graph: bool = True) -> None:
        self.store = store
        models.summary()  # fails fast on an unknown REASONING profile or a bad AGENT_MODELS entry
        self.agents = AgentRunner()
        self.record_graph = record_graph  # False for golden evals: they read the graph but never write to it

    def open_cases(self) -> list[dict]:
        """Cases whose conversation is still open. A resolved case stays open (the guest may come back to it and
        a new message reopens it); only an archived case ends the conversation."""
        out: dict[str, dict] = {}
        for ev in self.store.list():
            if ev.type == "case.opened":
                out[ev.case_id] = {"case_id": ev.case_id, "opened_at": ev.at, **ev.payload}
            elif ev.type in ("case.closed", "case.archived"):
                out.pop(ev.case_id, None)
        return list(out.values())

    # ---------------- entry points ----------------
    async def handle(
        self,
        text: str,
        reservation_id: str | None,
        role: str,
        budget_eur: float | None = None,
        photo: Photo | None = None,
        run_id: str | None = None,
        channel: str = "chat",
    ) -> RunResult:
        """A guest message (opens or continues a case) or an operator question (answered, no case).

        `photo` is an already validated guest photo; it is read before the message is classified.
        `run_id` lets a caller pick the id up front so it can follow the run's events live. `channel` is "voice"
        when the reply is spoken on a call that has already greeted the guest."""
        if role == "operator" or not reservation_id:
            return await self._run(
                "brain.run", "question", None, lambda ctx: self._question(ctx, text), run_id=run_id, role=role
            )
        result = await self._run(
            "brain.run",
            "case",
            None,
            lambda ctx: self._guest_case(ctx, text, reservation_id, budget_eur, photo, channel),
            run_id=run_id,
            role=role,
        )
        if photo is not None and photo.meta:
            result.photo = photo.result()
        return result

    async def handle_disruption(self, job_id: str, kind: str, note: str, by: str) -> RunResult:
        """A vendor of a brain-booked job cancelled, fell sick, did not show up or is late."""
        job_ev = next(
            (e for e in self.store.list() if e.type == "job.created" and e.payload.get("job_id") == job_id), None
        )
        if job_ev is None or not job_ev.case_id:
            raise KeyError(job_id)

        async def work(ctx: RunContext) -> str:
            answer = await replace_vendor(ctx, job_ev, kind, note, by, self.open_cases())
            self._case_state(ctx, job_ev.case_id)
            return answer

        return await self._run("brain.disruption", "disruption", job_ev.case_id, work, kind=kind)

    # ---------------- one run: tracing, meter, result ----------------
    async def _run(
        self,
        span: str,
        mode: str,
        case_id: str | None,
        work: Callable[[RunContext], Awaitable[str]],
        run_id: str | None = None,
        **attrs: str,
    ) -> RunResult:
        run_id = run_id or uuid.uuid4().hex[:12]
        emit = Emitter(self.store, run_id, case_id, record_graph=self.record_graph)
        prof = models.profile()
        rails = scaled(guardrails(), time_scale=prof.time_scale, cost_scale=prof.cost_scale)
        ctx = RunContext(self.store, self.agents, emit, RunBudget(rails))
        t0 = time.perf_counter()
        with tracing.stage(span, run_id=run_id, **attrs) as root:
            trace_id = tracing.current_trace_id()
            answer = await work(ctx)
            meter = ctx.budget.meter()
            tripped = ctx.budget.tripped if mode != "disruption" else []
            emit(
                "budget.status",
                "meter",
                f"{meter['tokens']} tokens · ${meter['cost_usd']:.4f} · {meter['seconds']}s"
                + (f" · {len(tripped)} guardrail(s) tripped" if tripped else ""),
                meter,
            )
            emit(
                "run.completed",
                "brain",
                f"Done in {time.perf_counter() - t0:.1f}s",
                {
                    "duration_ms": round((time.perf_counter() - t0) * 1000),
                    "trace_id": trace_id,
                    "mode": mode,
                    "reasoning": prof.id,
                    "stages": meter["stages"],
                    "tokens_per_second": meter["tokens_per_second"],
                    "llm_calls": meter["llm_calls"],
                },
            )
            root.set_attribute("case_brain.case_id", emit.case_id or "")
            root.set_attribute("case_brain.reasoning", prof.id)
            self._span_metrics(root, run_id, meter)
        return RunResult(
            run_id,
            emit.case_id,
            answer,
            trace_id,
            len(self.store.list(run_id=run_id)),
            mode,
            SETTINGS.use_llm,
            meter=meter,
            reasoning=prof.id,
        )

    def _span_metrics(self, root, run_id: str, meter: dict) -> None:
        """Run metrics on the root span and as Phoenix trace annotations."""
        evs = self.store.list(run_id=run_id)
        for name, (score, label, _) in phoenix.run_metrics(evs).items():
            root.set_attribute(f"case_brain.metric.{name}", score)
            root.set_attribute(f"case_brain.metric.{name}.label", label)
        root.set_attribute("case_brain.tokens", int(meter.get("tokens") or 0))
        root.set_attribute("case_brain.cost_usd", float(meter.get("cost_usd") or 0))
        tracing.annotate(
            root,
            seconds=float(meter.get("seconds") or 0),
            model_seconds=float(meter.get("model_seconds") or 0),
            tokens_per_second=float(meter.get("tokens_per_second") or 0),
            llm_calls=int(meter.get("llm_calls") or 0),
        )
        for stage, seconds in (meter.get("stages") or {}).items():
            root.set_attribute(f"case_brain.stage_seconds.{stage}", float(seconds))
        if self.record_graph:
            phoenix.annotate_run(tracing.current_trace_id(), evs)

    async def _question(self, ctx: RunContext, text: str) -> str:
        with ctx.timed("question"):
            return await answer_question(ctx, text)

    # ---------------- the guest case pipeline ----------------
    async def _guest_case(
        self,
        ctx: RunContext,
        text: str,
        rid: str,
        budget_eur: float | None,
        shot: Photo | None = None,
        channel: str = "chat",
    ) -> str:
        with ctx.timed("intake"):
            case = intake.resolve(ctx, text, rid, self.open_cases(), budget_eur)
        if case is None:
            return "Unknown reservation."
        case.channel = channel
        if shot is not None:
            with ctx.timed("vision"):
                await photo.read(ctx, case, shot)
        with ctx.timed("classify"):
            await triage.classify_message(ctx, case)
        with ctx.timed("triage"):
            await triage.triage(ctx, case, self.open_cases())
        with ctx.timed("case_manager"):
            case_manager.open_or_continue(ctx, case)
            case_manager.find_precedents(ctx, case)
            case_manager.set_budget(ctx, case)
            case_manager.widen_to_building(ctx, case, self.open_cases())
            if shot is not None:
                photo.attach(ctx, case, shot)
        if conversation.answer_from_state(case.followup, case.turn_kind):
            # a status question or a closing remark: the case already knows the answer, so no new
            # investigation, plan or actions; the conversation stays on the same case
            ctx.emit(
                "conversation.turn",
                "case_manager",
                f"{case.turn_kind.replace('_', ' ').capitalize()}: answered from the case, no new plan",
                {"turn_kind": case.turn_kind},
            )
            case.executed = ["reply_guest"]
            with ctx.timed("reply"):
                reply = await self._reply(ctx, case)
            self._case_state(ctx, case.case_id)
            return reply
        with ctx.timed("detectors"):
            detection.run_detectors(ctx, case)
        with ctx.timed("investigate"):
            await investigation.investigate(ctx, case)
        with ctx.timed("plan"):
            await planning.plan(ctx, case)
        with ctx.timed("execute"):
            StepExecutor(ctx, case).run()
        with ctx.timed("reply"):
            reply = await self._reply(ctx, case)
        self._case_state(ctx, case.case_id)
        return reply

    async def _reply(self, ctx: RunContext, case: GuestCase) -> str:
        _, committed = money_of(ctx.store, case.case_id, case.priority)
        check_money(
            ctx, case.money_total, committed, f"After the plan: {committed:.0f} of {case.money_total:.0f} EUR committed"
        )
        snap = snapshot_now()
        upd = next_update(case.priority, snap)
        facts = []
        if case.plan:
            facts = [f"{s.step}: {s.why}" for s in case.plan.steps if s.step in case.executed] + [case.plan.summary]
        facts += self._case_facts(case.case_id, snap)
        facts.append(f"next update to the guest: {vendors.fmt_when(upd, snap)}")
        scope_note = "building-wide issue, other guests affected" if case.incident_cases else "this flat"
        brief = ReplyBrief(
            case.reservation,
            case.text,
            case.memory,
            case.executed,
            facts,
            case.evidence,
            scope_note,
            when_text(upd, snap, case.reservation["language"]),
            first_turn=not case.followup and case.channel != "voice",
            turn_kind=case.turn_kind,
            spoken=case.channel == "voice",
        )
        return await write_reply(ctx, brief)

    def _case_facts(self, case_id: str, snap: datetime) -> list[str]:
        """What the case already has, from its events: live jobs with their arrival, steps done, status."""
        view = current(case_id, self.store.list(case_id=case_id))
        replaced = {j.get("replaces") for j in view.jobs}
        facts = []
        for j in view.jobs:
            if j.get("job_id") in replaced or j.get("status") in ("cancelled", "sick", "no_show"):
                continue
            who = j.get("vendor") or j.get("team") or "the team"
            when = vendors.fmt_when(datetime.fromisoformat(j["eta"]), snap) if j.get("eta") else "time to be confirmed"
            facts.append(f"technician {who} ({j.get('team')}) for {j.get('title')} arrives {when}")
        done = sorted({s["step"] for s in view.steps if s.get("status") == "done" and s.get("step") != "reply_guest"})
        if done:
            facts.append("already done on this case: " + ", ".join(done))
        facts.append(f"case status: {view.status}")
        return facts

    def _case_state(self, ctx: RunContext, case_id: str) -> None:
        view = current(case_id, self.store.list(case_id=case_id))
        ctx.emit(
            "case.state",
            "projection",
            f"Case is {view.status}, scope {view.scope}, {len(view.jobs)} job(s)",
            {"status": view.status, "scope": view.scope, "priority": view.priority},
        )
