"""Playbook loader and deterministic guards. The model proposes, this module decides."""

from dataclasses import dataclass
from functools import cache
from pathlib import Path

import yaml

PATH = Path(__file__).resolve().parents[1] / "resources" / "playbook.yaml"


@cache
def playbook() -> dict:
    return yaml.safe_load(PATH.read_text(encoding="utf-8"))


def case_types() -> dict[str, dict]:
    return playbook()["case_types"]


def allowed_steps(case_type: str) -> list[str]:
    return list(case_types().get(case_type, case_types()["question"])["steps"])


def required_steps(case_type: str) -> list[str]:
    """Steps every plan for this case type must contain (only ones the case type allows)."""
    req = playbook().get("required_steps", {})
    allowed = allowed_steps(case_type)
    return [s for s in req.get(case_type, req.get("default", [])) if s in allowed]


@dataclass(frozen=True)
class GuardResult:
    allowed: bool
    reason: str


def guard(step: str, case_type: str, args: dict, *, night: bool = False) -> GuardResult:
    pb = playbook()
    if step not in allowed_steps(case_type):
        return GuardResult(False, f"step '{step}' is not allowed for case type '{case_type}'")
    if step in pb["requires_human"]:
        amount = float(args.get("amount_eur") or 0)
        if step == "propose_compensation" and 0 < amount <= pb["compensation_limit_eur"]:
            return GuardResult(
                True, f"compensation {amount:.0f} EUR within the {pb['compensation_limit_eur']} EUR limit"
            )
        return GuardResult(False, f"'{step}' needs human approval (money, relocation or night team)")
    if night and step == "notify_team" and args.get("team") not in (None, "guest_comm_de_at"):
        return GuardResult(False, "night hours: only the night phone is reachable, route to Guest Communication")
    return GuardResult(True, "allowed by playbook")


def initial_priority(case_type: str, text: str) -> tuple[str, str]:
    ct = case_types().get(case_type, case_types()["question"])
    low = text.lower()
    hit = next((w for w in ct.get("escalate_to_p1_if", []) if w in low), None)
    if hit:
        return "P1", f"P1 because '{hit}' raises the risk"
    return ct["priority"], f"{ct['priority']} is the playbook default for {case_type}"
