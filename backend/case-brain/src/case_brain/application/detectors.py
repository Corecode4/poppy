"""Deterministic detectors. Cheap, testable, and they run on every case before any model call."""

from dataclasses import dataclass
from datetime import date, datetime, timedelta

from case_brain.infrastructure.data_pack import DataPack, snapshot_now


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
    """Information that only exists in the ops mailbox (for example planned maintenance)."""
    words = {
        "heating_hot_water": ["heating", "heizung", "warmwasser", "hot water", "boiler", "therme"],
        "access": ["door code", "türcode", "code", "schloss"],
        "noise_rules": ["noise", "lärm", "beschwerde"],
    }.get(case_type, [])
    if not words:
        return []
    prop = pack.ancestor(unit_id, "property")
    prop_word = ((prop or {}).get("profile") or {}).get("name", "").split(" ")[0].lower()
    return [
        Finding("email_context", f"Ops mailbox: '{e['subject']}' ({e['receivedAt'][:10]})", [e["id"], unit_id], e)
        for e in pack.emails_mentioning(words)
        if not prop_word or prop_word in f"{e['subject']} {e['excerpt']}".lower()
    ]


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
