"""Neo4j knowledge graph: Arbio entities (L1), the ontology terms and playbook (L2), and the cases,
events and facts the brain writes while it works (L3, with provenance).

All data nodes carry the label :Entity and a unique `id`, so events can point at anything they
touched. Only named, parameterised queries run here; no model-written Cypher.
"""

import json
from datetime import date

from neo4j import Driver, GraphDatabase

from .config import SETTINGS
from .data import DataPack, _name
from .events import Event
from .playbook import playbook

SCHEMA = [
    "CREATE CONSTRAINT entity_id IF NOT EXISTS FOR (n:Entity) REQUIRE n.id IS UNIQUE",
    "CREATE CONSTRAINT term_id IF NOT EXISTS FOR (t:Term) REQUIRE t.id IS UNIQUE",
    "CREATE CONSTRAINT event_id IF NOT EXISTS FOR (e:Event) REQUIRE e.id IS UNIQUE",
]


class Graph:
    def __init__(self, driver: Driver | None) -> None:
        self.driver = driver

    @property
    def enabled(self) -> bool:
        return self.driver is not None

    def run(self, cypher: str, **params) -> list[dict]:
        if not self.driver:
            return []
        with self.driver.session() as s:
            return [r.data() for r in s.run(cypher, **params)]

    # ---------------- L1: entities from the data pack ----------------
    def load_entities(self, pack: DataPack) -> dict[str, int]:
        for stmt in SCHEMA:
            self.run(stmt)
        layer_label = {"city": "City", "property": "Property", "building": "Building", "unit": "Unit"}
        rows = [
            {
                "id": n["resourceId"],
                "label": layer_label[n["layer"]],
                "name": _name(n),
                "pms": n["pmsId"],
                "parent_pms": n.get("parent"),
            }
            for n in pack.nodes.values()
        ]
        for label in layer_label.values():
            self.run(
                f"UNWIND $rows AS r WITH r WHERE r.label = $label "
                f"MERGE (n:Entity:{label} {{id: r.id}}) SET n.name = r.name, n.pms = r.pms",
                rows=rows,
                label=label,
            )
        self.run(
            "UNWIND $rows AS r MATCH (c:Entity {id: r.id}) MATCH (p:Entity {pms: r.parent_pms}) "
            "MERGE (c)-[:PART_OF]->(p)",
            rows=[r for r in rows if r["parent_pms"]],
        )
        units = pack.units
        self.run(
            "UNWIND $rows AS r MATCH (u:Unit {id: r.unit}) "
            "MERGE (a:Entity:Amenity {id: r.id}) SET a.name = r.name, a.status = r.status "
            "MERGE (a)-[:IN]->(u)",
            rows=[
                {
                    "id": a["resourceId"],
                    "unit": u["resourceId"],
                    "name": a.get("name"),
                    "status": a.get("status"),
                }
                for u in units
                for a in u.get("equipmentAndAmenities") or []
                if a.get("resourceId")
            ],
        )
        res_rows = [
            {
                "id": rid,
                "unit": r["unitResourceId"],
                "guest": (r.get("guest") or {}).get("firstName"),
                "arrival": r["arrivalDate"],
                "departure": r["departureDate"],
                "state": r.get("lifecycleState"),
                "channel": r.get("channelName"),
                "lang": (r.get("guest") or {}).get("preferredLanguage"),
            }
            for rid, r in pack.reservations.items()
        ]
        self.run(
            "UNWIND $rows AS r MATCH (u:Unit {id: r.unit}) "
            "MERGE (n:Entity:Reservation {id: r.id}) SET n.name = coalesce(r.guest,'?') + ' ' + r.arrival, "
            "n.guest = r.guest, n.arrival = date(r.arrival), n.departure = date(r.departure), "
            "n.state = r.state, n.channel = r.channel, n.language = r.lang "
            "MERGE (n)-[:STAYS_IN]->(u)",
            rows=res_rows,
        )
        lock_rows = []
        for n in pack.nodes.values():
            for lk in pack.locks_for(n["resourceId"]):
                if lk["level"] == n["layer"]:
                    lock_rows.append({**lk, "at": n["resourceId"]})
        self.run(
            "UNWIND $rows AS r MATCH (t:Entity {id: r.at}) "
            "MERGE (l:Entity:SmartLock {id: r.id}) SET l.name = r.name, l.battery = r.battery, "
            "l.status = r.status, l.provider = r.provider MERGE (l)-[:SECURES]->(t)",
            rows=lock_rows,
        )
        self.run(
            "UNWIND $rows AS r MATCH (u:Unit {id: r.unit}) "
            "MERGE (j:Entity:Job {id: r.id}) SET j.name = r.name, j.department = r.dept, j.status = r.status, "
            "j.scheduled = r.date MERGE (j)-[:FOR_UNIT]->(u) "
            "WITH j, r WHERE r.rsv IS NOT NULL MATCH (x:Reservation {id: r.rsv}) MERGE (j)-[:FOR_STAY]->(x)",
            rows=[
                {
                    "id": f"job-{j['jobId']}",
                    "unit": j["unitResourceId"],
                    "name": j.get("name"),
                    "dept": j.get("department"),
                    "status": j.get("status"),
                    "date": j.get("scheduledDate"),
                    "rsv": j.get("reservationResourceId"),
                }
                for j in pack.jobs
                if j.get("unitResourceId")
            ],
        )
        self.run(
            "UNWIND $rows AS r MERGE (k:Entity:Knowledge {id: r.id}) SET k.name = r.title, k.ai = r.ai, "
            "k.revision = r.rev WITH k, r UNWIND r.links AS l MATCH (t:Entity {id: l}) MERGE (k)-[:ABOUT]->(t)",
            rows=[
                {
                    "id": k["resourceId"],
                    "title": k["latestRevision"].get("title"),
                    "ai": k.get("aiEligible"),
                    "rev": k["latestRevision"].get("revision"),
                    "links": [lnk["resourceId"] for lnk in k.get("links", []) if lnk.get("resourceId")],
                }
                for k in pack.knowledge
            ],
        )
        self.run(
            "UNWIND $rows AS r MERGE (t:Entity:Team {id: r.id}) SET t.name = r.name, t.availability = r.avail",
            rows=[{"id": f"team:{t['name']}", "name": t["name"], "avail": t["availability"]} for t in pack.teams()],
        )
        self.run(
            "UNWIND $rows AS r MERGE (e:Entity:Email {id: r.id}) SET e.name = r.subject, e.receivedAt = r.at",
            rows=[{"id": e["id"], "subject": e["subject"], "at": e["receivedAt"]} for e in pack.emails],
        )
        self.run(
            "UNWIND $rows AS r MATCH (e:Email {id: r.email}) MATCH (u:Unit {id: r.unit}) MERGE (e)-[:CONCERNS]->(u)",
            rows=[{"email": e["id"], "unit": u} for e in pack.emails for u in pack.email_units(e)],
        )
        self.run(
            "UNWIND $rows AS r MATCH (k:Knowledge {id: r.id}) SET k.stale = r.stale",
            rows=[
                {"id": k["resourceId"], "stale": pack.stale_reason(k)} for k in pack.knowledge if pack.stale_reason(k)
            ],
        )
        self.load_playbook()
        return {
            r["label"]: r["n"]
            for r in self.run(
                "MATCH (n:Entity) UNWIND labels(n) AS label WITH label, count(*) AS n "
                "WHERE label <> 'Entity' RETURN label, n ORDER BY label"
            )
        }

    def load_playbook(self) -> None:
        pb = playbook()
        rows = [
            {
                "id": f"casetype:{name}",
                "name": ct["label"],
                "team": ct["job_team"],
                "steps": ct["steps"],
                "priority": ct["priority"],
            }
            for name, ct in pb["case_types"].items()
        ]
        self.run(
            "UNWIND $rows AS r MERGE (c:Entity:CaseType {id: r.id}) SET c.name = r.name, c.priority = r.priority "
            "MERGE (t:Entity:Team {id: 'team:' + r.team}) ON CREATE SET t.name = r.team "
            "MERGE (c)-[:HANDLED_BY]->(t) "
            "WITH c, r UNWIND r.steps AS s MERGE (st:Entity:Step {id: 'step:' + s}) SET st.name = s "
            "MERGE (c)-[:ALLOWS]->(st)",
            rows=rows,
        )

    # ---------------- ontology model (auto-ontology document) ----------------
    def load_ontology(self, doc: dict, source: str) -> dict[str, int]:
        tables = []
        for db in doc.get("data_layer", {}).get("databases", []):
            for sc in db.get("schemas", []):
                for tb in sc.get("tables", []):
                    tables.append(
                        {
                            "id": tb["id"],
                            "name": tb.get("name"),
                            "description": tb.get("description", ""),
                            "columns": [c.get("name") for c in tb.get("columns", [])],
                        }
                    )
        self.run(
            "UNWIND $rows AS r MERGE (t:Table {id: r.id}) SET t.name = r.name, t.description = r.description, "
            "t.columns = r.columns",
            rows=tables,
        )
        terms = doc.get("semantic_layer", {}).get("terms", [])
        self.run(
            "UNWIND $rows AS r MERGE (t:Term {id: r.id}) SET t.name = r.name, t.description = r.description, "
            "t.source = $source, t.label = r.label "
            "WITH t, r UNWIND r.represents AS tid MATCH (tb:Table {id: tid}) MERGE (t)-[:REPRESENTS]->(tb)",
            rows=[
                {
                    "id": t["id"],
                    "name": t.get("name"),
                    "description": t.get("description", ""),
                    "represents": t.get("represents", []),
                    "label": t.get("graph_label"),
                }
                for t in terms
            ],
            source=source,
        )
        joins = doc.get("data_layer", {}).get("joins", [])
        self.run(
            "UNWIND $rows AS r MATCH (a:Term)-[:REPRESENTS]->(:Table {id: r.src}) "
            "MATCH (b:Term)-[:REPRESENTS]->(:Table {id: r.dst}) MERGE (a)-[x:RELATES_TO]->(b) SET x.via = r.via",
            rows=[
                {
                    "src": j["source_table_id"],
                    "dst": j["target_table_id"],
                    "via": json.dumps(j.get("join_columns", [])),
                }
                for j in joins
            ],
        )
        # Instances get linked to their concept, so the graph view shows meaning next to data.
        self.run(
            "MATCH (t:Term) WHERE t.label IS NOT NULL "
            "CALL (t) { MATCH (n:Entity) WHERE t.label IN labels(n) MERGE (n)-[:INSTANCE_OF]->(t) }"
        )
        return {"tables": len(tables), "terms": len(terms), "joins": len(joins)}

    def ontology_lookup(self, text: str) -> list[dict]:
        return self.run(
            "MATCH (t:Term) WHERE toLower(t.name) CONTAINS toLower($q) OR toLower(t.description) CONTAINS toLower($q) "
            "OPTIONAL MATCH (t)-[r:RELATES_TO]-(o:Term) "
            "RETURN t.id AS id, t.name AS name, t.description AS description, t.source AS source, "
            "collect(DISTINCT o.name) AS related LIMIT 5",
            q=text,
        )

    # ---------------- L3: cases, events, facts ----------------
    def record_event(self, ev: Event) -> None:
        if not self.driver:
            return
        self.run(
            "MERGE (e:Event {id: $id}) SET e.seq = $seq, e.type = $type, e.actor = $actor, e.summary = $summary, "
            "e.at = $at, e.run = $run, e.name = $type "
            "WITH e OPTIONAL MATCH (prev:Event {run: $run, seq: $prev_seq}) "
            "FOREACH (_ IN CASE WHEN prev IS NULL THEN [] ELSE [1] END | MERGE (prev)-[:NEXT]->(e)) "
            "WITH e UNWIND $refs AS rid MATCH (n:Entity {id: rid}) MERGE (e)-[:TOUCHED]->(n)",
            id=ev.id,
            seq=ev.seq,
            type=ev.type,
            actor=ev.actor,
            summary=ev.summary,
            at=ev.at,
            run=ev.run_id,
            prev_seq=ev.payload.get("_prev_seq", -1),
            refs=ev.refs,
        )
        if ev.case_id:
            self.run(
                "MERGE (c:Entity:Case {id: $case}) ON CREATE SET c.name = $case "
                "WITH c MATCH (e:Event {id: $id}) MERGE (c)-[:HAS_EVENT]->(e)",
                case=ev.case_id,
                id=ev.id,
            )
        p = ev.payload
        if ev.type == "case.opened":
            self.run(
                "MATCH (c:Case {id: $case}) SET c.status = 'open', c.case_type = $ct, c.priority = $prio "
                "WITH c OPTIONAL MATCH (r:Reservation {id: $rsv}) "
                "FOREACH (_ IN CASE WHEN r IS NULL THEN [] ELSE [1] END | MERGE (c)-[:AFFECTS]->(r)) "
                "WITH c MATCH (ct:CaseType {id: 'casetype:' + $ct}) MERGE (c)-[:CLASSIFIED_AS]->(ct)",
                case=ev.case_id,
                ct=p.get("case_type"),
                prio=p.get("priority"),
                rsv=p.get("reservation_id"),
            )
        elif ev.type == "case.linked":
            self.run(
                "MATCH (c:Case {id: $case}) MATCH (r:Reservation {id: $rsv}) MERGE (c)-[:AFFECTS]->(r)",
                case=ev.case_id,
                rsv=p.get("reservation_id"),
            )
        elif ev.type == "scope.widened":
            self.run(
                "MATCH (c:Case {id: $case}) MATCH (b:Entity {id: $scope}) SET c.scope = $to MERGE (c)-[:AFFECTS]->(b)",
                case=ev.case_id,
                scope=p.get("scope_id"),
                to=p.get("to"),
            )
        elif ev.type == "fact.recorded":
            self.run(
                "MERGE (f:Entity:Fact {id: $fid}) SET f.name = $pred + ' = ' + $val, f.predicate = $pred, "
                "f.value = $val, f.source = $src, f.confidence = $conf "
                "WITH f MATCH (e:Event {id: $eid}) MERGE (f)-[:RECORDED_BY]->(e) "
                "WITH f UNWIND $subjects AS sid MATCH (s:Entity {id: sid}) MERGE (f)-[:ABOUT]->(s)",
                fid=f"fact:{ev.id}",
                pred=str(p.get("predicate")),
                val=str(p.get("value")),
                src=str(p.get("source")),
                conf=float(p.get("confidence") or 0),
                eid=ev.id,
                subjects=ev.refs,
            )
        elif ev.type == "job.created":
            self.run(
                "MERGE (j:Entity:Job {id: $jid}) SET j.name = $name, j.status = 'todo', j.department = $team "
                "WITH j MATCH (c:Case {id: $case}) MERGE (c)-[:SPAWNED]->(j) "
                "WITH j MERGE (t:Entity:Team {id: 'team:' + $team}) MERGE (j)-[:ASSIGNED_TO]->(t)",
                jid=p.get("job_id"),
                name=p.get("title"),
                team=p.get("team"),
                case=ev.case_id,
            )

    def case_subgraph(self, case_id: str) -> dict:
        rows = self.run(
            "MATCH (c:Case {id: $case}) "
            "OPTIONAL MATCH (c)-[r1]->(a) WHERE NOT a:Event "
            "OPTIONAL MATCH (c)-[:HAS_EVENT]->(e:Event)-[r2:TOUCHED]->(t) "
            "OPTIONAL MATCH (t)-[r3:PART_OF*1..3]->(up) "
            "WITH c, collect(DISTINCT a) + collect(DISTINCT t) + collect(DISTINCT up) AS ns, "
            "     collect(DISTINCT e) AS evs "
            "UNWIND ns + [c] AS n WITH DISTINCT n, evs WHERE n IS NOT NULL "
            "RETURN collect(DISTINCT n) AS nodes, evs",
            case=case_id,
        )
        if not rows:
            return {"nodes": [], "edges": []}
        ids = [n["id"] for n in rows[0]["nodes"] if n.get("id")]
        return self.subgraph(ids, rows[0]["evs"])

    def subgraph(self, ids: list[str], events: list | None = None) -> dict:
        nodes = self.run(
            "MATCH (n) WHERE n.id IN $ids RETURN n.id AS id, coalesce(n.name, n.id) AS name, "
            "[l IN labels(n) WHERE l <> 'Entity'][0] AS label, properties(n) AS props",
            ids=ids,
        )
        edges = self.run(
            "MATCH (a)-[r]->(b) WHERE a.id IN $ids AND b.id IN $ids "
            "RETURN a.id AS source, b.id AS target, type(r) AS type",
            ids=ids,
        )
        out_nodes = [
            {
                "id": n["id"],
                "name": n["name"],
                "label": n["label"],
                "props": {k: str(v) for k, v in (n["props"] or {}).items() if k not in ("id",)},
            }
            for n in nodes
        ]
        return {"nodes": out_nodes, "edges": edges, "events": [e.get("id") for e in events or [] if e]}

    def neighbors(self, entity_id: str, depth: int = 1) -> dict:
        depth = max(1, min(depth, 2))
        rows = self.run(
            f"MATCH (n:Entity {{id: $id}}) OPTIONAL MATCH (n)-[*1..{depth}]-(m:Entity) "
            "RETURN collect(DISTINCT m.id) + [n.id] AS ids",
            id=entity_id,
        )
        return self.subgraph(rows[0]["ids"] if rows else [])

    def building_context(self, building_id: str, on: date) -> list[dict]:
        return self.run(
            "MATCH (r:Reservation)-[:STAYS_IN]->(u:Unit)-[:PART_OF]->(b:Building {id: $b}) "
            "WHERE r.state <> 'cancelled' AND r.arrival <= date($d) AND r.departure >= date($d) "
            "RETURN r.id AS reservation, r.guest AS guest, u.name AS unit, r.state AS state",
            b=building_id,
            d=on.isoformat(),
        )

    def past_cases(self, unit_id: str) -> list[dict]:
        return self.run(
            "MATCH (c:Case)-[:AFFECTS]->(:Reservation)-[:STAYS_IN]->(:Unit {id: $u}) "
            "RETURN c.id AS case, c.case_type AS type, c.status AS status, c.priority AS priority",
            u=unit_id,
        )

    def reset_cases(self) -> None:
        self.run(
            "MATCH (n) WHERE n:Case OR n:Event OR n:Fact OR (n:Job AND n.id STARTS WITH 'job-sk-') DETACH DELETE n"
        )


_GRAPH: Graph | None = None


def graph() -> Graph:
    global _GRAPH
    if _GRAPH is None:
        driver = None
        if SETTINGS.graph_enabled and SETTINGS.neo4j_password:
            try:
                driver = GraphDatabase.driver(SETTINGS.neo4j_uri, auth=(SETTINGS.neo4j_user, SETTINGS.neo4j_password))
                driver.verify_connectivity()
            except Exception:  # noqa: BLE001 - the brain still works without the graph (no context, no view)
                driver = None
        _GRAPH = Graph(driver)
    return _GRAPH
