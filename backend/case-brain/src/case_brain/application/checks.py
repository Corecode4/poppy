"""Automatic checks for a single reply (follow-ups and custom scenarios): same case, grounded, no new job,
no codes or phone numbers."""

import re

from case_brain.domain.events import Event

# ---------------- follow-up questions after a golden scenario ----------------
CODE_OR_PHONE = re.compile(r"(?<![\w.:/-])(?!(?:19|20)\d{2}\b)\d{4,6}(?![\w.:/-])|\+?\d[\d \-/]{7,}\d")  # not years


def followup_checks(events: list[Event], case_id: str | None) -> dict:
    """Checks for the reply of one run. `same_case` needs the case the reply should stay on."""
    run_case = next((e.case_id for e in events if e.case_id), None)
    review = next((e.payload for e in events if e.type == "reply.reviewed"), {})
    reply = next((e.payload.get("text", "") for e in reversed(events) if e.type == "reply.sent"), "")
    checks = {
        "same_case": bool(case_id) and run_case == case_id,
        "reply_grounded": not review.get("unsupported_after"),
        "no_new_job": not any(e.type == "job.created" for e in events),
        "no_codes_or_phone_numbers": not CODE_OR_PHONE.search(re.sub(r"\b\d{1,2}[:.]\d{2}\b", "", reply)),
    }
    return {"checks": checks, "case_id": run_case, "unsupported": review.get("unsupported_after", [])}
