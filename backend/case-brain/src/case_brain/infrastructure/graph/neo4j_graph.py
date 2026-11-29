"""Neo4j knowledge graph: Arbio entities (L1), the ontology terms and playbook (L2), and the cases,
events and facts the brain writes while it works (L3, with provenance).

The graph keeps growing: every run adds its case, events, facts and decisions, each decision linked to
the evidence it was based on (BASED_ON) and to the earlier cases it followed (FOLLOWS_PRECEDENT). New
cases are linked to similar earlier ones (SIMILAR_TO), so later runs find more paths. Nodes can be tagged
by the dev team and pruned (soft: hidden from retrieval, restorable; hard: deleted, L3 only).

All data nodes carry the label :Entity and a unique `id`, so events can point at anything they
touched. Only named, parameterised queries run here; no model-written Cypher.
"""

import json
from datetime import UTC, date, datetime, timedelta

from neo4j import Driver, GraphDatabase

from case_brain.config import SETTINGS
from case_brain.domain.events import Event
from case_brain.domain.playbook import playbook
from case_brain.infrastructure.data_pack import DataPack, _name
from case_brain.shared.privacy import redact

SCHEMA = [
    "CREATE CONSTRAINT entity_id IF NOT EXISTS FOR (n:Entity) REQUIRE n.id IS UNIQUE",
    "CREATE CONSTRAINT term_id IF NOT EXISTS FOR (t:Term) REQUIRE t.id IS UNIQUE",
    "CREATE CONSTRAINT event_id IF NOT EXISTS FOR (e:Event) REQUIRE e.id IS UNIQUE",
]


