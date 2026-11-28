"""The case brain: one pipeline per message, every step an event.

guest message -> resolve entities -> fast classifier -> triage agent -> case manager (open, link,
widen scope) -> detectors -> investigator agent (MCP tools: data, graph, web) -> planner agent ->
guards -> actions -> writer agent -> leak filter -> reply.
Operator questions skip the case part: classifier -> investigator agent -> answer.
"""

import asyncio
import re
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta

from . import detectors, tracing
from .agents import AgentRunner, Plan, PlannedStep, Triage, fallback_investigate, fallback_plan, fallback_reply, parse
from .classifier import classify
from .config import SETTINGS
from .data import pack, snapshot_now
from .events import Event, EventStore, current
from .graph import graph
from .playbook import allowed_steps, guard, initial_priority, playbook, required_steps

LEAK = re.compile(r"[\w.+-]+@[\w-]+\.[\w.]+|\+?\d[\d \-/]{7,}\d|\b\d{4,6}#?\b")
PRIORITY_ORDER = ["P1", "P2", "P3", "P4"]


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


class Brain:
    def __init__(self, store: EventStore) -> None:
        self.store = store
        self.agents = AgentRunner()

    # ---------------- helpers ----------------
    def _emitter(self, run_id: str, case_ref: list[str | None]):
        last = {"seq": -1}

        def emit(type_: str, actor: str, summary: str, payload: dict | None = None, refs=()) -> None:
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
            graph().record_event(ev)

        emit.run_id = run_id
        return emit

    def open_cases(self) -> list[dict]:
        out = {}
        for ev in self.store.list():
            if ev.type == "case.opened":
                out[ev.case_id] = {"case_id": ev.case_id, "opened_at": ev.at, **ev.payload}
            elif ev.type == "case.closed":
                out.pop(ev.case_id, None)
        return list(out.values())

    # ---------------- entry point ----------------
    async def handle(self, text: str, reservation_id: str | None, role: str) -> RunResult:
        run_id = uuid.uuid4().hex[:12]
        case_ref: list[str | None] = [None]
        emit = self._emitter(run_id, case_ref)
        t0 = time.perf_counter()
        with tracing.stage("brain.run", run_id=run_id, role=role) as root:
            trace_id = tracing.current_trace_id()
            if role == "operator" or not reservation_id:
                answer = await self._question(text, emit)
                mode = "question"
            else:
                answer = await self._guest_case(text, reservation_id, emit, case_ref)
                mode = "case"
            emit(
                "run.completed",
                "brain",
                f"Done in {time.perf_counter() - t0:.1f}s",
                {"duration_ms": round((time.perf_counter() - t0) * 1000), "trace_id": trace_id, "mode": mode},
            )
            root.set_attribute("spare_key.case_id", case_ref[0] or "")
        return RunResult(
            run_id, case_ref[0], answer, trace_id, len(self.store.list(run_id=run_id)), mode, SETTINGS.use_llm
        )

    # ---------------- operator question ----------------
    async def _question(self, text: str, emit) -> str:
        emit("message.received", "operator", "Operator question", {"text": text[:1000]})
        cat = await asyncio.to_thread(classify, text)
        emit(
            "classified",
            "classifier",
            f"Topic looks like {cat.case_type} ({cat.method}, {cat.latency_ms} ms)",
            cat.__dict__,
        )
        ids = re.findall(r"\b(?:rsv|unt|bld|prp)-[0-9a-f]{12}\b", text)
        with tracing.stage("investigate", mode="question"):
            if SETTINGS.use_llm:
                emit("agent.started", "investigator_agent", "Investigator answers with MCP tools", {})
                prompt = (
                    f"Operator question: {text}\nKnown ids in the question: {ids or 'none'}\n"
                    f"Snapshot time: {SETTINGS.snapshot_at}. Answer the question."
                )
                answer = await self.agents.run("investigator_agent", prompt, self._agent_cb(emit))
            else:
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
            "investigator_agent" if SETTINGS.use_llm else "investigator(fallback)",
            "Answer to the operator",
            {"text": answer[:3000]},
            ids,
        )
        return answer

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

    # ---------------- guest case ----------------
    async def _guest_case(self, text: str, rid: str, emit, case_ref: list[str | None]) -> str:
        p = pack()
        res = p.reservation_view(rid)
        if not res:
            emit("message.rejected", "resolver", "Unknown reservation", {"reservation_id": rid[:20]})
            return "Unknown reservation."
        chain = p.chain(res["unitId"])
        chain_ids = [n["resourceId"] for n in chain]
        building = next((n for n in chain if n["layer"] == "building"), None)
        building_id = building["resourceId"] if building else None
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

        # 1. fast classifier
        with tracing.stage("classify"):
            cat = await asyncio.to_thread(classify, text)
        emit(
            "classified",
            "classifier",
            f"{cat.case_type} ({cat.method}, conf {cat.confidence}, {cat.latency_ms} ms)",
            cat.__dict__,
        )

        # 2. triage agent (LLM) refines and extracts facts
        triage: Triage | None = None
        if SETTINGS.use_llm:
            emit("agent.started", "triage_agent", "Triage agent checks the category and extracts facts", {})
            with tracing.stage("triage"):
                raw = await self.agents.run(
                    "triage_agent",
                    f"Guest message: {text}\nFast classifier suggestion: {cat.case_type} ({cat.confidence})\n"
                    f"Guest language on booking: {res['language']}, children: {res['children']}",
                    self._agent_cb(emit),
                )
            triage = parse(Triage, raw)
        case_type = triage.case_type if triage else cat.case_type
        prio, why_prio = initial_priority(case_type, text)
        jev_urgency = cat.urgency if cat.method == "jev" and cat.case_type == case_type else None
        if jev_urgency and PRIORITY_ORDER.index(jev_urgency) < PRIORITY_ORDER.index(prio):
            prio, why_prio = jev_urgency, f"{jev_urgency} from Jev urgency decision (typed choice)"
        if triage and triage.vulnerable_guest and prio != "P1":
            prio, why_prio = "P1", "P1 because the triage agent found a vulnerable guest"
        if triage and PRIORITY_ORDER.index(triage.urgency) < PRIORITY_ORDER.index(prio):
            prio, why_prio = triage.urgency, f"{triage.urgency} from triage: {triage.reasoning[:120]}"
        emit(
            "agent.output",
            "triage_agent" if triage else "triage(fallback)",
            f"{case_type}, {prio}" + (" (model)" if triage else " (classifier + playbook)"),
            {"triage": triage.model_dump() if triage else None, "priority_reason": why_prio},
        )

        # 3. case manager: one case per guest; same building + type within the window -> building incident
        now = datetime.now(UTC)
        existing = next(
            (c for c in self.open_cases() if c.get("reservation_id") == rid and c.get("case_type") == case_type),
            None,
        )
        if existing:
            case_ref[0] = existing["case_id"]
            emit(
                "case.updated",
                "case_manager",
                f"Follow-up message on open case {existing['case_id']}",
                {},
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
                    "reservation_id": rid,
                    "unit_id": res["unitId"],
                    "building_id": building_id,
                    "owner_team": playbook()["responsible_team"],
                },
                [rid, res["unitId"]],
            )
        incident_cases: list[str] = []
        ct_cfg = playbook()["case_types"][case_type]
        if building_id and ct_cfg["scope_rule"] == "building_if_central_asset":
            peers = [
                c
                for c in detectors.same_building_cases(
                    self.open_cases(), building_id, case_type, now, playbook()["building_window_minutes"]
                )
                if c["case_id"] != case_ref[0] and c.get("reservation_id") != rid
            ]
            if peers:
                incident_cases = sorted({c["case_id"] for c in peers} | {case_ref[0]})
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
                    if cid != case_ref[0]:  # earlier guests' cases widen too
                        ev = self.store.append(
                            "scope.widened",
                            run_id=emit.run_id,
                            actor="case_manager",
                            summary=f"Scope unit → building: {because}",
                            case_id=cid,
                            payload=payload,
                            refs=[building_id],
                        )
                        graph().record_event(ev)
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

        # 4. deterministic detectors
        findings: list[str] = []
        with tracing.stage("detectors"):
            for f in detectors.low_lock_battery(p, res["unitId"]):
                tonight = detectors.arrivals_tonight(p, res["unitId"])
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
            repeat = [
                j
                for j in p.jobs
                if j.get("unitResourceId") == res["unitId"]
                and j.get("department") == "maintenance"
                and case_type.split("_")[0] in f"{j.get('name', '')} {j.get('notes', '')}".lower()
            ]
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
        with tracing.stage("investigate", mode="case"):
            if SETTINGS.use_llm:
                emit("agent.started", "investigator_agent", "Investigator collects evidence via MCP", {})
                evidence = await self.agents.run(
                    "investigator_agent",
                    f"Case {case_ref[0]} ({case_type}, {prio}). Guest message: {text}\n"
                    f"reservation_id={rid} unit_id={res['unitId']} building_id={building_id}\n"
                    f"Detector findings so far: {findings or 'none'}",
                    self._agent_cb(emit),
                )
            else:
                evidence = fallback_investigate(ctx, self._agent_cb(emit))
        emit(
            "agent.output",
            "investigator_agent" if SETTINGS.use_llm else "investigator(fallback)",
            "Evidence collected",
            {"evidence": evidence[:3000]},
            [res["unitId"]],
        )

        # 6. planner agent chooses from allowed steps; guards decide
        steps = allowed_steps(case_type)
        plan: Plan | None = None
        if SETTINGS.use_llm:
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
                    f"Teams: {[t['name'] for t in p.teams()]}\nFindings: {findings}\nEvidence:\n{evidence[:2500]}",
                    self._agent_cb(emit),
                )
            plan = parse(Plan, raw)
        plan = plan or fallback_plan(case_type, prio, findings)
        plan = self._with_required_steps(plan, case_type, ct_cfg["job_team"], emit)
        emit(
            "agent.output",
            "planner_agent" if SETTINGS.use_llm else "planner(fallback)",
            plan.summary[:200],
            {"plan": plan.model_dump()},
        )
        planner_actor = "planner_agent" if SETTINGS.use_llm else "planner(fallback)"
        executed: list[str] = []
        night = detectors.is_night(snapshot_now())
        incident_job_exists = incident_cases and any(
            e.type == "job.created" and e.case_id in incident_cases for e in self.store.list()
        )
        for st in plan.steps:
            args = {"team": st.team, "amount_eur": st.amount_eur}
            g = guard(st.step, case_type, args, night=night)
            emit("step.proposed", planner_actor, f"{st.step}: {st.why[:120]}", st.model_dump())
            if not g.allowed:
                emit(
                    "guard.blocked",
                    "guards",
                    f"Blocked {st.step}: {g.reason}",
                    {"step": st.step, "reason": g.reason},
                )
                continue
            if st.step == "create_job" and incident_job_exists:
                emit(
                    "guard.blocked",
                    "guards",
                    "No second ticket: the building incident already has a job",
                    {"step": st.step, "reason": "dedupe building incident"},
                )
                continue
            emit("guard.passed", "guards", f"{st.step}: {g.reason}", {"step": st.step})
            if st.step == "create_job":
                team = st.team or ct_cfg["job_team"]
                emit(
                    "job.created",
                    "actuator",
                    f"Job for {team}: {st.job_title or case_type}",
                    {
                        "job_id": f"job-sk-{uuid.uuid4().hex[:6]}",
                        "team": team,
                        "title": st.job_title or case_type,
                        "sla_minutes": playbook()["sla_minutes"][prio],
                        "due": (now + timedelta(minutes=playbook()["sla_minutes"][prio])).isoformat(timespec="minutes"),
                    },
                    [res["unitId"]],
                )
            emit(
                "step.executed",
                "actuator",
                f"Executed {st.step}",
                {"step": st.step, "args": args, "status_after": "in_progress"},
            )
            executed.append(st.step)

        # 7. writer agent + leak filter
        sla = playbook()["sla_minutes"][prio]
        when = (snapshot_now() + timedelta(minutes=max(sla, 60))).strftime("%a %H:%M")
        reply = ""
        if SETTINGS.use_llm and "reply_guest" in executed:
            emit("agent.started", "writer_agent", "Writer drafts the guest reply", {})
            reply = await self.agents.run(
                "writer_agent",
                f"Guest first name: {res['guestFirstName']}, language: {res['language']}. Message: {text}\n"
                f"Executed steps: {executed}. Next update by {when}. Scope: "
                f"{'building-wide issue, other guests affected' if incident_cases else 'this flat'}.",
                self._agent_cb(emit),
            )
        reply = reply or fallback_reply(res["language"] or "en", res["guestFirstName"], executed, when)
        if LEAK.search(reply):
            emit(
                "guard.blocked",
                "leak_filter",
                "Reply contained contact data or a code; replaced by template",
                {},
            )
            reply = fallback_reply(res["language"] or "en", res["guestFirstName"], executed, when)
        emit(
            "reply.sent",
            "writer_agent" if SETTINGS.use_llm else "writer(fallback)",
            "Reply sent to the guest",
            {"text": reply},
            [rid],
        )
        view = current(case_ref[0], self.store.list(case_id=case_ref[0]))
        emit(
            "case.state",
            "projection",
            f"Case is {view.status}, scope {view.scope}, {len(view.jobs)} job(s)",
            {"status": view.status, "scope": view.scope, "priority": view.priority},
        )
        return reply
