"""The case brain: one pipeline per message, every step an event.

guest message -> resolve entities -> fast classifier -> triage agent -> case manager (open, link,
widen scope) -> detectors -> investigator agent (MCP tools: data, graph, web) -> planner agent ->
guards -> actions -> writer agent -> leak filter -> reply.
Operator questions skip the case part: classifier -> investigator agent -> answer.

Memory and growth: the guest's earlier thread (data pack + earlier runs) is loaded first, so follow-ups
attach to the open case. Precedents (earlier cases, past jobs) and evidence ids are handed to the planner;
every decision is recorded with the references it was based on, or flagged when it has none.
Guardrails: a RunBudget bounds time, tokens, cost and tool calls; a breached step uses its fallback.
Money: every ticket has a budget; vendor search (dispatch.py) only books options that fit what is left.
Replies: every draft is checked claim by claim against the facts (reviewer.py) before it is sent.
Disruptions: a vendor cancelling or falling sick triggers a replacement search, the supervisor and a guest update.
"""

import asyncio
import re
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta

from . import detectors, dispatch, memory, phoenix_obs, photos, precedents, reviewer, tracing, vision
from .agents import (
    AgentRunner,
    Plan,
    PlannedStep,
    ReplyReview,
    Triage,
    fallback_investigate,
    fallback_plan,
    fallback_reply,
    parse,
)
from .classifier import classify
from .config import SETTINGS
from .data import CODE_IN_TEXT, CONTACT, pack, snapshot_now
from .events import Event, EventStore, current
from .graph import graph
from .guardrails import Guardrails, RunBudget, guardrails
from .playbook import allowed_steps, guard, initial_priority, playbook, required_steps
from .techniques import Technique


def leaks(text: str) -> list[str]:
    """Contact data or a code from the data in a reply. Years, prices and postcodes are not leaks."""
    hits = [m.group(0) for m in CONTACT.finditer(text)] + [m.group(0) for m in CODE_IN_TEXT.finditer(text)]
    return hits + pack().contains_secret(text)


PRIORITY_ORDER = ["P1", "P2", "P3", "P4"]
UPDATE_MINUTES = {"P1": 30, "P2": 60, "P3": 120, "P4": 240}  # next guest update by priority
SHIFT = (7, 23)  # Guest Communication shift 07:00 to 23:00 (people.json)
DAY_WORDS = {
    "en": ("today", "tomorrow"),
    "de": ("heute", "morgen"),
    "it": ("oggi", "domani"),
    "fr": ("aujourd'hui", "demain"),
}
DISRUPTION_WORDS = {
    "cancelled": "cancelled the visit",
    "sick": "is sick and cannot come",
    "no_show": "did not show up",
    "delayed": "is delayed beyond the agreed time",
}


def next_update(prio: str, now: datetime) -> datetime:
    """When the guest hears from us next: the priority's target, moved into the Guest Communication shift."""
    t = now + timedelta(minutes=UPDATE_MINUTES.get(prio, 120))
    if t.hour >= SHIFT[1] or t.hour < SHIFT[0]:
        day = t if t.hour < SHIFT[0] else t + timedelta(days=1)
        t = day.replace(hour=SHIFT[0], minute=30, second=0, microsecond=0)
    return t


def when_text(t: datetime, now: datetime, lang: str) -> str:
    today, tomorrow = DAY_WORDS.get(lang, DAY_WORDS["en"])
    if t.date() == now.date():
        return f"{today} {t:%H:%M}"
    if t.date() == (now + timedelta(days=1)).date():
        return f"{tomorrow} {t:%H:%M}"
    return f"{t:%d.%m. %H:%M}"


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
    photo: dict | None = None  # what the vision step saw in the guest's photo (id, finding, related, note)


