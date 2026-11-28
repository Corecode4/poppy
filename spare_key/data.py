"""Read-only view of Arbio's data pack with the location hierarchy resolved.

The pack is mounted, never copied into the repo. Guest e-mails, phone numbers and access codes
are dropped here, so nothing downstream (agents, MCP tools, the UI, traces) can leak them.
"""

import json
import re
from dataclasses import dataclass, field
from datetime import date, datetime
from functools import cached_property
from pathlib import Path

from .config import SETTINGS

LOCK_ID = re.compile(r"sml-[0-9a-f]{12}")
# Codes written in text: "8124#", "code 1937", "Code: 4471#", "Schlüsselbox 2580".
CODE_IN_TEXT = re.compile(r"\b\d{3,6}#|(?i:\b(?:code|pin|codice)\b\s*:?\s*)\d{3,6}\b#?")
CONTACT = re.compile(r"[\w.+-]+@[\w-]+\.[\w.]+|\+\d[\d \-/]{7,}\d|\b0\d{2,4}[ \-/]?\d{5,}\b")
REPLACED = re.compile(
    r"(?:old\s+)?([\w!\- ]{3,40}?)\s+(?:was\s+)?replaced\s+(?:by|with)\s+(?:a\s+|an\s+)?([\w!\-. ]{3,60})", re.I
)


def _read(path: Path) -> list[dict] | dict:
    return json.loads(path.read_text(encoding="utf-8"))


def _norm(text: str) -> str:
    t = (text or "").lower().replace("straße", "str").replace("strasse", "str").replace("str.", "str")
    return re.sub(r"\s+", " ", t)


def _known_codes(locks: dict, pack: "DataPack") -> frozenset[str]:
    """Every code in the data: guests' access codes, keybox and door codes in notes and knowledge."""
    codes = {str(c.get("code", "")).rstrip("#") for c in locks.get("accessCodes", []) if c.get("code")}
    texts = [
        json.dumps(n.get("operationalInfo") or {}) + json.dumps(n.get("accessInfo") or {}) for n in pack.nodes.values()
    ]
    texts += [k["latestRevision"].get("bodyMarkdown") or "" for k in pack.knowledge]
    texts += [e.get("body") or "" for e in pack.emails]
    for t in texts:
        for m in CODE_IN_TEXT.finditer(t):
            codes.add(re.sub(r"\D", "", m.group(0)))
    return frozenset(c for c in codes if len(c) >= 3)


def _name(rec: dict) -> str:
    prof = rec.get("profile") or {}
    return prof.get("name") or rec.get("city") or rec.get("idReference") or rec["resourceId"]


