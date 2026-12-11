"""Pythonic client for PLUR memory."""
from __future__ import annotations

import json
from typing import Any, Iterable

from .bridge import PlurError, _hints, run_json


class Plur:
    """A small, Pythonic interface to a local PLUR store.

    Every call shells out to the ``@plur-ai/cli`` (see :mod:`plur_ai.bridge` for
    resolution). PLUR keeps memory as plain YAML on disk; search is local and
    zero-cost.

    Args:
        path: storage directory (sets ``PLUR_PATH``). Defaults to ``~/.plur``.
        binary: explicit path to the ``plur`` executable. Otherwise resolved from
            ``PLUR_CLI``, ``PATH``, or an ``npx @plur-ai/cli`` fallback.
        timeout: default per-call timeout in seconds.
    """

    def __init__(
        self,
        path: str | None = None,
        binary: str | None = None,
        timeout: float = 30,
    ) -> None:
        self.path = path
        self.binary = binary
        self.timeout = timeout

    def _run(
        self, args: list[str], *, timeout: float | None = None, input: str | None = None
    ) -> Any:
        return run_json(
            args, binary=self.binary, path=self.path,
            timeout=self.timeout if timeout is None else timeout,
            input=input,
        )

    def learn(
        self,
        statement: str,
        *,
        type: str | None = None,
        scope: str | None = None,
        domain: str | None = None,
        tags: Iterable[str] | None = None,
        source: str | None = None,
        rationale: str | None = None,
        claim_class: str | None = None,
        hints: dict[str, Any] | None = None,
        readers: str | None = None,
    ) -> dict:
        """Store a correction, preference, or convention. Returns the engram.

        ``claim_class="inferred"`` marks a harvested statement (injection-checked).

        The statement is stored verbatim. One that starts with ``-`` (for example
        ``"--dry-run is required"``) is sent on stdin: in argv the CLI would read
        it as a flag.
        """
        on_stdin = statement.lstrip().startswith("-")
        args = ["learn"] if on_stdin else ["learn", statement]
        args += _opt("--type", type) + _opt("--scope", scope) + _opt("--domain", domain)
        args += _opt("--source", source) + _opt("--rationale", rationale)
        if tags:
            args += ["--tags", ",".join(tags)]
        args += _opt("--claim-class", claim_class) + _opt("--readers", readers)
        args += _hints(hints)
        return _as_dict(self._run(args, input=statement if on_stdin else None))

    def recall_raw(
        self,
        query: str,
        *,
        scope: str | None = None,
        domain: str | None = None,
        limit: int | None = None,
        fast: bool = False,
        include_replaced: bool = False,
        requester: str | None = None,
        roles: list[str] | None = None,
        hints: dict[str, Any] | None = None,
        timeout: float | None = None,
    ) -> dict:
        """Search and return the full CLI payload (``results``, ``injection_id``, etc.)."""
        head = [
            "recall",
            *(["--fast"] if fast else []),
            *_opt("--scope", scope),
            *_opt("--domain", domain),
            *_replaced(include_replaced),
            *_asking(requester, roles),
            *_hints(hints),
        ]
        return _as_dict(self._run(_with_text(head, query, _opt("--limit", limit)), timeout=timeout))

    def recall(
        self,
        query: str,
        *,
        scope: str | None = None,
        domain: str | None = None,
        limit: int | None = None,
        include_replaced: bool = False,
        requester: str | None = None,
        roles: list[str] | None = None,
        hints: dict[str, Any] | None = None,
    ) -> list[dict]:
        """Fast lexical-only search. Returns engrams most relevant first.

        Use :meth:`recall_hybrid` for better quality at the cost of a slightly
        longer first call while the embedder model loads. ``include_replaced`` also
        returns memories a correction replaced, marked as such.
        """
        res = self.recall_raw(
            query,
            scope=scope,
            domain=domain,
            limit=limit,
            fast=True,
            include_replaced=include_replaced,
            requester=requester,
            roles=roles,
            hints=hints,
        )
        return res.get("results", [])

    def recall_hybrid(
        self,
        query: str,
        *,
        scope: str | None = None,
        domain: str | None = None,
        limit: int | None = None,
        include_replaced: bool = False,
        requester: str | None = None,
        roles: list[str] | None = None,
        hints: dict[str, Any] | None = None,
    ) -> list[dict]:
        """Hybrid search (BM25 + embeddings + RRF). Returns engrams most relevant first."""
        res = self.recall_raw(
            query,
            scope=scope,
            domain=domain,
            limit=limit,
            fast=False,
            include_replaced=include_replaced,
            requester=requester,
            roles=roles,
            hints=hints,
            timeout=max(self.timeout, 30),
        )
        return res.get("results", [])

    def inject(
        self,
        task: str,
        *,
        scope: str | None = None,
        budget: int | None = None,
        with_default_protocol: bool = True,
        requester: str | None = None,
        roles: list[str] | None = None,
        hints: dict[str, Any] | None = None,
    ) -> dict:
        """Select engrams relevant to a task within a token budget.

        Returns a dict with ``directives``/``constraints``/``consider`` strings
        plus ``count`` and ``tokens_used`` — the same payload the MCP server's
        ``plur_inject`` tool returns. ``extensions`` holds what installed
        extensions returned; ``hints`` are values passed to them.
        """
        flags = [
            *([] if with_default_protocol else ["--no-with-default-protocol"]),
            *_opt("--scope", scope),
            *_opt("--budget", budget),
            *_asking(requester, roles),
            *_hints(hints),
        ]
        return _as_dict(self._run(_with_text(["inject"], task, flags), timeout=min(self.timeout, 15)))

    def list(
        self,
        *,
        scope: str | None = None,
        domain: str | None = None,
        type: str | None = None,
        limit: int | None = None,
        meta: bool = False,
    ) -> list[dict]:
        """Return active engrams matching optional filters. Not ranked or truncated."""
        args = [
            "list",
            *_opt("--scope", scope),
            *_opt("--domain", domain),
            *_opt("--type", type),
            *_opt("--limit", limit),
            *(["--meta"] if meta else []),
        ]
        payload = self._run(args)
        rows = payload.get("engrams") if isinstance(payload, dict) else None
        if not isinstance(rows, list):
            raise PlurError("plur list did not return a list of memories")
        return rows

    def forget(
        self,
        target: str,
        *,
        reason: str | None = None,
        scope: str | None = None,
        search: bool = False,
    ) -> dict:
        """Retire a memory by id (default) or search query."""
        flags = [
            *(["--search"] if search else []),
            *_opt("--reason", reason),
            *_opt("--scope", scope),
        ]
        return _as_dict(self._run(_with_text(["forget"], target, flags)))

    def feedback(
        self,
        engram_id: str | None = None,
        signal: str | None = None,
        *,
        batch: list[tuple[str, str]] | None = None,
        injection_id: str | None = None,
        source: str | None = None,
        hints: dict[str, Any] | None = None,
    ) -> dict:
        """Rate one memory, or a batch of ``(id, signal)`` pairs."""
        if batch:
            args = ["feedback", "--batch", json.dumps([{"id": eid, "signal": sig} for eid, sig in batch])]
        elif engram_id and signal:
            args = ["feedback", engram_id, signal]
        else:
            raise ValueError("feedback() requires engram_id and signal, or batch")
        args += _opt("--injection-id", injection_id) + _opt("--source", source) + _hints(hints)
        return _as_dict(self._run(args))

    def stores_list(self) -> list[dict]:
        """List configured knowledge stores."""
        return _as_dict(self._run(["stores", "list"])).get("stores") or []

    @property
    def extensions(self) -> "Extensions":
        """The extensions installed in this PLUR."""
        return Extensions(self)

    def status(self) -> dict:
        """System health — engram/episode/pack counts and storage path."""
        return _as_dict(self._run(["status"]))


