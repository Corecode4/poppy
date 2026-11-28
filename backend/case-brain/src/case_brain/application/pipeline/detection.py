"""Stage 4: deterministic detectors over the data pack (lock battery, conflicting facts, double bookings,
building mail, repeat failures) and the facts the triage agent extracted."""

from case_brain.application import detectors
from case_brain.application.pipeline.context import RunContext
from case_brain.application.pipeline.state import GuestCase
from case_brain.infrastructure.data_pack import DataPack, pack
from case_brain.infrastructure.observability import tracing


def run_detectors(ctx: RunContext, case: GuestCase) -> None:
    p = pack()
    with tracing.stage("detectors"):
        _lock_battery(ctx, case, p)
        case.knowledge = p.knowledge_for(case.text, case.chain_ids)
        conflict_text = case.text + " " + " ".join(k["excerpt"] for k in case.knowledge)
        for f in detectors.amenity_conflicts(p, case.unit_id, conflict_text):
            ctx.emit("conflict.detected", "detector:fact_conflict", f.summary, f.payload, f.refs)
            case.findings.append("conflict: " + f.summary)
        for f in detectors.double_bookings(p, case.unit_id):
            ctx.emit("detector.fired", "detector:double_booking", f.summary, f.payload, f.refs)
            case.findings.append(f.summary)
        _building_mail(ctx, case, p)
        _repeat_failure(ctx, case, p)
    if case.triage:
        for fact in case.triage.facts[:6]:
            ctx.emit(
                "fact.recorded",
                "triage_agent",
                f"{fact.predicate} = {fact.value}",
                {**fact.model_dump(), "source": "guest_message"},
                [case.reservation_id],
            )


def _lock_battery(ctx: RunContext, case: GuestCase, p: DataPack) -> None:
    for f in detectors.low_lock_battery(p, case.unit_id):
        tonight = detectors.arrivals_tonight(p, case.unit_id)
        case.lock_alerts.append({"lock_id": f.payload["id"], "battery": f.payload["battery"], "tonight": bool(tonight)})
        ctx.emit(
            "detector.fired",
            "detector:lock_battery",
            f.summary + (f"; arrival tonight: {tonight[0]['guestFirstName']}" if tonight else ""),
            {**f.payload, "arrivals_tonight": tonight},
            f.refs,
        )
        ctx.emit(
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
        case.findings.append(f.summary)


def _building_mail(ctx: RunContext, case: GuestCase, p: DataPack) -> None:
    for f in detectors.building_emails(p, case.unit_id, case.case_type):
        ctx.emit("detector.fired", "detector:ops_mailbox", f.summary, {"email_id": f.payload["id"]}, f.refs)
        ctx.emit(
            "fact.recorded",
            "detector:ops_mailbox",
            f"mailbox: {f.payload['subject']}",
            {
                "predicate": "ops_mailbox.notice",
                "value": f.payload["subject"],
                "source": f.payload["id"],
                "confidence": 0.8,
            },
            [case.building_id or case.unit_id],
        )
        case.findings.append(f.summary)


def _repeat_failure(ctx: RunContext, case: GuestCase, p: DataPack) -> None:
    word = case.case_type.split("_")[0]
    repeat = [
        j
        for j in p.jobs
        if j.get("unitResourceId") == case.unit_id
        and j.get("department") == "maintenance"
        and word in f"{j.get('name', '')} {j.get('notes', '')}".lower()
    ]
    if repeat:
        ctx.emit(
            "detector.fired",
            "detector:repeat_failure",
            f"Repeat failure: {len(repeat)} earlier {case.case_type} job(s) in this unit; last note: "
            f"{(repeat[-1].get('notes') or '')[:140]}",
            {"jobs": [j["jobId"] for j in repeat]},
            [case.unit_id],
        )
        case.findings.append(f"repeat failure ({len(repeat)} jobs)")
