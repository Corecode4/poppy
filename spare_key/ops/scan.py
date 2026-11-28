"""Morning check: scan the whole snapshot and open findings before any guest writes.

Each rule is general (no IDs or names written in), returns evidence pointing at the exact
file and record, and a suggested first step. Thresholds are in POLICY, stated as assumptions.
"""

from __future__ import annotations

import re
from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta

from . import lexicon as lx
from .world import World, parse_dt

# Assumptions we chose; each one is shown in the UI and should be confirmed with Arbio's mentors.
POLICY = {
    "lock_battery_low_pct": 20,  # act on battery locks at or below this level
    "lookahead_days": 7,  # how far ahead the morning check looks
    "promise_followup_hours": 48,  # a promise with no follow-up after this is broken
    "recurrence_window_days": 60,  # two jobs on one topic in this window = recurring fault
    "recent_complaint_hours": 72,  # guest complaints this recent count as open
    "night_from": 23,
    "night_to": 7,  # Guest Communication shifts end / start (people.json)
}
# Arbio's own response times (HOW_WE_WORK.md): urgent at once, high 2 h, medium same day, low 24 h.
SLA_HOURS = {"urgent": 0.25, "high": 2, "medium": 8, "low": 24}
RANK = {"urgent": 0, "high": 1, "medium": 2, "low": 3}
HEALTH_TOPICS = {"mould", "pests", "smoke_detector", "heating", "hot_water"}
H = timedelta(hours=1)


@dataclass
class Finding:
    rule: str
    severity: str
    title: str
    unit_id: str | None = None
    reservation_ids: list[str] = field(default_factory=list)
    when: str | None = None  # ISO time when it bites (or since when it waits)
    evidence: list[dict] = field(default_factory=list)
    action: str = ""
    team: str = "guest_comm_de_at"
    situations: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return asdict(self)


def ev(source: str, rid: str | None, text: str) -> dict:
    return {"source": source, "id": rid, "text": text.strip()[:400]}


def severity(hours_until: float | None, safety: bool = False) -> str:
    if safety:
        return "urgent" if hours_until is None or hours_until <= 24 else "high"
    if hours_until is None:
        return "medium"
    return "urgent" if hours_until <= 6 else "high" if hours_until <= 24 else "medium" if hours_until <= 72 else "low"


def bump(sev: str, to: str) -> str:
    return to if RANK[to] < RANK[sev] else sev


def _hours(w: World, t: datetime) -> float:
    return (t - w.snapshot) / H


def _upcoming(w: World, unit_id: str) -> list[dict]:
    """Stays in house now or arriving within the look-ahead window."""
    end = w.snapshot + timedelta(days=POLICY["lookahead_days"])
    return [r for r in w.active(unit_id) if w.stay(r)[1] > w.snapshot and w.stay(r)[0] <= end]


def _human(m: dict) -> bool:
    return (
        not m["isIncoming"]
        and not m.get("isAutomation")
        and m.get("sentBy") not in ("Auto-reply", "Arbio (automatic message)")
    )


def _msgs(c: dict) -> list[dict]:
    return sorted(c["messages"], key=lambda m: m["date"])


# ----------------------------------------------------------------- rules
def double_bookings(w: World) -> list[Finding]:
    out = []
    for uid in w.units:
        rs = w.active(uid)
        for i, a in enumerate(rs):
            for b in rs[i + 1 :]:
                (a0, a1), (b0, b1) = w.stay(a), w.stay(b)
                if b0 < a1 and a0 < b1 and a1 > w.snapshot:
                    start = max(a0, b0)
                    out.append(
                        Finding(
                            "double_booking",
                            bump(severity(_hours(w, start)), "high"),
                            f"Double booking in {w.name(uid)}: {w.guest(a)} and {w.guest(b)} overlap from "
                            f"{start:%a %d.%m}",
                            uid,
                            [a["resourceId"], b["resourceId"]],
                            start.isoformat(),
                            [
                                ev(
                                    "reservations.json",
                                    r["resourceId"],
                                    f"{w.guest(r)} {r['arrivalDate']} to {r['departureDate']}, {r['channelName']}, "
                                    f"{r['paymentState']}",
                                )
                                for r in (a, b)
                            ],
                            "Hold a replacement flat (same building first, same beds), then offer the later booking "
                            "one option. Central Ops fixes calendar and cleanings.",
                            "central_ops",
                        )
                    )
    return out


def _unit_locks(w: World, unit: dict) -> list[tuple[dict, dict]]:
    pairs = []
    for layer in w.chain(unit):
        for step in (layer.get("accessInfo") or {}).get("checkInSteps") or []:
            lid = (step.get("lock") or {}).get("smartLockResourceId")
            if lid in w.devices:
                pairs.append((step, w.devices[lid]))
    return pairs


def _clock_mentions(text: str) -> list[int]:
    hours = []
    for m in re.finditer(r"\b([01]?\d|2[0-3])[:.]([0-5]\d)\b", text or ""):
        hours.append(int(m.group(1)))
    return hours


