"""Pythonic client for PLUR memory."""
from __future__ import annotations

import json
from typing import Any, Iterable

from .bridge import run_json


class Plur:
    """A small, Pythonic interface to a local PLUR store.

    Every call shells out to the `@plur-ai/cli` (see :mod:`plur_ai.bridge` for
    resolution). PLUR keeps memory as plain YAML on disk; search is local and
    zero-cost.

    Args:
        path: storage directory (sets ``PLUR_PATH``). Defaults to ``~/.plur``.
        binary: explicit path to the `plur` executable. Otherwise resolved from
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
        on_stdin = statement.startswith("-")
        args = ["learn"] if on_stdin else ["learn", statement]
        if type:
            args += ["--type", type]
        if scope:
            args += ["--scope", scope]
        if domain:
            args += ["--domain", domain]
        if source:
            args += ["--source", source]
        if rationale:
            args += ["--rationale", rationale]
        if tags:
            args += ["--tags", ",".join(tags)]
        if claim_class:
            args += ["--claim-class", claim_class]
        if readers:
            args += ["--readers", readers]
        args += _hints(hints)
        return self._run(args, input=statement if on_stdin else None) or {}

    def recall(self, query: str, *, limit: int | None = None, include_replaced: bool = False,
               requester: str | None = None, roles: list[str] | None = None,
               hints: dict[str, Any] | None = None) -> list[dict]:
        """Fast lexical-only search. Returns engrams most relevant first.

        Use :meth:`recall_hybrid` for better quality at the cost of a slightly
        longer first call while the embedder model loads. ``include_replaced`` also
        returns memories a correction replaced, marked as such.
        """
        args = _with_query(["recall", "--fast", *_replaced(include_replaced), *_asking(requester, roles), *_hints(hints)], query, limit)
        res = self._run(args) or {}
        return res.get("results", [])

    def recall_hybrid(self, query: str, *, limit: int | None = None, include_replaced: bool = False,
               requester: str | None = None, roles: list[str] | None = None,
               hints: dict[str, Any] | None = None) -> list[dict]:
        """Hybrid search (BM25 + embeddings + RRF). Returns engrams most relevant first.

        Requires ``@plur-ai/cli`` >= 0.10.0. The first call may be slower while the
        BGE embedder model loads; subsequent calls are fast.
        """
        args = _with_query(["recall", *_replaced(include_replaced), *_asking(requester, roles), *_hints(hints)], query, limit)
        res = self._run(args, timeout=max(self.timeout, 30)) or {}
        return res.get("results", [])

    def inject(self, task: str, *, budget: int | None = None,
               requester: str | None = None, roles: list[str] | None = None,
               hints: dict[str, Any] | None = None) -> dict:
        """Select engrams relevant to a task within a token budget.

        Returns a dict with ``directives``/``constraints``/``consider`` strings
        plus ``count`` and ``tokens_used`` — the same payload the MCP server's
        ``plur_inject`` tool returns. ``extensions`` holds what installed
        extensions returned; ``hints`` are values passed to them.
        """
        # The task is data (audit 1228-c): one that begins with "-" could be
        # read by the CLI as a flag (``--path=…`` would pick another store), so
        # it travels after ``--``. Every other task keeps its argv shape.
        flag_like = task.lstrip().startswith("-")
        args = ["inject"] if flag_like else ["inject", task]
        args += _asking(requester, roles)
        if budget is not None:
            args += ["--budget", str(budget)]
        args += _hints(hints)
        if flag_like:
            args += ["--", task]
        return self._run(args, timeout=min(self.timeout, 15)) or {}

    @property
    def extensions(self) -> "Extensions":
        """The extensions installed in this PLUR."""
        return Extensions(self)

    def status(self) -> dict:
        """System health — engram/episode/pack counts and storage path."""
        return self._run(["status"]) or {}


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
        if name.startswith("-") or operation.startswith("-"):
            raise ValueError("an extension or operation name does not begin with '-'")
        return (self._client._run(["ext", name, operation, "--args", json.dumps(args or {})],
                                 timeout=max(self._client.timeout, timeout)) or {}).get("answer")


def _hints(hints: dict[str, Any] | None) -> list[str]:
    """``--hint key=value`` per hint. The CLI reads a value as JSON when it can,
    so text that looks like JSON ("3") is quoted to stay text."""
    out: list[str] = []
    for key, value in (hints or {}).items():
        if not key or key.startswith("-") or "=" in key:
            raise ValueError(f"not a usable hint name: {key!r}")
        text = json.dumps(value)
        if isinstance(value, str):
            try:
                json.loads(value)
            except ValueError:
                text = value
        out += ["--hint", f"{key}={text}"]
    return out


def _asking(requester: str | None, roles: list[str] | None) -> list[str]:
    """Who is asking, for memories that name their readers."""
    return (["--as", requester] if requester else []) + (["--roles", ",".join(roles)] if roles else [])


def _replaced(include: bool) -> list[str]:
    return ["--include-replaced"] if include else []


def _with_query(head: list[str], query: str, limit: int | None) -> list[str]:
    """Recall argv. A query is data (formal R2 follow-up): one that begins with
    ``-`` could be read as a flag, so it goes after ``--``, which ``plur recall``
    honours. Every other query keeps its original position."""
    tail = ["--limit", str(limit)] if limit is not None else []
    if query.lstrip().startswith("-"):
        return head + tail + ["--", query]
    return head + [query] + tail
