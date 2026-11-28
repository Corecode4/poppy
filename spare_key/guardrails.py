"""Run boundaries (time, tokens, cost, tool calls) and the token cost meter.

`guardrails()` returns the YAML defaults merged with the runtime override in STATE_DIR. A `RunBudget` is
created per message; agents report usage into it and the brain asks it before each model step.
"""

import json
import time
from dataclasses import dataclass, field
from functools import cache
from pathlib import Path

import yaml
from pydantic import BaseModel, Field

from .config import SETTINGS

_DEFAULTS = Path(__file__).with_name("guardrails.yaml")


class RunLimits(BaseModel):
    max_seconds: float = Field(gt=0, le=600)
    max_tokens: int = Field(gt=0, le=2_000_000)
    max_cost_usd: float = Field(gt=0, le=10)
    max_tool_calls: int = Field(gt=0, le=100)


class Price(BaseModel):
    input: float = Field(ge=0, le=1000)
    output: float = Field(ge=0, le=1000)


class TicketRules(BaseModel):
    stuck_after_minutes: int = Field(gt=0, le=10_000)
    first_reply_target_minutes: int = Field(gt=0, le=10_000)


class GraphPolicy(BaseModel):
    low_confidence_fact: float = Field(ge=0, le=1)
    resolved_case_days: int = Field(ge=0, le=3650)
    prune_tags: list[str] = Field(max_length=20)


class Janitor(BaseModel):
    interval_minutes: int = Field(ge=0, le=10_080)  # 0 = only on demand
    max_prunes: int = Field(gt=0, le=500)
    open_case_idle_days: int = Field(gt=0, le=3650)
    use_llm: bool = True


class EvalRules(BaseModel):
    min_score: float = Field(ge=0, le=1)
    max_drop: float = Field(ge=0, le=1)
    on_low: list[str] = Field(max_length=4)  # janitor, compact
    max_cost_usd: float = Field(gt=0, le=50)  # whole eval run


class MemoryRules(BaseModel):
    compact_after_lines: int = Field(gt=2, le=500)
    keep_recent_lines: int = Field(gt=0, le=100)


class Guardrails(BaseModel):
    run: RunLimits
    on_breach: str = Field(pattern="^(fallback|stop)$")
    agent_timeout_seconds: dict[str, float]
    prices_usd_per_million: dict[str, Price]
    tickets: TicketRules
    graph_policy: GraphPolicy
    ticket_budget_eur: dict[str, float]
    janitor: Janitor
    eval: EvalRules
    memory: MemoryRules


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


def price_for(model: str, rails: Guardrails) -> Price:
    return rails.prices_usd_per_million.get(model) or Price(input=0, output=0)


@dataclass
class Usage:
    agent: str
    model: str
    input_tokens: int = 0
    output_tokens: int = 0
    thinking_tokens: int = 0
    tool_calls: int = 0
    seconds: float = 0.0
    cost_usd: float = 0.0
    calls: int = 0

    @property
    def total_tokens(self) -> int:
        return self.input_tokens + self.output_tokens + self.thinking_tokens


@dataclass
class RunBudget:
    rails: Guardrails
    started: float = field(default_factory=time.perf_counter)
    usage: dict[str, Usage] = field(default_factory=dict)
    tripped: list[str] = field(default_factory=list)

    def add(
        self,
        agent: str,
        model: str,
        *,
        inp: int,
        out: int,
        think: int,
        tools: int,
        seconds: float,
        cost: float | None = None,
    ) -> Usage:
        u = self.usage.setdefault(agent, Usage(agent, model))
        price = price_for(model, self.rails)
        u.input_tokens += inp
        u.output_tokens += out
        u.thinking_tokens += think
        u.tool_calls += tools
        u.seconds += seconds
        u.calls += 1
        u.cost_usd += cost if cost is not None else (inp * price.input + (out + think) * price.output) / 1e6
        return u

    @property
    def elapsed(self) -> float:
        return time.perf_counter() - self.started

    @property
    def tokens(self) -> int:
        return sum(u.total_tokens for u in self.usage.values())

    @property
    def cost(self) -> float:
        return sum(u.cost_usd for u in self.usage.values())

    def remaining_seconds(self) -> float:
        return self.rails.run.max_seconds - self.elapsed

    def breach(self) -> str | None:
        """The first limit already reached, or None."""
        r = self.rails.run
        if self.elapsed >= r.max_seconds:
            return f"time {self.elapsed:.1f}s ≥ {r.max_seconds:g}s"
        if self.tokens >= r.max_tokens:
            return f"tokens {self.tokens} ≥ {r.max_tokens}"
        if self.cost >= r.max_cost_usd:
            return f"cost ${self.cost:.4f} ≥ ${r.max_cost_usd:g}"
        return None

    def timeout_for(self, agent: str) -> float:
        return max(1.0, min(self.rails.agent_timeout_seconds.get(agent, 20.0), self.remaining_seconds()))

    def meter(self) -> dict:
        r = self.rails.run
        return {
            "tokens": self.tokens,
            "input_tokens": sum(u.input_tokens for u in self.usage.values()),
            "output_tokens": sum(u.output_tokens for u in self.usage.values()),
            "thinking_tokens": sum(u.thinking_tokens for u in self.usage.values()),
            "cost_usd": round(self.cost, 6),
            "seconds": round(self.elapsed, 2),
            "tool_calls": sum(u.tool_calls for u in self.usage.values()),
            "limits": r.model_dump(),
            "used_pct": {
                "time": round(100 * self.elapsed / r.max_seconds, 1),
                "tokens": round(100 * self.tokens / r.max_tokens, 1),
                "cost": round(100 * self.cost / r.max_cost_usd, 1),
            },
            "by_agent": [
                {
                    "agent": u.agent,
                    "model": u.model,
                    "calls": u.calls,
                    "input_tokens": u.input_tokens,
                    "output_tokens": u.output_tokens,
                    "thinking_tokens": u.thinking_tokens,
                    "tool_calls": u.tool_calls,
                    "seconds": round(u.seconds, 2),
                    "cost_usd": round(u.cost_usd, 6),
                }
                for u in self.usage.values()
            ],
            "tripped": self.tripped,
        }
