"""PLUR memory for Agno: ``pip install "plur-memory[agno]"``."""
from __future__ import annotations

import asyncio
from typing import Any, Callable

from agno.learn.stores.protocol import LearningStore
from agno.run.agent import RunOutput

from ..adapter import load_memories, make_bridge, reporting_errors, save_inferred, tool_functions


class PlurMemory(LearningStore):
    """A learning store for ``LearningMachine(custom_stores={"plur": PlurMemory()})``.

    Args:
        scope: where memories are read from and saved to. The model cannot
            choose another one. Personal memories are read as well.
        budget: token budget for the memories. None: ``injection_budget`` in
            config.yaml.
        plur_path: PLUR storage directory. None: ``PLUR_PATH``, then ``~/.plur``.

    Memories for the run's input are added to its system message, and the agent
    gets the PLUR tools. When PLUR fails, a warning is logged and the agent
    goes on. Agno uses a learning store only when the agent has a ``db``.
    """

    learning_type = "plur"
    schema = None
    was_updated = False

    def __init__(self, *, scope: str | None = None, budget: int | None = None, plur_path: str | None = None) -> None:
        self.scope = scope
        self.budget = budget
        self._bridge = make_bridge(plur_path)
        self._tools = [reporting_errors(f) for f in tool_functions("agno", scope, plur_path)]

    def recall(self, message: str | None = None, **kwargs: Any) -> str | None:
        return load_memories(self._bridge, message or "", scope=self.scope, budget=self.budget)[0]

    async def arecall(self, message: str | None = None, **kwargs: Any) -> str | None:
        return await asyncio.to_thread(self.recall, message)

    def build_context(self, data: str | None) -> str:
        return data or ""

    def instructions(self) -> str:
        return ""

    def get_tools(self, **kwargs: Any) -> list[Callable[..., str]]:
        return self._tools

    async def aget_tools(self, **kwargs: Any) -> list[Callable[..., str]]:
        return self._tools

    # Agno calls these while the model is still answering, so there is no reply
    # to read yet. ``capture`` runs after it.
    def process(self, messages: list[Any], **kwargs: Any) -> None:
        pass

    async def aprocess(self, messages: list[Any], **kwargs: Any) -> None:
        pass

    def capture(self, run_output: RunOutput) -> None:
        """Save what the model says it learned, marked as inferred: ``Agent(post_hooks=[memory.capture])``."""
        save_inferred(
            self._bridge,
            str(run_output.content or ""),
            source="agno:PlurMemory",
            rationale="Auto-extracted from an Agno agent's reply",
            scope=self.scope,
        )
