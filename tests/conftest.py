import os
import tempfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
os.environ.setdefault("ARBIO_DATA_DIR", str(ROOT.parent.parent / "arbio-bbh-2026" / "data"))
os.environ["GRAPH_ENABLED"] = "0"
os.environ["USE_LLM"] = "0"
os.environ["CLASSIFIER_ENABLED"] = "0"
os.environ["PHOENIX_COLLECTOR_ENDPOINT"] = ""
os.environ["STATE_DIR"] = tempfile.mkdtemp(prefix="spare-key-test-")


@pytest.fixture
def client():
    from fastapi.testclient import TestClient

    from spare_key.api import app
    from spare_key.graph import graph

    with TestClient(app) as c:
        c.app.state.store.wipe()
        (Path(os.environ["STATE_DIR"]) / "scenarios.json").unlink(missing_ok=True)
        graph().gv = "v1"
        yield c
