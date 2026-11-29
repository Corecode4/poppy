"""The active reasoning profile resolved to concrete models: one place that says which model each agent runs on.

REASONING picks the profile (resources/reasoning.yaml), GEMINI_FAST_MODEL / GEMINI_MODEL fill its tiers and
AGENT_MODELS overrides single agents. Read once at start; change the environment and restart to switch.
"""

from functools import cache

from case_brain.config import SETTINGS
from case_brain.domain.reasoning import AGENTS, Profile, default_profile, parse_overrides, profiles, resolve


@cache
def profile() -> Profile:
    name = SETTINGS.reasoning or default_profile()
    known = profiles()
    if name not in known:
        raise ValueError(f"REASONING={name!r} is not a profile; known: {', '.join(known)}")
    return known[name]


@cache
def _overrides() -> dict[str, str]:
    return parse_overrides(SETTINGS.agent_models)


def model_for(agent: str) -> str:
    return resolve(
        profile(),
        agent,
        fast_model=SETTINGS.gemini_fast_model,
        main_model=SETTINGS.gemini_model,
        overrides=_overrides(),
    )


def thinking_for(agent: str) -> str:
    """Gemini thinking level for an agent; "" or "none" leaves the model's default."""
    return profile().choice(agent).thinking


def summary() -> dict:
    """What /api/status and every run report: the profile and the model and thinking level per agent."""
    p = profile()
    return {
        "reasoning": p.id,
        "label": p.label,
        "how": p.how,
        "llm": SETTINGS.use_llm,
        "jev_fast_triage": p.jev_fast_triage and SETTINGS.jev_fast_confidence > 0,
        "jev_fast_confidence": SETTINGS.jev_fast_confidence,
        "agents": {a: {"model": model_for(a), "thinking": thinking_for(a)} for a in AGENTS} if p.llm else {},
        "available": {k: v.label for k, v in profiles().items()},
    }
