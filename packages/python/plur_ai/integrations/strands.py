"""PLUR memory for Strands Agents: ``pip install "plur-memory[strands]"``."""
from __future__ import annotations

import asyncio
from typing import Any

from strands import Agent, tool
from strands.hooks import AfterModelCallEvent
from strands.middleware import InvokeModelContext, InvokeModelStage
from strands.plugins import Plugin, hook

from ..adapter import TurnMemories, append_block, make_bridge, reporting_errors, save_inferred, tool_functions


class PlurMemory(Plugin):
    """Load memories for each user message, and give the agent the PLUR tools: ``Agent(plugins=[PlurMemory()])``.

    Args:
        scope: where memories are read from and saved to. The model cannot
            choose another one. Personal memories are read as well.
        budget: token budget for the memories. None: ``injection_budget`` in
            config.yaml.
        capture: save what the model says it learned, marked as inferred.
        plur_path: PLUR storage directory. None: ``PLUR_PATH``, then ``~/.plur``.

    Memories are added to the system prompt of each model call, not to the
    messages. When PLUR fails, a warning is logged and the agent goes on.
    """

    name = "plur"

    def __init__(
        self,
        *,
        scope: str | None = None,
        budget: int | None = None,
        capture: bool = False,
        plur_path: str | None = None,
    ) -> None:
        super().__init__()
        self.scope = scope
        self.capture = capture
        self._bridge = make_bridge(plur_path)
        self._memories = TurnMemories(self._bridge, scope=scope, budget=budget)
        self._tools = [tool(reporting_errors(f)) for f in tool_functions("strands", scope, plur_path)]

    def init_agent(self, agent: Agent) -> None:
        agent.add_middleware(InvokeModelStage.Input, self._add_memories)

    async def _add_memories(self, context: InvokeModelContext) -> InvokeModelContext:
        # Tool results are user messages as well, without text.
        said = [(i, t) for i, m in enumerate(context.messages) if m["role"] == "user" and (t := _text(m))]
        if not said:
            return context
        at, text = said[-1]
        # A message with nothing after it has just been sent.
        block = await self._memories.get(text, fresh=at == len(context.messages) - 1)
        if block is None:
            return context
        system = context.system_prompt
        if isinstance(system, list):
            return context.replace(system_prompt=[*system, {"text": block}])
        return context.replace(system_prompt=append_block(system, block))

    @hook
    async def _capture(self, event: AfterModelCallEvent) -> None:
        if self.capture and event.stop_response:
            await asyncio.to_thread(
                save_inferred,
                self._bridge,
                _text(event.stop_response.message),
                source="strands:PlurMemory",
                rationale="Auto-extracted from a Strands agent's reply",
                scope=self.scope,
            )


def _text(message: Any) -> str:
    return "\n".join(block["text"] for block in message["content"] if "text" in block)
