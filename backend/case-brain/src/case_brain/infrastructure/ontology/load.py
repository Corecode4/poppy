"""Load an auto-ontology model YAML into Neo4j, plus the Arbio entities and the playbook.

Prefers the newest export in ontology/exports/ (from a real auto-ontology run); falls back to the
bootstrap model. Usage: python -m case_brain.infrastructure.ontology.load
"""

import os
import time
from pathlib import Path

import yaml
from neo4j.exceptions import ServiceUnavailable, SessionExpired, TransientError

from case_brain.config import SETTINGS
from case_brain.infrastructure.data_pack import pack
from case_brain.infrastructure.graph.neo4j_graph import graph
from case_brain.infrastructure.ontology import build_sqlite
from case_brain.infrastructure.ontology import compile as compile_mod

# backend/case-brain/ontology/exports in the repository; containers set ONTOLOGY_EXPORTS
EXPORTS = Path(os.environ.get("ONTOLOGY_EXPORTS") or Path(__file__).resolve().parents[4] / "ontology" / "exports")


def pick_model() -> tuple[Path, str]:
    exports = sorted(EXPORTS.glob("*.y*ml"), key=lambda p: p.stat().st_mtime, reverse=True)
    if exports:
        return exports[0], "auto-ontology"
    db = build_sqlite.build(SETTINGS.state_dir / "arbio.sqlite")
    out = SETTINGS.state_dir / "ontology.bootstrap.yaml"
    out.write_text(yaml.safe_dump(compile_mod.compile_model(db), sort_keys=False, allow_unicode=True))
    return out, "bootstrap"


ATTEMPTS = 5


def main() -> dict:
    g = graph()
    if not g.enabled:
        raise SystemExit("Neo4j is not reachable (NEO4J_URI / NEO4J_PASSWORD)")
    # A brand-new database reports healthy before it can take the first large write; the load is idempotent
    # (MERGE), so it is retried with a growing pause instead of failing the whole stack.
    for attempt in range(1, ATTEMPTS + 1):
        try:
            counts = g.load_entities(pack())
            break
        except (ServiceUnavailable, SessionExpired, TransientError) as exc:
            if attempt == ATTEMPTS:
                raise
            print(f"Neo4j not ready ({type(exc).__name__}); retry {attempt}/{ATTEMPTS - 1} in {5 * attempt}s")
            time.sleep(5 * attempt)
    path, source = pick_model()
    onto = g.load_ontology(yaml.safe_load(path.read_text()), source)
    result = {"entities": counts, "ontology": {**onto, "source": source, "file": path.name}}
    print(result)
    return result


if __name__ == "__main__":
    main()