def lock_batteries(w: World) -> list[Finding]:
    out = []
    for unit in w.units.values():
        for _step, dev in _unit_locks(w, unit):
            lvl = dev.get("batteryLevel")
            if lvl is None or lvl > POLICY["lock_battery_low_pct"]:
                continue
            for r in _upcoming(w, unit["resourceId"]):
                arr = w.stay(r)[0]
                e = [
                    ev(
                        "smart_locks.json",
                        dev["resourceId"],
                        f"{dev['name']}: battery {lvl}% (last seen {dev['lastSeenAt']})",
                    ),
                    ev(
                        "reservations.json",
                        r["resourceId"],
                        f"{w.guest(r)} arrives {arr:%a %d.%m} (check-in from {r['checkInTime']})",
                    ),
                ]
                late = None
                conv = w.conversation(r["resourceId"])
                for m in _msgs(conv) if conv else []:
                    t = re.findall(r"\b([01]?\d|2[0-3])[:.]([0-5]\d)\b", m["body"]) if m["isIncoming"] else []
                    night = [x for x in t if int(x[0]) >= POLICY["night_from"] or int(x[0]) < POLICY["night_to"]]
                    if night:
                        late = ":".join(night[-1])
                        e.append(ev("conversations.json", m["id"], f"guest: {m['body']}"))
                for j in w.jobs_for(unit["resourceId"]):
                    if "batter" in (j["name"] + (j["notes"] or "")).lower():
                        e.append(
                            ev(
                                "cleaning_and_repairs.json",
                                str(j["jobId"]),
                                f"{j['scheduledDate']}: {j['name']} ({j['status']}) {j['notes'] or ''}",
                            )
                        )
                hrs_until = max(_hours(w, arr), 0)
                out.append(
                    Finding(
                        "lock_battery",
                        bump(severity(hrs_until), "high"),
                        f"{dev['name']} lock at {lvl}% battery, {w.guest(r)} arrives {arr:%a}"
                        + (f" around {late}, when only the night phone is staffed" if late else f" from {arr:%H:%M}"),
                        unit["resourceId"],
                        [r["resourceId"]],
                        arr.isoformat(),
                        e,
                        "Send the on-call field person to change the lock batteries before the arrival; give the "
                        "guest the backup key way in advance" + (", and brief the night phone." if late else "."),
                        "property_management_de"
                        if w.address(unit).get("country") == "DE"
                        else "property_management_at",
                    )
                )
                break  # first stay at risk is enough
    return out


def _norm(t: str) -> str:
    t = (t or "").lower().replace("straße", "str").replace("strasse", "str").replace("str.", "str")
    return re.sub(r"\s+", " ", t)


def link_email(w: World, e: dict) -> tuple[dict | None, list[dict]]:
    """Find the property (by street + number) and the units an email talks about."""
    text = _norm(e["subject"] + " " + e["body"])
    prop = None
    for layer in w.layers.values():
        a = (layer.get("profile") or {}).get("address") or {}
        if (
            layer.get("layer") == "property"
            and a.get("street")
            and _norm(a["street"]) in text
            and a.get("houseNumber", "") in text
        ):
            prop = layer
    if not prop:
        return None, []
    scope = prop["pmsId"]
    for b in (x for x in w.layers.values() if x.get("parent") == prop["pmsId"] and x.get("layer") == "building"):
        notes = ((b.get("operationalInfo") or {}).get("notes") or "").lower()
        if ("vorderhaus" in text or " vh" in text) and "vorderhaus" in notes:
            scope = b["pmsId"]
        if ("hinterhaus" in text or " hh " in text) and "hinterhaus" in notes:
            scope = b["pmsId"]
    units = w.units_in(scope)
    if m := re.search(r"\btop (\d+)\b", text):
        units = [u for u in units if u["profile"]["unitNumber"].lower() == f"top {m.group(1)}"] or units
    if m := re.search(r"\b(\d+)\.\s*og\b", text):
        units = [u for u in units if u["profile"]["floor"] == int(m.group(1))] or units
    return prop, units


def email_window(w: World, e: dict) -> tuple[datetime | None, datetime | None]:
    """First date in the text that is not before the email itself, with a time range if given."""
    recv = parse_dt(e["receivedAt"])
    body = e["subject"] + "\n" + e["body"]
    for m in re.finditer(r"(\d{1,2})\.(\d{1,2})\.(\d{4})", body):
        d = datetime(int(m.group(3)), int(m.group(2)), int(m.group(1)), tzinfo=w.tz)
        if d.date() < recv.date():
            continue
        tail = body[m.end() : m.end() + 60]
        times = re.findall(r"(\d{1,2}):(\d{2})", tail)
        start = d.replace(hour=int(times[0][0]), minute=int(times[0][1])) if times else d
        end = d.replace(hour=int(times[1][0]), minute=int(times[1][1])) if len(times) > 1 else None
        return start, end
    return None, None


