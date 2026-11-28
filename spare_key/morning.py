"""Morning check: open cases from the data alone, before any guest writes.

The ops engine (`spare_key.ops`) scans the whole pack at the snapshot time, groups findings into cases, gives each
case jobs from the playbook in HOW_WE_WORK.md, assigns every job to a person who is working at that hour, and
searches free flats for moves. This module turns that plan into plain dicts for the event log. Everything that
leaves here is masked: no access, keybox or door codes, no e-mail addresses or phone numbers.
"""

from dataclasses import dataclass, field

from .data import CODE_IN_TEXT, CONTACT, pack
from .ops import lexicon as lx
from .ops.cases import Board
from .ops.optimize import dispatch, plan_moves
from .ops.scan import morning_check
from .ops.world import load as load_world

PRIORITY = {"urgent": "P1", "high": "P2", "medium": "P3", "low": "P4"}
# Morning-check rules whose case type does not depend on the words of the finding.
RULE_TYPE = {
    "lock_battery": "access",
    "fact_conflict": "access",
    "door_code_change": "access",
    "arrival_access": "access",
    "double_booking": "stay_change",
    "turnover": "stay_change",
    "pet_fee": "stay_change",
    "payment": "stay_change",
    "cleaning_plan": "cleanliness",
    "building_outage": "heating_hot_water",
    "auto_reply_wrong": "broken_item",
    "health_next_guest": "safety",
    "end_of_life": "safety",
    "building_complaint": "noise_rules",
    "pet_policy": "noise_rules",
}
# For the other rules (recurring fault, waiting guest, stale knowledge, quote, promise): the topic decides.
TOPIC_TYPE = [
    ("mould", "safety"),
    ("pests", "safety"),
    ("smoke_detector", "safety"),
    ("heating", "heating_hot_water"),
    ("hot_water", "heating_hot_water"),
    ("internet", "wifi"),
    ("washing_machine", "broken_item"),
    ("access", "access"),
    ("cleanliness", "cleanliness"),
    ("noise", "noise_rules"),
    ("pets", "noise_rules"),
    ("late_checkout", "stay_change"),
    ("early_checkin", "stay_change"),
    ("extension", "stay_change"),
]
NEEDS_HUMAN = ("compensation", "refund", "move", "hold another flat", "replacement flat", "offer the family")


def case_type_for(rule: str, text: str) -> str:
    """Rule first; otherwise the topic, from the guest's words or the topic names a finding title lists."""
    if rule in RULE_TYPE:
        return RULE_TYPE[rule]
    low = text.lower()
    tps = set(lx.topics(text)) | {topic for topic, _ in TOPIC_TYPE if topic.replace("_", " ") in low}
    return next((ct for topic, ct in TOPIC_TYPE if topic in tps), "question")


def mask(text: str) -> str:
    """Remove codes and contact data from text that leaves the engine."""
    text = CODE_IN_TEXT.sub("[code removed]", text or "")
    text = CONTACT.sub("[contact removed]", text)
    for code in pack().contains_secret(text):
        text = text.replace(code, "[code removed]")
    return text


@dataclass
class PlannedCase:
    case_type: str
    priority: str
    unit_id: str | None
    building_id: str | None
    reservation_id: str | None
    title: str
    findings: list[dict] = field(default_factory=list)
    jobs: list[dict] = field(default_factory=list)


def plan_from_data() -> tuple[list[PlannedCase], dict]:
    """Run the ops engine on the pack. Pure: reads the data, returns the plan."""
    w = load_world()
    findings = morning_check(w)
    board = Board(w)
    board.from_findings(findings)
    dispatch(board)
    plan_moves(board)
    out = []
    for c in board.cases:
        first = next(t for t in c.timeline if t.kind == "finding")
        rule = (first.source or {}).get("rule", "")
        said = " ".join(e["text"] for e in c.evidence if e["source"] == "conversations.json")
        ctype = case_type_for(rule, f"{first.text} {said}")
        unit = c.unit_id or (c.unit_ids[0] if c.unit_ids else None)
        building = pack().ancestor(unit, "building") if unit else None
        pc = PlannedCase(
            case_type=ctype,
            priority=PRIORITY[c.priority],
            unit_id=unit,
            building_id=building["resourceId"] if building else None,
            reservation_id=c.reservation_ids[0] if c.reservation_ids else None,
            title=mask(c.title),
        )
        for t in c.timeline:
            if t.kind != "finding":
                continue
            r = (t.source or {}).get("rule", "")
            ev = [e for e in c.evidence if e["text"]][:6]
            pc.findings.append(
                {
                    "rule": r,
                    "summary": mask(t.text.split("] ", 1)[-1]),
                    "evidence": [{"source": e["source"], "id": e["id"], "text": mask(e["text"])[:240]} for e in ev],
                }
            )
        for j in c.jobs:
            pc.jobs.append(
                {
                    "category": case_type_for(j.rule or rule, j.task) if j.rule else ctype,
                    "team": j.team,
                    "title": j.task,
                    "assignee": j.assignee,
                    "vendor": j.vendor,
                    "start": j.start,
                    "end": j.end,
                    "due": j.due,
                    "late": bool(j.end and j.due and j.end > j.due),
                    "note": mask(j.note),
                    "needs_human": any(k in j.task.lower() for k in NEEDS_HUMAN),
                    "move_options": [
                        {"flat": f["name"], "how": f["tier_label"], "notes": f["notes"]}
                        for f in (j.options or {}).get("flats", [])
                    ]
                    if j.options
                    else None,
                    "source": f"morning_check:{j.rule or rule}",
                }
            )
        out.append(pc)
    stats = {
        "snapshot": w.snapshot.isoformat(),
        "findings": len(findings),
        "cases": len(out),
        "jobs": sum(len(c.jobs) for c in out),
        "late_jobs": sum(j["late"] for c in out for j in c.jobs),
        "people": len({j["assignee"] for c in out for j in c.jobs if j["assignee"]}),
    }
    return out, stats
