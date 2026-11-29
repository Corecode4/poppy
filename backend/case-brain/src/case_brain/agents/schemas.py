"""Typed contracts for what each agent may return. Model output that does not parse is ignored."""

from collections.abc import Callable
from typing import Literal

from pydantic import BaseModel, Field

from case_brain.domain.conversation import TurnKind

CaseTypeName = Literal[
    "heating_hot_water",
    "access",
    "cleanliness",
    "broken_item",
    "wifi",
    "stay_change",
    "noise_rules",
    "safety",
    "question",
]


class ExtractedFact(BaseModel):
    predicate: str = Field(description="what the fact is about, e.g. 'indoor_temperature', 'boiler_error_code'")
    value: str
    confidence: float = Field(ge=0, le=1)


class Triage(BaseModel):
    case_type: CaseTypeName
    urgency: Literal["P1", "P2", "P3", "P4"]
    vulnerable_guest: bool = Field(description="child, baby, illness, elderly or similar mentioned")
    language: str = Field(description="ISO code of the guest's language")
    facts: list[ExtractedFact] = Field(default_factory=list)
    turn_kind: TurnKind = Field(
        default="new_problem",
        description="new_problem (first message or an unrelated issue), more_details, correction (the guest "
        "corrects something we got wrong), status_question (when, ETA, any news), request (asks us to do "
        "something new), closing (thanks, ok, bye)",
    )
    continues_case_id: str | None = Field(
        default=None,
        description="id of the guest's open case this message asks about or adds to (same problem, its "
        "technician, its timing, its compensation); null for a new problem",
    )
    reasoning: str


class PlannedStep(BaseModel):
    step: str
    team: str | None = None
    job_title: str | None = None
    amount_eur: float | None = None
    why: str
    refs: list[str] = Field(default_factory=list, max_length=8)  # evidence ids and precedent case ids
    category: str | None = None  # which problem a job is for (set by code, e.g. lock_battery)


class Plan(BaseModel):
    steps: list[PlannedStep] = Field(max_length=4)
    summary: str


class ReplyReview(BaseModel):
    verdict: Literal["ok", "revise"]
    unsupported: list[str] = Field(default_factory=list, max_length=10)
    revised_reply: str = Field(default="", max_length=1200)


class JanitorChoice(BaseModel):
    id: str
    action: Literal["prune", "keep"]
    reason: str = Field(max_length=200)


class JanitorReview(BaseModel):
    choices: list[JanitorChoice] = Field(default_factory=list, max_length=60)


OnEvent = Callable[[str, str, str, dict, list[str]], None]  # type, actor, summary, payload, refs


# ---------------- vision agent ----------------
class DamageItem(BaseModel):
    item: str = Field(max_length=80)
    kind: Literal[
        "leak", "mould", "broken", "stain", "pests", "burn", "crack", "electrical", "missing", "dirt", "other"
    ]
    severity: Literal["low", "medium", "high"]
    where: str = Field(default="", max_length=80)


class PhotoFinding(BaseModel):
    """What the vision agent saw in a guest photo. Every string is redacted before it is stored."""

    description: str = Field(max_length=600)
    objects: list[str] = Field(default_factory=list, max_length=12)
    damage: list[DamageItem] = Field(default_factory=list, max_length=8)
    visible_text: list[str] = Field(default_factory=list, max_length=10)
    safety_risk: bool = False
    safety_reason: str = Field(default="", max_length=200)
    matches_text: Literal["yes", "partly", "no", "no_text"] = "no_text"
    match_reason: str = Field(default="", max_length=300)
    suggested_case_type: CaseTypeName | None = None
    facts: list[ExtractedFact] = Field(default_factory=list, max_length=8)
    confidence: float = Field(default=0.5, ge=0, le=1)
