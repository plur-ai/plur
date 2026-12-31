"""PLUR memory for the OpenAI Agents SDK: ``pip install "plur-memory[openai-agents]"``."""
from __future__ import annotations

import asyncio
from typing import Any

from agents import Agent, FunctionTool, ItemHelpers, ModelResponse, RunContextWrapper, RunHooks, function_tool
from agents.run import CallModelData, ModelInputData

from ..adapter import (
    TurnMemories,
    append_block,
    in_thread,
    make_bridge,
    reporting_errors,
    save_inferred,
    tool_functions,
)

def create_plur_tools(scope: str | None = None, plur_path: str | None = None, limit: int = 5) -> list[FunctionTool]:
    """Return the tools ``plur_recall``, ``plur_learn`` and ``plur_feedback``.

    ``scope`` applies to recall and learn. It is yours to set: no tool has a
    scope argument, so the model cannot choose another one.
    """
    functions = tool_functions("openai-agents", scope, plur_path, limit)
    return [function_tool(in_thread(reporting_errors(f))) for f in functions]


class PlurMemory:
    """Load memories for each user message: ``RunConfig(call_model_input_filter=PlurMemory())``.

    Args:
        scope: where memories are read from. Personal memories are read as well.
        budget: token budget for the memories. None: ``injection_budget`` in
            config.yaml.
        plur_path: PLUR storage directory. None: ``PLUR_PATH``, then ``~/.plur``.

    Memories are added to the instructions of each model call, for every agent
    of the run, and not to the session. When PLUR fails, a warning is logged
    and the run goes on.
    """

    def __init__(self, *, scope: str | None = None, budget: int | None = None, plur_path: str | None = None) -> None:
        self._memories = TurnMemories(make_bridge(plur_path), scope=scope, budget=budget)

    async def __call__(self, data: CallModelData[Any]) -> ModelInputData:
        items = data.model_data.input
        at = next((i for i in reversed(range(len(items))) if items[i].get("role") == "user"), None)
        if at is None:
            return data.model_data
        # A message with nothing after it has just been sent. Otherwise this is
        # a later call for the same message, after a tool result or a handoff.
        block = await self._memories.get(_text(items[at]), fresh=at == len(items) - 1)
        if block is None:
            return data.model_data
        return ModelInputData(input=items, instructions=append_block(data.model_data.instructions, block))


class PlurCapture(RunHooks[Any]):
    """Save what the model says it learned, marked as inferred: ``Runner.run(..., hooks=PlurCapture())``."""

    def __init__(self, *, scope: str | None = None, plur_path: str | None = None) -> None:
        self.scope = scope
        self._bridge = make_bridge(plur_path)

    async def on_llm_end(self, context: RunContextWrapper[Any], agent: Agent[Any], response: ModelResponse) -> None:
        text = "\n".join(t for item in response.output if (t := ItemHelpers.extract_text(item)))
        await asyncio.to_thread(
            save_inferred,
            self._bridge,
            text,
            source="openai-agents:PlurCapture",
            rationale="Auto-extracted from an OpenAI Agents SDK agent's reply",
            scope=self.scope,
        )


def _text(item: Any) -> str:
    content = item.get("content")
    if isinstance(content, str):
        return content
    return "\n".join(part["text"] for part in content or [] if part.get("type") == "input_text")
