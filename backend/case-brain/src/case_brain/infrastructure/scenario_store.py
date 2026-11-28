"""Custom scenarios: interactions people write in the dashboard, saved next to the golden set.

They use the golden turn format (guest messages with an optional ticket budget, vendor drop-outs) but carry no
expectations, so they are not scored by `make eval`; each reply still gets the automatic run checks.
"""

import json
import threading
from pathlib import Path

from case_brain.config import SETTINGS

_LOCK = threading.Lock()
MAX_SCENARIOS = 50


def _path() -> Path:
    return SETTINGS.state_dir / "scenarios.json"


def load() -> list[dict]:
    try:
        return json.loads(_path().read_text(encoding="utf-8")) if _path().exists() else []
    except ValueError:
        return []


def save(scenario: dict) -> dict:
    """Store a new scenario with the next free id (C01, C02, ...)."""
    with _LOCK:
        items = load()
        if len(items) >= MAX_SCENARIOS:
            raise ValueError(f"at most {MAX_SCENARIOS} custom scenarios; delete one first")
        used = {int(s["id"][1:]) for s in items}
        n = next(i for i in range(1, MAX_SCENARIOS + 2) if i not in used)
        item = {"id": f"C{n:02d}", "custom": True, **scenario}
        _path().parent.mkdir(parents=True, exist_ok=True)
        _path().write_text(json.dumps([*items, item], indent=1, ensure_ascii=False), encoding="utf-8")
        return item


def delete(scenario_id: str) -> bool:
    with _LOCK:
        items = load()
        rest = [s for s in items if s["id"] != scenario_id]
        if len(rest) == len(items):
            return False
        _path().write_text(json.dumps(rest, indent=1, ensure_ascii=False), encoding="utf-8")
        return True
