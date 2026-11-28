"""Write the Arbio pack into a normalised SQLite database (no guest contact data, no codes).

Usage: python -m case_brain.infrastructure.ontology.build_sqlite [out.sqlite]
"""

import json
import sqlite3
import sys
from pathlib import Path

from case_brain.config import SETTINGS
from case_brain.infrastructure.data_pack import DataPack, _name

DDL = """
CREATE TABLE city (id TEXT PRIMARY KEY, name TEXT, pms_id TEXT UNIQUE);
CREATE TABLE property (id TEXT PRIMARY KEY, name TEXT, pms_id TEXT UNIQUE,
  city_id TEXT REFERENCES city(id));
CREATE TABLE building (id TEXT PRIMARY KEY, name TEXT, pms_id TEXT UNIQUE,
  property_id TEXT REFERENCES property(id));
CREATE TABLE unit (id TEXT PRIMARY KEY, name TEXT, pms_id TEXT UNIQUE, unit_type TEXT, floor INTEGER,
  max_occupancy INTEGER, max_pets INTEGER, building_id TEXT REFERENCES building(id));
CREATE TABLE amenity (id TEXT PRIMARY KEY, name TEXT, status TEXT, location TEXT,
  unit_id TEXT REFERENCES unit(id));
CREATE TABLE reservation (id TEXT PRIMARY KEY, unit_id TEXT REFERENCES unit(id), guest_first_name TEXT,
  language TEXT, arrival_date TEXT, departure_date TEXT, check_in_time TEXT, check_out_time TEXT,
  lifecycle_state TEXT, payment_state TEXT, channel TEXT, total_price REAL);
CREATE TABLE smart_lock (id TEXT PRIMARY KEY, name TEXT, provider TEXT, battery_level INTEGER, status TEXT,
  last_seen_at TEXT, secures_id TEXT, secures_layer TEXT);
CREATE TABLE access_code (id TEXT PRIMARY KEY, smart_lock_id TEXT REFERENCES smart_lock(id),
  reservation_id TEXT REFERENCES reservation(id), valid_from TEXT, valid_until TEXT, status TEXT);
CREATE TABLE job (id INTEGER PRIMARY KEY, unit_id TEXT REFERENCES unit(id),
  reservation_id TEXT REFERENCES reservation(id), name TEXT, department TEXT, status TEXT,
  scheduled_date TEXT, finished_at TEXT);
CREATE TABLE knowledge (id TEXT PRIMARY KEY, title TEXT, revision INTEGER, ai_eligible INTEGER, tags TEXT);
CREATE TABLE knowledge_link (knowledge_id TEXT REFERENCES knowledge(id), resource_id TEXT,
  resource_type TEXT);
CREATE TABLE team (name TEXT PRIMARY KEY, description TEXT, availability TEXT);
CREATE TABLE conversation (id TEXT PRIMARY KEY, reservation_id TEXT REFERENCES reservation(id),
  source TEXT, message_count INTEGER);
"""


