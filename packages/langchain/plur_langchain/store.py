"""PlurStore — a LangGraph store kept in PLUR.

An item is one memory whose text is::

    langgraph store item "<key>": {<value as JSON>} #<digest>

The digest covers the scope, the key and the value. PLUR treats two statements
as the same memory when they differ only in case and punctuation, and moves a
statement saved in two scopes to global; the digest keeps two different items
from being taken for one. It is also checked on every read, so a row that was
edited or moved to another scope is not returned as an item.

Keys are compared as whole strings over the full list of the namespace's rows
(``plur list``). Search decides only the order of results.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import operator
import re
import threading
from datetime import datetime, timezone
from typing import Any, Iterable, NamedTuple

from langgraph.store.base import (
    BaseStore,
    GetOp,
    InvalidNamespaceError,
    Item,
    ListNamespacesOp,
    Op,
    PutOp,
    Result,
    SearchItem,
    SearchOp,
)
from plur_ai import PlurError

from ._utils import make_bridge

_DOMAIN = "langgraph.store"
_PREFIX = "langgraph store item "
_LABEL = re.compile(r"[A-Za-z0-9_-]+")
_BASE_SCOPE = re.compile(r"project:[A-Za-z0-9_-]+([:/.][A-Za-z0-9_-]+)*")
# Not escaped by JSON, but line breaks to some readers of the CLI's output.
_LINE_BREAKS = {0x85: "\\u0085", 0x2028: "\\u2028", 0x2029: "\\u2029"}
_OPERATORS = {
    "$eq": operator.eq, "$ne": operator.ne, "$gt": operator.gt,
    "$gte": operator.ge, "$lt": operator.lt, "$lte": operator.le,
}


class PlurStoreError(PlurError):
    """The store cannot keep or find this item exactly."""


class _Row(NamedTuple):
    id: str
    scope: str
    key: str
    value: dict
    created_at: datetime
    updated_at: datetime


class PlurStore(BaseStore):
    """LangGraph ``BaseStore`` on this machine's PLUR memory.

    ``PlurStore("project:my-app")`` keeps namespace ``("memories", "alice")`` in
    the scope ``project:my-app:memories:alice``.

    - A namespace is exactly one scope. ``search`` does not descend into longer
      namespaces, unlike LangGraph's own stores.
    - Labels use letters, digits, ``_`` and ``-``. Anything else is refused, so
      two namespaces cannot end up in one scope.
    - The base is a ``project:`` scope: personal scopes are visible to every
      scoped recall. A namespace whose scope lives on a team server is refused.
    - A value must be JSON. ``ttl`` is not supported and ``index`` is ignored.
    """

    def __init__(self, scope: str, *, plur_path: str | None = None) -> None:
        if not _BASE_SCOPE.fullmatch(scope):
            raise ValueError(f'PlurStore needs a scope such as "project:my-app", got {scope!r}')
        self.scope = scope
        self._bridge = make_bridge(plur_path)
        self._write_lock = threading.Lock()
        self._server_scopes: set[str] | None = None

    def batch(self, ops: Iterable[Op]) -> list[Result]:
        return [self._run(op) for op in ops]

    async def abatch(self, ops: Iterable[Op]) -> list[Result]:
        return await asyncio.to_thread(self.batch, list(ops))

    def _run(self, op: Op) -> Result:
        if isinstance(op, GetOp):
            row = self._items(self._scope_of(op.namespace)).get(op.key)
            return row and self._item(Item, op.namespace, row)
        if isinstance(op, PutOp):
            with self._write_lock:
                return self._put(op)
        if isinstance(op, SearchOp):
            return self._search(op)
        if isinstance(op, ListNamespacesOp):
            return self._list_namespaces(op)
        raise TypeError(f"unknown store operation: {op!r}")

    # ── Scope and rows ───────────────────────────────────────────────────────

    def _scope_of(self, namespace: tuple[str, ...]) -> str:
        if not namespace or not all(isinstance(p, str) and _LABEL.fullmatch(p) for p in namespace):
            raise InvalidNamespaceError(
                f"PlurStore namespaces need one or more labels of letters, digits, _ and -, got {namespace!r}"
            )
        scope = ":".join((self.scope, *namespace))
        if self._server_scopes is None:
            self._server_scopes = self._bridge.server_scopes()
        if scope.lower() in self._server_scopes:
            raise PlurStoreError(
                f"{scope} is kept on a team server, where PlurStore cannot look up an exact key. "
                "Use another base scope."
            )
        return scope

    def _rows(self, scope: str) -> list[_Row]:
        """Every item the CLI lists for the scope, its sub-scopes included, oldest first."""
        parsed = (_parse(row) for row in self._bridge.list_rows(scope=scope, domain=_DOMAIN))
        return sorted((r for r in parsed if r), key=lambda r: _age(r.id))

    def _items(self, scope: str) -> dict[str, _Row]:
        """The items of exactly this scope. Two writers at once can leave two rows: the newest counts."""
        return {r.key: r for r in self._rows(scope) if r.scope == scope}

    @staticmethod
    def _item(kind: type, namespace: tuple[str, ...], row: _Row) -> Any:
        return kind(
            namespace=namespace, key=row.key, value=row.value, created_at=row.created_at, updated_at=row.updated_at
        )

    # ── Operations ───────────────────────────────────────────────────────────

    def _put(self, op: PutOp) -> None:
        if op.ttl is not None:
            raise NotImplementedError("PlurStore does not support ttl")
        scope = self._scope_of(op.namespace)
        statement = None if op.value is None else _statement(scope, op.key, op.value)
        old = [r for r in self._rows(scope) if r.scope == scope and r.key == op.key]
        keep = None
        if statement is not None:
            if old and _statement(scope, op.key, old[-1].value) == statement:
                keep = old[-1].id
            else:
                keep = self._save(scope, op.key, statement)
        for row in old:
            if row.id != keep:
                self._forget(scope, row.id)

    def _save(self, scope: str, key: str, statement: str) -> str:
        tag = "langgraph-key:" + hashlib.sha256(key.encode()).hexdigest()[:16]
        saved = self._bridge.learn(
            statement, scope=scope, domain=_DOMAIN, tags=[tag], source="langchain:PlurStore"
        )
        where = (saved.get("statement"), saved.get("scope"), saved.get("delivery", "local"))
        if where == (statement, scope, "local"):
            return saved["id"]
        if where[0] == statement and where[2] == "local":
            # PLUR moves text that looks like a secret out of a project scope.
            # The digest makes the statement this item's own, so it can go.
            self._bridge.forget_id(saved["id"])
            raise PlurStoreError(f"PLUR kept this value in {where[1]} instead of {scope}; the item was not stored")
        raise PlurStoreError(
            f"PLUR did not store this item as given in {scope} "
            f"(memory {saved.get('id')}, scope {where[1]}, delivery {where[2]})"
        )

    def _forget(self, scope: str, engram_id: str) -> None:
        try:
            self._bridge.forget_id(engram_id)
        except PlurError:
            # Another writer may have removed it first.
            if any(r.id == engram_id for r in self._rows(scope)):
                raise

    def _search(self, op: SearchOp) -> list[SearchItem]:
        scope = self._scope_of(op.namespace_prefix)
        listed = self._bridge.list_rows(scope=scope, domain=_DOMAIN)
        parsed = sorted((r for r in map(_parse, listed) if r and r.scope == scope), key=lambda r: _age(r.id))
        rows = list({r.key: r for r in parsed}.values())
        if rows and op.query and op.query.strip():
            # A limit of everything the filters let through: rows of other
            # scopes in the answer cannot push this namespace's rows out.
            found = self._bridge.recall_scoped(op.query, scope=scope, domain=_DOMAIN, limit=len(listed))
            by_id = {r.id: r for r in rows}
            rows = [by_id[hit["id"]] for hit in found.get("results") or [] if hit.get("id") in by_id]
        rows = [r for r in rows if _matches(r.value, op.filter or {})]
        return [self._item(SearchItem, op.namespace_prefix, r) for r in rows[op.offset : op.offset + op.limit]]

    def _list_namespaces(self, op: ListNamespacesOp) -> list[tuple[str, ...]]:
        start = self.scope + ":"
        names = {tuple(r.scope[len(start) :].split(":")) for r in self._rows(self.scope) if r.scope.startswith(start)}
        for condition in op.match_conditions or ():
            names = {n for n in names if _path_matches(n, condition.match_type, tuple(condition.path))}
        return sorted({n[: op.max_depth] for n in names})[op.offset : op.offset + op.limit]


def _dump(value: Any, **options: Any) -> str:
    return json.dumps(value, ensure_ascii=False, allow_nan=False, **options)


def _digest(scope: str, key: str, value: Any) -> str:
    return hashlib.sha256(_dump([scope, key, value], sort_keys=True).encode()).hexdigest()[:16]


def _statement(scope: str, key: str, value: Any) -> str:
    value = json.loads(_dump(value))
    return f"{_PREFIX}{_dump(key)}: {_dump(value)} #{_digest(scope, key, value)}".translate(_LINE_BREAKS)


def _parse(row: dict) -> _Row | None:
    """The item in a memory, or None when the memory is not an intact item of its scope."""
    text, scope = row.get("statement"), row.get("scope")
    if not isinstance(text, str) or not isinstance(scope, str) or not text.startswith(_PREFIX):
        return None
    decoder = json.JSONDecoder()
    try:
        key, end = decoder.raw_decode(text, len(_PREFIX))
        if text[end : end + 2] != ": ":
            return None
        value, end = decoder.raw_decode(text, end + 2)
        if not isinstance(key, str) or not isinstance(value, dict) or text[end:] != f" #{_digest(scope, key, value)}":
            return None
    except ValueError:
        return None
    created = _time(row.get("created_at")) or _id_date(row["id"])
    return _Row(row["id"], scope, key, value, created, _time(row.get("updated_at")) or created)


def _time(value: Any) -> datetime | None:
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (AttributeError, ValueError):
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _age(engram_id: str) -> tuple[int, ...]:
    """Sort key for ids such as ENG-2026-12-06-001: the day, then the number within it."""
    match = re.search(r"(\d{4})-?(\d\d)-?(\d\d)-(\d+)", engram_id)
    return tuple(int(n) for n in match.groups()) if match else (0,)


def _id_date(engram_id: str) -> datetime:
    """The CLI's lists carry no times yet, so an item's time is the day in its id."""
    try:
        return datetime(*_age(engram_id)[:3], tzinfo=timezone.utc)
    except (TypeError, ValueError):
        return datetime.fromtimestamp(0, timezone.utc)


def _matches(value: dict, wanted: dict[str, Any]) -> bool:
    return all(_compare(value.get(name), expected) for name, expected in wanted.items())


def _compare(actual: Any, expected: Any) -> bool:
    if not (isinstance(expected, dict) and any(str(k).startswith("$") for k in expected)):
        return actual == expected
    for name, operand in expected.items():
        if name not in _OPERATORS:
            raise ValueError(f"unsupported filter operator: {name}")
        try:
            if not _OPERATORS[name](actual, operand):
                return False
        except TypeError:  # a missing field, or two kinds of value
            return False
    return True


def _path_matches(name: tuple[str, ...], kind: str, path: tuple[str, ...]) -> bool:
    if len(path) > len(name):
        return False
    part = name[: len(path)] if kind == "prefix" else name[len(name) - len(path) :]
    return all(want in ("*", have) for want, have in zip(path, part))
