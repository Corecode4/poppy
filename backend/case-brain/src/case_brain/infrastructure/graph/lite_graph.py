"""In-memory knowledge graph with the same schema, ids and output as `graph.py`, used when Neo4j is off.

Laptops without Docker, tests and demos get the same `/api/graph` answers: Arbio entities (L1), the playbook's case
types (L2), and the cases, events, facts and jobs the brain writes (L3), rebuilt from the event log on every call.
Two relations go beyond the Neo4j seed and are added there too: e-mails CONCERN the units their address points at,
and knowledge entries carry a `stale` reason when a later repair or the unit data contradicts them.
Decisions (`decision.recorded`) become Decision nodes with BASED_ON / FOLLOWS_PRECEDENT edges, as in Neo4j.
"""

from functools import cache

from case_brain.domain.playbook import case_types
from case_brain.infrastructure.data_pack import DataPack, _name, pack

LAYER_LABEL = {"city": "City", "property": "Property", "building": "Building", "unit": "Unit"}


class LiteGraph:
    def __init__(self, data: DataPack) -> None:
        self.nodes: dict[str, dict] = {}
        self.edges: set[tuple[str, str, str]] = set()
        self._load(data)

    def _node(self, id_: str, label: str, name: object, **props: object) -> None:
        self.nodes[id_] = {
            "id": id_,
            "name": str(name or id_),
            "label": label,
            "props": {k: str(v) for k, v in props.items() if v is not None},
        }

    def _edge(self, a: str | None, b: str | None, kind: str) -> None:
        if a in self.nodes and b in self.nodes:
            self.edges.add((a, b, kind))

    def _load(self, data: DataPack) -> None:
        for n in data.nodes.values():
            self._node(n["resourceId"], LAYER_LABEL[n["layer"]], _name(n), pms=n["pmsId"])
        for n in data.nodes.values():
            parent = data.by_pms.get(n.get("parent") or "")
            self._edge(n["resourceId"], parent["resourceId"] if parent else None, "PART_OF")
        for u in data.units:
            for a in u.get("equipmentAndAmenities") or []:
                if a.get("resourceId"):
                    self._node(a["resourceId"], "Amenity", a.get("name"), status=a.get("status"))
                    self._edge(a["resourceId"], u["resourceId"], "IN")
        for rid, r in data.reservations.items():
            g = r.get("guest") or {}
            self._node(
                rid,
                "Reservation",
                f"{g.get('firstName') or '?'} {r['arrivalDate']}",
                guest=g.get("firstName"),
                arrival=r["arrivalDate"],
                departure=r["departureDate"],
                state=r.get("lifecycleState"),
                channel=r.get("channelName"),
                language=g.get("preferredLanguage"),
            )
            self._edge(rid, r["unitResourceId"], "STAYS_IN")
        for n in data.nodes.values():
            for lk in data.locks_for(n["resourceId"]):
                if lk["level"] == n["layer"]:
                    self._node(lk["id"], "SmartLock", lk["name"], battery=lk["battery"], status=lk["status"])
                    self._edge(lk["id"], n["resourceId"], "SECURES")
        for j in data.jobs:
            if j.get("unitResourceId"):
                jid = f"job-{j['jobId']}"
                self._node(
                    jid,
                    "Job",
                    j.get("name"),
                    department=j.get("department"),
                    status=j.get("status"),
                    scheduled=j.get("scheduledDate"),
                )
                self._edge(jid, j["unitResourceId"], "FOR_UNIT")
                self._edge(jid, j.get("reservationResourceId"), "FOR_STAY")
        for k in data.knowledge:
            rev = k["latestRevision"]
            self._node(
                k["resourceId"],
                "Knowledge",
                rev.get("title"),
                ai=k.get("aiEligible"),
                revision=rev.get("revision"),
                stale=data.stale_reason(k),
            )
            for lnk in k.get("links", []):
                self._edge(k["resourceId"], lnk.get("resourceId"), "ABOUT")
        for t in data.teams():
            self._node(f"team:{t['name']}", "Team", t["name"], availability=t["availability"])
        for e in data.emails:
            self._node(e["id"], "Email", e["subject"], receivedAt=e["receivedAt"], read=e.get("read"))
            for uid in data.email_units(e):
                self._edge(e["id"], uid, "CONCERNS")
        for ct, cfg in case_types().items():
            self._node(f"casetype:{ct}", "CaseType", cfg.get("label", ct))

    def with_events(self, events: list) -> tuple[dict[str, dict], set[tuple[str, str, str]]]:
        """The entity graph plus what the brain wrote: cases, events, facts, jobs (mirrors `Graph.record_event`)."""
        nodes = {k: {**v, "props": dict(v["props"])} for k, v in self.nodes.items()}
        edges = set(self.edges)

        def edge(a: str | None, b: str | None, kind: str) -> None:
            if a in nodes and b in nodes:
                edges.add((a, b, kind))

        by_seq: dict[tuple[str, int], str] = {}
        for ev in events:
            nodes[ev.id] = {
                "id": ev.id,
                "name": ev.type,
                "label": "Event",
                "props": {"seq": str(ev.seq), "actor": ev.actor, "summary": ev.summary[:300], "run": ev.run_id},
            }
            prev = by_seq.get((ev.run_id, ev.payload.get("_prev_seq", -1)))
            edge(prev, ev.id, "NEXT")
            by_seq[(ev.run_id, ev.seq)] = ev.id
            for ref in ev.refs:
                edge(ev.id, ref, "TOUCHED")
            p = ev.payload
            if ev.case_id:
                nodes.setdefault(ev.case_id, {"id": ev.case_id, "name": ev.case_id, "label": "Case", "props": {}})
                edge(ev.case_id, ev.id, "HAS_EVENT")
            if ev.type == "case.opened":
                nodes[ev.case_id]["props"].update(
                    {"status": "open", "case_type": str(p.get("case_type")), "priority": str(p.get("priority"))}
                )
                nodes[ev.case_id]["name"] = f"{ev.case_id} {p.get('case_type')} {p.get('priority')}"
                edge(ev.case_id, p.get("reservation_id"), "AFFECTS")
                edge(ev.case_id, p.get("unit_id"), "AFFECTS")
                edge(ev.case_id, f"casetype:{p.get('case_type')}", "CLASSIFIED_AS")
            elif ev.type == "case.linked":
                edge(ev.case_id, p.get("reservation_id"), "AFFECTS")
            elif ev.type == "scope.widened":
                edge(ev.case_id, p.get("scope_id"), "AFFECTS")
            elif ev.type == "fact.recorded":
                fid = f"fact:{ev.id}"
                nodes[fid] = {
                    "id": fid,
                    "name": f"{p.get('predicate')} = {p.get('value')}",
                    "label": "Fact",
                    "props": {"source": str(p.get("source")), "confidence": str(p.get("confidence"))},
                }
                edge(fid, ev.id, "RECORDED_BY")
                for ref in ev.refs:
                    edge(fid, ref, "ABOUT")
                if str(p.get("source") or "").startswith("photo:"):
                    edge(str(p["source"]), fid, "FOUND")
            elif ev.type == "photo.analysed" and p.get("photo_id"):
                ph = f"photo:{p['photo_id']}"
                damage = "; ".join(
                    f"{d.get('item')} ({d.get('kind')}, {d.get('severity')})" for d in p.get("damage") or []
                )
                nodes[ph] = {
                    "id": ph,
                    "name": str(p.get("description") or "photo")[:60],
                    "label": "Photo",
                    "props": {
                        "description": str(p.get("description") or ""),
                        "matches_text": str(p.get("matches_text")),
                        "safety_risk": str(bool(p.get("safety_risk"))),
                        "damage": damage,
                        "visible_text": ", ".join(str(x) for x in p.get("visible_text") or []),
                    },
                }
                edge(ph, ev.id, "RECORDED_BY")
                for ref in ev.refs:
                    if ref.startswith("unt-"):
                        edge(ph, ref, "SHOWS")
            elif ev.type == "photo.attached" and p.get("photo_id"):
                edge(ev.case_id, f"photo:{p['photo_id']}", "HAS_PHOTO")
            elif ev.type == "photo.matched" and p.get("photo_id"):
                for ref in ev.refs:
                    edge(f"photo:{p['photo_id']}", ref, "RELATES_TO")
            elif ev.type == "job.created" and p.get("job_id"):
                jid, team = p["job_id"], f"team:{p.get('team')}"
                nodes[jid] = {
                    "id": jid,
                    "name": p.get("title") or jid,
                    "label": "Job",
                    "props": {
                        k: str(p[k]) for k in ("team", "assignee", "start", "due", "category") if p.get(k) is not None
                    },
                }
                nodes.setdefault(team, {"id": team, "name": p.get("team"), "label": "Team", "props": {}})
                edge(ev.case_id, jid, "SPAWNED")
                edge(jid, team, "ASSIGNED_TO")
            elif ev.type == "decision.recorded" and ev.case_id:
                did = f"dec:{ev.id}"
                nodes[did] = {
                    "id": did,
                    "name": f"{p.get('step')} {p.get('outcome')}",
                    "label": "Decision",
                    "props": {k: str(p.get(k)) for k in ("step", "outcome", "why", "ref_source") if p.get(k)},
                }
                edge(ev.case_id, did, "DECIDED")
                for ref in p.get("refs") or []:
                    edge(did, ref, "FOLLOWS_PRECEDENT" if ref in (p.get("precedents") or []) else "BASED_ON")
        return nodes, edges

    @staticmethod
    def _out(nodes: dict[str, dict], edges: set, ids: set[str], events: list) -> dict:
        return {
            "nodes": [nodes[i] for i in sorted(ids) if i in nodes],
            "edges": [{"source": a, "target": b, "type": t} for a, b, t in sorted(edges) if a in ids and b in ids],
            "events": [e.id for e in events],
            "backend": "memory",
        }

    def subgraph(self, ids: list[str], events: list) -> dict:
        nodes, edges = self.with_events(events)
        return self._out(nodes, edges, set(ids), events)

    def case_subgraph(self, case_id: str, events: list) -> dict:
        """The case, what it affects and spawned, what its events touched, and their place in the hierarchy."""
        nodes, edges = self.with_events(events)
        mine = [e for e in events if e.case_id == case_id]
        ids = {case_id}
        ids |= {b for a, b, t in edges if a == case_id and nodes.get(b, {}).get("label") != "Event"}
        ids |= {b for a, b, t in edges if a in ids and t in ("FOUND", "RELATES_TO", "SHOWS")}  # what a photo shows
        ids |= {ref for e in mine for ref in e.refs if ref in nodes}
        for _ in range(3):
            ids |= {b for a, b, t in edges if t == "PART_OF" and a in ids}
        return self._out(nodes, edges, ids, mine)

    def overview(self, events: list) -> dict:
        """Everything: the portfolio and every case the brain has opened (events left out to keep it readable)."""
        nodes, edges = self.with_events(events)
        ids = {i for i, n in nodes.items() if n["label"] != "Event"}
        return self._out(nodes, edges, ids, [])


@cache
def lite_graph() -> LiteGraph:
    return LiteGraph(pack())
