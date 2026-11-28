"""Reasoning techniques the stress lab compares on the same scenarios.

A technique changes how the pipeline thinks, never what it may do: the playbook, guards, budgets and the reply
review stay the same, so differences in the results come from the reasoning alone.

- rules:    no model at all (keyword classifier, detectors, playbook fallbacks, template replies); the baseline.
- fast:     the small model for every agent, low thinking.
- standard: the production setting (small model for triage, writer and reviewer; main model for investigator and
            planner), thinking level from the settings.
- deep:     the main model for every agent with high thinking; time and cost limits scaled up so it can finish.
- vote3:    standard, but the planner plans three times and the step set most plans agree on is used
            (self-consistency); the other plans are kept in the event log.
"""

from dataclasses import dataclass
from functools import cache

from .config import SETTINGS


@dataclass(frozen=True)
class Technique:
    id: str
    label: str
    how: str
    use_llm: bool = True
    fast_model: str = ""  # triage, writer, reviewer, janitor; "" = settings
    main_model: str = ""  # investigator, planner; "" = settings
    thinking: str = ""  # "" = settings; "none" switches thinking off
    planner_votes: int = 1
    time_scale: float = 1.0  # multiplies the run time limit and the per-agent timeouts
    cost_scale: float = 1.0  # multiplies the run cost and token limits

    def to_dict(self) -> dict:
        return {
            "id": self.id,
            "label": self.label,
            "how": self.how,
            "llm": self.use_llm,
            "fast_model": self.fast_model or SETTINGS.gemini_fast_model,
            "main_model": self.main_model or SETTINGS.gemini_model,
            "thinking": self.thinking or SETTINGS.gemini_thinking_level or "none",
            "planner_votes": self.planner_votes,
        }


@cache
def techniques() -> dict[str, Technique]:
    fast, main = SETTINGS.gemini_fast_model, SETTINGS.gemini_model
    items = [
        Technique("rules", "Rules only", "No model: keywords, detectors, playbook fallbacks, templates.", False),
        Technique("fast", "Fast", "Small model for every agent, low thinking.", True, fast, fast, "low"),
        Technique("standard", "Standard", "Production setting: small model to read and write, main model to plan."),
        Technique(
            "deep",
            "Deep thinking",
            "Main model for every agent with high thinking; limits x2 time, x3 cost.",
            True,
            main,
            main,
            "high",
            time_scale=2.0,
            cost_scale=3.0,
        ),
        Technique(
            "vote3",
            "Vote of 3",
            "Standard, but the planner plans three times and the majority step set wins (self-consistency).",
            planner_votes=3,
            time_scale=1.5,
            cost_scale=2.0,
        ),
    ]
    return {t.id: t for t in items}
