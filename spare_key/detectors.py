"""Deterministic detectors. Cheap, testable, and they run on every case before any model call."""

from dataclasses import dataclass
from datetime import date, datetime, timedelta

from .data import DataPack, snapshot_now
from .playbook import case_types

PROMISE = (
    "will contact you",
    "will get back",
    "get back to you",
    "someone will",
    "will be in touch",
    "will get in touch",
    "get in touch with you",
    "will come back to you",
    "will call you",
    "will let you know",
    "melden uns",
    "kümmern uns",
)


@dataclass(frozen=True)
class Finding:
    kind: str
    summary: str
    refs: list[str]
    payload: dict


def low_lock_battery(pack: DataPack, unit_id: str, threshold: int = 20) -> list[Finding]:
    out = []
    for lk in pack.locks_for(unit_id):
        if lk["battery"] is not None and lk["battery"] < threshold:
            out.append(
                Finding(
                    "lock_battery_low",
                    f"Lock '{lk['name']}' ({lk['level']}) is at {lk['battery']}% battery",
                    [lk["id"], unit_id],
                    lk,
                )
            )
    return out


def arrivals_tonight(pack: DataPack, unit_id: str, now: datetime | None = None) -> list[dict]:
    now = now or snapshot_now()
    return [
        pack.reservation_view(r["resourceId"])
        for r in pack.reservations.values()
        if r["unitResourceId"] == unit_id
        and r.get("lifecycleState") != "cancelled"
        and r["arrivalDate"] == now.date().isoformat()
    ]


def double_bookings(pack: DataPack, unit_id: str) -> list[Finding]:
    stays = sorted(
        (
            r
            for r in pack.reservations.values()
            if r["unitResourceId"] == unit_id and r.get("lifecycleState") not in ("cancelled", "completed")
        ),
        key=lambda r: r["arrivalDate"],
    )
    out = []
    for a, b in zip(stays, stays[1:], strict=False):
        if b["arrivalDate"] < a["departureDate"]:
            out.append(
                Finding(
                    "double_booking",
                    f"Stays overlap in this unit: {a['resourceId']} until {a['departureDate']} "
                    f"and {b['resourceId']} from {b['arrivalDate']}",
                    [a["resourceId"], b["resourceId"], unit_id],
                    {"first": a["resourceId"], "second": b["resourceId"]},
                )
            )
    return out


AMENITY_WORDS = {
    "washing machine": ["washing machine", "waschmaschine", "lavatrice"],
    "dishwasher": ["dishwasher", "spülmaschine"],
    "tv": [" tv", "television", "fernseher"],
}


def amenity_conflicts(pack: DataPack, unit_id: str, text: str) -> list[Finding]:
    """The guest (or an auto-reply) talks about an amenity that the unit data marks as not working."""
    view = pack.unit_view(unit_id) or {}
    low = f" {text.lower()}"
    out = []
    for a in view.get("amenities", []):
        name = (a.get("name") or "").lower()
        words = AMENITY_WORDS.get(name, [name])
        if a.get("status") not in (None, "operational") and any(w in low for w in words):
            out.append(
                Finding(
                    "amenity_status_conflict",
                    f"'{a['name']}' is marked {a['status']} in the unit data; do not promise it works",
                    [unit_id],
                    {"amenity": a["name"], "status": a["status"], "source": "unit.equipmentAndAmenities"},
                )
            )
    return out


def building_emails(pack: DataPack, unit_id: str, case_type: str) -> list[Finding]:
    """Information that only exists in the ops mailbox (for example planned maintenance).

    E-mails carry no ids: an e-mail counts for this unit only when its address, building (front/back), floor or
    'Top N' points at the unit (`DataPack.email_units`), not when it merely names the same property.
    """
    words = {
        "heating_hot_water": ["heating", "heizung", "warmwasser", "hot water", "boiler", "therme"],
        "access": ["door code", "türcode", "code", "schloss"],
        "noise_rules": ["noise", "lärm", "beschwerde"],
    }.get(case_type, [])
    if not words:
        return []
    return [
        Finding(
            "email_context",
            f"Ops mailbox{' (unread)' if e.get('read') is False else ''}: '{e['subject']}' ({e['receivedAt'][:10]})",
            [e["id"], unit_id],
            e,
        )
        for e in pack.emails_mentioning(words)
        if unit_id in e["units"]
    ]


def repeat_failures(pack: DataPack, unit_id: str, case_type: str) -> list[dict]:
    """Earlier maintenance jobs in this unit about the same kind of problem (words from the playbook)."""
    words = [w.lower() for w in case_types().get(case_type, {}).get("keywords", []) if len(w) >= 4]
    return [
        j
        for j in pack.jobs
        if j.get("unitResourceId") == unit_id
        and j.get("department") == "maintenance"
        and any(w in f"{j.get('name', '')} {j.get('notes') or ''}".lower() for w in words)
    ]


def auto_reply_conflicts(pack: DataPack, reservation_id: str, unit_id: str) -> list[Finding]:
    """An automatic reply in this guest's chat promised an amenity the unit data marks as not working."""
    replies = [m["text"] for m in pack.conversation_view(reservation_id, last=50) if m["from"] == "auto_reply"]
    out = []
    for f in amenity_conflicts(pack, unit_id, " ".join(replies)):
        out.append(
            Finding(
                "auto_reply_promise",
                f"The automatic reply told this guest '{f.payload['amenity']}' works; unit data: {f.payload['status']}",
                f.refs,
                {**f.payload, "source": "conversation auto-reply vs unit.equipmentAndAmenities"},
            )
        )
    return out


def broken_promises(pack: DataPack, reservation_id: str, now: datetime, hours: int = 48) -> list[Finding]:
    """A team member promised a follow-up in this chat and no team message came after it within `hours`."""
    msgs = pack.conversation_view(reservation_id, last=100)
    out = []
    for i, m in enumerate(msgs):
        if m["from"] != "team" or not any(p in m["text"].lower() for p in PROMISE):
            continue
        later_team = [x for x in msgs[i + 1 :] if x["from"] == "team"]
        age = now - datetime.fromisoformat(m["at"]).replace(tzinfo=now.tzinfo)
        if not later_team and age > timedelta(hours=hours):
            out.append(
                Finding(
                    "broken_promise",
                    f"{m['staff']} promised a follow-up on {m['at'][:10]} ({age.days} days ago); nobody followed up",
                    [reservation_id],
                    {"promised_at": m["at"], "by": m["staff"], "text": m["text"][:300]},
                )
            )
    return out


def same_building_cases(
    open_cases: list[dict], building_id: str, case_type: str, now: datetime, window_min: int
) -> list[dict]:
    """Open cases of the same type in the same building inside the time window."""
    lo = now - timedelta(minutes=window_min)
    return [
        c
        for c in open_cases
        if c.get("building_id") == building_id
        and c.get("case_type") == case_type
        and datetime.fromisoformat(c["opened_at"]) >= lo
    ]


def on_site(reservation: dict | None, day: date) -> bool:
    """The guest's stay covers `day` (arrival day and departure day included); cancelled stays never do."""
    if not reservation or reservation.get("lifecycleState") in ("cancelled", "no_show", "expired"):
        return False
    return str(reservation.get("arrivalDate", "")) <= day.isoformat() <= str(reservation.get("departureDate", ""))


def is_night(now: datetime) -> bool:
    return now.hour >= 23 or now.hour < 7


def today() -> date:
    return snapshot_now().date()
