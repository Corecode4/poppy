"""Runs one ADK agent under the run's guardrails and streams its turns, tool calls and usage into the event log.

Each ADK event becomes a case-brain event through `on_event`, so the route between agents is visible in the
dashboard and in Phoenix. A timeout or tool-call breach returns an empty answer; the caller then uses the
deterministic fallback for that step.
"""

import asyncio
import json
import re
import time
import uuid

from google.adk.runners import Runner
from google.adk.sessions import InMemorySessionService
from google.adk.tools.mcp_tool import McpToolset
from google.genai import types
from pydantic import BaseModel, ValidationError

from case_brain.agents.definitions import build_agents
from case_brain.agents.schemas import OnEvent
from case_brain.config import SETTINGS
from case_brain.domain.guardrails import RunBudget
from case_brain.domain.inference import tokens_per_second
from case_brain.infrastructure.observability import tracing
from case_brain.shared.readable import compact, describe, unwrap


class AgentRunner:
    def __init__(self) -> None:
        self.agents = build_agents() if SETTINGS.use_llm else {}
        self.sessions = InMemorySessionService()
        self.runners = {
            name: Runner(
                app_name="poppy-case-brain", agent=agent, session_service=self.sessions, auto_create_session=True
            )
            for name, agent in self.agents.items()
        }

    async def close(self) -> None:
        for agent in self.agents.values():
            for tool in agent.tools:
                if isinstance(tool, McpToolset):
                    await tool.close()

    def model_of(self, name: str) -> str:
        agent = self.agents.get(name)
        return str(agent.model) if agent else ""

    async def run(self, name: str, prompt: str, on_event: OnEvent, budget: RunBudget | None = None) -> str:
        """Run one agent, stream its tool calls into the event log, record token usage.

        The call stops at the agent's timeout (bounded by what is left of the run's time budget) or when it
        exceeds the tool-call limit; the caller then uses the deterministic fallback for this step.
        """
        if budget is None:
            return await self._run(name, prompt, on_event, None)
        timeout = budget.timeout_for(name)
        try:
            return await asyncio.wait_for(self._run(name, prompt, on_event, budget), timeout=timeout)
        except TimeoutError:
            reason = f"{name} exceeded {timeout:.0f}s"
            budget.tripped.append(reason)
            on_event("guardrail.tripped", "guardrails", f"Time limit: {reason}", {"limit": "time", "agent": name}, [])
            return ""

    async def _run(self, name: str, prompt: str, on_event: OnEvent, budget: RunBudget | None) -> str:
        with tracing.stage(f"agent.{name}", agent=name, model=self.model_of(name)) as span:
            return await self._run_measured(name, prompt, on_event, budget, span)

    async def _run_measured(self, name: str, prompt: str, on_event: OnEvent, budget: RunBudget | None, span) -> str:
        runner = self.runners[name]
        final = ""
        inp = out = think = tools = llm_calls = 0
        t0 = time.perf_counter()
        first_response: float | None = None
        tool_seconds = 0.0
        waiting_since: float | None = None  # a tool call is out; the model is not working meanwhile
        max_tools = budget.rails.run.max_tool_calls if budget else 10_000
        msg = types.Content(role="user", parts=[types.Part(text=prompt)])
        try:
            async for ev in runner.run_async(user_id="brain", session_id=uuid.uuid4().hex, new_message=msg):
                um = getattr(ev, "usage_metadata", None)
                if um:
                    llm_calls += 1
                    if first_response is None:
                        first_response = time.perf_counter() - t0
                    inp += um.prompt_token_count or 0
                    out += um.candidates_token_count or 0
                    think += getattr(um, "thoughts_token_count", 0) or 0
                for part in ev.content.parts if ev.content and ev.content.parts else []:
                    if part.function_call:
                        tools += 1
                        if waiting_since is None:
                            waiting_since = time.perf_counter()
                        args = dict(part.function_call.args or {})
                        on_event(
                            "tool.called",
                            ev.author,
                            f"{ev.author} → {part.function_call.name}",
                            {"tool": part.function_call.name, "args": args, "via": "mcp", "from": ev.author},
                            _ids(args),
                        )
                    elif part.function_response:
                        if waiting_since is not None:
                            tool_seconds += time.perf_counter() - waiting_since
                            waiting_since = None
                        resp = unwrap(part.function_response.response or {})
                        raw = json.dumps(resp, default=str)
                        on_event(
                            "tool.result",
                            part.function_response.name or "tool",
                            f"{part.function_response.name} → {describe(resp)}",
                            {
                                "tool": part.function_response.name,
                                "to": name,
                                "size": len(raw),
                                "result": compact(resp),
                            },
                            _ids(raw),
                        )
                    elif part.text and ev.is_final_response():
                        final = part.text
                if tools > max_tools:
                    reason = f"{name} made {tools} tool calls (limit {max_tools})"
                    budget.tripped.append(reason)
                    on_event(
                        "guardrail.tripped",
                        "guardrails",
                        f"Tool limit: {reason}",
                        {"limit": "tool_calls", "agent": name},
                        [],
                    )
                    final = ""
                    break
        finally:
            seconds = time.perf_counter() - t0
            model_seconds = max(0.0, seconds - tool_seconds)
            tps = tokens_per_second(out, think, model_seconds)
            metrics = {
                "agent": name,
                "model": self.model_of(name),
                "input_tokens": inp,
                "output_tokens": out,
                "thinking_tokens": think,
                "tool_calls": tools,
                "llm_calls": llm_calls,
                "seconds": round(seconds, 2),
                "model_seconds": round(model_seconds, 2),
                "tool_seconds": round(tool_seconds, 2),
                "first_response_ms": round(first_response * 1000) if first_response is not None else None,
                "tokens_per_second": tps,
            }
            tracing.annotate(span, **{k: v for k, v in metrics.items() if k not in ("agent", "model")})
            if budget is not None:
                u = budget.add(
                    name,
                    self.model_of(name),
                    inp=inp,
                    out=out,
                    think=think,
                    tools=tools,
                    seconds=seconds,
                    model_seconds=model_seconds,
                    llm_calls=llm_calls,
                )
                on_event(
                    "usage.recorded",
                    "meter",
                    f"{name}: {inp + out + think} tokens in {seconds:.1f}s ({llm_calls} model call(s), "
                    f"{tps:.0f} tok/s) · ${u.cost_usd:.5f} so far",
                    metrics | {"run_tokens": budget.tokens, "run_cost_usd": round(budget.cost, 6)},
                    [],
                )
        return final


def _ids(obj: dict | str) -> list[str]:
    text = obj if isinstance(obj, str) else json.dumps(obj, default=str)
    return sorted(set(re.findall(r"\b(?:rsv|unt|bld|prp|cty|sml|kne)-[0-9a-f]{12}\b", text)))[:25]


def parse(model: type[BaseModel], text: str) -> BaseModel | None:
    cleaned = text.strip().removeprefix("```json").removeprefix("```").removesuffix("```").strip()
    try:
        return model.model_validate_json(cleaned)
    except ValidationError:
        return None
