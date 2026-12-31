"""PLUR memory for CrewAI: ``pip install "plur-memory[crewai]"``."""
from __future__ import annotations

from contextlib import contextmanager
from typing import Any, Callable, Iterator, get_type_hints

from crewai.hooks import InterceptionPoint, LLMCallHookContext
from crewai.hooks.dispatch import get_scoped_hooks, scoped_hooks
from crewai.tools import BaseTool, tool

from ..adapter import append_block, load_memories, make_bridge, reporting_errors, save_inferred, tool_functions


def create_plur_tools(scope: str | None = None, plur_path: str | None = None, limit: int = 5) -> list[BaseTool]:
    """Return the tools ``plur_recall``, ``plur_learn`` and ``plur_feedback``.

    ``scope`` applies to recall and learn. It is yours to set: no tool has a
    scope argument, so the model cannot choose another one.
    """
    return [_tool(f) for f in tool_functions("crewai", scope, plur_path, limit)]


def _tool(func: Callable[..., str]) -> BaseTool:
    func.__annotations__ = get_type_hints(func)  # crewai does not resolve annotations kept as text
    made = tool(func.__name__)(reporting_errors(func))
    made.cache_function = lambda _args=None, _result=None: False  # the memories may have changed
    return made


@contextmanager
def plur_memory(
    *, scope: str | None = None, budget: int | None = None, capture: bool = False, plur_path: str | None = None
) -> Iterator[None]:
    """Load memories for each task of the crews and agents started in this ``with`` block.

    Args:
        scope: where memories are read from and captured to. Personal memories
            are read as well.
        budget: token budget for the memories. None: ``injection_budget`` in
            config.yaml.
        capture: save what the model says it learned, marked as inferred.
        plur_path: PLUR storage directory. None: ``PLUR_PATH``, then ``~/.plur``.

    Memories are added to the agent's system prompt for the task. When PLUR
    fails, a warning is logged and the crew goes on.
    """
    bridge = make_bridge(plur_path)

    def add_memories(context: LLMCallHookContext) -> None:
        # CrewAI keeps the messages for the whole task, so the first call is
        # enough. Calls without an executor are CrewAI's own, not an agent's.
        if context.executor is None or context.iterations:
            return
        block, _ = load_memories(bridge, _task(context), scope=scope, budget=budget)
        if block:
            roles = [m["role"] for m in context.messages]
            at = roles.index("system" if "system" in roles else "user")
            message = context.messages[at]
            context.messages[at] = {**message, "content": _append(message["content"], block)}

    def save_learnings(context: LLMCallHookContext) -> None:
        if context.executor is not None and context.response:
            save_inferred(
                bridge,
                context.response,
                source="crewai:plur_memory",
                rationale="Auto-extracted from a CrewAI agent's reply",
                scope=scope,
            )

    hooks = {point: get_scoped_hooks(point) for point in InterceptionPoint}
    hooks[InterceptionPoint.PRE_MODEL_CALL].append(add_memories)
    if capture:
        hooks[InterceptionPoint.POST_MODEL_CALL].append(save_learnings)
    with scoped_hooks(hooks):
        yield


def _task(context: LLMCallHookContext) -> str:
    """What the agent was asked: the task or, for ``Agent.kickoff``, the last user message."""
    if context.task is not None:
        return context.task.description
    content: Any = next((m["content"] for m in reversed(context.messages) if m["role"] == "user"), "")
    return content if isinstance(content, str) else "\n".join(p["text"] for p in content or [] if "text" in p)


def _append(content: Any, block: str) -> Any:
    return [*content, {"type": "text", "text": block}] if isinstance(content, list) else append_block(content, block)
