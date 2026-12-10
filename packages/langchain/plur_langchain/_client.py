"""Thin LangChain-facing wrapper over ``plur_ai.Plur`` plus optional JSON readers."""
from __future__ import annotations

import re
from typing import Any

from plur_ai import Plur, PlurError

_ENGRAM_ID = re.compile(r"(ENG|ABS|META)-[\w.-]+")
_INJECTION_ID = re.compile(r"\w[\w.:-]*")


class PlurClient(Plur):
    """``Plur`` with LangChain-specific validation and scoped convenience methods."""

    def inject_scoped(self, task: str, *, scope: str | None = None, budget: int | None = None) -> dict:
        """Memories for a task, without the CLI's text asking the model to report learnings."""
        return self.inject(task, scope=scope, budget=budget, with_default_protocol=False)

    def recall_scoped(
        self, query: str, *, scope: str | None = None, domain: str | None = None, limit: int | None = None
    ) -> dict:
        """The whole recall payload: ``results`` and, when the CLI sends it, ``injection_id``."""
        return self.recall_raw(query, scope=scope, domain=domain, limit=limit)

    def list_rows(self, *, scope: str, domain: str) -> list[dict]:
        """Every active memory the filters let through. Not a search: nothing is ranked or cut."""
        return self.list(scope=scope, domain=domain)

    def server_scopes(self) -> set[str]:
        """Scopes kept on a team server, lower case."""
        return {str(s.get("scope", "")).lower() for s in self.stores_list() if s.get("url")}

    def forget_id(self, engram_id: str) -> None:
        """Retire one memory of this machine by its id."""
        if not _ENGRAM_ID.fullmatch(engram_id):
            # Anything else would make `plur forget` search by text.
            raise ValueError(f"not a memory id: {engram_id!r}")
        self.forget(engram_id, scope="primary")

    def rate(self, engram_id: str, signal: str, injection_id: str | None = None) -> dict:
        """Rate one memory, for the injection it came from when that is known."""
        if not _ENGRAM_ID.fullmatch(engram_id):
            raise ValueError(f"not a memory id: {engram_id!r}")
        if injection_id and not _INJECTION_ID.fullmatch(injection_id):
            raise ValueError(f"not an injection id: {injection_id!r}")
        try:
            return self.feedback(engram_id, signal, injection_id=injection_id)
        except PlurError as exc:
            # A CLI from before injection ids does not know the flag and records nothing.
            if not injection_id or "--injection-id" not in str(exc) or "Unrecognised flag" not in str(exc):
                raise
            return self.feedback(engram_id, signal)


def _as_dict(payload: Any) -> dict:
    return payload if isinstance(payload, dict) else {}


def injection_id(payload: dict) -> str | None:
    """``injection_id`` of an inject or recall payload; None when the CLI sends none."""
    value = payload.get("injection_id")
    return value if isinstance(value, str) and _INJECTION_ID.fullmatch(value) else None


def router_tier(payload: dict) -> str | None:
    """``extensions["plur-router"]["tier"]``; None when there is no such answer."""
    advice = _as_dict(_as_dict(payload.get("extensions")).get("plur-router"))
    tier = advice.get("tier")
    return tier if isinstance(tier, str) else None
