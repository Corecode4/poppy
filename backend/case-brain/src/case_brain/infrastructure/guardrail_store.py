"""Loads the guardrail policy: YAML defaults merged with a JSON override in STATE_DIR that the API can edit."""

import json
from functools import cache
from pathlib import Path

import yaml

from case_brain.config import SETTINGS
from case_brain.domain.guardrails import Guardrails

_DEFAULTS = Path(__file__).resolve().parents[1] / "resources" / "guardrails.yaml"


def _override_path() -> Path:
    return SETTINGS.state_dir / "guardrails.json"


@cache
def _defaults() -> dict:
    return yaml.safe_load(_DEFAULTS.read_text())


def guardrails() -> Guardrails:
    data = json.loads(json.dumps(_defaults()))
    path = _override_path()
    if path.exists():
        try:
            override = json.loads(path.read_text())
            for key, value in override.items():
                if isinstance(value, dict) and isinstance(data.get(key), dict):
                    data[key].update(value)
                else:
                    data[key] = value
        except (OSError, ValueError):
            pass
    return Guardrails.model_validate(data)


def save_guardrails(patch: dict) -> Guardrails:
    """Validate a partial update against the full schema, then persist only the override."""
    path = _override_path()
    current = json.loads(path.read_text()) if path.exists() else {}
    for key, value in patch.items():
        if isinstance(value, dict) and isinstance(current.get(key), dict):
            current[key].update(value)
        else:
            current[key] = value
    merged = json.loads(json.dumps(_defaults()))
    for key, value in current.items():
        if isinstance(value, dict) and isinstance(merged.get(key), dict):
            merged[key].update(value)
        else:
            merged[key] = value
    result = Guardrails.model_validate(merged)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(current, indent=1))
    return result


def reset_guardrails() -> Guardrails:
    _override_path().unlink(missing_ok=True)
    return guardrails()
