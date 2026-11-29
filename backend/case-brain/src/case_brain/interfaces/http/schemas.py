"""Request bodies and id patterns of the HTTP API. Every input is validated here before it reaches the brain."""

import re
from typing import Literal

from pydantic import BaseModel, Field, model_validator

ID_PATTERN = r"^rsv-[0-9a-f]{12}$"
NODE_ID = r"^[\w:.\-]{1,80}$"
WHO = r"^[\w .@-]{1,40}$"
UNIT_ID = r"^unt-[\w-]{1,40}$"


class PhotoIn(BaseModel):
    """A photo as base64 (a data: URL prefix is accepted). The bytes are checked against the type in domain.photos."""

    mime: Literal["image/jpeg", "image/png", "image/webp"]
    data_b64: str = Field(min_length=16, max_length=7_200_000)  # 5 MB of bytes is about 6.7 MB of base64


class Ask(BaseModel):
    text: str = Field(min_length=2, max_length=2000)
    role: Literal["guest", "operator"] = "guest"
    reservation_id: str | None = Field(default=None, pattern=ID_PATTERN)
    budget_eur: float | None = Field(default=None, ge=0, le=10_000)
    photo: PhotoIn | None = None
    # Optional, chosen by the client so it can follow the run live on /api/stream?run_id=… while it runs.
    run_id: str | None = Field(default=None, pattern=r"^[0-9a-f]{12}$")
    # "voice" when the reply is spoken (phone call, talk mode): no greeting on a call that already greeted.
    channel: Literal["chat", "voice"] = "chat"


class PhotoExtract(BaseModel):
    photo: PhotoIn
    text: str = Field(default="", max_length=2000)
    reservation_id: str | None = Field(default=None, pattern=ID_PATTERN)


class Disruption(BaseModel):
    kind: Literal["cancelled", "sick", "no_show", "delayed"]
    note: str = Field(default="", max_length=300)
    by: str = Field(default="ops", pattern=WHO)


class Budget(BaseModel):
    amount_eur: float = Field(ge=0, le=10_000)
    note: str = Field(default="", max_length=300)
    by: str = Field(default="ops", pattern=WHO)


class CaseAction(BaseModel):
    action: Literal["approve", "resolve", "reopen", "wait_guest", "archive"]
    step: str | None = Field(default=None, pattern=r"^[a-z_]{2,40}$")
    note: str = Field(default="", max_length=300)
    by: str = Field(default="ops", pattern=WHO)


class GuardrailPatch(BaseModel):
    ticket_budget_eur: dict[str, float] | None = None
    janitor: dict | None = None
    eval: dict | None = None
    memory: dict | None = None
    run: dict | None = None
    on_breach: Literal["fallback", "stop"] | None = None
    agent_timeout_seconds: dict[str, float] | None = None
    prices_usd_per_million: dict[str, dict[str, float]] | None = None
    tickets: dict | None = None
    graph_policy: dict | None = None


# ---------------- knowledge graph hygiene ----------------
class Tag(BaseModel):
    node_id: str = Field(pattern=NODE_ID)
    tag: str = Field(pattern=r"^[a-z_]{2,20}$")
    by: str = Field(default="dev", pattern=WHO)


class Prune(BaseModel):
    node_id: str = Field(pattern=NODE_ID)
    reason: str = Field(min_length=3, max_length=200)
    mode: Literal["soft", "hard"] = "soft"
    by: str = Field(default="dev", pattern=WHO)


class AutoPrune(BaseModel):
    dry_run: bool = True
    by: str = Field(default="policy", pattern=WHO)


# ---------------- graph janitor, memory compaction, golden eval ----------------
class JanitorRun(BaseModel):
    dry_run: bool = False


class EvalRun(BaseModel):
    case_ids: list[str] | None = Field(default=None, max_length=50)
    fresh: bool = False  # start a new graph version first, so no earlier case is a precedent
    publish: bool = True
    maintain: bool = True
    wait: bool = False


class GoldenCheck(BaseModel):
    golden_id: str = Field(pattern=r"^G\d{2}$")
    run_ids: list[str] = Field(min_length=1, max_length=10)


class NewVersion(BaseModel):
    label: str = Field(min_length=1, max_length=60, pattern=r"^[\w .,:()#+-]+$")
    note: str = Field(default="", max_length=200)


class FollowupCheck(BaseModel):
    golden_id: str | None = Field(default=None, pattern=r"^[GC]\d{2}$")  # golden or custom scenario, optional
    case_id: str | None = Field(default=None, pattern=r"^case-[\w-]{1,34}$")
    run_id: str = Field(min_length=1, max_length=40)


# ---------------- custom scenarios: new interactions written in the dashboard ----------------
class AskSpec(BaseModel):
    reservation_id: str = Field(pattern=ID_PATTERN)
    text: str = Field(min_length=2, max_length=2000)
    budget_eur: float | None = Field(default=None, ge=0, le=10_000)


class DisruptSpec(BaseModel):
    job: Literal["first", "last"] = "first"
    kind: Literal["cancelled", "sick", "no_show", "delayed"]
    note: str = Field(default="", max_length=300)


class Turn(BaseModel):
    ask: AskSpec | None = None
    disrupt: DisruptSpec | None = None

    @model_validator(mode="after")
    def one_kind(self) -> "Turn":
        if (self.ask is None) == (self.disrupt is None):
            raise ValueError("a turn is either a guest message (ask) or a vendor drop-out (disrupt)")
        return self


class FollowUp(BaseModel):
    text: str = Field(min_length=2, max_length=500)
    good: str = Field(default="", max_length=300)


class NewScenario(BaseModel):
    title: str = Field(min_length=3, max_length=120)
    tags: list[str] = Field(default_factory=list, max_length=6)
    turns: list[Turn] = Field(min_length=1, max_length=8)
    followups: list[FollowUp] = Field(default_factory=list, max_length=6)

    @model_validator(mode="after")
    def starts_with_a_message(self) -> "NewScenario":
        if self.turns[0].ask is None:
            raise ValueError("the first turn must be a guest message")
        if any(not re.fullmatch(r"[\w -]{1,24}", tag) for tag in self.tags):
            raise ValueError("tags are short words")
        return self


# ---------------- voice and channels ----------------
CHANNEL = r"^[a-z]{2,20}$"


class BrowserSession(BaseModel):
    reservation_id: str | None = Field(default=None, pattern=ID_PATTERN)


class TextIn(BaseModel):
    text: str = Field(min_length=1, max_length=2000)
    sender: str | None = Field(default=None, max_length=40)
    reservation_id: str | None = Field(default=None, pattern=ID_PATTERN)

    @model_validator(mode="after")
    def who(self) -> "TextIn":
        if not (self.sender or self.reservation_id):
            raise ValueError("sender or reservation_id is required")
        return self


class Outbound(BaseModel):
    reservation_id: str = Field(pattern=ID_PATTERN)
    channel: str | None = Field(default=None, pattern=CHANNEL)
    message: str | None = Field(default=None, min_length=5, max_length=400)


class Speak(BaseModel):
    text: str = Field(min_length=1, max_length=2000)
    language: str = Field(default="en", pattern=r"^[a-z]{2}$")
