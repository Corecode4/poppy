"""Personal data never leaves the event log in clear: this masks contact details and door codes in free text."""

import re

# e-mail, phone number, or a standalone 4-8 digit number (door codes); digits inside dates (2026-11-26) stay
REDACT = re.compile(
    r"[\w.+-]+@[\w-]+\.[\w.]+|\+\d[\d \-/]{7,}\d|\b0\d{2,4}[ /-]?\d{4,}\b|(?<![\d\-.:])\d{4,8}#?(?![\d\-.:])"
)


def redact(text: str) -> str:
    return REDACT.sub("[redacted]", text or "")
