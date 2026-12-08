"""PLUR recall, learn and feedback as LangChain tools."""
from __future__ import annotations

from functools import wraps
from typing import Any, Callable, Literal, Optional

from langchain_core.tools import BaseTool, StructuredTool, ToolException
from plur_ai import PlurError

from ._client import injection_id as read_injection_id
from ._utils import make_bridge, memory_block


def create_plur_tools(scope: str | None = None, plur_path: str | None = None, limit: int = 5) -> list[BaseTool]:
    """Return the tools ``plur_recall``, ``plur_learn`` and ``plur_feedback``.

    ``scope`` applies to recall and learn. It is yours to set: no tool has a
    scope argument, so the model cannot choose another one.
    """
    bridge = make_bridge(plur_path)

    def plur_recall(query: str) -> str:
        """Search saved memories: corrections, preferences and facts from earlier sessions."""
        if not query.strip():
            raise ValueError("the query is empty")
        payload = bridge.recall_scoped(query, scope=scope, limit=limit)
        rows = payload.get("results") or []
        if not rows:
            return "No matching memories."
        text = "\n".join(f"[{r['id']}] {' '.join(r['statement'].split())}\n  Scope: {r['scope']}" for r in rows)
        return memory_block(text, read_injection_id(payload))

    def plur_learn(statement: str) -> str:
        """Save one lasting correction, preference or fact, as a full sentence."""
        if not statement.strip():
            raise ValueError("the statement is empty")
        row = bridge.learn(statement, scope=scope, source="langchain:plur_learn")
        return f"Saved as {row.get('id')} (scope: {row.get('scope')})."

    def plur_feedback(
        engram_id: str,
        signal: Literal["positive", "negative", "neutral"],
        injection_id: Optional[str] = None,
    ) -> str:
        """Rate a memory that helped (positive) or was wrong (negative).

        engram_id is the id in brackets, such as ENG-2026-01-31-001. Pass
        injection_id when the memories came with one.
        """
        bridge.rate(engram_id, signal, injection_id)
        return f"Recorded: {signal} for {engram_id}."

    return [_tool(f) for f in (plur_recall, plur_learn, plur_feedback)]


def _tool(func: Callable[..., str]) -> BaseTool:
    @wraps(func)
    def run(*args: Any, **kwargs: Any) -> str:
        try:
            return func(*args, **kwargs)
        except (PlurError, ValueError) as exc:
            # The model is told, and the agent goes on.
            raise ToolException(f"PLUR error: {exc}") from exc

    return StructuredTool.from_function(run, name=func.__name__, handle_tool_error=True)