def build(out: Path) -> Path:
    pack = DataPack.load()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.unlink(missing_ok=True)
    db = sqlite3.connect(out)
    db.executescript(DDL)
    by_layer: dict[str, list[dict]] = {}
    for n in pack.nodes.values():
        by_layer.setdefault(n["layer"], []).append(n)

    def parent_id(n: dict) -> str | None:
        p = pack.by_pms.get(n.get("parent") or "")
        return p["resourceId"] if p else None

    db.executemany(
        "INSERT INTO city VALUES (?,?,?)",
        [(n["resourceId"], _name(n), n["pmsId"]) for n in by_layer.get("city", [])],
    )
    inserts = {"property": "INSERT INTO property VALUES (?,?,?,?)", "building": "INSERT INTO building VALUES (?,?,?,?)"}
    for layer, sql in inserts.items():
        db.executemany(sql, [(n["resourceId"], _name(n), n["pmsId"], parent_id(n)) for n in by_layer.get(layer, [])])
    db.executemany(
        "INSERT INTO unit VALUES (?,?,?,?,?,?,?,?)",
        [
            (
                n["resourceId"],
                _name(n),
                n["pmsId"],
                (n.get("profile") or {}).get("unitType"),
                (n.get("profile") or {}).get("floor"),
                n.get("maxOccupancy"),
                n.get("maxPetsAllowed"),
                parent_id(n),
            )
            for n in by_layer.get("unit", [])
        ],
    )
    db.executemany(
        "INSERT INTO amenity VALUES (?,?,?,?,?)",
        [
            (a["resourceId"], a.get("name"), a.get("status"), a.get("location"), u["resourceId"])
            for u in pack.units
            for a in u.get("equipmentAndAmenities") or []
            if a.get("resourceId")
        ],
    )
    db.executemany(
        "INSERT INTO reservation VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        [
            (
                rid,
                r["unitResourceId"],
                (r.get("guest") or {}).get("firstName"),
                (r.get("guest") or {}).get("preferredLanguage"),
                r["arrivalDate"],
                r["departureDate"],
                r.get("checkInTime"),
                r.get("checkOutTime"),
                r.get("lifecycleState"),
                r.get("paymentState"),
                r.get("channelName"),
                r.get("totalPrice"),
            )
            for rid, r in pack.reservations.items()
        ],
    )
    lock_rows = {}
    for n in pack.nodes.values():
        for lk in pack.locks_for(n["resourceId"]):
            if lk["level"] == n["layer"]:
                lock_rows[lk["id"]] = (
                    lk["id"],
                    lk["name"],
                    lk["provider"],
                    lk["battery"],
                    lk["status"],
                    lk["lastSeenAt"],
                    n["resourceId"],
                    n["layer"],
                )
    for lid, d in pack.locks.items():
        lock_rows.setdefault(
            lid,
            (
                lid,
                d.get("name"),
                d.get("provider"),
                d.get("batteryLevel"),
                d.get("status"),
                d.get("lastSeenAt"),
                None,
                None,
            ),
        )
    db.executemany("INSERT INTO smart_lock VALUES (?,?,?,?,?,?,?,?)", list(lock_rows.values()))
    codes = json.loads((pack.root / "smart_locks.json").read_text())["accessCodes"]
    db.executemany(
        "INSERT INTO access_code VALUES (?,?,?,?,?,?)",  # the code itself is left out on purpose
        [
            (
                c["resourceId"],
                c["smartLockResourceId"],
                c.get("reservationResourceId"),
                c.get("validFrom"),
                c.get("validUntil"),
                c.get("status"),
            )
            for c in codes
        ],
    )
    db.executemany(
        "INSERT INTO job VALUES (?,?,?,?,?,?,?,?)",
        [
            (
                j["jobId"],
                j.get("unitResourceId"),
                j.get("reservationResourceId"),
                j.get("name"),
                j.get("department"),
                j.get("status"),
                j.get("scheduledDate"),
                j.get("finishedAt"),
            )
            for j in pack.jobs
        ],
    )
    db.executemany(
        "INSERT INTO knowledge VALUES (?,?,?,?,?)",
        [
            (
                k["resourceId"],
                k["latestRevision"].get("title"),
                k["latestRevision"].get("revision"),
                int(bool(k.get("aiEligible"))),
                ",".join(k["latestRevision"].get("tags") or []),
            )
            for k in pack.knowledge
        ],
    )
    db.executemany(
        "INSERT INTO knowledge_link VALUES (?,?,?)",
        [
            (k["resourceId"], lnk.get("resourceId"), lnk.get("resourceType"))
            for k in pack.knowledge
            for lnk in k.get("links", [])
        ],
    )
    db.executemany(
        "INSERT INTO team VALUES (?,?,?)",
        [(t["name"], t["description"], t["availability"]) for t in pack.teams()],
    )
    db.executemany(
        "INSERT INTO conversation VALUES (?,?,?,?)",
        [(c["id"], rid, c.get("source"), len(c.get("messages") or [])) for rid, c in pack.conversations.items()],
    )
    db.commit()
    db.close()
    return out


if __name__ == "__main__":
    target = Path(sys.argv[1]) if len(sys.argv) > 1 else SETTINGS.state_dir / "arbio.sqlite"
    print(build(target))