def building_emails(w: World) -> list[Finding]:
    out = []
    for e in w.emails:
        prop, units = link_email(w, e)
        if not prop:
            continue
        text = (e["subject"] + " " + e["body"]).lower()
        effects = [k for k, ws in lx.EMAIL_EFFECTS.items() if lx.find(text, ws)]
        start, end = email_window(w, e)
        base = [
            ev("emails.json", e["id"], f"{e['receivedAt'][:16]} from {e['from']['name']}: {e['subject']}\n{e['body']}")
        ]
        names = ", ".join(w.name(u["resourceId"]) for u in units)

        if {"no_heating", "no_hot_water"} & set(effects) and start:
            stop = end or start + timedelta(hours=24)
            hit = [(u, r) for u in units for r in w.in_house(u["resourceId"], start, stop)]
            told = []
            for _, r in hit:
                c = w.conversation(r["resourceId"])
                told += [
                    m
                    for m in (_msgs(c) if c else [])
                    if _human(m)
                    and m["date"] >= e["receivedAt"]
                    and lx.find(m["body"], ["maintenance", "wartung", "building", "haus", "central heating", "zentral"])
                ]
            later = [
                (u, r)
                for u in units
                for r in w.active(u["resourceId"])
                if stop <= w.stay(r)[0] < stop + timedelta(hours=24)
            ]
            out.append(
                Finding(
                    "building_outage",
                    severity(_hours(w, start), safety=True),
                    f"No heating / hot water in {names} on {start:%a %d.%m %H:%M}"
                    + (f"-{end:%H:%M}" if end else "")
                    + f" (email from {e['from']['name']}); guests affected: {len(hit)}"
                    + ("" if told else ", nobody told them"),
                    units[0]["resourceId"] if len(units) == 1 else None,
                    [r["resourceId"] for _, r in hit + later],
                    start.isoformat(),
                    base
                    + [
                        ev("reservations.json", r["resourceId"], f"in house: {w.guest(r)} in {w.name(u['resourceId'])}")
                        for u, r in hit
                    ]
                    + [
                        ev(
                            "reservations.json",
                            r["resourceId"],
                            f"arrives after the works: {w.guest(r)} in {w.name(u['resourceId'])} at "
                            f"{w.stay(r)[0]:%a %H:%M}",
                        )
                        for u, r in later
                    ],
                    "Tell every guest in the building now (what, until when, the electric heater, a nearby café/pool "
                    "for showers); check that heat is back before later arrivals. Building issue: building "
                    "management, not our technicians.",
                )
            )

        if "door_code_change" in effects and start:
            new = re.search(r"code:?\s*(\d{3,6}#?)", e["body"], re.I)
            hit = [
                (u, r)
                for u in units
                for r in w.active(u["resourceId"])
                if w.stay(r)[1] > start and w.stay(r)[1] > w.snapshot
            ]
            stale = []
            for k in w.knowledge:
                if any(lk["resourceId"] == prop["resourceId"] for lk in k["links"]):
                    for code in re.findall(r"(\d{3,6})#", k["latestRevision"]["bodyMarkdown"]):
                        if new and code + "#" != new.group(1) and code != new.group(1):
                            stale.append(
                                ev(
                                    "knowledge.json",
                                    k["resourceId"],
                                    f"'{k['latestRevision']['title']}' still says code {code}#",
                                )
                            )
            sent_old = []
            for _, r in hit:
                c = w.conversation(r["resourceId"])
                for m in _msgs(c) if c else []:
                    if m.get("sentBy") == "Arbio (automatic message)" and re.search(
                        r"code:?\s*\d{3,6}#", m["body"], re.I
                    ):
                        sent_old.append(
                            ev("conversations.json", m["id"], f"check-in guide sent to {w.guest(r)} with the old code")
                        )
            out.append(
                Finding(
                    "door_code_change",
                    severity(_hours(w, start)),
                    f"House door code at {prop['profile']['name']} changes {start:%a %d.%m %H:%M} to "
                    f"{new.group(1) if new else '?'}; {len(hit)} stays cross or follow the change",
                    None,
                    [r["resourceId"] for _, r in hit],
                    start.isoformat(),
                    base + stale + sent_old,
                    "Update the knowledge entry and the check-in guide now; send the new code to guests in house "
                    "before the change.",
                )
            )

        if "complaint" in effects:
            hit = [(u, r) for u in units for r in w.in_house(u["resourceId"], parse_dt(e["receivedAt"]))]
            out.append(
                Finding(
                    "building_complaint",
                    "high",
                    f"Complaint from {e['from']['name']} about {names}; a statement is requested",
                    units[0]["resourceId"] if len(units) == 1 else None,
                    [r["resourceId"] for _, r in hit],
                    e["receivedAt"],
                    base
                    + [
                        ev("reservations.json", r["resourceId"], f"in house: {w.guest(r)}, {r['guest']['composition']}")
                        for _, r in hit
                    ],
                    "Talk to the guests in house today (house rules, quiet hours); Property Management answers the "
                    "building management and informs the owner.",
                    "property_management_at"
                    if prop["profile"]["address"]["country"] == "AT"
                    else "property_management_de",
                )
            )

        if "quote" in effects:
            out.append(
                Finding(
                    "repair_quote",
                    "medium",
                    f"Repair quote for {names} waiting in the shared mailbox (needs the owner's written consent)",
                    units[0]["resourceId"] if len(units) == 1 else None,
                    [],
                    e["receivedAt"],
                    base,
                    "Property Management sends the quote to the owner with the fault history and asks for written "
                    "consent.",
                    "property_management_de"
                    if prop["profile"]["address"]["country"] == "DE"
                    else "property_management_at",
                )
            )
    return out


def auto_reply_wrong(w: World) -> list[Finding]:
    out = []
    for c in w.conversations:
        r = w.reservations.get(c["reservationResourceId"])
        if not r or r["unitResourceId"] not in w.units:
            continue
        unit = w.units[r["unitResourceId"]]
        broken = [x for x in unit["equipmentAndAmenities"] if x["status"] != "operational"]
        for m in _msgs(c):
            if m.get("sentBy") != "Auto-reply":
                continue
            for x in broken:
                if x["name"].lower() in m["body"].lower():
                    out.append(
                        Finding(
                            "auto_reply_wrong",
                            severity(max(_hours(w, w.stay(r)[0]), 0)),
                            f"Automatic reply promised the {x['name'].lower()} to {w.guest(r)}, but it is "
                            f"{x['status'].replace('_', ' ')}",
                            unit["resourceId"],
                            [r["resourceId"]],
                            m["date"],
                            [
                                ev("conversations.json", m["id"], f"auto-reply {m['date'][:16]}: {m['body']}"),
                                ev(
                                    "units.json",
                                    x["resourceId"],
                                    f"{x['name']}: {x['status']} - {x.get('statusNote') or ''}",
                                ),
                            ],
                            "Correct it with the guest before arrival and offer the nearest alternative (laundrette); "
                            "make the automatic reply read the equipment status.",
                        )
                    )
    return out


