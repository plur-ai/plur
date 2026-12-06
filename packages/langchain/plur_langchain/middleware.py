"""PlurMiddleware — PLUR memory in a LangChain agent."""
from __future__ import annotations

import asyncio
import threading
from typing import Any, Awaitable, Callable, Mapping

from langchain.agents.middleware import AgentMiddleware, ModelRequest, ModelResponse
from langchain.chat_models import init_chat_model
from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage

from ._client import injection_id, router_tier
from ._utils import logger, make_bridge, memory_block, save_inferred, sections_to_text


# Turns whose memories are held at once; a turn normally drops its own when it ends.
_MAX_TURNS = 256


class PlurMiddleware(AgentMiddleware):
    """Load memories before the model call, and follow the router's advice.

    Args:
        scope: where memories are read from and captured to, as in
            ``plur inject --scope``. Personal memories are read as well.
        budget: token budget for the memories. None: ``injection_budget`` in
            config.yaml.
        models: your model for each tier the ``plur-router`` extension may name,
            for example ``{"small": ..., "large": ...}``. A tier that is not
            here, or no advice at all, leaves the agent's model in place. The
            model name in the advice is not used.
        capture: save what the model says it learned, marked as inferred.
            Off by default.
        plur_path: PLUR storage directory. None: ``PLUR_PATH``, then ``~/.plur``.

    Memories are added to the system message of each call, not to the
    conversation. When PLUR fails, a warning is logged and the agent goes on
    without memories.
    """

    def __init__(
        self,
        *,
        scope: str | None = None,
        budget: int | None = None,
        models: Mapping[str, str | BaseChatModel] | None = None,
        capture: bool = False,
        plur_path: str | None = None,
    ) -> None:
        super().__init__()
        self.scope = scope
        self.budget = budget
        self.models = {t: init_chat_model(m) if isinstance(m, str) else m for t, m in (models or {}).items()}
        self.capture = capture
        self._bridge = make_bridge(plur_path)
        # Held here, not in the graph's state: some langchain 1.x releases copy
        # the whole state into the checkpoint of every tool call.
        self._turns: dict[tuple, dict[str, Any]] = {}
        self._lock = threading.Lock()

    def before_model(self, state: Any, runtime: Any) -> None:
        self._memory(state)

    async def abefore_model(self, state: Any, runtime: Any) -> None:
        await asyncio.to_thread(self._memory, state)

    def _memory(self, state: Any) -> dict[str, Any]:
        """The memories for the user's turn, loaded once: the model is called again after each tool result."""
        turn = _turn(state)
        with self._lock:
            if turn in self._turns:
                return self._turns[turn]
        memory = self._load(turn[1])
        with self._lock:
            self._turns[turn] = memory
            if len(self._turns) > _MAX_TURNS:
                del self._turns[next(iter(self._turns))]
        return memory

    def _load(self, task: str) -> dict[str, Any]:
        if not task.strip():
            return {}
        try:
            payload = self._bridge.inject_scoped(task, scope=self.scope, budget=self.budget)
        except Exception as exc:
            logger.warning("PLUR memories were not loaded: %s", exc)
            return {}
        # Constraints first, as on PLUR's other surfaces.
        text = sections_to_text(payload, "constraints", "directives", "consider")
        return {"block": memory_block(text, injection_id(payload)) if text else None, "tier": router_tier(payload)}

    def _prepare(self, request: ModelRequest) -> ModelRequest:
        memory = self._memory(request.state)
        if block := memory.get("block"):
            request = request.override(system_message=_append(request.system_message, block))
        if (model := self.models.get(memory.get("tier"))) is not None:
            request = request.override(model=model)
        return request

    def wrap_model_call(self, request: ModelRequest, handler: Callable[[ModelRequest], ModelResponse]) -> ModelResponse:
        return handler(self._prepare(request))

    async def awrap_model_call(
        self, request: ModelRequest, handler: Callable[[ModelRequest], Awaitable[ModelResponse]]
    ) -> ModelResponse:
        return await handler(await asyncio.to_thread(self._prepare, request))

    def after_model(self, state: Any, runtime: Any) -> None:
        last = state["messages"][-1]
        if not getattr(last, "tool_calls", None):
            with self._lock:
                self._turns.pop(_turn(state), None)
        if self.capture and isinstance(last, AIMessage):
            save_inferred(
                self._bridge,
                str(last.text),
                source="langchain:PlurMiddleware",
                rationale="Auto-extracted from a LangChain agent's reply",
                scope=self.scope,
            )

    async def aafter_model(self, state: Any, runtime: Any) -> None:
        await asyncio.to_thread(self.after_model, state, runtime)


def _turn(state: Any) -> tuple[str | None, str]:
    """The last user message: its id and its text."""
    human = next((m for m in reversed(state["messages"]) if isinstance(m, HumanMessage)), None)
    return (human.id, str(human.text)) if human else (None, "")


def _append(system: SystemMessage | None, block: str) -> SystemMessage:
    """The block goes last, so a cached prompt prefix before it stays valid."""
    if system is None:
        return SystemMessage(block)
    content = system.content
    if isinstance(content, str):
        return system.model_copy(update={"content": f"{content}\n\n{block}"})
    return system.model_copy(update={"content": [*content, {"type": "text", "text": f"\n\n{block}"}]})
