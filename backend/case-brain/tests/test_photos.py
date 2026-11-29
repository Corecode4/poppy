"""Guest photos: validation, storage, the case events, the graph, retrieval, and the extraction helpers.

No real model calls: the vision agent is replaced by a fixed finding where a test needs one.
"""

import base64
import json

import pytest

from case_brain.agents import vision
from case_brain.agents.schemas import PhotoFinding
from case_brain.application import photo_evidence
from case_brain.application.pipeline.context import RunContext
from case_brain.infrastructure.data_pack import pack
from case_brain.infrastructure.event_store import EventStore
from case_brain.infrastructure.graph.lite_graph import lite_graph

ANNA = "rsv-3eeb36b503f1"  # Lindenhof Loft 31, boiler F.28
PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="


def _ask(client, **extra):
    body = {"role": "guest", "reservation_id": ANNA, "text": "The heating is off, see the photo."} | extra
    return client.post("/api/ask", json=body)


def test_a_guest_photo_is_stored_attached_to_the_case_and_kept_out_of_the_log(client):
    res = _ask(client, photo={"mime": "image/png", "data_b64": PNG}).json()
    pid = res["photo"]["photo_id"]
    got = client.get(f"/api/photos/{pid}")
    assert got.status_code == 200 and got.headers["content-type"] == "image/png"
    assert got.content == base64.b64decode(PNG)
    events = client.get(f"/api/events?run_id={res['run_id']}").json()
    types = [e["type"] for e in events]
    assert types.index("photo.received") < types.index("classified")  # read before anything classifies
    assert "photo.unread" in types  # no model in tests: a person has to look at it
    attached = next(e for e in events if e["type"] == "photo.attached")
    assert attached["case_id"] == res["case_id"]
    assert PNG[:40] not in json.dumps(events)  # the image itself never enters the event log


def test_bad_photos_are_rejected_at_the_boundary(client):
    jpeg_declared = {"mime": "image/jpeg", "data_b64": PNG}
    assert _ask(client, photo=jpeg_declared).status_code == 422  # bytes do not match the declared type
    text = base64.b64encode(b"<svg onload=alert(1)>" * 4).decode()
    assert _ask(client, photo={"mime": "image/png", "data_b64": text}).status_code == 422
    assert _ask(client, photo={"mime": "image/png", "data_b64": "not base64!!" * 3}).status_code == 422
    assert _ask(client, photo={"mime": "image/gif", "data_b64": PNG}).status_code == 422
    big = base64.b64encode(base64.b64decode(PNG)[:8] + b"\0" * (5 * 1024 * 1024 + 1)).decode()
    assert _ask(client, photo={"mime": "image/png", "data_b64": big}).status_code == 422
    op = {"role": "operator", "text": "what is this?", "photo": {"mime": "image/png", "data_b64": PNG}}
    assert client.post("/api/ask", json=op).status_code == 422
    assert client.get("/api/photos/../../.env").status_code == 404
    assert client.get("/api/photos/0123456789abcdef").status_code == 404


def test_the_extraction_api_says_when_no_vision_model_is_set(client):
    body = {"photo": {"mime": "image/png", "data_b64": PNG}, "text": "broken"}
    assert client.post("/api/photos/extract", json=body).status_code == 503


def test_findings_are_redacted_and_matched_with_earlier_jobs_in_the_flat():
    f = vision.clean(
        PhotoFinding(
            description="Boiler display shows F.28; a note next to it says keybox 4471, call +49 170 1234567",
            objects=["boiler", "display"],
            visible_text=["F.28", "4471"],
            facts=[{"predicate": "boiler_error_code", "value": "F.28", "confidence": 0.9}],
            matches_text="yes",
        )
    )
    blob = f.model_dump_json()
    assert "4471" not in blob and "1234567" not in blob and "F.28" in blob
    unit = pack().reservation_view(ANNA)["unitId"]
    rel = photo_evidence.related(f, pack(), unit, [unit])
    assert rel["jobs"] and all(j["id"].startswith("job-") for j in rel["jobs"])  # the flat's earlier boiler jobs
    note = photo_evidence.note(f, rel)
    assert note.startswith("Photo: ") and "Matches the message: yes" in note and "Earlier jobs in this flat" in note


