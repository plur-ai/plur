"""plur-langchain — PLUR memory for LangChain 1.x.

- ``PlurMiddleware``: loads memories before each model call of an agent.
- ``create_plur_tools``: recall, learn and feedback as tools.
- ``PlurStore``: a LangGraph ``BaseStore``.
- ``PlurRetriever``: memories as documents.
- ``PlurChatMessageHistory``: for ``RunnableWithMessageHistory``.
"""
from __future__ import annotations

from .chat_history import PlurChatMessageHistory
from .middleware import PlurMiddleware
from .retriever import PlurRetriever
from .store import PlurStore, PlurStoreError
from .tools import create_plur_tools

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
