import os
import tempfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
os.environ.setdefault("ARBIO_DATA_DIR", str(ROOT.parents[2] / "arbio" / "arbio-bbh-2026" / "data"))
os.environ["GRAPH_ENABLED"] = "0"
os.environ["USE_LLM"] = "0"
os.environ["CLASSIFIER_ENABLED"] = "0"
os.environ["PHOENIX_COLLECTOR_ENDPOINT"] = ""
os.environ["STATE_DIR"] = tempfile.mkdtemp(prefix="case-brain-test-")


@pytest.fixture
def client():
    from fastapi.testclient import TestClient

    from case_brain.infrastructure.graph.neo4j_graph import graph
    from case_brain.interfaces.http.app import app

    with TestClient(app) as c:
        c.app.state.store.wipe()
        (Path(os.environ["STATE_DIR"]) / "scenarios.json").unlink(missing_ok=True)
        graph().gv = "v1"
        yield c
