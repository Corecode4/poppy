"""The photo use cases (resources/photo_cases.yaml) without a model: every sample is accepted, stored, served and
attached to the case for a person to look at, and nothing from the image reaches the event log. What the vision
agent reads, and the flat's photo index it feeds, are checked live with `make photo-check`."""

import base64
import json
from pathlib import Path

import yaml

from case_brain.domain.photos import MAX_BYTES, signature_ok

ROOT = Path(__file__).resolve().parents[1]
SPEC = yaml.safe_load((ROOT / "src/case_brain/resources/photo_cases.yaml").read_text())
SAMPLES = ROOT.parents[1] / "frontend/brain-dashboard/samples"


def test_the_spec_is_complete_and_every_sample_is_a_valid_photo():
    ids = [c["id"] for c in SPEC["cases"]]
    assert len(ids) == len(set(ids)) >= 3
    for case in SPEC["cases"]:
        assert {"reservation_id", "text", "photo", "expect"} <= set(case), case["id"]
        assert all(isinstance(v, str) for v in case["expect"].get("matches_text", [])), "quote yes/no in YAML"
        data = (SAMPLES / case["photo"]).read_bytes()
        assert signature_ok(data, "image/jpeg") and len(data) <= MAX_BYTES, case["id"]


def test_every_photo_case_is_stored_and_attached_offline(client):
    stays = {r["id"]: r for r in client.get("/api/reservations").json()["reservations"]}
    for case in SPEC["cases"]:
        data = (SAMPLES / case["photo"]).read_bytes()
        body = {
            "role": "guest",
            "reservation_id": case["reservation_id"],
            "text": case["text"],
            "photo": {"mime": "image/jpeg", "data_b64": base64.b64encode(data).decode()},
        }
        out = client.post("/api/ask", json=body).json()
        pid = out["photo"]["photo_id"]
        served = client.get(f"/api/photos/{pid}")
        assert served.status_code == 200 and served.content == data, case["id"]
        events = client.get(f"/api/events?run_id={out['run_id']}").json()
        types = {e["type"] for e in events}
        assert {"photo.received", "photo.attached"} <= types, (case["id"], types)
        assert "photo.unread" in types, "without a model a person has to look at the photo"
        attached = next(e for e in events if e["type"] == "photo.attached")
        assert (
            attached["case_id"] == out["case_id"]
            and attached["payload"]["photo_id"] == pid
            and attached["payload"]["read"] is False
        )
        # the flat's photo index holds evidence agents can retrieve, so an unread photo is not in it yet
        unit = stays[case["reservation_id"]]["unitId"]
        listed = client.get(f"/api/units/{unit}/photos").json()["photos"]
        assert not any(pid in json.dumps(p) for p in listed), case["id"]
        log = json.dumps(events)
        assert data[:64].hex() not in log and "data_b64" not in log, "photo bytes never enter the event log"
        for bad in case["expect"].get("never_anywhere", []):
            assert bad not in json.dumps(out) + log, (case["id"], bad)
