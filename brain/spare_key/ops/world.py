"""Load the Arbio data pack into one object with the links resolved.

Everything Arbio stores per layer (city -> property -> building -> unit) stays per layer here;
`chain(unit)` returns the layers from the unit up so callers can apply "own value wins".
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

INACTIVE_STATES = {"cancelled", "expired", "no_show"}


@dataclass
class World:
    snapshot: datetime
    tz: ZoneInfo
    units: dict[str, dict]
    layers: dict[str, dict]  # properties.json by pmsId (city, property, building)
    reservations: dict[str, dict]
    conversations: list[dict]
    knowledge: list[dict]
    people: list[dict]
    jobs: list[dict]
    devices: dict[str, dict]
    codes: list[dict]
    emails: list[dict]
    situations: list[dict]
    unit_by_pms: dict[str, dict] = field(default_factory=dict)

    # ---------- layers ----------
    def chain(self, unit: dict) -> list[dict]:
        """unit, building, property, city (whatever exists), own layer first."""
        out, parent = [unit], unit.get("parent")
        while parent and parent in self.layers:
            layer = self.layers[parent]
            out.append(layer)
            parent = layer.get("parent")
        return out

    def layer_of(self, unit: dict, kind: str) -> dict | None:
        return next((x for x in self.chain(unit)[1:] if x.get("layer") == kind), None)

    def address(self, unit: dict) -> dict:
        prop = self.layer_of(unit, "property") or {}
        return (prop.get("profile") or {}).get("address") or {}

    def name(self, unit_id: str) -> str:
        u = self.units.get(unit_id)
        return u["profile"]["name"] if u else unit_id

    def units_in(self, layer_pms: str) -> list[dict]:
        """All units below a city / property / building pmsId."""
        return sorted(
            (u for u in self.units.values() if u["pmsId"].startswith(layer_pms + ".")), key=lambda u: u["pmsId"]
        )

    # ---------- reservations ----------
    def stay(self, r: dict) -> tuple[datetime, datetime]:
        """Arrival and departure as local datetimes (check-in / check-out times included)."""

        def at(d: str, t: str | None, default: str) -> datetime:
            hh, mm = (t or default).split(":")[:2]
            return datetime.combine(date.fromisoformat(d), time(int(hh), int(mm)), self.tz)

        return at(r["arrivalDate"], r.get("checkInTime"), "15:00"), at(
            r["departureDate"], r.get("checkOutTime"), "11:00"
        )

    def active(self, unit_id: str | None = None) -> list[dict]:
        rs = [r for r in self.reservations.values() if r["lifecycleState"] not in INACTIVE_STATES]
        if unit_id:
            rs = [r for r in rs if r["unitResourceId"] == unit_id]
        return sorted(rs, key=lambda r: self.stay(r)[0])

    def in_house(self, unit_id: str, start: datetime, end: datetime | None = None) -> list[dict]:
        """Reservations whose stay overlaps [start, end] (end defaults to start)."""
        end = end or start
        return [r for r in self.active(unit_id) if self.stay(r)[0] <= end and self.stay(r)[1] > start]

    def guest(self, r: dict) -> str:
        return r["guest"]["fullName"]

    # ---------- people / knowledge / conversations ----------
    def person(self, name: str) -> dict | None:
        return next((p for p in self.people if p["name"] == name), None)

    def knowledge_for(self, unit: dict) -> list[dict]:
        ids = {x["resourceId"] for x in self.chain(unit)}
        return [k for k in self.knowledge if any(lk["resourceId"] in ids for lk in k["links"])]

    def conversation(self, reservation_id: str) -> dict | None:
        return next((c for c in self.conversations if c["reservationResourceId"] == reservation_id), None)

    def jobs_for(self, unit_id: str) -> list[dict]:
        return [j for j in self.jobs if j["unitResourceId"] == unit_id]


def parse_dt(s: str | None) -> datetime | None:
    return datetime.fromisoformat(s) if s else None


FILES = [
    "_meta.json",
    "units.json",
    "properties.json",
    "reservations.json",
    "conversations.json",
    "knowledge.json",
    "people.json",
    "cleaning_and_repairs.json",
    "smart_locks.json",
    "emails.json",
    "situations.json",
]


def read_raw(data_dir: Path | str | None = None) -> dict:
    from ..config import SETTINGS

    d = Path(data_dir or SETTINGS.data_dir)
    return {name: json.loads((d / name).read_text(encoding="utf-8")) for name in FILES}


def load(data_dir: Path | str | None = None) -> World:
    return build(read_raw(data_dir))


def build(raw: dict) -> World:
    """A World from the raw JSON of the ten files (lets stress tests build changed worlds)."""
    j = raw.__getitem__
    meta = j("_meta.json")
    tz = ZoneInfo(meta["timezone"])
    units = {u["resourceId"]: u for u in j("units.json")}
    locks = j("smart_locks.json")
    w = World(
        snapshot=datetime.fromisoformat(meta["snapshotAt"]),
        tz=tz,
        units=units,
        layers={p["pmsId"]: p for p in j("properties.json")},
        reservations={r["resourceId"]: r for r in j("reservations.json")},
        conversations=j("conversations.json"),
        knowledge=j("knowledge.json"),
        people=j("people.json"),
        jobs=j("cleaning_and_repairs.json"),
        devices={x["resourceId"]: x for x in locks["devices"]},
        codes=locks["accessCodes"],
        emails=j("emails.json"),
        situations=j("situations.json"),
    )
    w.unit_by_pms = {u["pmsId"]: u for u in units.values()}
    return w


def days(n: float) -> timedelta:
    return timedelta(days=n)