def test_the_graph_gets_a_photo_linked_to_its_case_flat_and_facts(tmp_path):
    store = EventStore(tmp_path / "g.sqlite")
    unit = pack().reservation_view(ANNA)["unitId"]
    pid = "0123456789abcdef"
    store.append(
        "photo.analysed",
        run_id="r",
        actor="vision_agent",
        summary="boiler",
        payload={"photo_id": pid, "description": "Boiler display shows F.28", "matches_text": "yes", "damage": []},
        refs=[ANNA, unit],
    )
    store.append(
        "case.opened",
        run_id="r",
        actor="case_manager",
        summary="c",
        case_id="case-1",
        payload={"case_type": "heating_hot_water", "priority": "P1", "reservation_id": ANNA, "unit_id": unit},
    )
    store.append(
        "photo.attached", run_id="r", actor="vision_agent", summary="a", case_id="case-1", payload={"photo_id": pid}
    )
    fact = store.append(
        "fact.recorded",
        run_id="r",
        actor="vision_agent",
        summary="f",
        case_id="case-1",
        payload={"predicate": "boiler_error_code", "value": "F.28", "source": f"photo:{pid}", "confidence": 0.9},
        refs=[unit],
    )
    g = lite_graph().case_subgraph("case-1", store.list())
    edges = {(e["source"], e["target"], e["type"]) for e in g["edges"]}
    ph = f"photo:{pid}"
    assert ("case-1", ph, "HAS_PHOTO") in edges and (ph, unit, "SHOWS") in edges
    assert (ph, f"fact:{fact.id}", "FOUND") in edges
    assert next(n for n in g["nodes"] if n["id"] == ph)["label"] == "Photo"


BOILER = PhotoFinding(
    description="Boiler display shows error F.28, the radiator next to it is cold",
    objects=["boiler", "display", "radiator"],
    visible_text=["F.28"],
    matches_text="yes",
    suggested_case_type="heating_hot_water",
    facts=[{"predicate": "boiler_error_code", "value": "F.28", "confidence": 0.9}],
    confidence=0.9,
)


@pytest.fixture
def seeing(monkeypatch):
    """A vision agent that always returns BOILER; every other agent stays on its fallback."""

    async def extract(data, mime, text="", *, context="", budget=None):
        return vision.clean(BOILER), {
            "model": "fake",
            "input_tokens": 10,
            "output_tokens": 5,
            "thinking_tokens": 0,
            "cost_usd": 0.0,
        }

    monkeypatch.setattr(vision, "available", lambda: True)
    monkeypatch.setattr(vision, "extract", extract)
    monkeypatch.setattr(RunContext, "may_call", lambda self, agent: agent == vision.AGENT)


def test_what_the_photo_shows_becomes_evidence_in_the_case_and_can_be_retrieved_later(client, seeing):
    res = _ask(client, photo={"mime": "image/png", "data_b64": PNG}).json()
    assert res["photo"]["finding"]["visible_text"] == ["F.28"]
    events = client.get(f"/api/events?run_id={res['run_id']}").json()
    types = [e["type"] for e in events]
    assert types.index("photo.analysed") < types.index("classified")
    facts = [e for e in events if e["type"] == "fact.recorded" and e["payload"].get("source", "").startswith("photo:")]
    assert facts and facts[0]["payload"]["predicate"] == "boiler_error_code" and facts[0]["case_id"] == res["case_id"]
    unit = pack().reservation_view(ANNA)["unitId"]
    later = client.get(f"/api/units/{unit}/photos").json()  # Neo4j is off in tests: built from the event log
    assert later["source"] == "events" and later["photos"][0]["id"] == f"photo:{res['photo']['photo_id']}"
    assert later["photos"][0]["cases"] == [res["case_id"]]
    assert "boiler_error_code = F.28" in later["photos"][0]["facts"]
    assert client.get("/api/units/../../etc/photos").status_code == 404
