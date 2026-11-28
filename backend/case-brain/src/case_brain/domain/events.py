"""The domain event: one immutable fact about what the brain or a person did.

Everything else (case views, tickets, the decision tree, the knowledge graph) is derived from a list of events.
"""

from dataclasses import asdict, dataclass


@dataclass(frozen=True)
class Event:
    seq: int
    id: str
    at: str
    type: str
    case_id: str | None
    run_id: str
    actor: str  # code component or agent name: "classifier", "triage_agent", "guards", ...
    summary: str
    payload: dict
    refs: list[str]

    def to_dict(self) -> dict:
        return asdict(self)
