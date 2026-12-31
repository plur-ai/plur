"""PlurRetriever — PLUR recall as a LangChain retriever."""
from __future__ import annotations

from typing import Optional

from langchain_core.callbacks import CallbackManagerForRetrieverRun
from langchain_core.documents import Document
from langchain_core.retrievers import BaseRetriever
from plur_ai.adapter import read_injection_id

from ._utils import make_bridge


class PlurRetriever(BaseRetriever):
    """Returns memories as documents, best match first.

    ``scope`` works as in ``plur recall --scope``: that scope and the scopes
    under it, your personal memories, and the stores you have configured. Each
    document's metadata names the scope it came from.
    """

    scope: Optional[str] = None
    domain: Optional[str] = None
    k: int = 5
    plur_path: Optional[str] = None

    def _get_relevant_documents(self, query: str, *, run_manager: CallbackManagerForRetrieverRun) -> list[Document]:
        if not query.strip():
            return []
        payload = make_bridge(self.plur_path).recall_scoped(
            query, scope=self.scope, domain=self.domain, limit=self.k
        )
        shared = {"injection_id": i} if (i := read_injection_id(payload)) else {}
        return [
            Document(
                id=row["id"],
                page_content=row["statement"],
                metadata={**{k: row.get(k) for k in ("id", "scope", "type", "domain", "strength")}, **shared},
            )
            for row in payload.get("results") or []
        ]
