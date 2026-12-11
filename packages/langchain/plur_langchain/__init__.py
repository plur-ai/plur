"""plur-langchain — PLUR memory for LangChain 1.x.

- ``PlurMiddleware``: loads memories before each model call of an agent.
- ``create_plur_tools``: recall, learn and feedback as tools.
- ``PlurStore``: a LangGraph ``BaseStore``.
- ``PlurRetriever``: memories as documents.
- ``PlurChatMessageHistory``: for ``RunnableWithMessageHistory``.
"""
from __future__ import annotations

import importlib
from typing import Any

__version__ = "0.25.0"
__all__ = [
    "PlurChatMessageHistory",
    "PlurMiddleware",
    "PlurRetriever",
    "PlurStore",
    "PlurStoreError",
    "create_plur_tools",
    "__version__",
]

_LAZY_EXPORTS: dict[str, tuple[str, str]] = {
    "PlurChatMessageHistory": (".chat_history", "PlurChatMessageHistory"),
    "PlurMiddleware": (".middleware", "PlurMiddleware"),
    "PlurRetriever": (".retriever", "PlurRetriever"),
    "PlurStore": (".store", "PlurStore"),
    "PlurStoreError": (".store", "PlurStoreError"),
    "create_plur_tools": (".tools", "create_plur_tools"),
}


def __getattr__(name: str) -> Any:
    target = _LAZY_EXPORTS.get(name)
    if target is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    module_name, attr_name = target
    mod = importlib.import_module(module_name, __name__)
    value = getattr(mod, attr_name)
    globals()[name] = value
    return value
