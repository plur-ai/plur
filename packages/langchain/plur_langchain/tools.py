"""PLUR recall, learn and feedback as LangChain tools."""
from __future__ import annotations

from functools import wraps
from typing import Any, Callable

from langchain_core.tools import BaseTool, StructuredTool, ToolException
from plur_ai import PlurError
from plur_ai.adapter import tool_functions


def create_plur_tools(scope: str | None = None, plur_path: str | None = None, limit: int = 5) -> list[BaseTool]:
    """Return the tools ``plur_recall``, ``plur_learn`` and ``plur_feedback``.

    ``scope`` applies to recall and learn. It is yours to set: no tool has a
    scope argument, so the model cannot choose another one.
    """
    return [_tool(f) for f in tool_functions("langchain", scope, plur_path, limit)]


def _tool(func: Callable[..., str]) -> BaseTool:
    @wraps(func)
    def run(*args: Any, **kwargs: Any) -> str:
        try:
            return func(*args, **kwargs)
        except (PlurError, ValueError) as exc:
            # The model is told, and the agent goes on.
            raise ToolException(f"PLUR error: {exc}") from exc

    return StructuredTool.from_function(run, name=func.__name__, handle_tool_error=True)