REPLACE_PATTERNS = [
    re.compile(
        r"(?:old\s+)?([\w!\- ]{3,40}?)\s+(?:was\s+)?replaced\s+(?:by|with)\s+(?:a\s+|an\s+)?([\w!\-. ]{3,60})", re.I
    ),
    re.compile(r"replaced\s+(?:the\s+)?([\w!\- ]{3,40}?)\s+with\s+(?:a\s+|an\s+)?([\w!\-. ]{3,60})", re.I),
]


def stale_knowledge(w: World) -> list[Finding]:
    out = []
    for k in w.knowledge:
        rev = k["latestRevision"]
        body = rev["bodyMarkdown"].lower()
        kdate = parse_dt(rev["createdAt"])
        units = set()
        for lk in k["links"]:
            if lk["resourceId"] in w.units:
                units.add(lk["resourceId"])
        for uid in units:
            for j in w.jobs_for(uid):
                done = parse_dt(j.get("finishedAt"))
                if j["department"] != "maintenance" or not done or done <= kdate:
                    continue
                notes = j["notes"] or ""
                olds = [m.group(1).strip() for p in REPLACE_PATTERNS for m in p.finditer(notes)]
                olds = [o for o in olds if o.lower() in body]
                nets = [n for n in re.findall(r"new network\s+([\w\-]+)", notes, re.I) if n.lower() not in body]
                if not olds and not nets:
                    continue
                e = [
                    ev(
                        "knowledge.json",
                        k["resourceId"],
                        f"'{rev['title']}' written {rev['createdAt'][:10]}: {rev['bodyMarkdown']}",
                    ),
                    ev("cleaning_and_repairs.json", str(j["jobId"]), f"{j['finishedAt'][:10]} {j['name']}: {notes}"),
                ]
                for c in w.conversations:
                    r = w.reservations.get(c["reservationResourceId"])
                    if r and r["unitResourceId"] == uid:
                        for m in _msgs(c):
                            if (
                                m.get("sentBy") == "Auto-reply"
                                and m["date"] > j["finishedAt"]
                                and any(o.lower() in m["body"].lower() for o in olds)
                            ):
                                e.append(
                                    ev(
                                        "conversations.json",
                                        m["id"],
                                        f"auto-reply to {w.guest(r)} used the old entry: {m['body']}",
                                    )
                                )
                what = ", ".join(olds + [f"network {n}" for n in nets])
                out.append(
                    Finding(
                        "stale_knowledge",
                        "high" if len(e) > 2 else "medium",
                        f"Knowledge '{rev['title']}' is out of date since {j['finishedAt'][:10]} ({what} changed)",
                        uid,
                        [],
                        j["finishedAt"],
                        e,
                        "Rewrite the entry from the repair note (new device, new network name); until then mark it "
                        "not AI eligible.",
                    )
                )
    return out


def recurring_faults(w: World) -> list[Finding]:
    out = []
    win = timedelta(days=POLICY["recurrence_window_days"])
    recent = w.snapshot - timedelta(hours=POLICY["recent_complaint_hours"])
    for uid, unit in w.units.items():
        mj = [j for j in w.jobs_for(uid) if j["department"] == "maintenance"]
        complaints = []
        for r in w.active(uid):
            if w.stay(r)[1] <= w.snapshot:  # past guests' complaints are their own cases
                continue
            c = w.conversation(r["resourceId"])
            complaints += [
                (r, m) for m in (_msgs(c) if c else []) if m["isIncoming"] and m["date"] >= recent.isoformat()
            ]
        seen: set[tuple] = set()
        # most specific first: a mould note "behind the washing machine" is a mould case, not a machine fault
        for topic in ("mould", "pests", "smoke_detector", "heating", "hot_water", "internet", "washing_machine"):
            tj = [j for j in mj if topic in lx.topics(j["name"] + " " + (j["notes"] or ""))]
            tj = [
                j
                for j in tj
                if not j["scheduledDate"] or parse_dt(j["scheduledDate"] + "T00:00:00+01:00") >= w.snapshot - win
            ]
            tc = [(r, m) for r, m in complaints if topic in lx.topics(m["body"])]
            key = (tuple(j["jobId"] for j in tj), tuple(m["id"] for _, m in tc))
            if any(set(key[0]) <= set(s[0]) and set(key[1]) <= set(s[1]) for s in seen):
                continue
            seen.add(key)
            if len(tj) >= 2 or (tj and tc):
                e = [
                    ev(
                        "cleaning_and_repairs.json",
                        str(j["jobId"]),
                        f"{j['scheduledDate']} {j['name']} ({j['status']}): {j['notes'] or ''}",
                    )
                    for j in tj
                ]
                e += [
                    ev("conversations.json", m["id"], f"{w.guest(r)} {m['date'][:16]}: {m['body']}") for r, m in tc[-2:]
                ]
                for k in w.knowledge_for(unit):
                    for line in k["latestRevision"]["bodyMarkdown"].splitlines():
                        if unit["profile"]["unitNumber"] in line and re.search(r"\b(19|20)\d{2}\b", line):
                            e.append(ev("knowledge.json", k["resourceId"], line))
                for em in w.emails:
                    _, us = link_email(w, em)
                    if [u["resourceId"] for u in us] == [uid]:
                        e.append(ev("emails.json", em["id"], f"{em['subject']}: {em['body'][:200]}"))
                safety = bool(tc and any(lx.find(m["body"], lx.SAFETY) for _, m in tc))
                out.append(
                    Finding(
                        "recurring_fault",
                        severity(None, safety=safety) if tc else "medium",
                        f"{topic.replace('_', ' ').capitalize()} problem in {w.name(uid)} is back: {len(tj)} earlier "
                        f"job{'s' if len(tj) > 1 else ''}" + (", guest complaint now" if tc else ""),
                        uid,
                        sorted({r["resourceId"] for r, _ in tc}),
                        (tc[-1][1]["date"] if tc else tj[-1]["scheduledDate"]),
                        e,
                        "Treat it as one case with its history: fix now, and send the owner the history so a lasting "
                        "repair is approved.",
                        "property_management_de"
                        if w.address(unit).get("country") == "DE"
                        else "property_management_at",
                    )
                )
    return out