class Extensions:
    """``client.extensions``: what is installed, its health, and its operations."""

    def __init__(self, client: Any) -> None:
        self._client = client

    def list(self) -> "list[dict]":
        return (self._client._run(["extensions", "list"]) or {}).get("extensions", [])

    def doctor(self) -> dict:
        return self._client._run(["extensions", "doctor"], timeout=max(self._client.timeout, 30)) or {}

    def call(self, name: str, operation: str, args: "dict[str, Any] | None" = None,
             timeout: float = 30) -> Any:
        """Ask an extension to do something it offers; returns its answer."""
        if name.lstrip().startswith("-") or operation.lstrip().startswith("-"):
            raise ValueError("an extension or operation name does not begin with '-'")
        return (self._client._run(["ext", name, operation, "--args", json.dumps(args or {})],
                                 timeout=max(self._client.timeout, timeout)) or {}).get("answer")


def _opt(name: str, value: Any) -> list[str]:
    return [] if value is None else [name, str(value)]


def _with_text(head: list[str], text: str, tail: list[str]) -> list[str]:
    """Argv for a command that takes free text (a query, a task, a forget target).

    Text is data: when it begins with ``-`` the CLI could read it as a flag, so it
    goes last, after ``--``. Any other text stays between ``head`` and ``tail``,
    the argv a ``plur`` from before ``--`` was honoured reads as well.
    """
    if text.lstrip().startswith("-"):
        return head + tail + ["--", text]
    return head + [text] + tail


def _as_dict(payload: Any) -> dict:
    return payload if isinstance(payload, dict) else {}


def _asking(requester: str | None, roles: list[str] | None) -> list[str]:
    """Who is asking, for memories that name their readers."""
    return (["--as", requester] if requester else []) + (["--roles", ",".join(roles)] if roles else [])


def _replaced(include: bool) -> list[str]:
    return ["--include-replaced"] if include else []
