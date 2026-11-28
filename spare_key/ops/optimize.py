"""Who does each job, and where a guest can move.

1. Availability: people.json gives free text ("Mon to Fri 07:30 to 16:30, Sat 08:00 to 12:00", "On call Sat 28.11.").
   We parse it into weekly windows (shift / on call / emergency with surcharge) and show the parse next to the text.
2. Dispatch: earliest-deadline-first. Each open job goes to the person of the right team who can start soonest
   (ties: fewer jobs already). A job that cannot start before its due time is marked late, with the earliest time.
3. Moves: free flats in Arbio's order (HOW_WE_WORK.md, case 10): same building and type, same building and equal or
   better, nearby same category, anywhere in the city; enough guests, beds and pets allowed; no open health problem.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass
from datetime import date, datetime, timedelta

from .world import World

DAYS = {"mon": 1, "tue": 2, "wed": 3, "thu": 4, "fri": 5, "sat": 6, "sun": 7}
KIND_RANK = {"shift": 0, "on_call": 1, "surcharge": 2}


@dataclass
class Window:
    days: frozenset[int]
    start: int  # minutes after midnight
    end: int  # may be <= start: runs past midnight
    kind: str = "shift"
    dates: frozenset[str] | None = None  # "28.11" when the text names dates

    def covers(self, t: datetime) -> bool:
        m = t.hour * 60 + t.minute
        prev = t - timedelta(days=1)

        def day_ok(x: datetime) -> bool:
            return (x.isoweekday() in self.days) and (self.dates is None or f"{x.day:02d}.{x.month:02d}" in self.dates)

        if self.end > self.start:
            return day_ok(t) and self.start <= m < self.end
        return (day_ok(t) and m >= self.start) or (day_ok(prev) and m < self.end)


def _days(clause: str) -> tuple[set[int], set[str] | None]:
    c = clause.lower()
    dates = set(re.findall(r"\b(\d{1,2})\.(\d{1,2})\.", c))
    if dates:
        return {date(2026, int(mm), int(dd)).isoweekday() for dd, mm in dates}, {
            f"{int(dd):02d}.{int(mm):02d}" for dd, mm in dates
        }
    if m := re.search(r"every day except (\w{3})", c):
        return set(range(1, 8)) - {DAYS[m.group(1)]}, None
    if "every day" in c:
        return set(range(1, 8)), None
    if m := re.search(r"\b(mon|tue|wed|thu|fri|sat|sun)\w* to (mon|tue|wed|thu|fri|sat|sun)", c):
        a, b = DAYS[m.group(1)], DAYS[m.group(2)]
        return ({*range(a, b + 1)} if a <= b else {*range(a, 8), *range(1, b + 1)}), None
    if "weekday" in c:
        return {1, 2, 3, 4, 5}, None
    if "weekend" in c or re.search(r"\bsat\w* and sun", c):
        return {6, 7}, None
    found = {DAYS[d] for d in re.findall(r"\b(mon|tue|wed|thu|fri|sat|sun)\b", c)}
    return found, None


def _times(clause: str) -> tuple[int, int] | None:
    m = re.search(r"(\d{1,2}):(\d{2})\s*(?:to|-|bis)\s*(\d{1,2}):(\d{2})", clause)
    return (int(m.group(1)) * 60 + int(m.group(2)), int(m.group(3)) * 60 + int(m.group(4))) if m else None


def parse_availability(text: str | None, default: tuple[int, int] = (8 * 60, 18 * 60)) -> list[Window]:
    if not text:
        return []
    out = []
    protected = re.sub(r"\b(\d{1,2})\.(\d{1,2})\.", r"\1/\2/", text)  # 28.11. is a date, not a sentence end
    clauses = [c for c in re.split(r"\.\s+|,\s+|\.$", protected) if c.strip()]
    merged: list[str] = []
    for c in clauses:  # "23:00 to 07:00, Fri to Sun" is one window
        if merged and _times(merged[-1]) and not _days(merged[-1])[0] and _days(c)[0] and not _times(c):
            merged[-1] += " " + c
        else:
            merged.append(c)
    for clause in merged:
        clause = re.sub(r"\b(\d{1,2})/(\d{1,2})/", r"\1.\2.", clause)
        c = clause.lower()
        if (
            "not reachable" in c
            or re.search(r"(?i:on call this weekend):\s*[A-Z]", clause)
            or "messages wait" in c
            or "first visit" in c
            or c.startswith("has a car")
        ):
            continue
        kind = (
            "surcharge"
            if ("surcharge" in c or "emergency" in c)
            else "on_call"
            if ("on call" in c or "night phone" in c)
            else "shift"
        )
        days, dates = _days(c)
        times = _times(c)
        if not days and times:
            days = set(range(1, 8))  # "Late shift 15:00 to 23:00": every day
        if not days:
            continue
        if times is None:
            times = (0, 24 * 60) if kind != "shift" else default
        out.append(
            Window(
                frozenset(days),
                times[0],
                times[1] % (24 * 60) if times[1] != 24 * 60 else 24 * 60,
                kind,
                frozenset(dates) if dates else None,
            )
        )
    return out


def windows(w: World, person: dict) -> list[Window]:
    parent = next((p for p in w.people if p["_id"] == person.get("parent")), None)
    default = (8 * 60, 18 * 60)
    if parent:
        pw = parse_availability(parent["attributes"].get("availability"))
        if pw and pw[0].kind == "shift":
            default = (pw[0].start, pw[0].end)
    return parse_availability(person["attributes"].get("availability"), default)


def earliest(w: World, person: dict, t: datetime, horizon_days: int = 7) -> tuple[datetime, str] | None:
    """First time at or after t the person can work, and how (shift / on call / surcharge)."""
    ws = windows(w, person)
    step = timedelta(minutes=15)
    x = t.replace(second=0, microsecond=0)
    x += timedelta(minutes=(-x.minute) % 15)
    for _ in range(int(horizon_days * 96)):
        hits = [win.kind for win in ws if win.covers(x)]
        if hits:
            return x, min(hits, key=KIND_RANK.get)
        x += step
    return None


# ------------------------------------------------------------------ dispatch
def team_people(w: World, team: str, city: str) -> list[dict]:
    def d(p: dict) -> str:
        return p.get("description") or ""

    emp = [p for p in w.people if p["type"] in ("Employee", "Cleaner")]
    if team == "guest_comm_de_at":
        return [p for p in emp if d(p).startswith("Guest Communication")]
    if team.startswith("property_management"):
        c = "Berlin" if team.endswith("_de") else "Vienna"
        return [p for p in emp if c in d(p) and ("Property Manager" in d(p) or "Field Ops" in d(p))]
    if team == "guest_experience":
        return [p for p in emp if d(p).startswith("Guest Experience")]
    if team == "central_ops":
        return [p for p in emp if d(p).startswith("Central Ops")]
    if team == "finops":
        return [p for p in emp if d(p).startswith("FinOps")]
    if team == "cleaning_partner":
        names = {"Berlin": ("Berlin",), "Vienna": ("Vienna", "Wien"), "Wien": ("Vienna", "Wien")}[city]
        teams = {
            p["_id"]
            for p in w.people
            if p["type"] == "Team" and any(n in p["name"] + (p.get("description") or "") for n in names)
        }
        return [p for p in emp if p["type"] == "Cleaner" and p.get("parent") in teams]
    return []


TRADES = [
    ("pest", ["pest control"]),
    ("heating", ["heating", "plumbing", "gas boiler"]),
    ("technician (heating)", ["heating"]),
    ("electric", ["electrician"]),
    ("appliance", ["appliances"]),
    ("washing machine", ["appliances"]),
]


def technician_for(w: World, task: str, city: str) -> dict | None:
    t = task.lower()
    for word, trades in TRADES:
        if word in t:
            cands = [
                p
                for p in w.people
                if p["type"] == "Technician"
                and city in (p.get("description") or "")
                and any(tr in (p.get("description") or "").lower() for tr in trades)
            ]
            if cands:
                return cands[0]
    return None


def _city(w: World, case) -> str:
    uid = case.unit_id or (case.unit_ids[0] if case.unit_ids else None)
    if not uid:
        return "Berlin"
    return "Vienna" if w.address(w.units[uid]).get("country") == "AT" else "Berlin"


ON_SITE = ("change", "bring", "check the keybox", "on site", "replace", "go to")


def minutes_for(team: str, task: str) -> int:
    """How long a job keeps a person busy (our assumption, shown in the UI)."""
    t = task.lower()
    if team.startswith("property_management") and any(k in t for k in ON_SITE):
        return 60
    if team == "cleaning_partner":
        return 30
    return {"guest_comm_de_at": 10, "central_ops": 20}.get(team, 15)


def dispatch(board, now: datetime | None = None) -> dict[str, list[str]]:
    """Assign open jobs earliest-deadline-first to the person who can FINISH soonest; people work one job at a time."""
    w = board.w
    now = now or w.snapshot
    busy: dict[str, datetime] = {}
    queue: dict[str, list[str]] = {}
    jobs = sorted(
        ((c, j) for c in board.cases for j in c.open_jobs()),
        key=lambda cj: (cj[1].due or "9999", RANKP[cj[0].priority], cj[1].id),
    )
    for c, j in jobs:
        city = _city(w, c)
        dur = timedelta(minutes=minutes_for(j.team, j.task))
        best = None
        for p in team_people(w, j.team, city):
            e = earliest(w, p, max(now, busy.get(p["name"], now)))
            if e and (best is None or e[0] < best[1]):
                best = (p, e[0], e[1])
        notes = []
        if best:
            p, start, kind = best
            j.assignee, j.start, j.end = p["name"], start.isoformat(), (start + dur).isoformat()
            busy[p["name"]] = start + dur
            queue.setdefault(p["name"], []).append(j.id)
            notes.append(
                f"{start:%a %H:%M}-{start + dur:%H:%M}" + ("" if kind == "shift" else f" ({kind.replace('_', ' ')})")
            )
            if j.due and start + dur > datetime.fromisoformat(j.due):
                notes.append(f"LATE: due {datetime.fromisoformat(j.due):%a %H:%M}")
        else:
            notes.append("nobody in the data for this team")
        if tech := technician_for(w, j.task, city):
            e = earliest(w, tech, now)
            j.vendor = tech["name"]
            if e:
                notes.append(
                    f"{tech['name']} from {e[0]:%a %H:%M}"
                    + ("" if e[1] == "shift" else f" ({e[1]}: {tech['attributes']['availability']})")
                )
        j.note = "; ".join(notes)
    return queue


RANKP = {"urgent": 0, "high": 1, "medium": 2, "low": 3}


# ------------------------------------------------------------------ moves
def _km(a: dict, b: dict) -> float:
    ga, gb = a.get("geoLocation") or {}, b.get("geoLocation") or {}
    if not ga or not gb:
        return float("nan")
    dx = (ga["lng"] - gb["lng"]) * 111.32 * math.cos(math.radians((ga["lat"] + gb["lat"]) / 2))
    return round(math.hypot(dx, (ga["lat"] - gb["lat"]) * 110.57), 1)


def blocked_units(board, start: datetime) -> dict[str, str]:
    """Flats unfit to move a guest into at `start`, with the reason (health always; heating outages only soon)."""
    w, out = board.w, {}
    soon = start < w.snapshot + timedelta(days=3)
    for c in board.cases:
        if c.status == "closed":
            continue
        t = " ".join(x.text.lower() for x in c.timeline if x.kind == "finding")
        units = ({c.unit_id} | set(c.unit_ids)) - {None}
        why = None
        if "health_next_guest" in c.rules or any(k in t for k in ("mould", "pests")):
            why = "open health problem"
        elif soon and ("building_outage" in c.rules or ("recurring_fault" in c.rules and "heating" in t)):
            why = "no heating"
        for u in units if why else []:
            out[u] = why
    return out


def move_options(
    board, reservation_id: str, start: datetime | None = None, end: datetime | None = None, limit: int = 3
) -> list[dict]:
    w = board.w
    r = w.reservations[reservation_id]
    a0, a1 = w.stay(r)
    start, end = start or max(a0, w.snapshot), end or a1
    home = w.units[r["unitResourceId"]]
    comp = r["guest"]["composition"]
    need, pets = comp.get("numberOfGuests") or 1, comp.get("pets") or 0
    blocked = blocked_units(board, start)
    out = []
    for u in w.units.values():
        if u["resourceId"] == home["resourceId"] or u["resourceId"] in blocked:
            continue
        if u["maxOccupancy"] < need or (pets and u["maxPetsAllowed"] < pets):
            continue
        if any(
            x["resourceId"] != reservation_id for x in w.in_house(u["resourceId"], start, end - timedelta(minutes=1))
        ):
            continue
        same_bld = u["parent"] == home["parent"]
        same_type = u["profile"]["unitType"] == home["profile"]["unitType"]
        better = u["bedrooms"] >= home["bedrooms"] and u["maxOccupancy"] >= home["maxOccupancy"]
        same_city = u["pmsId"].split(".")[0] == home["pmsId"].split(".")[0]
        if not same_city:
            continue
        tier = 1 if same_bld and same_type else 2 if same_bld and better else 3 if same_type else 4
        km = _km(w.address(u), w.address(home))
        notes = []
        if u["bedrooms"] < home["bedrooms"]:
            notes.append(f"downgrade: {u['bedrooms']} bedroom(s) instead of {home['bedrooms']}")
        if not same_bld:
            notes.append(f"{km} km away")
        out.append(
            {
                "unit_id": u["resourceId"],
                "name": u["profile"]["name"],
                "tier": tier,
                "tier_label": [
                    "",
                    "same building, same type",
                    "same building, equal or better",
                    "nearby, same type",
                    "same city",
                ][tier],
                "km": km,
                "beds": u["bedrooms"],
                "max_guests": u["maxOccupancy"],
                "notes": notes,
                "from": start.isoformat(),
                "to": end.isoformat(),
            }
        )
    return sorted(out, key=lambda o: (o["tier"], o["km"] if o["km"] == o["km"] else 99))[:limit]


MOVE_WORDS = ("move", "replacement", "hold another flat", "alternatives")
MONTHS = {
    "january": 1,
    "february": 2,
    "march": 3,
    "april": 4,
    "may": 5,
    "june": 6,
    "july": 7,
    "august": 8,
    "september": 9,
    "october": 10,
    "november": 11,
    "december": 12,
    "dezember": 12,
    "januar": 1,
}


def requested_until(w: World, r: dict) -> datetime | None:
    """The latest date after the stay that the guest asked for ("until Monday 7 December")."""
    c = w.conversation(r["resourceId"])
    best = None
    for m in c["messages"] if c else []:
        if not m["isIncoming"]:
            continue
        for d, mon in re.findall(r"\b(\d{1,2})(?:st|nd|rd|th|\.)?\s+(" + "|".join(MONTHS) + r")\b", m["body"].lower()):
            t = datetime(w.snapshot.year, MONTHS[mon], int(d), 11, 0, tzinfo=w.tz)
            if t > w.stay(r)[1] and (best is None or t > best):
                best = t
    return best


def plan_moves(board) -> None:
    """For each move job, decide who would move (from the job) and attach the best free flats."""
    w = board.w
    for c in board.cases:
        rs = [w.reservations[r] for r in c.reservation_ids if r in w.reservations]
        rs = [r for r in rs if w.stay(r)[1] > w.snapshot]
        for j in c.jobs:
            t = j.task.lower()
            if not rs or not any(k in t for k in MOVE_WORDS):
                continue
            start = end = None
            if "double_booking" in c.rules and "replacement" in t:
                who = max(rs, key=lambda r: r["reservationCreatedAt"])  # the later booking moves
            elif "next guest" in t:
                later = [r for r in rs if w.stay(r)[0] > w.snapshot]
                if not later:
                    continue
                who = min(later, key=lambda r: w.stay(r)[0])
            elif "requested dates" in t or "alternatives" in t:
                who = min(rs, key=lambda r: w.stay(r)[0])
                until = requested_until(w, who)
                if not until:
                    continue
                start, end = w.stay(who)[1], until  # the extra nights only
            else:
                inside = [r for r in rs if w.stay(r)[0] <= w.snapshot] or rs
                who = min(inside, key=lambda r: w.stay(r)[0])  # the guest in the flat now
            same = []
            if start is not None:  # same flat first for an extension
                free = not [
                    x
                    for x in w.in_house(who["unitResourceId"], start, end - timedelta(minutes=1))
                    if x["resourceId"] != who["resourceId"]
                ]
                same = (
                    [
                        {
                            "unit_id": who["unitResourceId"],
                            "name": w.name(who["unitResourceId"]) + " (same flat)",
                            "tier": 0,
                            "tier_label": "same flat",
                            "km": 0.0,
                            "notes": [],
                            "from": start.isoformat(),
                            "to": end.isoformat(),
                        }
                    ]
                    if free
                    else []
                )
                blockers = [
                    w.guest(x)
                    for x in w.in_house(who["unitResourceId"], start, end - timedelta(minutes=1))
                    if x["resourceId"] != who["resourceId"]
                ]
            flats = same + move_options(board, who["resourceId"], start, end)
            j.options = {
                "guest": w.guest(who),
                "reservation_id": who["resourceId"],
                "from": (start or max(w.stay(who)[0], w.snapshot)).isoformat(),
                "to": (end or w.stay(who)[1]).isoformat(),
                "flats": flats,
                "same_flat_taken_by": blockers if start is not None and not same else [],
                "none_free": not flats,
            }