def waiting_guests(w: World) -> list[Finding]:
    out = []
    for c in w.conversations:
        r = w.reservations.get(c["reservationResourceId"])
        if not r or r["lifecycleState"] in ("cancelled", "expired", "no_show"):
            continue
        msgs = [m for m in _msgs(c) if m["date"] <= w.snapshot.isoformat()]
        pending, bot_answered = [], False
        for m in msgs:
            if m["isIncoming"]:
                if lx.is_ack(m["body"]):
                    continue
                # a guest who comes back soon after a bot answer was not helped: keep the thread open;
                # a message after a long silence starts a new thread
                gap = parse_dt(m["date"]) - parse_dt(pending[-1]["date"]) if pending else None
                if gap and (
                    gap > timedelta(hours=POLICY["recent_complaint_hours"])
                    or (bot_answered and gap > timedelta(hours=24))
                ):
                    pending = []
                pending.append(m)
                bot_answered = False
            elif _human(m):
                pending, bot_answered = [], False
            elif m.get("sentBy") == "Auto-reply" and pending:
                bot_answered = not lx.find(m["body"], lx.HANDOVER_AUTO)
        if not pending or bot_answered:
            continue
        last_h = max((m["date"] for m in msgs if _human(m)), default="")
        text = " ".join(m["body"] for m in pending)
        tps = lx.topics(text)
        safety = lx.find(text, lx.SAFETY)
        prio = (
            "urgent"
            if safety and HEALTH_TOPICS & set(tps)
            else "high"
            if (safety or HEALTH_TOPICS & set(tps) or "access" in tps)
            else "medium"
        )
        since = parse_dt(pending[0]["date"])
        waited = (w.snapshot - since) / H
        breached = waited > SLA_HOURS[prio]
        autos = [m for m in msgs if m.get("sentBy") == "Auto-reply" and m["date"] > last_h]
        e = [ev("conversations.json", m["id"], f"guest {m['date'][11:16]}: {m['body']}") for m in pending]
        e += [ev("conversations.json", m["id"], f"auto-reply {m['date'][11:16]}: {m['body']}") for m in autos]
        out.append(
            Finding(
                "guest_waiting",
                bump(prio, "urgent") if breached and prio == "high" else prio,
                f"{w.guest(r)} ({w.name(r['unitResourceId'])}) waiting {waited:.1f} h for a person"
                + (f", over the {prio} limit" if breached else "")
                + (f": {', '.join(t.replace('_', ' ') for t in tps)}" if tps else ""),
                r["unitResourceId"],
                [r["resourceId"]],
                since.isoformat(),
                e,
                "Answer now with a concrete next step and a time; open or update the case.",
            )
        )
    return out


def broken_promises(w: World) -> list[Finding]:
    out = []
    lim = timedelta(hours=POLICY["promise_followup_hours"])
    for c in w.conversations:
        r = w.reservations.get(c["reservationResourceId"])
        msgs = _msgs(c)
        for i, m in enumerate(msgs):
            if not _human(m) or not lx.find(m["body"], lx.PROMISE):
                continue
            after = [x for x in msgs[i + 1 :] if _human(x)]
            if after or w.snapshot - parse_dt(m["date"]) < lim:
                continue
            chase = [x for x in msgs[i + 1 :] if x["isIncoming"]]
            out.append(
                Finding(
                    "broken_promise",
                    "high" if chase else "medium",
                    f"Promise to {w.guest(r)} not kept since {m['date'][:10]} "
                    f"({(w.snapshot - parse_dt(m['date'])).days} days)",
                    r["unitResourceId"],
                    [r["resourceId"]],
                    m["date"],
                    [ev("conversations.json", m["id"], f"{m['sentBy']} {m['date'][:16]}: {m['body']}")]
                    + [ev("conversations.json", x["id"], f"guest {x['date'][:16]}: {x['body']}") for x in chase],
                    "Keep the promise today: Guest Experience decides compensation from the case history, then the "
                    "guest is told.",
                    "guest_experience",
                )
            )
    return out


