"""The case pipeline: stages that turn a guest message or a vendor drop-out into events, decisions and a reply."""

from case_brain.application.pipeline.brain import Brain
from case_brain.application.pipeline.context import RunResult
from case_brain.domain.disruption import DISRUPTION_WORDS

__all__ = ["DISRUPTION_WORDS", "Brain", "RunResult"]
