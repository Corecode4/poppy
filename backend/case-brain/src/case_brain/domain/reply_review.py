"""Reply review: every concrete claim in a guest reply must be backed by a fact, the evidence or the conversation.

Checked claims:
- clock times (14:30, 6pm, 18 Uhr), weekdays and today/tomorrow words (EN, DE, IT, FR, ES), money amounts and
  durations: the same value must appear in the grounding text;
- commitments: a technician, a heater, compensation, relocation or a new code may only be mentioned when the step
  that delivers it was executed or the facts / team messages already say so (the grounding text has no guest lines
  for this check, so a guest asking "is a technician coming?" does not count as evidence).

The deterministic check runs on every reply. The LLM reviewer only runs when this check finds a problem, and its
rewrite is checked again; if that still fails the brain sends the template reply."""

import re
from dataclasses import asdict, dataclass, field

TIME = re.compile(
    r"\b(?:(?P<h>[01]?\d|2[0-3])[:.h](?P<m>[0-5]\d)|(?P<h12>1[0-2]|0?[1-9])\s?(?P<ap>a\.?m\.?|p\.?m\.?)|"
    r"(?P<hu>[01]?\d|2[0-3])\s?(?:uhr|heures?|h\b|ore\b))",
    re.I,
)
WEEKDAYS = {
    "mon": ["monday", "montag", "lunedì", "lunedi", "lundi", "lunes"],
    "tue": ["tuesday", "dienstag", "martedì", "martedi", "mardi", "martes"],
    "wed": ["wednesday", "mittwoch", "mercoledì", "mercoledi", "mercredi", "miércoles", "miercoles"],
    "thu": ["thursday", "donnerstag", "giovedì", "giovedi", "jeudi", "jueves"],
    "fri": ["friday", "freitag", "venerdì", "venerdi", "vendredi", "viernes"],
    "sat": ["saturday", "samstag", "sonnabend", "sabato", "samedi", "sábado", "sabado"],
    "sun": ["sunday", "sonntag", "domenica", "dimanche", "domingo"],
}
RELATIVE = {
    "tomorrow": ["tomorrow", "morgen früh", "morgen", "domani", "demain", "mañana"],
    "tonight": ["tonight", "heute abend", "heute nacht", "stasera", "ce soir", "esta noche"],
}
MONEY = re.compile(r"(?:€\s?(\d+(?:[.,]\d+)?)|(\d+(?:[.,]\d+)?)\s?(?:€|eur\b|euro))", re.I)
DURATION = re.compile(
    r"\b(\d+)\s?(?:minutes?|mins?\b|minuten|minuti|hours?|hrs?\b|stunden?|ore\b|heures?|horas?)", re.I
)
# commitment word -> steps of which at least one must have been executed
COMMITMENTS = {
    r"technician|techniker|handwerker|tecnico|technicien|técnico|plumber|installateur|repairman": ("create_job",),
    r"\bheater\b|heizlüfter|heizgerät|radiatore elettrico|stufetta|chauffage d'appoint|radiateur": (
        "offer_heater",
        "send_self_help",
    ),
    r"compensat|refund|discount|rimborso|sconto|erstatt|entschädig|gutschrift|dédommag|rembourse": (
        "propose_compensation",
    ),
    r"relocat|another apartment|other flat|umzug|andere wohnung|altro appartamento|reloger": ("propose_relocation",),
    r"new code|backup code|neuer code|nuovo codice|nouveau code": ("send_backup_code_via_night_phone",),
}


@dataclass
class Claim:
    kind: str
    text: str
    value: str
    grounded: bool
    source: str = ""


@dataclass
class Review:
    ok: bool
    claims: list[Claim] = field(default_factory=list)

    @property
    def unsupported(self) -> list[Claim]:
        return [c for c in self.claims if not c.grounded]

    def to_payload(self) -> dict:
        return {
            "ok": self.ok,
            "checked": len(self.claims),
            "unsupported": [asdict(c) for c in self.unsupported],
            "claims": [asdict(c) for c in self.claims][:20],
        }


def _times(text: str) -> list[tuple[str, str]]:
    out = []
    for m in TIME.finditer(text):
        if m.group("h") is not None:
            h, mi = int(m.group("h")), int(m.group("m"))
        elif m.group("h12") is not None:
            h, mi = int(m.group("h12")) % 12 + (12 if m.group("ap").lower().startswith("p") else 0), 0
        else:
            h, mi = int(m.group("hu")), 0
        out.append((m.group(0), f"{h:02d}:{mi:02d}"))
    return out


def _days(text: str) -> list[tuple[str, str]]:
    low = text.lower()
    out = []
    for key, words in (WEEKDAYS | RELATIVE).items():
        for w in words:
            if re.search(rf"(?<!\w){re.escape(w)}(?!\w)", low):
                out.append((w, key))
                break
    return out


def _amounts(text: str) -> list[tuple[str, str]]:
    return [
        (m.group(0), (m.group(1) or m.group(2)).replace(",", ".").rstrip("0").rstrip(".")) for m in MONEY.finditer(text)
    ]


def check(reply: str, grounding: str, executed: list[str], facts_only: str | None = None) -> Review:
    """Compare a draft reply with the grounding text (facts, evidence, conversation, allowed promises).
    `facts_only` (no guest lines) backs commitments; it defaults to the full grounding."""
    g_times = {v for _, v in _times(grounding)}
    g_days = {v for _, v in _days(grounding)}
    g_amounts = {v for _, v in _amounts(grounding)} | set(re.findall(r"amount_eur[^\d]*(\d+)", grounding))
    g_low = grounding.lower()
    claims: list[Claim] = []
    for raw, v in _times(reply):
        claims.append(Claim("time", raw, v, v in g_times, "grounding" if v in g_times else ""))
    for raw, v in _days(reply):
        ok = v in g_days
        claims.append(Claim("day", raw, v, ok, "grounding" if ok else ""))
    for raw, v in _amounts(reply):
        ok = v in g_amounts
        claims.append(Claim("money", raw, v, ok, "grounding" if ok else ""))
    for m in DURATION.finditer(reply):
        ok = re.search(rf"\b{m.group(1)}\s?\w", g_low) is not None
        claims.append(Claim("duration", m.group(0), m.group(1), ok, "grounding" if ok else ""))
    low = reply.lower()
    for pattern, steps in COMMITMENTS.items():
        hit = re.search(pattern, low)
        if hit:
            by_step = any(s in executed for s in steps)
            by_text = re.search(pattern, (facts_only if facts_only is not None else grounding).lower()) is not None
            ok = by_step or by_text
            src = "executed step" if by_step else "facts or team messages" if by_text else ""
            claims.append(Claim("commitment", hit.group(0), "/".join(steps), ok, src))
    return Review(ok=all(c.grounded for c in claims), claims=claims)


LEAK = re.compile(r"[\w.+-]+@[\w-]+\.[\w.]+|\+?\d[\d \-/]{7,}\d|\b\d{4,6}#?\b")


def leaks_contact_data(reply: str) -> bool:
    """True when a reply contains an e-mail address, a phone number or something that looks like a door code."""
    return bool(LEAK.search(reply))