def turnovers(w: World) -> list[Finding]:
    out = []
    end = w.snapshot + timedelta(days=2)
    for uid in w.units:
        rs = w.active(uid)
        for a, b in zip(rs, rs[1:], strict=False):
            out_t, in_t = w.stay(a)[1], w.stay(b)[0]
            if out_t.date() != in_t.date() or not (w.snapshot <= in_t <= end):
                continue
            clean = next(
                (
                    j
                    for j in w.jobs
                    if j["reservationResourceId"] == a["resourceId"] and j["department"] == "housekeeping"
                ),
                None,
            )
            e, issues = [], []
            for r, topic in ((a, "late_checkout"), (b, "early_checkin")):
                c = w.conversation(r["resourceId"])
                for m in _msgs(c) if c else []:
                    if (
                        m["isIncoming"]
                        and topic in lx.topics(m["body"])
                        and m["date"] >= (w.snapshot - timedelta(days=1)).isoformat()
                    ):
                        issues.append(topic.replace("_", " "))
                        e.append(ev("conversations.json", m["id"], f"{w.guest(r)} {m['date'][11:16]}: {m['body']}"))
            if clean and clean.get("scheduledTime"):
                hh, mm = map(int, clean["scheduledTime"].split(":")[:2])
                ct = out_t.replace(hour=hh, minute=mm)
                e.append(
                    ev(
                        "cleaning_and_repairs.json",
                        str(clean["jobId"]),
                        f"cleaning {clean['scheduledTime']} by {', '.join(clean['assignees'] or ['?'])}",
                    )
                )
                if ct < out_t:
                    issues.append("cleaner planned before check-out")
            elif not clean:
                issues.append("no departure cleaning planned")
            if issues:
                out.append(
                    Finding(
                        "turnover",
                        severity(_hours(w, out_t)),
                        f"Same-day turnover in {w.name(uid)}: {w.guest(a)} out {out_t:%H:%M}, {w.guest(b)} in "
                        f"{in_t:%H:%M}; " + ", ".join(dict.fromkeys(issues)),
                        uid,
                        [a["resourceId"], b["resourceId"]],
                        out_t.isoformat(),
                        [
                            ev("reservations.json", a["resourceId"], f"{w.guest(a)} check-out {a['checkOutTime']}"),
                            ev("reservations.json", b["resourceId"], f"{w.guest(b)} check-in {b['checkInTime']}"),
                        ]
                        + e,
                        "Ask the cleaning partner for its real start time, then answer both guests the same hour with "
                        "the times that fit.",
                    )
                )
    return out


def cleaning_plan(w: World) -> list[Finding]:
    out = []
    end = w.snapshot + timedelta(days=POLICY["lookahead_days"])
    dep = {}
    for j in w.jobs:
        if j["department"] == "housekeeping" and j.get("reservationResourceId"):
            dep.setdefault(j["reservationResourceId"], []).append(j)
    for rid, js in dep.items():
        r = w.reservations.get(rid)
        if (
            r
            and r["lifecycleState"] in ("cancelled", "expired", "no_show")
            and any(j["status"] == "not_started" for j in js)
        ):
            out.append(
                Finding(
                    "cleaning_plan",
                    "medium",
                    f"Cleaning still planned for cancelled booking of {w.guest(r)} in {w.name(r['unitResourceId'])}",
                    r["unitResourceId"],
                    [rid],
                    js[0]["scheduledDate"],
                    [ev("cleaning_and_repairs.json", str(j["jobId"]), f"{j['scheduledDate']} {j['name']}") for j in js],
                    "Remove or move the cleaning job.",
                    "central_ops",
                )
            )
    for r in w.active():
        d = w.stay(r)[1]
        if not (w.snapshot <= d <= end):
            continue
        js = dep.get(r["resourceId"], [])
        if not js:
            out.append(
                Finding(
                    "cleaning_plan",
                    severity(_hours(w, d)),
                    f"No departure cleaning planned for {w.guest(r)} leaving {w.name(r['unitResourceId'])} "
                    f"{d:%a %d.%m}",
                    r["unitResourceId"],
                    [r["resourceId"]],
                    d.isoformat(),
                    [ev("reservations.json", r["resourceId"], f"departure {r['departureDate']}")],
                    "Plan the departure cleaning with the cleaning partner.",
                    "central_ops",
                )
            )
        elif all(j["scheduledDate"] != r["departureDate"] for j in js):
            out.append(
                Finding(
                    "cleaning_plan",
                    severity(_hours(w, d)),
                    f"Departure cleaning of {w.guest(r)} is not on the departure day",
                    r["unitResourceId"],
                    [r["resourceId"]],
                    d.isoformat(),
                    [ev("cleaning_and_repairs.json", str(j["jobId"]), f"{j['scheduledDate']} {j['name']}") for j in js],
                    "Move the cleaning to the departure day.",
                    "central_ops",
                )
            )
    return out


KEYCODE = re.compile(r"(key ?box|keybox|schlüsselbox|key ?safe|backup key)[^\n]{0,60}?\b(\d{4})\b", re.I)


