"""Reasoning profiles: which model tier and thinking level each agent uses (resources/reasoning.yaml).

Pure rules: the profile is resolved to concrete model names by the caller, which knows the configured models.
"""

from functools import cache
from pathlib import Path
from typing import Literal

import yaml
from pydantic import BaseModel, Field

PATH = Path(__file__).resolve().parents[1] / "resources" / "reasoning.yaml"
AGENTS = (
    "triage_agent",
    "investigator_agent",
    "planner_agent",
    "writer_agent",
    "reviewer_agent",
    "janitor_agent",
    "vision_agent",
)
Thinking = Literal["", "none", "minimal", "low", "medium", "high"]


class AgentChoice(BaseModel):
    tier: Literal["fast", "main"] = "fast"
    thinking: Thinking = "low"


class Profile(BaseModel):
    id: str = ""
    label: str
    how: str
    llm: bool = True
    jev_fast_triage: bool = False  # skip the triage model when Jev is confident (see application/pipeline/triage)
    time_scale: float = Field(default=1.0, ge=0.5, le=5)
    cost_scale: float = Field(default=1.0, ge=0.5, le=10)
    agents: dict[str, AgentChoice] = Field(default_factory=dict)

    def choice(self, agent: str) -> AgentChoice:
        return self.agents.get(agent, AgentChoice())


@cache
def _doc() -> dict:
    return yaml.safe_load(PATH.read_text(encoding="utf-8"))


@cache
def profiles() -> dict[str, Profile]:
    return {k: Profile.model_validate({**v, "id": k}) for k, v in _doc()["profiles"].items()}


def default_profile() -> str:
    return _doc()["default"]


def resolve(profile: Profile, agent: str, *, fast_model: str, main_model: str, overrides: dict[str, str]) -> str:
    """The model name an agent runs on: an explicit override, else the profile's tier."""
    if agent in overrides:
        return overrides[agent]
    return main_model if profile.choice(agent).tier == "main" else fast_model


def parse_overrides(spec: str) -> dict[str, str]:
    """`planner_agent=gemini-flash-latest,writer_agent=...` → {agent: model}; unknown agents raise ValueError."""
    out: dict[str, str] = {}
    for part in filter(None, (p.strip() for p in spec.split(","))):
        agent, _, model = part.partition("=")
        agent, model = agent.strip(), model.strip()
        if agent not in AGENTS or not model:
            raise ValueError(f"AGENT_MODELS: bad entry {part!r}; agents are {', '.join(AGENTS)}")
        out[agent] = model
    return out
