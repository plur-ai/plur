"""PLUR memory for Google ADK: ``pip install "plur-memory[google-adk]"``."""
from __future__ import annotations

import asyncio
from typing import Awaitable, Callable

from google.adk.agents.callback_context import CallbackContext
from google.adk.models import LlmRequest, LlmResponse
from google.adk.plugins.base_plugin import BasePlugin
from google.genai import types

from ..adapter import TurnMemories, in_thread, make_bridge, reporting_errors, save_inferred, tool_functions


def create_plur_tools(
    scope: str | None = None, plur_path: str | None = None, limit: int = 5
) -> list[Callable[..., Awaitable[str]]]:
    """Return the tools ``plur_recall``, ``plur_learn`` and ``plur_feedback``.

    ``scope`` applies to recall and learn. It is yours to set: no tool has a
    scope argument, so the model cannot choose another one.
    """
    return [in_thread(reporting_errors(f)) for f in tool_functions("google-adk", scope, plur_path, limit)]


class PlurPlugin(BasePlugin):
    """Load memories for each user message: ``App(..., plugins=[PlurPlugin()])``.

    Args:
        scope: where memories are read from and captured to. Personal memories
            are read as well.
        budget: token budget for the memories. None: ``injection_budget`` in
            config.yaml.
        capture: save what the model says it learned, marked as inferred.
        plur_path: PLUR storage directory. None: ``PLUR_PATH``, then ``~/.plur``.

    Memories are added to the system instruction of each model call, for every
    agent of the app, and not to the session. When PLUR fails, a warning is
    logged and the agent goes on.
    """

    def __init__(
        self,
        *,
        scope: str | None = None,
        budget: int | None = None,
        capture: bool = False,
        plur_path: str | None = None,
    ) -> None:
        super().__init__(name="plur")
        self.scope = scope
        self.capture = capture
        self._bridge = make_bridge(plur_path)
        self._memories = TurnMemories(self._bridge, scope=scope, budget=budget)

    async def before_model_callback(self, *, callback_context: CallbackContext, llm_request: LlmRequest) -> None:
        task = _text(callback_context.user_content)
        if block := await self._memories.get(task, turn=callback_context.invocation_id):
            llm_request.append_instructions([block])

    async def after_model_callback(self, *, callback_context: CallbackContext, llm_response: LlmResponse) -> None:
        if self.capture and not llm_response.partial:
            await asyncio.to_thread(
                save_inferred,
                self._bridge,
                _text(llm_response.content),
                source="google-adk:PlurPlugin",
                rationale="Auto-extracted from a Google ADK agent's reply",
                scope=self.scope,
            )


def _text(content: types.Content | None) -> str:
    parts = (content.parts if content else None) or []
    return "\n".join(p.text for p in parts if p.text and not p.thought)