class Brain:
    def __init__(self, store: EventStore, *, record_graph: bool = True, technique: Technique | None = None) -> None:
        self.store = store
        self.technique = technique  # None = production settings; the stress lab passes one per run
        self.use_llm = technique.use_llm if technique else SETTINGS.use_llm
        self.agents = AgentRunner(technique)
        self.record_graph = record_graph  # False for golden evals: they read the graph but never write to it

    def rails(self) -> Guardrails:
        """Guardrails for one run; a reasoning technique may scale the time and cost limits (deep thinking)."""
        rails = guardrails()
        t = self.technique
        if not t or (t.time_scale == 1.0 and t.cost_scale == 1.0):
            return rails
        run = rails.run.model_copy(
            update={
                "max_seconds": rails.run.max_seconds * t.time_scale,
                "max_cost_usd": rails.run.max_cost_usd * t.cost_scale,
                "max_tokens": int(rails.run.max_tokens * t.cost_scale),
            }
        )
        timeouts = {k: v * t.time_scale for k, v in rails.agent_timeout_seconds.items()}
        return rails.model_copy(update={"run": run, "agent_timeout_seconds": timeouts})

    def _graph_record(self, ev: Event) -> None:
        if self.record_graph:
            graph().record_event(ev)

    # ---------------- helpers ----------------
    def _emitter(self, run_id: str, case_ref: list[str | None]):
        last = {"seq": -1}

        def emit(type_: str, actor: str, summary: str, payload: dict | None = None, refs=()) -> Event:
            body = dict(payload or {})
            body["_prev_seq"] = last["seq"]
            ev = self.store.append(
                type_,
                run_id=run_id,
                actor=actor,
                summary=summary,
                case_id=case_ref[0],
                payload=body,
                refs=refs,
            )
            last["seq"] = ev.seq
            self._graph_record(ev)
            return ev

        emit.run_id = run_id
        return emit

    def open_cases(self) -> list[dict]:
        out = {}
        for ev in self.store.list():
            if ev.type == "case.opened":
                out[ev.case_id] = {"case_id": ev.case_id, "opened_at": ev.at, **ev.payload}
            elif ev.type in ("case.closed", "case.resolved"):
                out.pop(ev.case_id, None)
            elif ev.type == "case.reopened" and ev.case_id in out:
                pass
        return list(out.values())

    # ---------------- entry point ----------------
    async def handle(
        self,
        text: str,
        reservation_id: str | None,
        role: str,
        budget_eur: float | None = None,
        photo: tuple[bytes, str] | None = None,
        at: datetime | None = None,
    ) -> RunResult:
        """One message through the pipeline. `photo` is (bytes, mime) of an already validated guest photo.

        `at` is the message time (replays, tests). Without it the live clock opens cases and the snapshot time
        (Sat 28 Nov, 10:00) is the operational time for night rules, arrivals and update times."""
        run_id = uuid.uuid4().hex[:12]
        case_ref: list[str | None] = [None]
        emit = self._emitter(run_id, case_ref)
        t0 = time.perf_counter()
        budget = RunBudget(self.rails())
        photo_out: dict = {}
        with tracing.stage("brain.run", run_id=run_id, role=role) as root:
            trace_id = tracing.current_trace_id()
            if role == "operator" or not reservation_id:
                answer = await self._question(text, emit, budget)
                mode = "question"
            else:
                answer = await self._guest_case(
                    text, reservation_id, emit, case_ref, budget, budget_eur, photo=photo, photo_out=photo_out, at=at
                )
                mode = "case"
            meter = budget.meter()
            emit(
                "budget.status",
                "meter",
                f"{meter['tokens']} tokens · ${meter['cost_usd']:.4f} · {meter['seconds']}s"
                + (f" · {len(budget.tripped)} guardrail(s) tripped" if budget.tripped else ""),
                meter,
            )
            emit(
                "run.completed",
                "brain",
                f"Done in {time.perf_counter() - t0:.1f}s",
                {"duration_ms": round((time.perf_counter() - t0) * 1000), "trace_id": trace_id, "mode": mode},
            )
            root.set_attribute("spare_key.case_id", case_ref[0] or "")
            self._span_metrics(root, run_id, meter)
        return RunResult(
            run_id,
            case_ref[0],
            answer,
            trace_id,
            len(self.store.list(run_id=run_id)),
            mode,
            self.use_llm,
            meter=meter,
            photo=photo_out or None,
        )

    # ---------------- morning check ----------------
    async def morning_check(self) -> dict:
        """Open cases from the data alone at the snapshot time (lock batteries, double bookings, unread building
        e-mails, outdated knowledge, broken promises ...), with jobs assigned to people who work at that hour."""
        if any(e.type == "scan.completed" for e in self.store.list()):
            return {"skipped": "the morning check already ran; reset to run it again"}
        from .morning import plan_from_data

        run_id = uuid.uuid4().hex[:12]
        case_ref: list[str | None] = [None]
        emit = self._emitter(run_id, case_ref)
        t0 = time.perf_counter()
        with tracing.stage("brain.morning_check", run_id=run_id):
            planned, stats = await asyncio.to_thread(plan_from_data)
            emit("scan.started", "morning_check", f"Morning check over the whole pack at {stats['snapshot'][:16]}", {})
            for pc in planned:
                case_ref[0] = f"case-{uuid.uuid4().hex[:8]}"
                refs = [x for x in (pc.reservation_id, pc.unit_id) if x]
                emit(
                    "case.opened",
                    "morning_check",
                    f"Case {case_ref[0]}: {pc.case_type}, {pc.priority}. {pc.title}",
                    {
                        "case_type": pc.case_type,
                        "priority": pc.priority,
                        "opened_at": stats["snapshot"],
                        "reservation_id": pc.reservation_id,
                        "unit_id": pc.unit_id,
                        "building_id": pc.building_id,
                        "owner_team": playbook()["responsible_team"],
                        "source": "morning_check",
                    },
                    refs,
                )
                for f in pc.findings:
                    emit(
                        "detector.fired", f"morning_check:{f['rule']}", f["summary"], {"evidence": f["evidence"]}, refs
                    )
                for j in pc.jobs:
                    emit(
                        "job.created",
                        "actuator",
                        f"Job for {j['team']}: {j['title']}"
                        + (f" ({j['assignee']}, {j['start'][11:16]})" if j["assignee"] and j["start"] else ""),
                        {"job_id": f"job-sk-{uuid.uuid4().hex[:6]}", **j},
                        refs,
                    )
            case_ref[0] = None
            emit(
                "scan.completed",
                "morning_check",
                f"{stats['cases']} cases, {stats['jobs']} jobs for {stats['people']} people; "
                f"{stats['late_jobs']} jobs cannot meet Arbio's response time with the people on shift",
                stats,
            )
        return {**stats, "run_id": run_id, "seconds": round(time.perf_counter() - t0, 1)}

    # ---------------- disruption: a booked vendor drops out ----------------
    async def handle_disruption(self, job_id: str, kind: str, note: str, by: str) -> RunResult:
        """A vendor cancels, falls sick, does not show up or is late. The brain looks for an alternative within
        the ticket budget (excluding every vendor that already dropped out on this ticket), tells the supervisor
        in every case, and updates the guest with facts only."""
        job_ev = next(
            (e for e in self.store.list() if e.type == "job.created" and e.payload.get("job_id") == job_id), None
        )
        if job_ev is None or not job_ev.case_id:
            raise KeyError(job_id)
        run_id = uuid.uuid4().hex[:12]
        case_ref: list[str | None] = [job_ev.case_id]
        emit = self._emitter(run_id, case_ref)
        t0 = time.perf_counter()
        budget = RunBudget(self.rails())
        job = job_ev.payload
        with tracing.stage("brain.disruption", run_id=run_id, kind=kind) as root:
            trace_id = tracing.current_trace_id()
            view = current(job_ev.case_id, self.store.list(case_id=job_ev.case_id))
            rid = view.reservations[0] if view.reservations else ""
            res = pack().reservation_view(rid) or {"id": rid, "guestFirstName": "", "language": "en", "unitId": ""}
            chain = pack().chain(res["unitId"]) if res.get("unitId") else []
            city = next((n.get("city") for n in chain if n["layer"] == "city"), "") or ""
            prio = view.priority or "P2"
            who = job.get("vendor") or job.get("team")
            emit(
                "job.disrupted",
                f"human:{by}",
                f"{who} {DISRUPTION_WORDS[kind]}" + (f": {note}" if note else ""),
                {
                    "job_id": job_id,
                    "kind": kind,
                    "vendor_id": job.get("vendor_id"),
                    "note": note,
                    "released_eur": job.get("est_cost_eur") or 0,
                },
                [rid] if rid else [],
            )
            failed = {
                e.payload.get("vendor_id")
                for e in self.store.list(case_id=job_ev.case_id)
                if e.type == "job.disrupted" and e.payload.get("vendor_id")
            }
            total, committed = self._ticket_money(job_ev.case_id, prio)
            left = round(total - committed, 2)
            emit(
                "budget.checked",
                "guards",
                f"Released {float(job.get('est_cost_eur') or 0):.0f} EUR; {left:.0f} of {total:.0f} EUR left",
                {"budget_eur": total, "committed_eur": committed, "left_eur": left},
            )
            category = job.get("category") or view.case_type or "broken_item"
            vendor, blocked_why = self._book_vendor(emit, category, city, prio, left, failed)
            executed: list[str] = []
            refs = [job_id, *[x for x in [job.get("vendor_id")] if x]]
            emit(
                "step.proposed",
                "dispatcher",
                f"create_job: replace {who} ({kind})",
                {
                    "step": "create_job",
                    "why": f"replacement for {job_id}",
                    "refs": refs,
                    "ref_source": "disruption",
                    "category": category,
                },
                refs,
            )
            if vendor or not blocked_why:
                team = vendor.team if vendor else job.get("team")
                new_id = f"job-sk-{uuid.uuid4().hex[:6]}"
                emit(
                    "job.created",
                    "actuator",
                    f"Replacement job for {team}: {job.get('title')}"
                    + (f" → {vendor.name}, {vendor.why}" if vendor else " (internal team)"),
                    {
                        "job_id": new_id,
                        "replaces": job_id,
                        "team": team,
                        "category": category,
                        "title": job.get("title"),
                        "sla_minutes": job.get("sla_minutes"),
                        "due": job.get("due"),
                        "vendor_id": vendor.vendor_id if vendor else None,
                        "vendor": vendor.name if vendor else None,
                        "eta": vendor.eta if vendor else None,
                        "est_cost_eur": vendor.est_cost_eur if vendor else 0,
                        "price_assumed": vendor.assumed_price if vendor else False,
                        "budget_left_eur": round(left - float(vendor.est_cost_eur or 0), 2) if vendor else left,
                    },
                    [res["unitId"]] if res.get("unitId") else [],
                )
                emit(
                    "step.executed",
                    "actuator",
                    "Executed create_job (replacement)",
                    {"step": "create_job", "status_after": "in_progress"},
                )
                outcome, why = "executed", f"replacement for {job_id}" + (f": {vendor.name}" if vendor else "")
                executed.append("create_job")
            else:
                emit(
                    "guard.blocked",
                    "guards",
                    f"Blocked create_job: {blocked_why}",
                    {"step": "create_job", "reason": blocked_why, "category": category},
                )
                outcome, why = "blocked", blocked_why
            emit(
                "decision.recorded",
                "guards",
                f"create_job {outcome} · {len(refs)} reference(s) (disruption)",
                {
                    "step": "create_job",
                    "outcome": outcome,
                    "why": why,
                    "refs": refs,
                    "precedents": [],
                    "ref_source": "disruption",
                    "case_type": view.case_type,
                },
                refs,
            )
            total, committed = self._ticket_money(job_ev.case_id, prio)
            emit(
                "budget.checked",
                "guards",
                f"After the replacement search: {committed:.0f} of {total:.0f} EUR committed",
                {"budget_eur": total, "committed_eur": committed, "left_eur": round(total - committed, 2)},
            )
            sup = dispatch.supervisor_for(job.get("team") or "")
            needs_decision = outcome == "blocked"
            emit(
                "supervisor.notified",
                "actuator",
                f"Told {sup['name']} (on call: {sup['on_call']}): {who} {DISRUPTION_WORDS[kind]}; "
                + (
                    f"replacement {vendor.name}" if vendor else "decision needed" if needs_decision else "internal team"
                ),
                {
                    "supervisor": sup["name"],
                    "on_call": sup["on_call"],
                    "job_id": job_id,
                    "replacement": vendor.vendor_id if vendor else None,
                    "needs_decision": needs_decision,
                    "reason": blocked_why or "",
                },
            )
            emit("step.executed", "actuator", "Executed notify_team (supervisor)", {"step": "notify_team"})
            executed += ["notify_team", "reply_guest"]
            snap = snapshot_now()
            upd = next_update(prio, snap)
            facts = [f"the planned {category.replace('_', ' ')} visit by {who} cannot happen ({kind})"]
            if vendor and vendor.eta:
                facts.append(
                    f"technician {vendor.name} arrives {dispatch.fmt_when(datetime.fromisoformat(vendor.eta), snap)}"
                )
            elif needs_decision:
                facts.append("no replacement is booked yet; a supervisor is deciding")
            facts.append(f"next update to the guest: {dispatch.fmt_when(upd, snap)}")
            mem = memory.load(rid, self.store, self.open_cases()) if rid else memory.Memory(rid)
            answer = await self._write_reply(
                emit,
                budget,
                res,
                "(no new guest message: update about the disruption)",
                mem,
                executed,
                facts,
                "",
                "this flat",
                when_text(upd, snap, res["language"] or "en"),
            )
            self._case_state(emit, job_ev.case_id)
            meter = budget.meter()
            emit(
                "budget.status",
                "meter",
                f"{meter['tokens']} tokens · ${meter['cost_usd']:.4f} · {meter['seconds']}s",
                meter,
            )
            emit(
                "run.completed",
                "brain",
                f"Done in {time.perf_counter() - t0:.1f}s",
                {"duration_ms": round((time.perf_counter() - t0) * 1000), "trace_id": trace_id, "mode": "disruption"},
            )
            root.set_attribute("spare_key.case_id", job_ev.case_id)
            self._span_metrics(root, run_id, meter)
        return RunResult(
            run_id,
            job_ev.case_id,
            answer,
            trace_id,
            len(self.store.list(run_id=run_id)),
            "disruption",
            self.use_llm,
            meter=meter,
        )

    def _span_metrics(self, root, run_id: str, meter: dict) -> None:
        """Run metrics on the root span and as Phoenix trace annotations (evidence of behaviour)."""
        evs = self.store.list(run_id=run_id)
        for name, (score, label, _) in phoenix_obs.run_metrics(evs).items():
            root.set_attribute(f"spare_key.metric.{name}", score)
            root.set_attribute(f"spare_key.metric.{name}.label", label)
        root.set_attribute("spare_key.tokens", int(meter.get("tokens") or 0))
        root.set_attribute("spare_key.cost_usd", float(meter.get("cost_usd") or 0))
        if self.record_graph:
            phoenix_obs.annotate_run(tracing.current_trace_id(), evs)

    # ---------------- ticket money ----------------
    def _ticket_money(self, case_id: str, prio: str) -> tuple[float, float]:
        """(budget, committed) for a ticket. Budget: latest budget.set, else the default for the priority.
        Committed: estimated cost of jobs that were not disrupted plus executed compensation."""
        evs = self.store.list(case_id=case_id)
        budget = float(guardrails().ticket_budget_eur.get(prio, 0))
        for e in evs:
            if e.type == "budget.set":
                budget = float(e.payload["budget_eur"])
        disrupted = {e.payload.get("job_id") for e in evs if e.type == "job.disrupted"}
        committed = sum(
            float(e.payload.get("est_cost_eur") or 0)
            for e in evs
            if e.type == "job.created" and e.payload.get("job_id") not in disrupted
        )
        committed += sum(
            float((e.payload.get("args") or {}).get("amount_eur") or 0)
            for e in evs
            if e.type == "step.executed" and e.payload.get("step") == "propose_compensation"
        )
        return budget, round(committed, 2)

    # ---------------- guardrails and metering ----------------
    def _may_call(self, agent: str, budget: RunBudget, emit) -> bool:
        """Ask the budget before a model step. A breach writes guardrail.tripped and the step falls back."""
        if not self.use_llm:
            return False
        if budget.tripped and budget.rails.on_breach == "stop":
            return False
        reason = budget.breach()
        if reason:
            budget.tripped.append(f"{agent}: {reason}")
            emit(
                "guardrail.tripped",
                "guardrails",
                f"{agent} skipped: {reason}; using the fallback",
                {"agent": agent, "limit": reason.split()[0], "detail": reason},
            )
            return False
        return True

    def _meter_classifier(self, cat, budget: RunBudget, emit) -> None:
        if cat.method.startswith("jev"):
            u = budget.add(
                "classifier",
                SETTINGS.jev_model,
                inp=cat.input_tokens,
                out=0,
                think=0,
                tools=0,
                seconds=cat.latency_ms / 1000,
                cost=cat.cost_usd,
            )
            emit(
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
                    "seconds": round(cat.latency_ms / 1000, 3),
                    "run_tokens": budget.tokens,
                    "run_cost_usd": round(budget.cost, 6),
                },
            )

    # ---------------- operator question ----------------
    async def _question(self, text: str, emit, budget: RunBudget) -> str:
        emit("message.received", "operator", "Operator question", {"text": text[:1000]})
        cat = await asyncio.to_thread(classify, text)
        self._meter_classifier(cat, budget, emit)
        emit(
            "classified",
            "classifier",
            f"Topic looks like {cat.case_type} ({cat.method}, {cat.latency_ms} ms)",
            cat.__dict__,
        )
        ids = re.findall(r"\b(?:rsv|unt|bld|prp)-[0-9a-f]{12}\b", text)
        answer = ""
        with tracing.stage("investigate", mode="question"):
            if self._may_call("investigator_agent", budget, emit):
                emit("agent.started", "investigator_agent", "Investigator answers with MCP tools", {})
                prompt = (
                    f"Operator question: {text}\nKnown ids in the question: {ids or 'none'}\n"
                    f"Snapshot time: {SETTINGS.snapshot_at}. Answer the question."
                )
                answer = await self.agents.run("investigator_agent", prompt, self._agent_cb(emit), budget)
            if not answer:
                answer = fallback_investigate(
                    {
                        "text": text,
                        "question_mode": True,
                        "unit_id": next((i for i in ids if i.startswith("unt-")), None),
                    },
                    self._agent_cb(emit),
                )
        emit(
            "answer.sent",
            "investigator_agent" if self.use_llm else "investigator(fallback)",
            "Answer to the operator",
            {"text": answer[:3000]},
            ids,
        )
        return answer

    def _evidence_index(self, run_id: str, knowledge: list[dict], prec: list[dict]) -> dict[str, str]:
        """Ids the planner may cite, with a short description: facts, knowledge, mail, locks, tool hits."""
        idx: dict[str, str] = {}
        for ev in self.store.list(run_id=run_id):
            if ev.type == "fact.recorded":
                idx[f"fact:{ev.id}"] = ev.summary[:90]
            elif ev.type == "detector.fired":
                for r in ev.refs:
                    idx.setdefault(r, f"{ev.actor}: {ev.summary[:70]}")
                if ev.payload.get("email_id"):
                    idx[ev.payload["email_id"]] = ev.summary[:90]
            elif ev.type == "tool.result":
                for r in ev.refs[:6]:
                    idx.setdefault(r, f"returned by {ev.payload.get('tool')}")
        for k in knowledge[:6]:
            idx[k["id"]] = f"knowledge: {k.get('title') or k.get('excerpt', '')[:70]}"
        for x in prec:
            idx[x["id"]] = f"precedent ({x['why']}): {x['summary']}"
        return idx

    @staticmethod
    def _refs_for(st: PlannedStep, ev_index: dict[str, str], prec: list[dict]) -> tuple[list[str], str]:
        """Planner refs that exist in the evidence; otherwise code picks matching precedents and facts."""
        valid = [r for r in st.refs if r in ev_index]
        if valid:
            return valid[:8], "planner"
        auto = [x["id"] for x in prec if st.step in x.get("outcome", "")][:2]
        facts = [k for k in ev_index if k.startswith("fact:")][:2]
        kn = (
            [k for k in ev_index if k.startswith("kne-")][:1]
            if st.step in ("reply_guest", "answer_from_knowledge", "send_self_help")
            else []
        )
        auto = auto + facts + kn
        return (auto, "auto") if auto else ([], "none")

    @staticmethod
    def _job_category(st: PlannedStep, case_type: str) -> str:
        """Which problem a job is for. The building-incident dedupe only blocks jobs for the same problem."""
        if st.category:
            return st.category
        text = f"{st.job_title or ''} {st.why}".lower()
        if ("lock" in text and "battery" in text) or "smart lock" in text:
            return "lock_battery"
        return case_type

    @staticmethod
    def _with_lock_job(plan: Plan, lock_alerts: list[dict], ev_index: dict[str, str], emit) -> Plan:
        """A lock below 15% with an arrival tonight always gets its own battery job (category lock_battery)."""
        urgent = [a for a in lock_alerts if a["tonight"] and a["battery"] < 15]
        if not urgent or any(s.category == "lock_battery" for s in plan.steps):
            return plan
        a = urgent[0]
        lock_ref = [r for r in ev_index if r == a["lock_id"] or ev_index[r].startswith("battery")][:3]
        planner_lock = next(
            (s for s in plan.steps if s.step == "create_job" and "lock" in f"{s.job_title} {s.why}".lower()), None
        )
        if planner_lock:  # the planner already planned it: tag it so the incident dedupe leaves it alone
            steps = [
                s.model_copy(update={"category": "lock_battery", "refs": list(dict.fromkeys(s.refs + lock_ref))[:8]})
                if s is planner_lock
                else s
                for s in plan.steps
            ]
            return plan.model_copy(update={"steps": steps})
        steps = list(plan.steps)
        job = PlannedStep(
            step="create_job",
            team="maintenance",
            job_title=f"Replace smart lock battery ({a['battery']}%) before tonight's arrival",
            why="Lock battery below 15% and a guest arrives tonight",
            refs=lock_ref,
            category="lock_battery",
        )
        emit(
            "plan.amended",
            "guards",
            f"Added lock battery job ({a['battery']}%, arrival tonight) as its own ticket",
            {"added": ["create_job:lock_battery"], "lock_id": a["lock_id"]},
            [a["lock_id"]],
        )
        return plan.model_copy(update={"steps": [job, *steps]})

    @staticmethod
    def _with_required_steps(plan: Plan, case_type: str, job_team: str, emit: Callable[..., Event]) -> Plan:
        """Code owns the minimum: insert required playbook steps the planner left out."""
        have = {s.step for s in plan.steps}
        missing = [s for s in required_steps(case_type) if s not in have]
        if not missing:
            return plan
        added = [
            PlannedStep(
                step=s,
                why="Required by the playbook for this case type",
                team=job_team if s == "create_job" else None,
                job_title=f"{case_type.replace('_', ' ')}: inspect and fix" if s == "create_job" else None,
            )
            for s in missing
        ]
        steps = [
            *(a for a in added if a.step != "reply_guest"),
            *plan.steps,
            *(a for a in added if a.step == "reply_guest"),
        ]
        emit(
            "plan.amended",
            "guards",
            f"Added required step(s): {', '.join(missing)}",
            {"added": missing},
        )
        return plan.model_copy(update={"steps": steps})

    def _agent_cb(self, emit):
        def cb(type_: str, actor: str, summary: str, payload: dict, refs: list[str]) -> None:
            emit(type_, actor, summary, payload, refs)

        return cb

    # ---------------- guest photo ----------------
    async def _photo_read(
        self, photo: tuple[bytes, str], text: str, rid: str, res: dict, chain_ids: list[str], emit, budget: RunBudget
    ) -> dict:
        """Store the photo, describe it with the vision model and match it with knowledge and earlier jobs."""
        data, mime = photo
        meta = photos.save(data, mime)
        pid, unit_id = meta["photo_id"], res["unitId"]
        emit(
            "photo.received", "guest", f"{res['guestFirstName']} sent a photo ({meta['bytes'] // 1024} KB)", meta, [rid]
        )
        shot: dict = {"photo_id": pid, "meta": meta, "finding": None, "related": None, "note": ""}
        if not (SETTINGS.gemini_api_key and self._may_call("vision_agent", budget, emit)):
            emit(
                "photo.unread",
                "vision_agent",
                "Photo stored; no model to describe it, a person has to look at it",
                {"photo_id": pid},
                [rid],
            )
            return shot
        emit("agent.started", "vision_agent", "Vision agent reads the photo", {"photo_id": pid})
        finding, usage = await vision.extract(data, mime, text, context=f"Flat: {res['unitName']}", budget=budget)
        tokens = usage["input_tokens"] + usage["output_tokens"] + usage["thinking_tokens"]
        emit(
            "usage.recorded",
            "meter",
            f"vision_agent: {tokens} tokens · ${usage['cost_usd']:.5f}",
            {"agent": "vision_agent", **usage, "run_tokens": budget.tokens, "run_cost_usd": round(budget.cost, 6)},
        )
        if finding is None:
            emit(
                "photo.unread",
                "vision_agent",
                f"The photo could not be read ({usage.get('error', 'no answer')}); a person has to look at it",
                {"photo_id": pid, "error": usage.get("error")},
                [rid],
            )
            return shot
        rel = vision.related(finding, pack(), unit_id, chain_ids)
        shot.update(finding=finding.model_dump(), related=rel, note=vision.note(finding, rel))
        emit(
            "photo.analysed",
            "vision_agent",
            f"{finding.description[:140]} · matches the message: {finding.matches_text}",
            {"photo_id": pid, **finding.model_dump(), "related": rel},
            [rid, unit_id],
        )
        return shot

    def _photo_attach(self, shot: dict, rid: str, unit_id: str, emit) -> None:
        """Once the case exists: link the photo, record its facts, flag a mismatch, link what it matches."""
        pid, f = shot["photo_id"], shot.get("finding")
        emit(
            "photo.attached",
            "vision_agent",
            f"Photo {pid} added to the case",
            {"photo_id": pid, "read": bool(f)},
            [rid],
        )
        if not f:
            return
        for fact in f["facts"][:6]:
            emit(
                "fact.recorded",
                "vision_agent",
                f"{fact['predicate']} = {fact['value']} (photo)",
                {**fact, "source": f"photo:{pid}"},
                [unit_id],
            )
        if f["matches_text"] == "no":
            emit(
                "conflict.detected",
                "vision_agent",
                f"The photo does not show what the message says: {f['match_reason'][:160]}",
                {"kind": "photo_vs_message", "photo_id": pid, "reason": f["match_reason"]},
                [unit_id],
            )
        rel = shot.get("related") or {}
        ids = [k["id"] for k in rel.get("knowledge", [])] + [j["id"] for j in rel.get("jobs", [])]
        if ids:
            emit(
                "photo.matched",
                "vision_agent",
                f"Photo relates to {len(rel.get('knowledge', []))} knowledge entr(ies) and "
                f"{len(rel.get('jobs', []))} earlier job(s) in this flat",
                {"photo_id": pid, **rel},
                ids,
            )

    # ---------------- guest case ----------------
    async def _guest_case(
        self,
        text: str,
        rid: str,
        emit,
        case_ref: list[str | None],
        budget: RunBudget,
        budget_eur: float | None = None,
        *,
        photo: tuple[bytes, str] | None = None,
        photo_out: dict | None = None,
        at: datetime | None = None,
    ) -> str:
        p = pack()
        res = p.reservation_view(rid)
        if not res:
            emit("message.rejected", "resolver", "Unknown reservation", {"reservation_id": rid[:20]})
            return "Unknown reservation."
        mem = memory.load(rid, self.store, self.open_cases())
        chain = p.chain(res["unitId"])
        chain_ids = [n["resourceId"] for n in chain]
        building = next((n for n in chain if n["layer"] == "building"), None)
        building_id = building["resourceId"] if building else None
        city = next((n.get("city") for n in chain if n["layer"] == "city"), "") or ""
        emit(
            "message.received",
            "guest",
            f"{res['guestFirstName']} wrote from {res['unitName']}",
            {"text": text[:1000], "reservation_id": rid},
            [rid],
        )
        emit(
            "entity.resolved",
            "resolver",
            f"{rid} → {res['unitName']} → "
            + " → ".join(n.get("profile", {}).get("name") or n.get("city") or n["idReference"] for n in chain[1:]),
            {"reservation": res, "chain": chain_ids},
            [rid, *chain_ids],
        )
        emit(
            "memory.loaded",
            "memory",
            f"Thread: {len(mem.guest_lines)} earlier guest and {len(mem.team_lines)} team message(s)"
            + (f"; open case(s): {', '.join(c['case_id'] for c in mem.open_cases)}" if mem.open_cases else ""),
            mem.to_payload(),
            [rid, *[c["case_id"] for c in mem.open_cases]],
        )

        # 0. photo: read it before anything classifies the message, so every later step sees what it shows
        shot: dict | None = None
        if photo:
            with tracing.stage("vision"):
                shot = await self._photo_read(photo, text, rid, res, chain_ids, emit, budget)
            if photo_out is not None:
                photo_out.update(shot)
            if shot.get("note"):
                text = f"{text}\n[{shot['note']}]"

        # 1. fast classifier
        with tracing.stage("classify"):
            cat = await asyncio.to_thread(classify, text)
            self._meter_classifier(cat, budget, emit)
            used_context = False
            if (cat.case_type == "question" or cat.confidence < 0.6) and mem.guest_lines:
                cat2 = await asyncio.to_thread(classify, memory.classifier_text(mem, text))
                self._meter_classifier(cat2, budget, emit)
                if cat2.case_type != "question":
                    cat, used_context = cat2, True
        emit(
            "classified",
            "classifier",
            f"{cat.case_type} ({cat.method}, conf {cat.confidence}, {cat.latency_ms} ms)"
            + (" using the earlier conversation" if used_context else ""),
            cat.__dict__ | {"used_context": used_context},
        )

        # 2. triage agent (LLM) refines and extracts facts
        triage: Triage | None = None
        mine = [c for c in self.open_cases() if c.get("reservation_id") == rid]
        open_doc = "; ".join(f"{c['case_id']} ({c.get('case_type')}, {c.get('priority')})" for c in mine) or "none"
        if self._may_call("triage_agent", budget, emit):
            emit("agent.started", "triage_agent", "Triage agent checks the category and extracts facts", {})
            with tracing.stage("triage"):
                raw = await self.agents.run(
                    "triage_agent",
                    f"Conversation so far (oldest first):\n{mem.transcript(8)}\n\nLatest guest message: {text}\n"
                    f"Fast classifier suggestion: {cat.case_type} ({cat.confidence})\n"
                    f"Guest language on booking: {res['language']}, children: {res['children']}\n"
                    f"Open cases for this guest: {open_doc}",
                    self._agent_cb(emit),
                    budget,
                )
            triage = parse(Triage, raw)
        case_type = triage.case_type if triage else cat.case_type
        prio, why_prio = initial_priority(case_type, text)
        jev_urgency = cat.urgency if cat.method == "jev" and cat.case_type == case_type else None
        if jev_urgency and PRIORITY_ORDER.index(jev_urgency) < PRIORITY_ORDER.index(prio):
            prio, why_prio = jev_urgency, f"{jev_urgency} from Jev urgency decision (typed choice)"
        if (
            triage
            and triage.vulnerable_guest
            and prio != "P1"
            and case_type in ("heating_hot_water", "safety", "access", "cleanliness")
        ):
            prio, why_prio = "P1", f"P1: vulnerable guest and a {case_type} problem (triage agent)"
        if triage and PRIORITY_ORDER.index(triage.urgency) < PRIORITY_ORDER.index(prio):
            prio, why_prio = triage.urgency, f"{triage.urgency} from triage: {triage.reasoning[:120]}"
        emit(
            "agent.output",
            "triage_agent" if triage else "triage(fallback)",
            f"{case_type}, {prio}" + (" (model)" if triage else " (classifier + playbook)"),
            {"triage": triage.model_dump() if triage else None, "priority_reason": why_prio},
        )

        # 3. case manager: one case per guest; same building + type within the window -> building incident
        now = at or datetime.now(UTC)
        clock = at or snapshot_now()  # operational time: night rules, arrivals, promises
        picked = next((c for c in mine if triage and c["case_id"] == triage.continues_case_id), None)
        existing = picked or next((c for c in reversed(mine) if c.get("case_type") == case_type), None)
        follow_reason = "triage: same problem" if picked else ("same case type" if existing else "")
        if not existing and mine and (memory.is_follow_up(text) or "question" in (case_type, cat.case_type)):
            existing, follow_reason = mine[-1], "follow-up wording" if memory.is_follow_up(text) else "no new topic"
        if existing:
            case_ref[0] = existing["case_id"]
            if existing.get("case_type") and existing["case_type"] != case_type:
                case_type = existing["case_type"]
            prio = existing.get("priority") or prio
            emit(
                "case.updated",
                "case_manager",
                f"Follow-up on open case {existing['case_id']} ({follow_reason}); continues as {case_type}",
                {"reason": follow_reason, "case_type": case_type, "followup": True},
                [rid],
            )
        else:
            case_ref[0] = f"case-{uuid.uuid4().hex[:8]}"
            emit(
                "case.opened",
                "case_manager",
                f"Case {case_ref[0]}: {case_type}, {prio}. {why_prio}",
                {
                    "case_type": case_type,
                    "priority": prio,
                    "opened_at": now.isoformat(),
                    "reservation_id": rid,
                    "unit_id": res["unitId"],
                    "building_id": building_id,
                    "owner_team": playbook()["responsible_team"],
                },
                [rid, res["unitId"]],
            )
        prec = precedents.find(case_type, res["unitId"], building_id, exclude=case_ref[0] or "")
        if prec:
            emit(
                "case.similar",
                "precedents",
                f"{len(prec)} precedent(s): " + ", ".join(f"{x['id']} ({x['why']})" for x in prec[:3]),
                {"items": prec},
                [x["id"] for x in prec],
            )
        if budget_eur is not None:
            emit(
                "budget.set",
                "case_manager",
                f"Ticket budget set to {budget_eur:.0f} EUR",
                {"budget_eur": budget_eur, "by": "request"},
            )
        money_total, committed = self._ticket_money(case_ref[0], prio)
        money_left = round(money_total - committed, 2)
        emit(
            "budget.checked",
            "guards",
            f"Ticket budget {money_total:.0f} EUR, committed {committed:.0f}, left {money_left:.0f}",
            {"budget_eur": money_total, "committed_eur": committed, "left_eur": money_left},
        )
        incident_cases: list[str] = []
        ct_cfg = playbook()["case_types"][case_type]
        if building_id and ct_cfg["scope_rule"] == "building_if_central_asset":
            peers = [
                c
                for c in detectors.same_building_cases(
                    self.open_cases(), building_id, case_type, now, playbook()["building_window_minutes"]
                )
                if c["case_id"] != case_ref[0]
                and c.get("reservation_id") != rid
                and detectors.on_site(pack().reservations.get(c.get("reservation_id") or ""), detectors.today())
            ]
            if not detectors.on_site(pack().reservations.get(rid), detectors.today()):
                peers = []  # a past or future stay is not part of today's building incident
            already = current(case_ref[0], self.store.list(case_id=case_ref[0])).scope == "building"
            if peers:
                incident_cases = sorted({c["case_id"] for c in peers} | {case_ref[0]})
            if peers and not already:
                mins = max(
                    1, int((now - min(datetime.fromisoformat(c["opened_at"]) for c in peers)).total_seconds() // 60)
                )
                because = (
                    f"{len(incident_cases)} {case_type} cases, same building, within {mins} min "
                    f"(rule: {playbook()['building_window_minutes']} min)"
                )
                payload = {
                    "to": "building",
                    "scope_id": building_id,
                    "cases": incident_cases,
                    "incident_id": f"incident-{building_id}-{case_type}",
                }
                for cid in incident_cases:
                    peer_scope = current(cid, self.store.list(case_id=cid)).scope if cid != case_ref[0] else ""
                    if cid != case_ref[0] and peer_scope != "building":  # earlier guests' cases widen too
                        ev = self.store.append(
                            "scope.widened",
                            run_id=emit.run_id,
                            actor="case_manager",
                            summary=f"Scope unit → building: {because}",
                            case_id=cid,
                            payload=payload,
                            refs=[building_id],
                        )
                        self._graph_record(ev)
                emit(
                    "scope.widened",
                    "case_manager",
                    f"Scope unit → building: {because}",
                    {
                        "to": "building",
                        "scope_id": building_id,
                        "cases": incident_cases,
                        "incident_id": f"incident-{building_id}-{case_type}",
                    },
                    [building_id, *[c.get("reservation_id") for c in peers]],
                )

        if shot:
            self._photo_attach(shot, rid, res["unitId"], emit)

        # 4. deterministic detectors
        findings: list[str] = []
        lock_alerts: list[dict] = []
        with tracing.stage("detectors"):
            for f in detectors.low_lock_battery(p, res["unitId"]):
                tonight = detectors.arrivals_tonight(p, res["unitId"], clock)
                lock_alerts.append(
                    {"lock_id": f.payload["id"], "battery": f.payload["battery"], "tonight": bool(tonight)}
                )
                emit(
                    "detector.fired",
                    "detector:lock_battery",
                    f.summary + (f"; arrival tonight: {tonight[0]['guestFirstName']}" if tonight else ""),
                    {**f.payload, "arrivals_tonight": tonight},
                    f.refs,
                )
                emit(
                    "fact.recorded",
                    "detector:lock_battery",
                    f"battery {f.payload['battery']}%",
                    {
                        "predicate": "lock.battery",
                        "value": f.payload["battery"],
                        "source": "smart_lock telemetry",
                        "confidence": 1.0,
                    },
                    [f.payload["id"]],
                )
                findings.append(f.summary)
            knowledge = p.knowledge_for(text, chain_ids)
            conflict_text = text + " " + " ".join(k["excerpt"] for k in knowledge)
            for f in detectors.amenity_conflicts(p, res["unitId"], conflict_text):
                emit("conflict.detected", "detector:fact_conflict", f.summary, f.payload, f.refs)
                findings.append("conflict: " + f.summary)
            for f in detectors.auto_reply_conflicts(p, rid, res["unitId"]):
                emit("conflict.detected", "detector:auto_reply", f.summary, f.payload, f.refs)
                findings.append("conflict: " + f.summary)
            for k in knowledge:
                if k["stale"]:
                    emit(
                        "conflict.detected",
                        "detector:stale_knowledge",
                        f"Knowledge '{k['title']}' is out of date: {k['stale']}",
                        {"knowledge_id": k["id"], "reason": k["stale"]},
                        [k["id"], res["unitId"]],
                    )
                    findings.append(f"stale knowledge: {k['title']} ({k['stale']})")
            for f in detectors.broken_promises(p, rid, clock):
                emit("detector.fired", "detector:broken_promise", f.summary, f.payload, f.refs)
                findings.append(f.summary)
            for f in detectors.double_bookings(p, res["unitId"]):
                emit("detector.fired", "detector:double_booking", f.summary, f.payload, f.refs)
                findings.append(f.summary)
            for f in detectors.building_emails(p, res["unitId"], case_type):
                emit("detector.fired", "detector:ops_mailbox", f.summary, {"email_id": f.payload["id"]}, f.refs)
                emit(
                    "fact.recorded",
                    "detector:ops_mailbox",
                    f"mailbox: {f.payload['subject']}",
                    {
                        "predicate": "ops_mailbox.notice",
                        "value": f.payload["subject"],
                        "source": f.payload["id"],
                        "confidence": 0.8,
                    },
                    [building_id or res["unitId"]],
                )
                findings.append(f.summary)
            repeat = detectors.repeat_failures(p, res["unitId"], case_type)
            if repeat:
                emit(
                    "detector.fired",
                    "detector:repeat_failure",
                    f"Repeat failure: {len(repeat)} earlier {case_type} job(s) in this unit; last note: "
                    f"{(repeat[-1].get('notes') or '')[:140]}",
                    {"jobs": [j["jobId"] for j in repeat]},
                    [res["unitId"]],
                )
                findings.append(f"repeat failure ({len(repeat)} jobs)")
        if triage:
            for fact in triage.facts[:6]:
                emit(
                    "fact.recorded",
                    "triage_agent",
                    f"{fact.predicate} = {fact.value}",
                    {**fact.model_dump(), "source": "guest_message"},
                    [rid],
                )

        # 5. investigator agent with MCP tools (data, graph, web)
        ctx = {"text": text, "unit_id": res["unitId"], "building_id": building_id, "chain_ids": chain_ids}
        evidence = ""
        with tracing.stage("investigate", mode="case"):
            if self._may_call("investigator_agent", budget, emit):
                emit("agent.started", "investigator_agent", "Investigator collects evidence via MCP", {})
                evidence = await self.agents.run(
                    "investigator_agent",
                    f"Case {case_ref[0]} ({case_type}, {prio}). Latest guest message: {text}\n"
                    f"Conversation so far:\n{mem.transcript(6, 200)}\n"
                    f"reservation_id={rid} unit_id={res['unitId']} building_id={building_id}\n"
                    f"Detector findings so far: {findings or 'none'}\n"
                    f"Precedents already found: {[x['id'] for x in prec] or 'none'} (similar_cases has details)",
                    self._agent_cb(emit),
                    budget,
                )
            if not evidence:
                evidence = fallback_investigate(ctx, self._agent_cb(emit))
        ev_index = self._evidence_index(emit.run_id, knowledge, prec)
        emit(
            "agent.output",
            "investigator_agent" if self.use_llm else "investigator(fallback)",
            "Evidence collected",
            {"evidence": evidence[:3000], "evidence_ids": len(ev_index)},
            [res["unitId"]],
        )

        # 6. planner agent chooses from allowed steps; guards decide
        steps = allowed_steps(case_type)
        _, hint_opts = dispatch.search(case_type, city, clock, priority=prio, budget_left=money_left)
        vendor_hint = "\n".join(f"- {o.name}: {o.why}" for o in hint_opts) or "- none (internal team)"
        plan: Plan | None = None
        if self._may_call("planner_agent", budget, emit):
            emit(
                "agent.started",
                "planner_agent",
                f"Planner picks from {len(steps)} allowed steps",
                {"allowed": steps},
            )
            with tracing.stage("plan"):
                raw = await self.agents.run(
                    "planner_agent",
                    f"Case type: {case_type}, priority {prio}, scope "
                    f"{'building incident' if incident_cases else 'unit'}.\nAllowed steps: {steps}\n"
                    f"Required steps: {required_steps(case_type)}\n"
                    f"Teams: {[t['name'] for t in p.teams()]}\nFindings: {findings}\n"
                    f"Evidence ids (cite in refs):\n"
                    + "\n".join(f"- {k}: {v}" for k, v in list(ev_index.items())[:24])
                    + "\nPrecedents (cite in refs when you follow one):\n"
                    + ("\n".join(f"- {x['id']} [{x['why']}] {x['summary']} → {x['outcome']}" for x in prec) or "- none")
                    + f"\nTicket budget: {money_total:.0f} EUR, {money_left:.0f} EUR left. "
                    + "Vendor options for a job (code books the best one that fits the budget):\n"
                    + vendor_hint
                    + f"\nConversation so far:\n{mem.transcript(6, 200)}\nEvidence:\n{evidence[:2500]}",
                    self._agent_cb(emit),
                    budget,
                )
            plan = parse(Plan, raw)
            if plan:  # job category is set by code only (lock detector, case type); drop what the model wrote
                plan = plan.model_copy(update={"steps": [s.model_copy(update={"category": None}) for s in plan.steps]})
        plan = plan or fallback_plan(case_type, prio, findings)
        plan = self._with_required_steps(plan, case_type, ct_cfg["job_team"], emit)
        plan = self._with_lock_job(plan, lock_alerts, ev_index, emit)
        emit(
            "agent.output",
            "planner_agent" if self.use_llm else "planner(fallback)",
            plan.summary[:200],
            {"plan": plan.model_dump()},
        )
        planner_actor = "planner_agent" if self.use_llm else "planner(fallback)"
        executed: list[str] = []
        night = detectors.is_night(clock)
        incident_job_exists = incident_cases and any(
            e.type == "job.created" and e.case_id in incident_cases for e in self.store.list()
        )
        prec_ids = {x["id"] for x in prec}
        job_categories: set[str] = set()
        booked: list[dispatch.Option] = []
        for st in plan.steps:
            args = {"team": st.team, "amount_eur": st.amount_eur}
            refs, ref_source = self._refs_for(st, ev_index, prec)
            category = self._job_category(st, case_type) if st.step == "create_job" else None
            g = guard(st.step, case_type, args, night=night)
            emit(
                "step.proposed",
                planner_actor,
                f"{st.step}: {st.why[:120]}",
                st.model_dump() | {"refs": refs, "ref_source": ref_source, "category": category},
                refs,
            )

            def decide(outcome: str, why: str, st=st, refs=refs, ref_source=ref_source) -> None:
                emit(
                    "decision.recorded",
                    "guards",
                    f"{st.step} {outcome} · {len(refs)} reference(s) ({ref_source})",
                    {
                        "step": st.step,
                        "outcome": outcome,
                        "why": why,
                        "refs": refs,
                        "precedents": [r for r in refs if r in prec_ids],
                        "ref_source": ref_source,
                        "case_type": case_type,
                    },
                    refs,
                )

            if not refs:
                emit(
                    "decision.flagged",
                    "guards",
                    f"{st.step} has no evidence or precedent behind it; flagged for review",
                    {"step": st.step},
                )
            if not g.allowed:
                emit(
                    "guard.blocked",
                    "guards",
                    f"Blocked {st.step}: {g.reason}",
                    {"step": st.step, "reason": g.reason},
                )
                decide("blocked", g.reason)
                continue
            if st.step == "create_job" and incident_job_exists and category == case_type:
                emit(
                    "guard.blocked",
                    "guards",
                    "No second ticket: the building incident already has a job",
                    {"step": st.step, "reason": "dedupe building incident", "category": category},
                )
                decide("blocked", "dedupe building incident")
                continue
            if st.step == "create_job" and category in job_categories:
                emit(
                    "guard.blocked",
                    "guards",
                    f"No duplicate job: this case already got a {category} job in this run",
                    {"step": st.step, "reason": "dedupe same category", "category": category},
                )
                decide("blocked", "dedupe same category")
                continue
            if st.step == "create_job":
                job_categories.add(category or case_type)
            vendor: dispatch.Option | None = None
            if st.step == "create_job":
                vendor, blocked_why = self._book_vendor(emit, category or case_type, city, prio, money_left, set())
                if blocked_why:
                    emit(
                        "guard.blocked",
                        "guards",
                        f"Blocked create_job: {blocked_why}",
                        {"step": st.step, "reason": blocked_why, "category": category or case_type},
                    )
                    decide("blocked", blocked_why)
                    continue
                if vendor:
                    money_left = round(money_left - float(vendor.est_cost_eur or 0), 2)
            if st.step == "propose_compensation" and float(st.amount_eur or 0) > money_left:
                why_money = (
                    f"{st.amount_eur:.0f} EUR is over the {money_left:.0f} EUR left on the ticket: needs human approval"
                )
                emit(
                    "guard.blocked",
                    "guards",
                    f"Blocked propose_compensation: {why_money}",
                    {"step": st.step, "reason": why_money},
                )
                decide("blocked", why_money)
                continue
            emit("guard.passed", "guards", f"{st.step}: {g.reason}", {"step": st.step})
            if st.step == "create_job":
                team = vendor.team if vendor else (st.team or ct_cfg["job_team"])
                emit(
                    "job.created",
                    "actuator",
                    f"Job for {team}: {st.job_title or case_type}"
                    + (f" → {vendor.name}, {vendor.why}" if vendor else " (internal team)"),
                    {
                        "job_id": f"job-sk-{uuid.uuid4().hex[:6]}",
                        "team": team,
                        "category": category or case_type,
                        "title": st.job_title or case_type,
                        "sla_minutes": playbook()["sla_minutes"][prio],
                        "due": (now + timedelta(minutes=playbook()["sla_minutes"][prio])).isoformat(timespec="minutes"),
                        "vendor_id": vendor.vendor_id if vendor else None,
                        "vendor": vendor.name if vendor else None,
                        "eta": vendor.eta if vendor else None,
                        "est_cost_eur": vendor.est_cost_eur if vendor else 0,
                        "price_assumed": vendor.assumed_price if vendor else False,
                        "budget_left_eur": money_left,
                    },
                    [res["unitId"]],
                )
                if vendor:
                    booked.append(vendor)
            emit(
                "step.executed",
                "actuator",
                f"Executed {st.step}",
                {"step": st.step, "args": args, "status_after": "in_progress"},
            )
            decide("executed", st.why)
            executed.append(st.step)

        # 7. writer agent, reviewer, leak filter
        _, committed = self._ticket_money(case_ref[0], prio)
        emit(
            "budget.checked",
            "guards",
            f"After the plan: {committed:.0f} of {money_total:.0f} EUR committed",
            {"budget_eur": money_total, "committed_eur": committed, "left_eur": round(money_total - committed, 2)},
        )
        snap = clock
        upd = next_update(prio, snap)
        facts = [f"{s.step}: {s.why}" for s in plan.steps if s.step in executed] + [plan.summary]
        facts += [
            f"technician {v.name} arrives {dispatch.fmt_when(datetime.fromisoformat(v.eta), snap)}"
            for v in booked
            if v.eta
        ]
        facts.append(f"next update to the guest: {dispatch.fmt_when(upd, snap)}")
        scope_note = "building-wide issue, other guests affected" if incident_cases else "this flat"
        reply = await self._write_reply(
            emit, budget, res, text, mem, executed, facts, evidence, scope_note, when_text(upd, snap, res["language"])
        )
        self._case_state(emit, case_ref[0])
        return reply

    # ---------------- reply: writer -> reviewer -> leak filter ----------------
    async def _write_reply(
        self,
        emit,
        budget: RunBudget,
        res: dict,
        text: str,
        mem,
        executed: list[str],
        facts: list[str],
        evidence: str,
        scope_note: str,
        when: str,
    ) -> str:
        lang = res["language"] or "en"
        name = res["guestFirstName"]
        reply = ""
        if "reply_guest" in executed and self._may_call("writer_agent", budget, emit):
            emit("agent.started", "writer_agent", "Writer drafts the guest reply", {})
            reply = await self.agents.run(
                "writer_agent",
                f"Guest first name: {name}, language: {lang}.\n"
                f"Conversation so far:\n{mem.transcript(6, 200)}\nLatest message: {text}\n"
                f"Executed steps: {executed}. Scope: {scope_note}.\n"
                "Facts you may state (nothing else):\n- "
                + "\n- ".join(facts)
                + f"\nInvestigator notes:\n{evidence[:1200]}",
                self._agent_cb(emit),
                budget,
            )
        reply = reply.strip() or fallback_reply(lang, name, executed, when)
        team_text = "\n".join(x.text for x in mem.team_lines)
        facts_only = "\n".join(facts) + "\n" + team_text + "\n" + evidence[:3000]
        grounding = facts_only + "\n" + "\n".join(x.text for x in mem.guest_lines) + "\n" + text
        first = review = reviewer.check(reply, grounding, executed, facts_only)
        final = "writer"
        if not review.ok and self._may_call("reviewer_agent", budget, emit):
            emit("agent.started", "reviewer_agent", "Reviewer checks unsupported claims", {})
            raw = await self.agents.run(
                "reviewer_agent",
                f"Draft reply:\n{reply}\nFacts you may state:\n- "
                + "\n- ".join(facts)
                + f"\nTeam messages so far:\n{team_text[-1200:]}"
                + "\nUnsupported claims found by the code check: "
                + "; ".join(f"{c.kind} '{c.text}'" for c in review.unsupported),
                self._agent_cb(emit),
                budget,
            )
            rr = parse(ReplyReview, raw)
            if rr and rr.verdict == "revise" and rr.revised_reply.strip():
                second = reviewer.check(rr.revised_reply, grounding, executed, facts_only)
                if second.ok:
                    reply, review, final = rr.revised_reply.strip(), second, "reviewer_agent"
        if not review.ok:
            reply = fallback_reply(lang, name, executed, when)
            review, final = (
                reviewer.check(reply, grounding + "\n" + when, executed, facts_only + "\n" + when),
                "template",
            )
        emit(
            "reply.reviewed",
            "reviewer",
            f"{len(first.claims)} claim(s) checked, {len(first.unsupported)} unsupported"
            + ("" if first.ok else f" → sent the {final.replace('_', ' ')} version"),
            {
                "checked": len(first.claims),
                "unsupported": [c.__dict__ for c in first.unsupported],
                "unsupported_after": [c.__dict__ for c in review.unsupported],
                "final": final,
                "claims": [c.__dict__ for c in first.claims][:20],
            },
        )
        if leaks(reply):  # contact data, code patterns, and the access codes known from the data
            emit(
                "guard.blocked",
                "leak_filter",
                "Reply contained contact data or a code; replaced by template",
                {},
            )
            reply = fallback_reply(lang, name, executed, when)
        emit(
            "reply.sent",
            "writer_agent" if final != "template" and self.use_llm else "writer(fallback)",
            "Reply sent to the guest",
            {"text": reply, "reviewed": final},
            [res["id"]],
        )
        return reply

    def _book_vendor(
        self, emit, category: str, city: str, prio: str, money_left: float, exclude: set[str]
    ) -> tuple[dispatch.Option | None, str]:
        """Search vendors for a job. Returns (vendor or None, blocked reason or '')."""
        chosen, options = dispatch.search(
            category, city, snapshot_now(), priority=prio, budget_left=money_left, exclude=exclude
        )
        if not options:
            return None, ""  # nobody external does this category: the internal team takes it
        emit(
            "vendor.search",
            "dispatcher",
            f"{len(options)} option(s) for a {category} job, {money_left:.0f} EUR left: "
            + (f"chose {chosen.name} ({chosen.why})" if chosen else "none fits"),
            {
                "category": category,
                "budget_left_eur": money_left,
                "chosen": chosen.vendor_id if chosen else None,
                "options": [o.to_dict() for o in options],
            },
        )
        if chosen:
            return chosen, ""
        priced = [o for o in options if o.available and o.est_cost_eur is not None]
        if priced:
            cheapest = min(priced, key=lambda o: o.est_cost_eur)
            return None, (
                f"no vendor fits the ticket budget (cheapest {cheapest.name} about {cheapest.est_cost_eur:.0f} EUR, "
                f"{money_left:.0f} EUR left): needs human approval for more budget"
            )
        return None, "no vendor available in the next 7 days: needs a human decision"

    def _case_state(self, emit, case_id: str) -> None:
        view = current(case_id, self.store.list(case_id=case_id))
        emit(
            "case.state",
            "projection",
            f"Case is {view.status}, scope {view.scope}, {len(view.jobs)} job(s)",
            {"status": view.status, "scope": view.scope, "priority": view.priority},
        )