def key_code_conflicts(w: World) -> list[Finding]:
    out = []
    for uid, unit in w.units.items():
        found: dict[str, list[dict]] = {}

        def add(text: str, source: str, rid: str | None, label: str, found: dict = found):
            for m in KEYCODE.finditer(text or ""):
                found.setdefault(m.group(2), []).append(ev(source, rid, f"{label}: ...{m.group(0)}..."))

        add((unit.get("operationalInfo") or {}).get("notes"), "units.json", uid, "unit notes")
        for s in (unit.get("accessInfo") or {}).get("checkInSteps") or []:
            txt = " ".join(
                filter(
                    None,
                    [s.get("name"), s.get("description"), s.get("additionalInfo")]
                    + [a.get("instructions") for a in s.get("accessMethods") or []],
                )
            )
            add(txt, "units.json", s["resourceId"], f"check-in step '{s['name']}'")
        for k in w.knowledge:
            if any(lk["resourceId"] == uid for lk in k["links"]):
                add(
                    k["latestRevision"]["bodyMarkdown"],
                    "knowledge.json",
                    k["resourceId"],
                    f"knowledge '{k['latestRevision']['title']}'",
                )
        if len(found) > 1:
            nxt = _upcoming(w, uid)
            out.append(
                Finding(
                    "fact_conflict",
                    "high" if nxt else "medium",
                    f"Backup key code for {w.name(uid)} differs between sources: {', '.join(sorted(found))}",
                    uid,
                    [r["resourceId"] for r in nxt[:2]],
                    w.stay(nxt[0])[0].isoformat() if nxt else None,
                    [e for es in found.values() for e in es],
                    "Ask the on-call field person to check the keybox today and correct every source to one code.",
                )
            )
    return out


def pets(w: World) -> list[Finding]:
    out = []
    for r in w.active():
        if w.stay(r)[1] <= w.snapshot:
            continue
        unit = w.units.get(r["unitResourceId"])
        if not unit:
            continue
        c = w.conversation(r["resourceId"])
        asks = [m for m in (_msgs(c) if c else []) if m["isIncoming"] and "pets" in lx.topics(m["body"])]
        note = (r["operationalData"] or {}).get("guestNotes") or ""
        if not asks and "pets" not in lx.topics(note):
            continue
        rules = [
            ev("knowledge.json", k["resourceId"], line)
            for k in w.knowledge_for(unit)
            for line in k["latestRevision"]["bodyMarkdown"].splitlines()
            if lx.find(line, ["no pets", "keine haustiere", "no dogs", "hunde nicht", "not allowed"])
        ]
        e = [ev("conversations.json", m["id"], f"guest: {m['body']}") for m in asks] + (
            [ev("reservations.json", r["resourceId"], f"guest notes: {note}")] if note else []
        )
        if unit["maxPetsAllowed"] == 0 or rules:
            out.append(
                Finding(
                    "pet_policy",
                    severity(_hours(w, w.stay(r)[0])),
                    f"{w.guest(r)} asks about a pet for {w.name(unit['resourceId'])}, where pets are not allowed",
                    unit["resourceId"],
                    [r["resourceId"]],
                    w.stay(r)[0].isoformat(),
                    e + [ev("units.json", unit["resourceId"], f"maxPetsAllowed = {unit['maxPetsAllowed']}")] + rules,
                    "Answer today: no pets in this building; offer a pet-friendly flat or a free cancellation (the "
                    "listing said 'on request').",
                )
            )
        else:
            unpaid = [
                x
                for x in r["pricing"].get("extras") or []
                if "pet" in x["name"].lower() and x.get("status") == "unpaid"
            ]
            if unpaid:
                out.append(
                    Finding(
                        "pet_fee",
                        "medium",
                        f"Pet fee for {w.guest(r)} not paid yet",
                        unit["resourceId"],
                        [r["resourceId"]],
                        w.stay(r)[0].isoformat(),
                        e
                        + [
                            ev(
                                "reservations.json",
                                r["resourceId"],
                                f"{x['name']} {x['amount']} {x['currency']}: {x['status']}",
                            )
                            for x in unpaid
                        ],
                        "Send the payment link before arrival.",
                        "finops",
                    )
                )
    return out


CLOSED_DAY = re.compile(
    r"(sunday|sonntag|saturday|samstag|monday|montag)\W+(?:\w+\W+){0,2}?(closed|geschlossen|zu\b)", re.I
)
DAYNUM = {"monday": 1, "montag": 1, "saturday": 6, "samstag": 6, "sunday": 7, "sonntag": 7}


def arrival_access(w: World) -> list[Finding]:
    out = []
    for r in w.active():
        arr = w.stay(r)[0]
        if not (w.snapshot <= arr <= w.snapshot + timedelta(days=POLICY["lookahead_days"])):
            continue
        unit = w.units.get(r["unitResourceId"])
        hit = False
        for k in w.knowledge_for(unit):
            title = k["latestRevision"]["title"].lower()
            lines = k["latestRevision"]["bodyMarkdown"].splitlines()
            for i, line in enumerate(lines):
                about_keys = lx.find(
                    title + " " + line, ["key", "schlüssel", "pickup", "locker", "arrival", "check-in"]
                )
                for m in CLOSED_DAY.finditer(line):
                    if hit or not about_keys or DAYNUM[m.group(1).lower()] != arr.isoweekday():
                        continue
                    hit = True
                    e = [
                        ev("knowledge.json", k["resourceId"], line),
                        ev("reservations.json", r["resourceId"], f"{w.guest(r)} arrives {arr:%A %d.%m}"),
                    ]
                    for nxt in lines[i + 1 : i + 3]:
                        e.append(ev("knowledge.json", k["resourceId"], nxt))
                        for p in w.people:
                            if p["name"].split()[0] in nxt and p.get("attributes", {}).get("availability"):
                                e.append(ev("people.json", p["_id"], f"{p['name']}: {p['attributes']['availability']}"))
                    out.append(
                        Finding(
                            "arrival_access",
                            severity(_hours(w, arr)),
                            f"{w.guest(r)} arrives on a {arr:%A} at {w.name(unit['resourceId'])}, but the key pickup "
                            "is closed that day",
                            unit["resourceId"],
                            [r["resourceId"]],
                            arr.isoformat(),
                            e,
                            "Arrange the key handover today (owner or field person) and tell the guest exactly how it "
                            "works.",
                        )
                    )
    return out


