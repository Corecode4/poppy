"""Bootstrap ontology in NVIDIA auto-ontology's model YAML format.

auto-ontology builds this document with models from a database catalog and lets experts certify
it. Without its stack (Postgres + pgvector + model endpoints) we derive the same structure
deterministically from the SQLite catalog: one term per table, declared foreign keys as joins,
column attributes, and a few reviewed SQL attributes. Replace it with a real export by dropping
the YAML into ontology/exports/ (see brain/README.md).

Usage: python -m case_brain.infrastructure.ontology.compile [arbio.sqlite] [out.yaml]
"""

import sqlite3
import sys
from pathlib import Path

import yaml

from case_brain.config import SETTINGS

DB_ID = "arbio"

TERMS = {
    "city": (
        "City",
        "A city Arbio operates in. Root of the location hierarchy; city-wide rules and FAQs live here.",
    ),
    "property": (
        "Property",
        "A property (address/complex) inside a city. Owner relationships and gate access live here.",
    ),
    "building": (
        "Building",
        "A building inside a property. Shared assets (central heating, house door, riser) live here; "
        "a problem with them affects every unit in the building.",
    ),
    "unit": ("Unit", "A rentable apartment. Unit values override building, property and city values."),
    "amenity": (
        "Amenity",
        "Equipment in a unit with an operational status. 'out_of_order' must never be promised to guests.",
    ),
    "reservation": (
        "Reservation",
        "A guest stay in a unit with arrival/departure, lifecycle and payment state. "
        "The guest-facing anchor of every case.",
    ),
    "smart_lock": (
        "Smart Lock",
        "A keypad or app lock on a unit, building or property door. Low battery before a late "
        "arrival is an access risk.",
    ),
    "access_code": (
        "Access Code",
        "A time-bound code for one reservation on one lock. The code value is never exposed.",
    ),
    "job": (
        "Job",
        "A cleaning (housekeeping) or repair (maintenance) work item for a unit, optionally tied to a stay.",
    ),
    "knowledge": (
        "Knowledge Entry",
        "Team knowledge (FAQs, manuals, local tips). May be outdated or contradict unit data; "
        "only aiEligible entries may reach guests.",
    ),
    "knowledge_link": (
        "Knowledge Scope",
        "Which city, property, building or unit a knowledge entry applies to.",
    ),
    "team": (
        "Team",
        "An Arbio team or partner that owns work: Guest Communication stays responsible for the guest.",
    ),
    "conversation": ("Conversation", "The message thread of a reservation across channels."),
}
GRAPH_LABEL = {
    "city": "City",
    "property": "Property",
    "building": "Building",
    "unit": "Unit",
    "amenity": "Amenity",
    "reservation": "Reservation",
    "smart_lock": "SmartLock",
    "job": "Job",
    "knowledge": "Knowledge",
    "team": "Team",
}

SQL_ATTRIBUTES = [
    (
        "sql.low_battery_locks",
        "Low battery locks",
        "Locks below 20% battery and where they are.",
        "SELECT id, name, battery_level, secures_layer, secures_id FROM smart_lock WHERE battery_level < 20",
        "smart_lock",
    ),
    (
        "sql.current_stays",
        "Current stays",
        "Reservations in house on the snapshot day.",
        "SELECT id, unit_id, guest_first_name FROM reservation WHERE lifecycle_state IN ('during_stay','pre_checkin')",
        "reservation",
    ),
    (
        "sql.out_of_order",
        "Out-of-order amenities",
        "Amenities that must not be promised.",
        "SELECT unit_id, name, status FROM amenity WHERE status <> 'operational'",
        "amenity",
    ),
    (
        "sql.open_jobs",
        "Open jobs",
        "Cleaning and repair jobs not finished yet.",
        "SELECT id, unit_id, name, department, status FROM job WHERE status <> 'finished'",
        "job",
    ),
]


def compile_model(db_path: Path) -> dict:
    db = sqlite3.connect(db_path)
    tables, fks, joins = [], [], []
    for (tname,) in db.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"):
        tid = f"{DB_ID}.main.{tname}"
        cols = db.execute(
            'SELECT cid, name, type, "notnull", dflt_value, pk FROM pragma_table_info(?)', (tname,)
        ).fetchall()
        columns = []
        for _, cname, ctype, notnull, _, pk in cols:
            columns.append(
                {
                    "id": f"{tid}.{cname}",
                    "name": cname,
                    "description": "",
                    "type": ctype,
                    "sample_values": [],
                    "is_nullable": not notnull,
                    "is_unique": bool(pk),
                }
            )
        tables.append(
            {
                "id": tid,
                "name": tname,
                "description": TERMS.get(tname, ("", ""))[1],
                "pk": [c[1] for c in cols if c[5]],
                "type": "table",
                "columns": columns,
            }
        )
        for row in db.execute('SELECT id, seq, "table", "from", "to" FROM pragma_foreign_key_list(?)', (tname,)):
            target, src_col, dst_col = row[2], row[3], row[4]
            fks.append(
                {
                    "source_column_id": f"{tid}.{src_col}",
                    "target_column_id": f"{DB_ID}.main.{target}.{dst_col}",
                }
            )
            joins.append(
                {
                    "source_table_id": tid,
                    "target_table_id": f"{DB_ID}.main.{target}",
                    "join_columns": [{"source": src_col, "target": dst_col}],
                }
            )
    db.close()
    terms = [
        {
            "id": f"term.{t['name']}",
            "name": TERMS.get(t["name"], (t["name"].title(), ""))[0],
            "description": t["description"],
            "represents": [t["id"]],
            "columns_attributes": [
                {"id": f"attr.{c['id']}", "name": c["name"], "description": "", "column_id": c["id"]}
                for c in t["columns"]
            ],
            "graph_label": GRAPH_LABEL.get(t["name"]),
        }
        for t in tables
    ]
    return {
        "data_layer": {
            "databases": [
                {
                    "id": DB_ID,
                    "dialect": "sqlite",
                    "schemas": [{"id": f"{DB_ID}.main", "name": "main", "database_name": DB_ID, "tables": tables}],
                }
            ],
            "foreign_keys": fks,
            "joins": joins,
        },
        "semantic_layer": {
            "terms": terms,
            "semantic_fks": [],
            "sql_attributes": {
                "manual": [
                    {
                        "id": i,
                        "name": n,
                        "description": d,
                        "sql": s,
                        "sql_column_is": [],
                        "term_id": f"term.{t}",
                    }
                    for i, n, d, s, t in SQL_ATTRIBUTES
                ],
                "table": [],
                "sql": [],
                "bridge_table": [],
            },
            "custom_analyses": [],
        },
        "zones": [],
    }


if __name__ == "__main__":
    src = Path(sys.argv[1]) if len(sys.argv) > 1 else SETTINGS.state_dir / "arbio.sqlite"
    out = Path(sys.argv[2]) if len(sys.argv) > 2 else SETTINGS.state_dir / "ontology.bootstrap.yaml"
    out.write_text(yaml.safe_dump(compile_model(src), sort_keys=False, allow_unicode=True))
    print(out)
