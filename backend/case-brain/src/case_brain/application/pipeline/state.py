"""What the guest-case pipeline knows so far. Each stage reads earlier fields and fills its own."""

from dataclasses import dataclass, field
from datetime import datetime

from case_brain.agents.classifier import Category
from case_brain.agents.schemas import Plan, Triage
from case_brain.application.memory import Memory
from case_brain.domain.vendors import Option


@dataclass
class GuestCase:
    # intake
    text: str
    reservation_id: str
    reservation: dict
    memory: Memory
    chain: list[dict]
    budget_eur: float | None = None
    channel: str = "chat"  # "voice": spoken on a call that already greeted the guest
    now: datetime | None = None
    # triage
    category: Category | None = None
    triage: Triage | None = None
    case_type: str = ""
    priority: str = ""
    priority_reason: str = ""
    guest_open_cases: list[dict] = field(default_factory=list)
    turn_kind: str = "new_problem"  # domain.conversation.TurnKind
    # case manager
    case_id: str = ""
    followup: bool = False  # the message continues an open case (same conversation)
    precedents: list[dict] = field(default_factory=list)
    money_total: float = 0.0
    money_left: float = 0.0
    incident_cases: list[str] = field(default_factory=list)
    # detection and investigation
    findings: list[str] = field(default_factory=list)
    lock_alerts: list[dict] = field(default_factory=list)
    knowledge: list[dict] = field(default_factory=list)
    evidence: str = ""
    evidence_index: dict[str, str] = field(default_factory=dict)
    # planning and execution
    plan: Plan | None = None
    executed: list[str] = field(default_factory=list)
    booked: list[Option] = field(default_factory=list)

    @property
    def unit_id(self) -> str:
        return self.reservation["unitId"]

    @property
    def chain_ids(self) -> list[str]:
        return [n["resourceId"] for n in self.chain]

    @property
    def building_id(self) -> str | None:
        building = next((n for n in self.chain if n["layer"] == "building"), None)
        return building["resourceId"] if building else None

    @property
    def city(self) -> str:
        return next((n.get("city") for n in self.chain if n["layer"] == "city"), "") or ""
