"""Pythonic client for PLUR memory."""
from __future__ import annotations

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
        return self._run(args, input=statement if on_stdin else None) or {}

    def recall(self, query: str, *, limit: int | None = None, include_replaced: bool = False,
               requester: str | None = None, roles: list[str] | None = None) -> list[dict]:
        """Fast lexical-only search. Returns engrams most relevant first.

        Use :meth:`recall_hybrid` for better quality at the cost of a slightly
        longer first call while the embedder model loads. ``include_replaced`` also
        returns memories a correction replaced, marked as such.
        """
        args = _with_query(["recall", "--fast", *_replaced(include_replaced), *_asking(requester, roles)], query, limit)
        res = self._run(args) or {}
        return res.get("results", [])

    def recall_hybrid(self, query: str, *, limit: int | None = None, include_replaced: bool = False,
               requester: str | None = None, roles: list[str] | None = None) -> list[dict]:
        """Hybrid search (BM25 + embeddings + RRF). Returns engrams most relevant first.

        Requires ``@plur-ai/cli`` >= 0.10.0. The first call may be slower while the
        BGE embedder model loads; subsequent calls are fast.
        """
        args = _with_query(["recall", *_replaced(include_replaced), *_asking(requester, roles)], query, limit)
        res = self._run(args, timeout=max(self.timeout, 30)) or {}
        return res.get("results", [])

    def inject(self, task: str, *, budget: int | None = None,
               requester: str | None = None, roles: list[str] | None = None) -> dict:
        """Select engrams relevant to a task within a token budget.

        Returns a dict with ``directives``/``constraints``/``consider`` strings
        plus ``count`` and ``tokens_used`` — the same payload the MCP server's
        ``plur_inject`` tool returns.
        """
        # The task is data (audit 1228-c): one that begins with "-" could be
        # read by the CLI as a flag (``--path=…`` would pick another store), so
        # it travels after ``--``. Every other task keeps its argv shape.
        flag_like = task.lstrip().startswith("-")
        args = ["inject"] if flag_like else ["inject", task]
        args += _asking(requester, roles)
        if budget is not None:
            args += ["--budget", str(budget)]
        if flag_like:
            args += ["--", task]
        return self._run(args, timeout=min(self.timeout, 15)) or {}

    def status(self) -> dict:
        """System health — engram/episode/pack counts and storage path."""
        return self._run(["status"]) or {}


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