def health_before_next_guest(w: World) -> list[Finding]:
    out = []
    recent = (w.snapshot - timedelta(hours=POLICY["recent_complaint_hours"])).isoformat()
    for uid in w.units:
        stays = w.active(uid)
        for i, r in enumerate(stays):
            c = w.conversation(r["resourceId"])
            hits = [
                m
                for m in (_msgs(c) if c else [])
                if m["isIncoming"] and m["date"] >= recent and {"mould", "pests"} & set(lx.topics(m["body"]))
            ]
            nxt = next((x for x in stays[i + 1 :] if w.stay(x)[0] > w.snapshot), None)
            if hits and nxt and w.stay(nxt)[0] <= w.snapshot + timedelta(days=POLICY["lookahead_days"]):
                tps = sorted({t for m in hits for t in lx.topics(m["body"]) if t in ("mould", "pests")})
                out.append(
                    Finding(
                        "health_next_guest",
                        severity(_hours(w, w.stay(nxt)[0]), safety=True),
                        f"{', '.join(tps).title()} reported in {w.name(uid)}; next guest {w.guest(nxt)} arrives "
                        f"{w.stay(nxt)[0]:%a %d.%m}",
                        uid,
                        [r["resourceId"], nxt["resourceId"]],
                        w.stay(nxt)[0].isoformat(),
                        [ev("conversations.json", m["id"], f"{w.guest(r)}: {m['body']}") for m in hits]
                        + [ev("reservations.json", nxt["resourceId"], f"next: {w.guest(nxt)} {nxt['arrivalDate']}")],
                        "Decide today whether the flat can be let: if not, move the next guest before the arrival.",
                        "property_management_de"
                        if w.address(w.units[uid]).get("country") == "DE"
                        else "property_management_at",
                    )
                )
                break
    return out


def end_of_life(w: World) -> list[Finding]:
    out = []
    for k in w.knowledge:
        body = k["latestRevision"]["bodyMarkdown"]
        life = re.search(r"(\d+)\s*-?\s*year battery", body, re.I)
        inst = re.search(r"installed:?\**\s*(\d{4})", body, re.I)
        if not (life and inst) or int(inst.group(1)) + int(life.group(1)) > w.snapshot.year:
            continue
        units = []
        for lk in k["links"]:
            if lk["resourceId"] in w.units:
                units.append(w.units[lk["resourceId"]])
            else:
                lay = next((x for x in w.layers.values() if x["resourceId"] == lk["resourceId"]), None)
                units += w.units_in(lay["pmsId"]) if lay else []
        spare = [line for line in body.splitlines() if "spare" in line.lower()]
        out.append(
            Finding(
                "end_of_life",
                "medium",
                f"Devices in '{k['latestRevision']['title']}' reached end of life ({inst.group(1)} + {life.group(1)} "
                f"years): expect more of them to fail in {', '.join(w.name(u['resourceId']) for u in units)}",
                None,
                [],
                None,
                [ev("knowledge.json", k["resourceId"], line) for line in body.splitlines() if line.strip()][:6]
                + [ev("knowledge.json", k["resourceId"], s) for s in spare],
                "Order replacements for every flat in the building now; the spares will not cover all of them.",
                "property_management_at"
                if units and w.address(units[0]).get("country") == "AT"
                else "property_management_de",
            )
        )
    return out


def payments(w: World) -> list[Finding]:
    out = []
    for r in w.active():
        arr = w.stay(r)[0]
        if not (w.snapshot <= arr <= w.snapshot + timedelta(days=3)):
            continue
        if r["paymentState"] in ("payment_invalid", "charge_failed"):
            out.append(
                Finding(
                    "payment",
                    "high",
                    f"Payment of {w.guest(r)} failed before arrival {arr:%a %d.%m}",
                    r["unitResourceId"],
                    [r["resourceId"]],
                    arr.isoformat(),
                    [ev("reservations.json", r["resourceId"], f"paymentState {r['paymentState']}")],
                    "FinOps contacts the guest with a payment link.",
                    "finops",
                )
            )
    return out


RULES = [
    double_bookings,
    lock_batteries,
    building_emails,
    auto_reply_wrong,
    stale_knowledge,
    recurring_faults,
    waiting_guests,
    broken_promises,
    turnovers,
    cleaning_plan,
    key_code_conflicts,
    pets,
    arrival_access,
    health_before_next_guest,
    end_of_life,
    payments,
]


def morning_check(w: World) -> list[Finding]:
    found = [f for rule in RULES for f in rule(w)]
    for f in found:
        ids = {f.unit_id, *f.reservation_ids} - {None}
        f.situations = [
            s["id"]
            for s in w.situations
            if ids & set(s["refs"].get("unitResourceIds", []) + s["refs"].get("reservationResourceIds", []))
        ]
    return sorted(found, key=lambda f: (RANK[f.severity], f.when or "9999"))
