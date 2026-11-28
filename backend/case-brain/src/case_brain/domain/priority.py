"""Priority of a new case: the playbook's rule, raised (never lowered) by the classifier and the triage agent."""

from case_brain.domain.playbook import initial_priority

PRIORITY_ORDER = ["P1", "P2", "P3", "P4"]
VULNERABLE_CASE_TYPES = ("heating_hot_water", "safety", "access", "cleanliness")


def higher(a: str, b: str) -> bool:
    return PRIORITY_ORDER.index(a) < PRIORITY_ORDER.index(b)


def decide_priority(
    case_type: str,
    text: str,
    *,
    jev_urgency: str | None,
    triage_urgency: str | None,
    vulnerable_guest: bool,
    triage_reasoning: str = "",
) -> tuple[str, str]:
    """(priority, reason). Each source can only raise the priority, and the reason names the source."""
    prio, why = initial_priority(case_type, text)
    if jev_urgency and higher(jev_urgency, prio):
        prio, why = jev_urgency, f"{jev_urgency} from Jev urgency decision (typed choice)"
    if vulnerable_guest and prio != "P1" and case_type in VULNERABLE_CASE_TYPES:
        prio, why = "P1", f"P1: vulnerable guest and a {case_type} problem (triage agent)"
    if triage_urgency and higher(triage_urgency, prio):
        prio, why = triage_urgency, f"{triage_urgency} from triage: {triage_reasoning[:120]}"
    return prio, why
