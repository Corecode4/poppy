"""Complex scenarios for stress tests, built by changing Arbio's own data (same files, same shape).

- scale(k): the company runs k times as many flats with the same staff (every flat, booking, chat, lock, job, email
  and situation cloned with new IDs, names and house numbers);
- staff_out(names): people are off sick;
- cold_weekend(): the back building's boilers fail too (a second building email), and every battery lock is low.
"""

from __future__ import annotations

import copy
import re

from .world import build, read_raw

RID = re.compile(r"\b(prp|bld|unt|rsv|sml|slc|cis|acm|ame|kne)-([0-9a-f]{12})\b")
PMS = re.compile(r"\b(70\d\d)((?:\.\d{4})+)\b")


def _walk(o, fn):
    if isinstance(o, dict):
        return {k: _walk(v, fn) for k, v in o.items()}
    if isinstance(o, list):
        return [_walk(v, fn) for v in o]
    if isinstance(o, str):
        return fn(o)
    return o


def _clone(raw: dict, k: int) -> dict:
    """One renamed copy of everything below the city level."""
    streets = [
        (p["profile"]["address"]["street"], p["profile"]["address"]["houseNumber"])
        for p in raw["properties.json"]
        if p["layer"] == "property"
    ]
    addr = [
        (re.compile(re.escape(s).replace("Straße", "Str(?:\\.|aße)") + r"\s+" + n + r"\b"), s, n) for s, n in streets
    ]

    def fn(s: str) -> str:
        s = RID.sub(lambda m: f"{m.group(1)}-{m.group(2)}c{k}", s)  # a copy tag: cannot collide with an original
        s = PMS.sub(lambda m: m.group(1) + "".join(f".{int(x) + 1000 * k}" for x in m.group(2).split(".")[1:]), s)
        for rx, street, n in addr:
            s = rx.sub(f"{street} {int(n) + 100 * k}", s)
        return s

    c = {}
    c["properties.json"] = [_walk(p, fn) for p in raw["properties.json"] if p["layer"] != "city"]
    for p in c["properties.json"]:
        if p["layer"] == "property":
            p["profile"]["name"] += f" {k + 1}"
            p["profile"]["address"]["houseNumber"] = str(int(p["profile"]["address"]["houseNumber"]) + 100 * k)
    c["units.json"] = [_walk(u, fn) for u in raw["units.json"]]
    for u in c["units.json"]:
        u["profile"]["name"] += f" ({k + 1})"
    for name in ("reservations.json", "conversations.json", "situations.json"):
        c[name] = [_walk(x, fn) for x in raw[name]]
    for cv in c["conversations.json"]:
        cv["id"] = f"{cv['id']}-{k}"
        for m in cv["messages"]:
            m["id"] = f"{m['id']}-{k}"
    c["knowledge.json"] = [
        _walk(x, fn) for x in raw["knowledge.json"] if any(lk["resourceType"] != "city" for lk in x["links"])
    ]
    c["cleaning_and_repairs.json"] = [
        _walk(x, fn) | {"jobId": x["jobId"] + 100000 * k} for x in raw["cleaning_and_repairs.json"]
    ]
    locks = _walk(raw["smart_locks.json"], fn)
    for d in locks["devices"]:
        d["name"] += f" ({k + 1})"
    c["smart_locks.json"] = locks
    c["emails.json"] = [_walk(e, fn) | {"id": f"{e['id']}-{k}"} for e in raw["emails.json"]]
    return c


def scale(k: int, raw: dict | None = None) -> dict:
    raw = copy.deepcopy(raw or read_raw())
    out = copy.deepcopy(raw)
    for i in range(1, k):
        c = _clone(raw, i)
        for name in (
            "properties.json",
            "units.json",
            "reservations.json",
            "conversations.json",
            "knowledge.json",
            "cleaning_and_repairs.json",
            "emails.json",
            "situations.json",
        ):
            out[name] = out[name] + c[name]
        out["smart_locks.json"] = {
            "devices": out["smart_locks.json"]["devices"] + c["smart_locks.json"]["devices"],
            "accessCodes": out["smart_locks.json"]["accessCodes"] + c["smart_locks.json"]["accessCodes"],
        }
    return out


def staff_out(names: list[str], raw: dict | None = None) -> dict:
    raw = copy.deepcopy(raw or read_raw())
    raw["people.json"] = [p for p in raw["people.json"] if p["name"] not in names]
    return raw


def cold_weekend(raw: dict | None = None) -> dict:
    raw = copy.deepcopy(raw or read_raw())
    raw["emails.json"].append(
        {
            "id": "stress-cold-1",
            "receivedAt": "2026-11-28T07:40:00+01:00",
            "from": {"name": "Lindenhof Grundbesitz GmbH (S. Weiß)", "email": "kontakt@lindenhof-grundbesitz.example"},
            "to": ["ops@arbio.example"],
            "cc": [],
            "attachments": [],
            "read": False,
            "mailbox": "ops",
            "subject": "Gasversorgung Hinterhaus Lindenhofer Str. 38 unterbrochen",
            "body": "Guten Morgen,\n\nder Gasversorger hat das Hinterhaus Lindenhofer Str. 38 am Samstag, 28.11.2026, "
            "von 09:00 bis 22:00 Uhr abgeschaltet. Kein Warmwasser und keine Heizung in allen Wohnungen.\n\nS. Weiß",
        }
    )
    for d in raw["smart_locks.json"]["devices"]:
        if d.get("batteryLevel") is not None:
            d["batteryLevel"] = min(d["batteryLevel"], 12)
    return raw


def extra_staff(
    n: int,
    raw: dict | None = None,
    templates: tuple[str, ...] = ("Lena Hartmann", "Tomás Ribeiro", "Sophie Wendt", "Katharina Gruber"),
) -> dict:
    """n more people with the same role and hours as each template (weekend shifts and on-call cover)."""
    raw = copy.deepcopy(raw or read_raw())
    for i in range(1, n + 1):
        for t in templates:
            p = copy.deepcopy(next(x for x in raw["people.json"] if x["name"] == t))
            p["_id"] = f"{p['_id']}x{i}"
            p["name"] = f"{t.split()[0]} extra {i}"
            raw["people.json"].append(p)
    return raw


SCENARIOS = {
    "base: the data pack as given": lambda: read_raw(),
    "staff out: Lena (Guest Communication) is sick": lambda: staff_out(["Lena Hartmann"]),
    "cold weekend: both Lindenhof buildings cold, all lock batteries low": lambda: cold_weekend(),
    "scale x5: five times the flats, same staff": lambda: scale(5),
    "scale x5 + Lena sick + cold weekend": lambda: cold_weekend(staff_out(["Lena Hartmann"], scale(5))),
    "scale x5 + 1 extra person per weekend role (4 people)": lambda: extra_staff(1, scale(5)),
    "scale x5 + 2 extra people per weekend role (8 people)": lambda: extra_staff(2, scale(5)),
}


def world(name: str):
    return build(SCENARIOS[name]())