class Graph:
    # Brain-written nodes (Case, Event, Fact, Decision, brain Message and Job) carry `gv`, the graph version they
    # were learned in. Reads of learned memory only see the active version; data-pack nodes have no `gv`.
    gv: str = "v1"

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
        self.run(
            "UNWIND $rows AS r MATCH (rv:Reservation {id: r.rsv}) MERGE (m:Entity:Message {id: r.id}) "
            "SET m.name = r.who + ': ' + left(r.text, 40), m.who = r.who, m.text = r.text, m.at = r.at, "
            "m.source = 'pack' MERGE (m)-[:IN_THREAD]->(rv)",
            rows=[
                {
                    "id": f"msg:{m['id']}",
                    "rsv": rid,
                    "who": "guest" if m.get("isIncoming") else ("automation" if m.get("isAutomation") else "team"),
                    "text": redact(m.get("body", ""))[:400],
                    "at": m.get("date"),
                }
                for rid, conv in pack.conversations.items()
                for m in conv.get("messages", [])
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
        if ev.type == "message.received" and p.get("reservation_id"):
            self.run(
                "MATCH (e:Event {id: $id}) MATCH (rv:Reservation {id: $rsv}) "
                "MERGE (m:Entity:Message {id: 'msg:' + $id}) SET m.name = 'guest: ' + left($text, 40), "
                "m.who = 'guest', m.text = $text, m.at = $at, m.source = 'brain' "
                "MERGE (m)-[:IN_THREAD]->(rv) MERGE (m)-[:RECORDED_BY]->(e)",
                id=ev.id,
                rsv=p["reservation_id"],
                text=redact(str(p.get("text", "")))[:400],
                at=ev.at,
            )
        if ev.type == "case.opened":
            self.run(
                "MATCH (c:Case {id: $case}) SET c.unit_id = $unit, c.building_id = $bld, c.opened_at = $at "
                "WITH c OPTIONAL MATCH (u:Unit {id: $unit}) "
                "FOREACH (_ IN CASE WHEN u IS NULL THEN [] ELSE [1] END | MERGE (c)-[:IN_UNIT]->(u))",
                case=ev.case_id,
                unit=p.get("unit_id"),
                bld=p.get("building_id"),
                at=ev.at,
            )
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
            if str(p.get("source") or "").startswith("photo:"):
                self.run(
                    "MATCH (ph:Photo {id: $ph}) MATCH (f:Fact {id: $fid}) MERGE (ph)-[:FOUND]->(f)",
                    ph=str(p["source"]),
                    fid=f"fact:{ev.id}",
                )
        elif ev.type == "photo.analysed" and p.get("photo_id"):
            self.run(
                "MERGE (ph:Entity:Photo {id: $ph}) SET ph.name = left($desc, 60), ph.description = $desc, "
                "ph.matches_text = $match, ph.safety_risk = $risk, ph.damage = $damage, ph.visible_text = $seen "
                "WITH ph MATCH (e:Event {id: $eid}) MERGE (ph)-[:RECORDED_BY]->(e) "
                "WITH ph UNWIND $units AS uid MATCH (u:Entity {id: uid}) MERGE (ph)-[:SHOWS]->(u)",
                ph=f"photo:{p['photo_id']}",
                desc=str(p.get("description") or ""),
                match=str(p.get("matches_text")),
                risk=bool(p.get("safety_risk")),
                damage=[f"{d.get('item')} ({d.get('kind')}, {d.get('severity')})" for d in p.get("damage") or []],
                seen=[str(x) for x in p.get("visible_text") or []],
                eid=ev.id,
                units=[r for r in ev.refs if r.startswith("unt-")],
            )
        elif ev.type == "photo.attached" and ev.case_id and p.get("photo_id"):
            self.run(
                "MATCH (c:Case {id: $case}) MATCH (ph:Photo {id: $ph}) MERGE (c)-[:HAS_PHOTO]->(ph)",
                case=ev.case_id,
                ph=f"photo:{p['photo_id']}",
            )
        elif ev.type == "photo.matched" and p.get("photo_id"):
            self.run(
                "MATCH (ph:Photo {id: $ph}) UNWIND $ids AS rid "
                "MATCH (n:Entity {id: rid}) MERGE (ph)-[:RELATES_TO]->(n)",
                ph=f"photo:{p['photo_id']}",
                ids=list(ev.refs),
            )
        elif ev.type == "decision.recorded":
            self.run(
                "MATCH (c:Case {id: $case}) MERGE (d:Entity:Decision {id: $did}) "
                "SET d.name = $step + ' (' + $outcome + ')', d.step = $step, d.outcome = $outcome, d.why = $why, "
                "d.case_type = $ct, d.ref_source = $src, d.at = $at MERGE (c)-[:DECIDED]->(d) "
                "WITH d UNWIND $refs AS rid MATCH (n:Entity {id: rid}) WHERE n <> d MERGE (d)-[:BASED_ON]->(n)",
                case=ev.case_id,
                did=f"dec:{ev.id}",
                step=str(p.get("step")),
                outcome=str(p.get("outcome")),
                why=str(p.get("why", ""))[:300],
                ct=str(p.get("case_type")),
                src=str(p.get("ref_source")),
                at=ev.at,
                refs=list(p.get("refs", []))[:12],
            )
            self.run(
                "MATCH (d:Decision {id: $did}) UNWIND $prec AS pid MATCH (pc:Entity {id: pid}) "
                "MERGE (d)-[:FOLLOWS_PRECEDENT]->(pc)",
                did=f"dec:{ev.id}",
                prec=list(p.get("precedents", []))[:5],
            )
        elif ev.type == "case.similar":
            self.run(
                "MATCH (c:Case {id: $case}) UNWIND $items AS it MATCH (o:Entity {id: it.id}) WHERE o <> c "
                "MERGE (c)-[r:SIMILAR_TO]->(o) SET r.score = it.score, r.why = it.why",
                case=ev.case_id,
                items=[
                    {"id": i["id"], "score": i.get("score", 0), "why": i.get("why", "")} for i in p.get("items", [])
                ],
            )
        elif ev.type == "case.updated":
            self.run(
                "MATCH (c:Case {id: $case}) SET c.followups = coalesce(c.followups, 0) + 1, c.last_at = $at",
                case=ev.case_id,
                at=ev.at,
            )
        elif ev.type in ("case.resolved", "case.reopened"):
            self.run(
                "MATCH (c:Case {id: $case}) SET c.status = $st, c.resolved_at = $at",
                case=ev.case_id,
                st="resolved" if ev.type == "case.resolved" else "open",
                at=ev.at if ev.type == "case.resolved" else None,
            )
        elif ev.type == "case.archived":
            self.run(
                "MATCH (c:Case {id: $case}) SET c.status = 'archived', c.archived_at = $at", case=ev.case_id, at=ev.at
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
        learned = [ev.id, f"msg:{ev.id}", f"fact:{ev.id}", f"dec:{ev.id}", ev.case_id, p.get("job_id")]
        if ev.type == "photo.analysed" and p.get("photo_id"):
            learned.append(f"photo:{p['photo_id']}")  # a guest photo is learned memory of this version too
        self.run(
            "MATCH (n:Entity) WHERE n.id IN $ids AND n.gv IS NULL SET n.gv = $gv",
            ids=[i for i in learned if i],
            gv=self.gv,
        )

    def case_subgraph(self, case_id: str) -> dict:
        rows = self.run(
            "MATCH (c:Case {id: $case}) "
            "OPTIONAL MATCH (c)-[r1]->(a) WHERE NOT a:Event "
            "OPTIONAL MATCH (c)-[:HAS_EVENT]->(e:Event)-[r2:TOUCHED]->(t) "
            "OPTIONAL MATCH (t)-[r3:PART_OF*1..3]->(up) "
            "OPTIONAL MATCH (c)-[:DECIDED]->(:Decision)-[:BASED_ON|FOLLOWS_PRECEDENT]->(b) "
            "WITH c, collect(DISTINCT a) + collect(DISTINCT t) + collect(DISTINCT up) + collect(DISTINCT b) AS ns, "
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
            "WHERE NOT coalesce(m.pruned, false) AND NOT m:Message "
            "RETURN collect(DISTINCT m.id)[..60] + [n.id] AS ids",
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
            "WHERE NOT coalesce(c.pruned, false) AND coalesce(c.gv, 'v1') = $gv "
            "OPTIONAL MATCH (c)-[:DECIDED]->(d:Decision {outcome: 'executed'}) "
            "RETURN c.id AS case, c.case_type AS type, c.status AS status, c.priority AS priority, "
            "collect(d.step) AS steps",
            u=unit_id,
            gv=self.gv,
        )

    def photos(self, unit_id: str, limit: int = 5) -> list[dict]:
        """Photo evidence of a flat in the active version: what each photo showed, its facts, cases and matches."""
        return self.run(
            "MATCH (ph:Photo)-[:SHOWS]->(:Unit {id: $u}) WHERE NOT coalesce(ph.pruned, false) "
            "AND coalesce(ph.gv, 'v1') = $gv "
            "OPTIONAL MATCH (ph)-[:RECORDED_BY]->(e:Event) "
            "OPTIONAL MATCH (ph)-[:FOUND]->(f:Fact) "
            "OPTIONAL MATCH (c:Case)-[:HAS_PHOTO]->(ph) "
            "OPTIONAL MATCH (ph)-[:RELATES_TO]->(r:Entity) "
            "WITH ph, max(e.at) AS at, collect(DISTINCT f.predicate + ' = ' + toString(f.value)) AS facts, "
            "collect(DISTINCT c.id) AS cases, collect(DISTINCT r.id) AS related "
            "RETURN ph.id AS id, at, ph.description AS description, ph.damage AS damage, "
            "ph.visible_text AS visible_text, ph.safety_risk AS safety_risk, ph.matches_text AS matches_text, "
            "facts, cases, related ORDER BY at DESC LIMIT $limit",
            u=unit_id,
            gv=self.gv,
            limit=limit,
        )

    def seal(self, old: str, new: str) -> None:
        """Before switching versions: tag learned nodes without a version as `old`, then write `new` from here on."""
        self.run(
            "MATCH (n) WHERE (n:Case OR n:Event OR n:Fact OR n:Decision OR n:Photo "
            "OR (n:Job AND n.id STARTS WITH 'job-sk-') "
            "OR (n:Message AND n.source = 'brain')) AND n.gv IS NULL SET n.gv = $old",
            old=old,
        )
        self.gv = new

    def reset_cases(self) -> None:
        """Delete what the brain learned in the active version; older versions are kept."""
        self.run(
            "MATCH (n) WHERE (n:Case OR n:Event OR n:Fact OR n:Decision OR n:Photo "
            "OR (n:Job AND n.id STARTS WITH 'job-sk-') "
            "OR (n:Message AND n.source = 'brain')) AND coalesce(n.gv, 'v1') = $gv DETACH DELETE n",
            gv=self.gv,
        )
        self.run(
            "MATCH (n) WHERE n.pruned IS NOT NULL OR n.tags IS NOT NULL "
            "REMOVE n.pruned, n.prune_reason, n.pruned_by, n.pruned_at, n.tags"
        )

    # ---------------- precedents: earlier cases that look like this one ----------------
    def similar_cases(
        self, case_type: str, unit_id: str | None, building_id: str | None, exclude: str = "", limit: int = 5
    ) -> list[dict]:
        """Earlier brain cases of the same type, closest first (same unit > same building > anywhere)."""
        return self.run(
            "MATCH (c:Case {case_type: $ct}) WHERE c.id <> $ex AND NOT coalesce(c.pruned, false) "
            "AND coalesce(c.gv, 'v1') = $gv "
            "WITH c, CASE WHEN c.unit_id = $unit THEN 3 WHEN c.building_id = $bld THEN 2 ELSE 1 END AS score "
            "OPTIONAL MATCH (c)-[:DECIDED]->(d:Decision) "
            "WITH c, score, collect(DISTINCT CASE WHEN d.outcome = 'executed' THEN d.step END) AS steps, "
            "     collect(DISTINCT CASE WHEN d.outcome = 'blocked' THEN d.step END) AS blocked "
            "RETURN c.id AS id, c.case_type AS case_type, c.status AS status, c.priority AS priority, score, "
            "CASE score WHEN 3 THEN 'same unit' WHEN 2 THEN 'same building' ELSE 'same case type' END AS why, "
            "steps, blocked, c.opened_at AS opened_at ORDER BY score DESC, c.opened_at DESC LIMIT $limit",
            ct=case_type,
            ex=exclude,
            unit=unit_id,
            bld=building_id,
            limit=limit,
            gv=self.gv,
        )

    def decisions_for(self, case_id: str) -> list[dict]:
        return self.run(
            "MATCH (c:Case {id: $case})-[:DECIDED]->(d:Decision) "
            "OPTIONAL MATCH (d)-[:BASED_ON]->(r) OPTIONAL MATCH (d)-[:FOLLOWS_PRECEDENT]->(p) "
            "RETURN d.id AS id, d.step AS step, d.outcome AS outcome, d.why AS why, d.ref_source AS ref_source, "
            "collect(DISTINCT {id: r.id, label: [l IN labels(r) WHERE l <> 'Entity'][0], name: r.name}) AS refs, "
            "collect(DISTINCT p.id) AS precedents, d.at AS at ORDER BY at",
            case=case_id,
        )

    # ---------------- hygiene: tag, prune, restore ----------------
    PRUNABLE = ("Case", "Event", "Fact", "Decision", "Job", "Knowledge", "Email", "Message")
    HARD_DELETABLE = ("Case", "Event", "Fact", "Decision", "Message")

    def node_label(self, node_id: str) -> str | None:
        rows = self.run(
            "MATCH (n {id: $id}) RETURN [l IN labels(n) WHERE l <> 'Entity'][0] AS label, n.source AS source",
            id=node_id,
        )
        return rows[0]["label"] if rows else None

    def branch_ids(self, node_id: str) -> list[str]:
        """The node plus what only exists because of it (a case's events, facts, decisions, jobs)."""
        rows = self.run(
            "MATCH (n {id: $id}) "
            "OPTIONAL MATCH (n:Case)-[:HAS_EVENT]->(e:Event) "
            "OPTIONAL MATCH (f:Fact)-[:RECORDED_BY]->(e) "
            "OPTIONAL MATCH (n:Case)-[:DECIDED]->(d:Decision) "
            "OPTIONAL MATCH (n:Case)-[:SPAWNED]->(j:Job) WHERE j.id STARTS WITH 'job-sk-' "
            "WITH n.id AS root, collect(DISTINCT e.id) + collect(DISTINCT f.id) + collect(DISTINCT d.id) "
            "+ collect(DISTINCT j.id) AS rest RETURN root, rest",
            id=node_id,
        )
        if not rows:
            return []
        return [rows[0]["root"], *[i for i in rows[0]["rest"] if i]]

    def tag(self, node_id: str, tag: str, by: str) -> dict:
        rows = self.run(
            "MATCH (n {id: $id}) SET n.tags = [t IN coalesce(n.tags, []) WHERE t <> $tag] + $tag, "
            "n.tagged_by = $by RETURN n.id AS id, n.tags AS tags",
            id=node_id,
            tag=tag,
            by=by,
        )
        return rows[0] if rows else {}

    def prune(self, node_id: str, reason: str, by: str, mode: str) -> dict:
        label = self.node_label(node_id)
        if label is None:
            return {"error": "node not found"}
        if label not in self.PRUNABLE:
            return {"error": f"{label} nodes are core data and cannot be pruned; tag them instead"}
        if mode == "hard" and label not in self.HARD_DELETABLE:
            return {"error": f"{label} nodes can only be soft-pruned (hidden, restorable)"}
        ids = self.branch_ids(node_id)
        if mode == "hard":
            self.run("MATCH (n) WHERE n.id IN $ids DETACH DELETE n", ids=ids)
        else:
            self.run(
                "MATCH (n) WHERE n.id IN $ids SET n.pruned = true, n.prune_reason = $reason, n.pruned_by = $by, "
                "n.pruned_at = $at",
                ids=ids,
                reason=reason,
                by=by,
                at=datetime.now(UTC).isoformat(timespec="seconds"),
            )
        return {"id": node_id, "label": label, "mode": mode, "affected": len(ids), "ids": ids[:50]}

    def restore(self, node_id: str) -> dict:
        ids = self.branch_ids(node_id)
        self.run("MATCH (n) WHERE n.id IN $ids REMOVE n.pruned, n.prune_reason, n.pruned_by, n.pruned_at", ids=ids)
        return {"id": node_id, "restored": len(ids)}

    def pruned_ids(self) -> set[str]:
        return {r["id"] for r in self.run("MATCH (n) WHERE n.pruned = true RETURN n.id AS id")}

    def prune_candidates(self, low_confidence: float, resolved_days: int, tags: list[str]) -> list[dict]:
        cutoff = (datetime.now(UTC) - timedelta(days=resolved_days)).isoformat()
        return self.run(
            "CALL () { "
            "  MATCH (n) WHERE NOT coalesce(n.pruned, false) AND any(t IN coalesce(n.tags, []) WHERE t IN $tags) "
            "  RETURN n, 'tagged ' + reduce(s = '', t IN n.tags | s + t + ' ') AS reason, 'dev_tag' AS rule "
            "  UNION "
            "  MATCH (n:Fact) WHERE NOT coalesce(n.pruned, false) AND n.confidence < $low "
            "  RETURN n, 'confidence ' + toString(n.confidence) + ' < ' + toString($low) AS reason, "
            "  'low_confidence' AS rule "
            "  UNION "
            "  MATCH (e:Event {type: 'conflict.detected'})-[:TOUCHED]->(n:Knowledge) "
            "  WHERE NOT coalesce(n.pruned, false) "
            "  RETURN n, 'contradicted by unit data (' + e.summary + ')' AS reason, 'contradicted' AS rule "
            "  UNION "
            "  MATCH (n:Case {status: 'resolved'}) WHERE NOT coalesce(n.pruned, false) AND n.resolved_at < $cutoff "
            "  RETURN n, 'resolved before ' + left($cutoff, 10) AS reason, 'stale_case' AS rule "
            "  UNION "
            "  MATCH (n:Fact) WHERE NOT coalesce(n.pruned, false) AND NOT (n)-[:ABOUT]->() "
            "  RETURN n, 'fact about nothing' AS reason, 'orphan' AS rule "
            "} "
            "WITH n, reason, rule WHERE coalesce(n.gv, $gv) = $gv "
            "RETURN DISTINCT n.id AS id, [l IN labels(n) WHERE l <> 'Entity'][0] AS label, n.name AS name, "
            "reason, rule LIMIT 200",
            tags=tags,
            low=low_confidence,
            cutoff=cutoff,
            gv=self.gv,
        )

    def janitor_candidates(self, open_idle_days: int) -> list[dict]:
        """Extra rules for the janitor agent on top of prune_candidates: superseded facts, unbacked decisions,
        open cases that went quiet."""
        cutoff = (datetime.now(UTC) - timedelta(days=open_idle_days)).isoformat()
        return self.run(
            "CALL () { "
            "  MATCH (old:Fact)-[:ABOUT]->(s)<-[:ABOUT]-(new:Fact), (old)-[:RECORDED_BY]->(e1:Event), "
            "        (new)-[:RECORDED_BY]->(e2:Event) "
            "  WHERE old.predicate = new.predicate AND old.value <> new.value AND e1.at < e2.at "
            "    AND NOT coalesce(old.pruned, false) AND NOT coalesce(new.pruned, false) "
            "  RETURN old AS n, 'superseded by ' + new.name + ' (' + left(e2.at, 16) + ')' AS reason, "
            "  'superseded_fact' AS rule "
            "  UNION "
            "  MATCH (n:Decision) WHERE NOT coalesce(n.pruned, false) AND n.ref_source = 'none' "
            "  RETURN n, 'decision without evidence or precedent: ' + coalesce(n.step, '') AS reason, "
            "  'unbacked_decision' AS rule "
            "  UNION "
            "  MATCH (n:Case)-[:HAS_EVENT]->(e:Event) WHERE NOT coalesce(n.pruned, false) "
            "    AND coalesce(n.status, 'open') <> 'resolved' "
            "  WITH n, max(e.at) AS last WHERE last < $cutoff "
            "  RETURN n, 'open but quiet since ' + left(last, 10) AS reason, 'idle_open_case' AS rule "
            "} "
            "WITH n, reason, rule WHERE coalesce(n.gv, $gv) = $gv "
            "RETURN DISTINCT n.id AS id, [l IN labels(n) WHERE l <> 'Entity'][0] AS label, n.name AS name, "
            "reason, rule LIMIT 200",
            cutoff=cutoff,
            gv=self.gv,
        )

    def stats(self) -> dict:
        """Node counts for the active version (data-pack nodes included), learned nodes per version."""
        rows = self.run(
            "MATCH (n:Entity) WHERE coalesce(n.gv, $gv) = $gv UNWIND labels(n) AS l WITH l, n WHERE l <> 'Entity' "
            "RETURN l AS label, count(n) AS n, sum(CASE WHEN n.pruned THEN 1 ELSE 0 END) AS pruned ORDER BY l",
            gv=self.gv,
        )
        rels = self.run(
            "MATCH (a)-[r]->() WHERE type(r) IN ['BASED_ON','FOLLOWS_PRECEDENT','SIMILAR_TO','DECIDED','IN_THREAD'] "
            "AND coalesce(a.gv, $gv) = $gv RETURN type(r) AS type, count(r) AS n ORDER BY type",
            gv=self.gv,
        )
        per = self.run(
            "MATCH (n:Entity) WHERE n.gv IS NOT NULL OR n:Case OR n:Decision OR n:Fact "
            "WITH coalesce(n.gv, 'v1') AS gv, [l IN labels(n) WHERE l <> 'Entity'][0] AS label "
            "RETURN gv, label, count(*) AS n ORDER BY gv, label"
        )
        by_version: dict[str, dict[str, int]] = {}
        for r in per:
            by_version.setdefault(r["gv"], {})[r["label"]] = r["n"]
        return {"version": self.gv, "nodes": rows, "learning_edges": rels, "by_version": by_version}


_GRAPH: Graph | None = None


def graph() -> Graph:
    global _GRAPH
    if _GRAPH is None:
        driver = None
        if SETTINGS.graph_enabled and SETTINGS.neo4j_password:
            try:
                driver = GraphDatabase.driver(
                    SETTINGS.neo4j_uri,
                    auth=(SETTINGS.neo4j_user, SETTINGS.neo4j_password),
                    notifications_min_severity="OFF",
                )
                driver.verify_connectivity()
            except Exception:  # noqa: BLE001 - the brain still works without the graph (no context, no view)
                driver = None
        _GRAPH = Graph(driver)
    return _GRAPH
