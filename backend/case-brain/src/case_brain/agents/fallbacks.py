"""Deterministic stand-ins for the agents, used when the LLM is off or a guardrail trips.

They follow the same evidence path (fixed tool calls), the playbook's default step order and per-language reply
templates, so every run still produces events, decisions and a grounded reply.
"""

import json
from collections.abc import Callable

from case_brain.agents import tools
from case_brain.agents.runner import _ids
from case_brain.agents.schemas import OnEvent, Plan, PlannedStep
from case_brain.domain.playbook import allowed_steps, case_types
from case_brain.shared.readable import compact, describe


def fallback_investigate(ctx: dict, on_event: OnEvent) -> str:
    """The same evidence path as the investigator, run as fixed tool calls."""
    lines = []
    calls: list[tuple[str, Callable, dict]] = []
    if ctx.get("unit_id"):
        calls += [
            ("get_unit_context", tools.get_unit_context, {"unit_id": ctx["unit_id"]}),
            ("past_cases_for_unit", tools.past_cases_for_unit, {"unit_id": ctx["unit_id"]}),
            ("photo_evidence_for_unit", tools.photo_evidence_for_unit, {"unit_id": ctx["unit_id"]}),
        ]
    if ctx.get("building_id"):
        calls.append(("building_occupancy", tools.building_occupancy, {"building_id": ctx["building_id"]}))
    calls.append(
        (
            "search_knowledge",
            tools.search_knowledge,
            {"query": ctx.get("text", ""), "scope_ids": [i for i in ctx.get("chain_ids", [])]},
        )
    )
    if ctx.get("question_mode"):
        calls.append(("find_reservations", tools.find_reservations, {"text": ctx.get("text", "")[:30]}))
    for name, fn, args in calls:
        on_event(
            "tool.called",
            "investigator(fallback)",
            f"investigator → {name}",
            {"tool": name, "args": args, "via": "direct", "from": "investigator(fallback)"},
            _ids(args),
        )
        try:
            res = fn(**args)
        except ValueError as exc:
            res = {"error": str(exc)}
        text = json.dumps(res, default=str)
        on_event(
            "tool.result",
            name,
            f"{name} → {describe(res)}",
            {"tool": name, "to": "investigator(fallback)", "size": len(text), "result": compact(res)},
            _ids(text),
        )
        lines.append(f"- {name}: {text[:300]}")
    return "\n".join(lines)


def fallback_plan(case_type: str, priority: str, findings: list[str]) -> Plan:
    steps = allowed_steps(case_type)
    team = case_types()[case_type]["job_team"]
    picked: list[PlannedStep] = []
    for s in steps:
        if s in ("escalate_to_human", "reply_guest"):
            continue
        if s == "create_job" or (s.startswith(("send_", "answer_", "give_", "warn_", "check_")) and len(picked) < 2):
            picked.append(
                PlannedStep(
                    step=s,
                    team=team if s in ("create_job", "notify_team") else None,
                    job_title=f"{case_type.replace('_', ' ')}: inspect and fix" if s == "create_job" else None,
                    why="playbook default order",
                )
            )
        if len(picked) >= 3:
            break
    if priority == "P1" and "propose_relocation" in steps and any("conflict" in f or "repeat" in f for f in findings):
        picked.append(PlannedStep(step="propose_relocation", why="P1 with a repeat or conflicting failure"))
    picked.append(PlannedStep(step="reply_guest", why="the guest must always know what happens next"))
    return Plan(steps=picked[:4], summary="Deterministic playbook order (no model)")


TEMPLATES = {
    "en": "Thanks {name}, we're on it. {what} We'll update you by {when}.",
    "de": "Danke {name}, wir kümmern uns darum. {what} Wir melden uns bis {when}.",
    "it": "Grazie {name}, ce ne stiamo occupando. {what} Ti aggiorniamo entro {when}.",
    "fr": "Merci {name}, nous nous en occupons. {what} Nous vous tenons au courant d'ici {when}.",
}
FOLLOWUP = {
    "en": "{what} We'll update you by {when}.",
    "de": "{what} Wir melden uns bis {when}.",
    "it": "{what} Ti aggiorniamo entro {when}.",
    "fr": "{what} Nous vous tenons au courant d'ici {when}.",
}
WHAT = {
    "create_job": {
        "en": "A technician request is open.",
        "de": "Ein Techniker ist beauftragt.",
        "it": "Abbiamo aperto una richiesta al tecnico.",
        "fr": "Une demande de technicien est ouverte.",
    },
    "offer_heater": {
        "en": "An extra heater is on its way.",
        "de": "Ein zusätzlicher Heizlüfter ist unterwegs.",
        "it": "Una stufa in più è in arrivo.",
        "fr": "Un chauffage d'appoint arrive.",
    },
}


def fallback_reply(lang: str, name: str, executed: list[str], when: str, *, first: bool = True) -> str:
    """The safe reply when no model writes one. Later turns of a conversation do not greet again."""
    lang = lang if lang in TEMPLATES else "en"
    what = " ".join(WHAT[s][lang] for s in executed if s in WHAT)
    text = (TEMPLATES if first else FOLLOWUP)[lang].format(name=name or "", what=what, when=when)
    return text.replace("  ", " ").strip()
