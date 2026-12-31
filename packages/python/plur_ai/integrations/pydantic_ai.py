"""PLUR memory for Pydantic AI: ``pip install "plur-memory[pydantic-ai]"``."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field, replace
from typing import Any

from pydantic_ai import RunContext
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.messages import InstructionPart, ModelRequest, ModelResponse, UserPromptPart
from pydantic_ai.models import ModelRequestContext
from pydantic_ai.toolsets import FunctionToolset

from ..adapter import load_memories, make_bridge, reporting_errors, save_inferred, tool_functions


@dataclass
class PlurMemory(AbstractCapability[Any]):
    """Load memories for each run's prompt, and give the agent the PLUR tools.

    Args:
        scope: where memories are read from and saved to. The model cannot
            choose another one. Personal memories are read as well.
        budget: token budget for the memories. None: ``injection_budget`` in
            config.yaml.
        capture: save what the model says it learned, marked as inferred.
        plur_path: PLUR storage directory. None: ``PLUR_PATH``, then ``~/.plur``.

    Memories are added to the instructions of each request, not to the message
    history. When PLUR fails, a warning is logged and the agent goes on.
    """

    scope: str | None = None
    budget: int | None = None
    capture: bool = False
    plur_path: str | None = None
    _block: str | None = field(default=None, init=False, repr=False)

    def __post_init__(self) -> None:
        self._bridge = make_bridge(self.plur_path)

    def get_toolset(self) -> FunctionToolset[Any]:
        return FunctionToolset([reporting_errors(f) for f in tool_functions("pydantic-ai", self.scope, self.plur_path)])

    async def for_run(self, ctx: RunContext[Any]) -> PlurMemory:
        return replace(self)  # each run holds its own memories

    async def before_run(self, ctx: RunContext[Any]) -> None:
        self._block, _ = await asyncio.to_thread(
            load_memories, self._bridge, _user_text(ctx), scope=self.scope, budget=self.budget
        )

    async def prepare_model_request(
        self, ctx: RunContext[Any], request_context: ModelRequestContext
    ) -> ModelRequestContext:
        # In this hook a change reaches the model but not the saved messages.
        if self._block:
            parameters = request_context.model_request_parameters
            parts = [*(parameters.instruction_parts or []), InstructionPart(self._block, dynamic=True)]
            request_context.model_request_parameters = replace(parameters, instruction_parts=parts)
        return request_context

    async def after_model_request(
        self, ctx: RunContext[Any], *, request_context: ModelRequestContext, response: ModelResponse
    ) -> ModelResponse:
        if self.capture and response.text:
            await asyncio.to_thread(
                save_inferred,
                self._bridge,
                response.text,
                source="pydantic-ai:PlurMemory",
                rationale="Auto-extracted from a Pydantic AI agent's reply",
                scope=self.scope,
            )
        return response


def _user_text(ctx: RunContext[Any]) -> str:
    """The run's prompt or, for a run that goes on from its history, the last one there."""
    content: Any = ctx.prompt
    if content is None:
        parts = (p for m in reversed(ctx.messages) if isinstance(m, ModelRequest) for p in reversed(m.parts))
        content = next((p.content for p in parts if isinstance(p, UserPromptPart)), "")
    return content if isinstance(content, str) else "\n".join(c for c in content if isinstance(c, str))
