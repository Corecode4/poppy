"""Stage 7: every planned step passes the guards before it runs. Each one ends as a recorded decision with the
evidence behind it: executed, or blocked with the reason (playbook rule, duplicate job, budget)."""

import uuid
from datetime import timedelta

from case_brain.agents.schemas import PlannedStep
from case_brain.application import detectors
from case_brain.application.pipeline.booking import book_vendor, job_payload
from case_brain.application.pipeline.context import RunContext, agent_actor
from case_brain.application.pipeline.state import GuestCase
from case_brain.domain import conversation
from case_brain.domain.playbook import guard, playbook
from case_brain.infrastructure.data_pack import snapshot_now


def refs_for(st: PlannedStep, ev_index: dict[str, str], prec: list[dict]) -> tuple[list[str], str]:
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


def job_category(st: PlannedStep, case_type: str) -> str:
    """Which problem a job is for. The building-incident dedupe only blocks jobs for the same problem."""
    if st.category:
        return st.category
    text = f"{st.job_title or ''} {st.why}".lower()
    if ("lock" in text and "battery" in text) or "smart lock" in text:
        return "lock_battery"
    return case_type


class StepExecutor:
    """Runs the plan's steps in order and keeps the run's bookkeeping (money left, job categories)."""

    def __init__(self, ctx: RunContext, case: GuestCase) -> None:
        self.ctx, self.case = ctx, case
        self.night = detectors.is_night(snapshot_now())
        self.incident_job_exists = bool(case.incident_cases) and any(
            e.type == "job.created" and e.case_id in case.incident_cases for e in ctx.store.list()
        )
        self.precedent_ids = {x["id"] for x in case.precedents}
        earlier = ctx.store.list(case_id=case.case_id) if case.case_id else []
        replaced = {e.payload.get("replaces") for e in earlier if e.type == "job.created"}
        dropped = {e.payload.get("job_id") for e in earlier if e.type == "job.disrupted"}
        # one live job per problem per case, across every turn of the conversation
        self.job_categories: set[str] = {
            str(e.payload.get("category"))
            for e in earlier
            if e.type == "job.created" and e.payload.get("job_id") not in replaced | dropped
        }
        self.done_before = {str(e.payload.get("step")) for e in earlier if e.type == "step.executed"}

    def run(self) -> None:
        for st in self.case.plan.steps:
            self._step(st)

    def _decide(self, st: PlannedStep, outcome: str, why: str, refs: list[str], ref_source: str) -> None:
        self.ctx.emit(
            "decision.recorded",
            "guards",
            f"{st.step} {outcome} · {len(refs)} reference(s) ({ref_source})",
            {
                "step": st.step,
                "outcome": outcome,
                "why": why,
                "refs": refs,
                "precedents": [r for r in refs if r in self.precedent_ids],
                "ref_source": ref_source,
                "case_type": self.case.case_type,
            },
            refs,
        )

    def _block(self, st: PlannedStep, summary: str, payload: dict, why: str, refs: list[str], source: str) -> None:
        self.ctx.emit("guard.blocked", "guards", summary, {"step": st.step, **payload})
        self._decide(st, "blocked", why, refs, source)

    def _skip(self, st: PlannedStep, why: str) -> None:
        """A step the conversation already covered: recorded, not repeated, not a block for a human."""
        self.ctx.emit("step.skipped", "guards", f"Skipped {st.step}: {why}", {"step": st.step, "reason": why})

    def _step(self, st: PlannedStep) -> None:
        ctx, case = self.ctx, self.case
        args = {"team": st.team, "amount_eur": st.amount_eur}
        refs, source = refs_for(st, case.evidence_index, case.precedents)
        is_job = st.step == "create_job"
        category = job_category(st, case.case_type) if is_job else None
        verdict = guard(st.step, case.case_type, args, night=self.night)
        ctx.emit(
            "step.proposed",
            agent_actor("planner_agent"),
            f"{st.step}: {st.why[:120]}",
            st.model_dump() | {"refs": refs, "ref_source": source, "category": category},
            refs,
        )
        if not refs:
            ctx.emit(
                "decision.flagged",
                "guards",
                f"{st.step} has no evidence or precedent behind it; flagged for review",
                {"step": st.step},
            )
        if not verdict.allowed:
            return self._block(
                st, f"Blocked {st.step}: {verdict.reason}", {"reason": verdict.reason}, verdict.reason, refs, source
            )
        if conversation.is_once_per_case(st.step, case.turn_kind) and st.step in self.done_before:
            return self._skip(st, f"{st.step} was already done on this case")
        if is_job and category in self.job_categories and self.done_before:
            return self._skip(st, f"this case already has a live {category} job")
        if is_job and self.incident_job_exists and category == case.case_type:
            return self._block(
                st,
                "No second ticket: the building incident already has a job",
                {"reason": "dedupe building incident", "category": category},
                "dedupe building incident",
                refs,
                source,
            )
        if is_job and category in self.job_categories:
            return self._block(
                st,
                f"No duplicate job: this case already got a {category} job in this run",
                {"reason": "dedupe same category", "category": category},
                "dedupe same category",
                refs,
                source,
            )
        vendor = None
        if is_job:
            self.job_categories.add(category or case.case_type)
            vendor, blocked = book_vendor(
                ctx, category or case.case_type, case.city, case.priority, case.money_left, set()
            )
            if blocked:
                return self._block(
                    st,
                    f"Blocked create_job: {blocked}",
                    {"reason": blocked, "category": category or case.case_type},
                    blocked,
                    refs,
                    source,
                )
            if vendor:
                case.money_left = round(case.money_left - float(vendor.est_cost_eur or 0), 2)
        if st.step == "propose_compensation" and float(st.amount_eur or 0) > case.money_left:
            left = case.money_left
            why = f"{st.amount_eur:.0f} EUR is over the {left:.0f} EUR left on the ticket: needs human approval"
            return self._block(st, f"Blocked propose_compensation: {why}", {"reason": why}, why, refs, source)
        ctx.emit("guard.passed", "guards", f"{st.step}: {verdict.reason}", {"step": st.step})
        if is_job:
            self._create_job(st, category or case.case_type, vendor)
        ctx.emit(
            "step.executed",
            "actuator",
            f"Executed {st.step}",
            {"step": st.step, "args": args, "status_after": "in_progress"},
        )
        self._decide(st, "executed", st.why, refs, source)
        case.executed.append(st.step)

    def _create_job(self, st: PlannedStep, category: str, vendor) -> None:
        case = self.case
        rules = playbook()
        team = vendor.team if vendor else (st.team or rules["case_types"][case.case_type]["job_team"])
        sla = rules["sla_minutes"][case.priority]
        self.ctx.emit(
            "job.created",
            "actuator",
            f"Job for {team}: {st.job_title or case.case_type}"
            + (f" → {vendor.name}, {vendor.why}" if vendor else " (internal team)"),
            job_payload(
                f"job-sk-{uuid.uuid4().hex[:6]}",
                team,
                category,
                st.job_title or case.case_type,
                vendor,
                sla_minutes=sla,
                due=(case.now + timedelta(minutes=sla)).isoformat(timespec="minutes"),
                budget_left_eur=case.money_left,
            ),
            [case.unit_id],
        )
        if vendor:
            case.booked.append(vendor)