@dataclass
class DataPack:
    root: Path
    nodes: dict[str, dict] = field(default_factory=dict)  # resourceId -> property/building/unit/city
    by_pms: dict[str, dict] = field(default_factory=dict)
    reservations: dict[str, dict] = field(default_factory=dict)
    locks: dict[str, dict] = field(default_factory=dict)
    jobs: list[dict] = field(default_factory=list)
    knowledge: list[dict] = field(default_factory=list)
    people: list[dict] = field(default_factory=list)
    emails: list[dict] = field(default_factory=list)
    situations: list[dict] = field(default_factory=list)
    conversations: dict[str, dict] = field(default_factory=dict)

    @classmethod
    def load(cls, root: Path | None = None) -> "DataPack":
        root = root or SETTINGS.data_dir
        if not (root / "units.json").exists():
            raise FileNotFoundError(f"Arbio data pack not found in {root} (set ARBIO_DATA_DIR)")
        pack = cls(root=root)
        for rec in [*_read(root / "properties.json"), *_read(root / "units.json")]:
            pack.nodes[rec["resourceId"]] = rec
            pack.by_pms[rec["pmsId"]] = rec
        pack.reservations = {r["resourceId"]: r for r in _read(root / "reservations.json")}
        locks = _read(root / "smart_locks.json")
        pack.locks = {d["resourceId"]: d for d in locks["devices"]}
        pack.jobs = _read(root / "cleaning_and_repairs.json")
        pack.knowledge = [k for k in _read(root / "knowledge.json") if k.get("status") == "published"]
        pack.people = _read(root / "people.json")
        pack.emails = _read(root / "emails.json")
        pack.situations = _read(root / "situations.json")
        pack.conversations = {
            c["reservationResourceId"]: c for c in _read(root / "conversations.json") if c.get("reservationResourceId")
        }
        pack._secret_codes = _known_codes(locks, pack)
        return pack

    # ---------- secrets: never returned, only used by the reply leak filter ----------
    _secret_codes: frozenset[str] = frozenset()

    def contains_secret(self, text: str) -> list[str]:
        """Access, keybox and door codes from the data that appear in a text (for the leak filter)."""
        return sorted(c for c in self._secret_codes if re.search(rf"(?<!\d){re.escape(c)}(?!\d)", text))

    # ---------- conversations (guest-safe) ----------
    def conversation_view(self, rid: str, last: int = 12) -> list[dict]:
        """The guest's chat, newest last: who wrote (guest, auto-reply, automatic, team), when, text without codes."""
        conv = self.conversations.get(rid)
        if not conv:
            return []
        out = []
        for m in sorted(conv.get("messages", []), key=lambda m: m["date"])[-last:]:
            sender = m.get("sentBy")
            role = (
                "guest"
                if m.get("isIncoming")
                else "auto_reply"
                if sender == "Auto-reply"
                else "automatic"
                if sender == "Arbio (automatic message)"
                else "team"
            )
            text = CODE_IN_TEXT.sub("[code removed]", m.get("body") or "")
            out.append({"at": m["date"][:16], "from": role, "staff": sender if role == "team" else None, "text": text})
        return out

    # ---------- e-mails: linked by address, building and floor (they carry no ids) ----------
    def email_units(self, email: dict) -> list[str]:
        """Units an e-mail is about: street + house number, then front/back building, floor or 'Top N'."""
        text = _norm(f"{email.get('subject', '')} {email.get('body', '')}")
        prop = None
        for n in self.nodes.values():
            a = (n.get("profile") or {}).get("address") or {}
            number = rf"(?<!\d){re.escape(str(a.get('houseNumber', '')))}(?!\d)"
            if n["layer"] == "property" and a.get("street") and _norm(a["street"]) in text and re.search(number, text):
                prop = n
        if not prop:
            return []
        scope = prop["pmsId"]
        for b in (n for n in self.nodes.values() if n["layer"] == "building" and n.get("parent") == prop["pmsId"]):
            notes = ((b.get("operationalInfo") or {}).get("notes") or "").lower()
            if re.search(r"\bvorderhaus\b|\bvh\b|front building", text) and "vorderhaus" in notes:
                scope = b["pmsId"]
            if re.search(r"\bhinterhaus\b|\bhh\b|back building", text) and "hinterhaus" in notes:
                scope = b["pmsId"]
        units = [u for u in self.units if u["pmsId"].startswith(scope + ".")]
        if m := re.search(r"\btop (\d+)\b", text):
            units = [
                u for u in units if (u.get("profile") or {}).get("unitNumber", "").lower() == f"top {m.group(1)}"
            ] or units
        if m := re.search(r"\b(\d+)\.\s*og\b", text):
            units = [u for u in units if (u.get("profile") or {}).get("floor") == int(m.group(1))] or units
        return sorted(u["resourceId"] for u in units)

    # ---------- knowledge freshness ----------
    def stale_reason(self, k: dict) -> str | None:
        """Why a knowledge entry is out of date: a later repair replaced what it describes, or the unit data differs."""
        rev = k["latestRevision"]
        body = (rev.get("bodyMarkdown") or "").lower()
        written = rev.get("createdAt") or ""
        units = [lk["resourceId"] for lk in k.get("links", []) if lk.get("resourceId") in self.nodes]
        units = [u for u in units if self.nodes[u]["layer"] == "unit"]
        for uid in units:
            for j in self.jobs:
                if j.get("unitResourceId") != uid or j.get("department") != "maintenance":
                    continue
                done, notes = j.get("finishedAt") or "", j.get("notes") or ""
                if not done or done <= written:
                    continue
                for m in REPLACED.finditer(notes):
                    if m.group(1).strip().lower() in body:
                        new = m.group(2).split(". ")[0].strip()
                        return f"repair on {done[:10]}: {m.group(1).strip()} replaced by {new}"
            ssid = ((self.nodes[uid].get("profile") or {}).get("wifiDetails") or {}).get("ssid")
            named = re.search(r"(?:wlan|wifi|network)\W+\**([\w-]{4,})", body)
            if ssid and named and named.group(1).lower() != ssid.lower():
                return f"unit data names network {ssid}, this entry {named.group(1)}"
        return None

    # ---------- hierarchy ----------
    def chain(self, resource_id: str) -> list[dict]:
        """unit -> building -> property -> city (the unit first)."""
        out, cur = [], self.nodes.get(resource_id)
        while cur:
            out.append(cur)
            cur = self.by_pms.get(cur.get("parent") or "")
        return out

    def ancestor(self, resource_id: str, layer: str) -> dict | None:
        return next((n for n in self.chain(resource_id) if n["layer"] == layer), None)

    def resolve(self, unit_id: str, key: str):
        """Inheritance: the first non-empty value walking unit -> city."""
        for n in self.chain(unit_id):
            if n.get(key):
                return n[key]
        return None

    @cached_property
    def units(self) -> list[dict]:
        return [n for n in self.nodes.values() if n["layer"] == "unit"]

    def locks_for(self, resource_id: str) -> list[dict]:
        found: list[dict] = []
        for n in self.chain(resource_id):
            for lid in sorted(set(LOCK_ID.findall(json.dumps(n.get("accessInfo") or {})))):
                if lid in self.locks:
                    d = self.locks[lid]
                    found.append(
                        {
                            "id": lid,
                            "name": d.get("name"),
                            "level": n["layer"],
                            "battery": d.get("batteryLevel"),
                            "status": d.get("status"),
                            "provider": d.get("provider"),
                            "lastSeenAt": d.get("lastSeenAt"),
                        }
                    )
        return found

    # ---------- guest-safe views ----------
    def reservation_view(self, rid: str) -> dict | None:
        r = self.reservations.get(rid)
        if not r:
            return None
        g = r.get("guest") or {}
        party = g.get("composition") or {}
        unit = self.nodes.get(r["unitResourceId"], {})
        return {
            "id": rid,
            "unitId": r["unitResourceId"],
            "unitName": _name(unit) if unit else None,
            "guestFirstName": g.get("firstName"),
            "language": g.get("preferredLanguage"),
            "arrival": f"{r['arrivalDate']} {r.get('checkInTime') or ''}".strip(),
            "departure": f"{r['departureDate']} {r.get('checkOutTime') or ''}".strip(),
            "state": r.get("lifecycleState"),
            "channel": r.get("channelName"),
            "guests": party.get("numberOfGuests"),
            "adults": party.get("adults"),
            "children": party.get("children"),
            "infants": party.get("infants"),
            "pets": party.get("pets"),
            "guestNotes": (r.get("operationalData") or {}).get("guestNotes"),
        }

    def unit_view(self, unit_id: str) -> dict | None:
        unit = self.nodes.get(unit_id)
        if not unit or unit["layer"] != "unit":
            return None
        chain = self.chain(unit_id)
        amen = unit.get("equipmentAndAmenities") or []
        return {
            "id": unit_id,
            "name": _name(unit),
            "hierarchy": [{"layer": n["layer"], "id": n["resourceId"], "name": _name(n)} for n in chain],
            "maxOccupancy": unit.get("maxOccupancy"),
            "maxPetsAllowed": unit.get("maxPetsAllowed"),
            "amenities": [
                {"name": a.get("name"), "status": a.get("status"), "note": a.get("statusNote")} for a in amen
            ],
            "outOfOrder": [a.get("name") for a in amen if a.get("status") not in (None, "operational")],
            "locks": self.locks_for(unit_id),
            "checkInSteps": [
                {"level": n["layer"], "step": s.get("name")}
                for n in reversed(chain)
                for s in (n.get("accessInfo") or {}).get("checkInSteps", [])
            ],
            "operationalNotes": (unit.get("operationalInfo") or {}).get("notes"),
            "openJobs": [
                {
                    "jobId": j["jobId"],
                    "name": j.get("name"),
                    "department": j.get("department"),
                    "status": j.get("status"),
                    "scheduled": j.get("scheduledDate"),
                }
                for j in self.jobs
                if j.get("unitResourceId") == unit_id and j.get("status") != "finished"
            ],
        }

    def stays_in_building(self, building_id: str, on: date) -> list[dict]:
        out = []
        for r in self.reservations.values():
            if r.get("lifecycleState") == "cancelled":
                continue
            b = self.ancestor(r["unitResourceId"], "building")
            if not b or b["resourceId"] != building_id:
                continue
            if date.fromisoformat(r["arrivalDate"]) <= on <= date.fromisoformat(r["departureDate"]):
                out.append(self.reservation_view(r["resourceId"]))
        return out

    def find_reservations(self, text: str) -> list[dict]:
        q = text.lower().strip()
        hits = []
        for rid, r in self.reservations.items():
            g = r.get("guest") or {}
            unit = self.nodes.get(r["unitResourceId"], {})
            hay = f"{rid} {g.get('firstName', '')} {g.get('lastName', '')} {_name(unit) if unit else ''}".lower()
            if q and q in hay:
                hits.append(self.reservation_view(rid))
        return hits[:20]

    def knowledge_for(self, query: str, scope_ids: list[str]) -> list[dict]:
        words = [w for w in re.findall(r"\w{3,}", query.lower())]
        out = []
        for k in self.knowledge:
            if not k.get("aiEligible"):
                continue
            rev = k["latestRevision"]
            links = [lnk.get("resourceId") for lnk in k.get("links", [])]
            text = f"{rev.get('title', '')} {' '.join(rev.get('tags') or [])} {rev.get('bodyMarkdown', '')}".lower()
            score = sum(text.count(w) for w in words) + (5 if set(links) & set(scope_ids) else 0)
            if score:
                stale = self.stale_reason(k)
                out.append(
                    {
                        "id": k["resourceId"],
                        "title": rev.get("title"),
                        "revision": rev.get("revision"),
                        "updatedAt": rev.get("createdAt") or rev.get("updatedAt"),
                        "links": links,
                        "excerpt": CODE_IN_TEXT.sub("[code removed]", (rev.get("bodyMarkdown") or "")[:600]),
                        "stale": stale,
                        "score": score - (100 if stale else 0),
                    }
                )
        return sorted(out, key=lambda x: -x["score"])[:5]

    def emails_mentioning(self, words: list[str]) -> list[dict]:
        out = []
        for e in self.emails:
            text = f"{e.get('subject', '')} {e.get('body', '')}".lower()
            if any(w.lower() in text for w in words):
                out.append(
                    {
                        "id": e["id"],
                        "receivedAt": e["receivedAt"],
                        "subject": e["subject"],
                        "excerpt": CODE_IN_TEXT.sub("[code removed]", (e.get("body") or "")[:500]),
                        "read": e.get("read"),
                        "units": self.email_units(e),
                    }
                )
        return out

    def teams(self) -> list[dict]:
        return [
            {
                "name": p["name"],
                "description": p.get("description"),
                "availability": (p.get("attributes") or {}).get("availability"),
            }
            for p in self.people
            if p["type"] == "Team"
        ]


def snapshot_now() -> datetime:
    return datetime.fromisoformat(SETTINGS.snapshot_at)


_PACK: DataPack | None = None


def pack() -> DataPack:
    global _PACK
    if _PACK is None:
        _PACK = DataPack.load()
    return _PACK
