"""Rules of a conversation with a guest: one case is one conversation, from the first message until it is archived.

A follow-up is classified into a turn kind. Status questions and closing remarks are answered from what the case
already knows (no new investigation, no new plan); new information, corrections and requests go through the full
pipeline. Steps that change the world (a job, safety advice, a team alert) happen once per case, however many turns
the conversation has. Pure rules; the triage agent supplies the turn kind, `turn_kind_from_text` is the fallback.
"""

import re
from typing import Literal

TurnKind = Literal["new_problem", "more_details", "correction", "status_question", "request", "closing"]
TURN_KINDS: tuple[str, ...] = TurnKind.__args__  # type: ignore[attr-defined]

# Answered from the case state: the guest asks how things stand or wraps up.
CONVERSATION_ONLY = frozenset({"status_question", "closing"})

# Steps that may be planned again on any turn; everything else happens at most once per case.
REPEATABLE_STEPS = frozenset({"reply_guest", "ask_clarifying_question", "ask_for_photos", "create_job"})

# Case states in which the conversation is over; a new message then starts a new case.
ENDED = frozenset({"archived", "closed"})

_CLOSING = re.compile(
    r"^\W*(ok(ay)?|thanks?|thank you|great|perfect|fine|good|alright|bye|goodbye|danke|merci|grazie|super)\b"
    r"[^?]{0,60}$",
    re.I,
)
_CORRECTION = re.compile(r"\b(not (in )?the|mistake|wrong|i said|actually|correction|nicht|falsch)\b", re.I)
_STATUS = re.compile(
    r"\b(when|what time|eta|how long|any (news|update)|still|arriv|coming|status|wann|quand|quando)\b", re.I
)
# Asks us to do something; never answered from the case state alone, whatever the model called the turn.
_ACTION = re.compile(
    r"\b(call (me|back)|ring me|send|bring|cancel|refund|compensat|move me|another (room|flat)|rückruf|ruf\w* mich|"
    r"rappel|richiam)\w*",
    re.I,
)
_REQUEST = re.compile(r"\b(can you|could you|please|call me|i need|i want|send|bring|move|könnt|pouvez|potete)\b", re.I)


def turn_kind_from_text(text: str) -> TurnKind:
    """Keyword fallback when no model classifies the turn (follow-ups on an open case only)."""
    if _CORRECTION.search(text):
        return "correction"
    if _CLOSING.search(text):
        return "closing"
    if _ACTION.search(text):
        return "request"
    if _STATUS.search(text) and ("?" in text or not _REQUEST.search(text)):
        return "status_question"
    if _REQUEST.search(text):
        return "request"
    return "more_details"


def settle_turn_kind(model_kind: str, text: str) -> TurnKind:
    """The model's turn kind, except that a message asking for an action is a request (it needs the planner)."""
    kind = model_kind if model_kind in TURN_KINDS else turn_kind_from_text(text)
    if kind in CONVERSATION_ONLY and _ACTION.search(text):
        return "request"
    return kind  # type: ignore[return-value]


def answer_from_state(followup: bool, kind: str) -> bool:
    """True when the turn is answered from the case state instead of investigating and planning again."""
    return followup and kind in CONVERSATION_ONLY


def is_once_per_case(step: str, turn_kind: str = "new_problem") -> bool:
    """Steps happen once per case; the team is alerted again when the guest asks for something new or corrects us."""
    if step == "notify_team" and turn_kind in ("request", "correction"):
        return False
    return step not in REPEATABLE_STEPS
