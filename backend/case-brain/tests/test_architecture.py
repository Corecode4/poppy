"""Layer rules of the case brain, checked on the import statements of every module.

domain      → domain, shared only (pure rules, no I/O beyond reading its own YAML policy files)
shared      → shared only
infrastructure → domain, shared, config, infrastructure (adapters never call use cases)
agents, application → anything but interfaces
interfaces  → anything (the outermost layer)
"""

import ast
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "src" / "case_brain"
ALLOWED = {
    "domain": {"domain", "shared"},
    "shared": {"shared"},
    "infrastructure": {"domain", "shared", "config", "infrastructure"},
    "agents": {"domain", "shared", "config", "infrastructure", "agents", "application"},
    "application": {"domain", "shared", "config", "infrastructure", "agents", "application"},
}


def imported_layers(path: Path) -> set[str]:
    layers = set()
    for node in ast.walk(ast.parse(path.read_text())):
        if isinstance(node, ast.ImportFrom) and node.module and node.module.startswith("case_brain."):
            layers.add(node.module.split(".")[1])
        elif isinstance(node, ast.Import):
            layers |= {a.name.split(".")[1] for a in node.names if a.name.startswith("case_brain.")}
    return layers


def test_every_layer_imports_only_what_it_may():
    broken = []
    for layer, allowed in ALLOWED.items():
        for path in (SRC / layer).rglob("*.py"):
            extra = imported_layers(path) - allowed
            if extra:
                broken.append(f"{path.relative_to(SRC)} imports {sorted(extra)}")
    assert not broken, "\n".join(broken)


def test_nothing_but_the_http_layer_imports_it():
    users = [
        str(p.relative_to(SRC))
        for p in SRC.rglob("*.py")
        if "interfaces" in imported_layers(p) and p.parts[len(SRC.parts)] != "interfaces"
    ]
    assert not users
