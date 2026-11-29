"""Photo evidence: match what the vision agent saw with what the brain already knows, and write it up.

`related` finds knowledge entries (with their outdated flag) and earlier jobs in the same flat that mention the same
object or error code. `note` turns finding and matches into one evidence line the agents read. Both are built only
from the cleaned finding and the data pack. The pipeline and the stand-alone extraction API share them.
"""

import re

from case_brain.agents.schemas import PhotoFinding
from case_brain.infrastructure.data_pack import DataPack
from case_brain.shared.privacy import redact


def terms(f: PhotoFinding) -> list[str]:
    """Search words from the finding: objects, damage, visible text and fact values (redacted ones left out)."""
    words = [*f.objects, *(d.item for d in f.damage), *(d.kind for d in f.damage), *f.visible_text]
    words += [str(x.value) for x in f.facts]
    return [w for w in dict.fromkeys(w.strip() for w in words) if len(w) >= 3 and "[redacted]" not in w]


def related(f: PhotoFinding, p: DataPack, unit_id: str | None, scope_ids: list[str]) -> dict:
    """Knowledge entries and earlier jobs in the same flat that mention what the photo shows."""
    words = terms(f)
    if not words:
        return {"knowledge": [], "jobs": []}
    raw_by_id = {k["resourceId"]: k for k in p.knowledge}
    knowledge = []
    for k in p.knowledge_for(" ".join(words), scope_ids)[:3]:
        raw = raw_by_id.get(k["id"])
        knowledge.append(
            {"id": k["id"], "title": k["title"], "stale": p.stale_reason(raw) if raw else None, "score": k["score"]}
        )
    pattern = re.compile("|".join(re.escape(t.lower()) for t in words if len(t) >= 4) or r"(?!x)x")
    jobs = []
    for j in p.jobs:
        if unit_id and j.get("unitResourceId") == unit_id:
            hay = f"{j.get('name', '')} {j.get('notes', '')}".lower()
            if pattern.search(hay):
                jobs.append(
                    {
                        "id": f"job-{j['jobId']}",
                        "name": j.get("name"),
                        "status": j.get("status"),
                        "date": j.get("scheduledDate"),
                        "notes": redact((j.get("notes") or "")[:160]),
                    }
                )
    return {"knowledge": knowledge, "jobs": jobs[:3]}


def note(f: PhotoFinding, rel: dict | None = None) -> str:
    """One block of evidence the agents read."""
    parts = [f"Photo: {f.description}"]
    if f.damage:
        parts.append(
            "Damage: "
            + "; ".join(f"{d.item} ({d.kind}, {d.severity}{', ' + d.where if d.where else ''})" for d in f.damage)
        )
    if f.visible_text:
        parts.append("Visible text: " + ", ".join(f.visible_text))
    if f.safety_risk:
        parts.append(f"Safety risk: {f.safety_reason or 'yes'}")
    parts.append(f"Matches the message: {f.matches_text}{' (' + f.match_reason + ')' if f.match_reason else ''}")
    rel = rel or {}
    if rel.get("knowledge"):
        parts.append(
            "Related knowledge: "
            + "; ".join(
                f"'{k['title']}' ({k['id']}{', outdated: ' + k['stale'] if k['stale'] else ''})"
                for k in rel["knowledge"]
            )
        )
    if rel.get("jobs"):
        parts.append(
            "Earlier jobs in this flat: "
            + "; ".join(f"'{j['name']}' ({j['status']}, {j['date'] or 'no date'})" for j in rel["jobs"])
        )
    return ". ".join(parts)


def photos_from_events(events: list, unit_id: str, limit: int = 5) -> list[dict]:
    """A flat's photo evidence from the event log, newest first, in the shape of the graph query.

    Used when Neo4j is off; the event log is the source both are built from."""
    by_photo: dict[str, dict] = {}
    for ev in events:
        p = ev.payload
        pid = p.get("photo_id")
        if ev.type == "photo.analysed" and pid and unit_id in ev.refs:
            by_photo[pid] = {
                "id": f"photo:{pid}",
                "at": ev.at,
                "description": p.get("description", ""),
                "damage": [f"{d.get('item')} ({d.get('kind')}, {d.get('severity')})" for d in p.get("damage") or []],
                "visible_text": list(p.get("visible_text") or []),
                "safety_risk": bool(p.get("safety_risk")),
                "matches_text": p.get("matches_text"),
                "facts": [],
                "cases": [],
                "related": [],
            }
        elif pid in by_photo and ev.type == "photo.attached" and ev.case_id:
            by_photo[pid]["cases"].append(ev.case_id)
        elif pid in by_photo and ev.type == "photo.matched":
            by_photo[pid]["related"] += list(ev.refs)
        elif ev.type == "fact.recorded" and str(p.get("source", "")).startswith("photo:"):
            hit = by_photo.get(str(p["source"]).removeprefix("photo:"))
            if hit:
                hit["facts"].append(f"{p.get('predicate')} = {p.get('value')}")
    return sorted(by_photo.values(), key=lambda x: x["at"], reverse=True)[:limit]
