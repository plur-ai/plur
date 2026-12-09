"""Thin bridge to the PLUR CLI binary for Hermes Agent.

Builds on ``plur_ai.bridge``'s canonical stdlib process-group runner, hint
encoder, and folder-off parsing, adding Hermes-specific lock/timeout retry,
LRU+TTL dedup caching, operator-scope pinning, and full CLI command coverage.
"""
from __future__ import annotations

import json
import logging
import os
import random
import re
import shutil
import subprocess
import time
from collections import OrderedDict
from typing import Any

from plur_ai.bridge import (
    PlurError,
    PlurMemoryOffError as _CoreMemoryOffError,
    PlurNotInstalledError,
    _flag_value as _core_flag_value,
    _hints,  # noqa: F401
    _kill_process_group,  # noqa: F401
    _memory_off as _core_memory_off,
    _run_in_process_group,  # noqa: F401
)

logger = logging.getLogger("plur_hermes.bridge")

# npx-fallback CLI pin. release.sh rewrites this alongside pyproject.toml, and
# check_version_sync.py enforces pin >= the published @plur-ai/cli.
_NPX_CLI_VERSION = "0.24.1"

_DEFAULT_DEDUP_CACHE_SIZE = 256
# TTL (seconds) on dedup-cache entries — bounds staleness across long-lived
# Hermes sessions so external forgets/edits become visible. Deadlines are
# anchored at write time; ttl <= 0 disables expiry.
_DEFAULT_DEDUP_CACHE_TTL = 300.0
_DEFAULT_TIMEOUT = 30
_DEFAULT_INJECT_TIMEOUT = 5
_DEFAULT_RETRIES = 3
_RETRY_DELAYS = (5, 15, 30)

_SAFE_RESPONSE: dict = {"results": [], "count": 0, "injected_ids": []}

_NOT_FOUND_MSG = (
    f"PLUR CLI not found. Install: npm install -g @plur-ai/cli@{_NPX_CLI_VERSION}"
)

# Outer retry on lock-acquisition failures (CLI itself retries O_EXCL 5x).
_LOCK_FAILURE_PATTERNS = (
    re.compile(r"[Ff]ailed to acquire lock"),
    re.compile(r"[Cc]ould not acquire .*lock"),
    re.compile(r"[Ll]ock acquisition (?:failed|timed out)"),
)
_LOCK_RETRY_DELAYS = (1.0, 2.0, 4.0)
_LOCK_JITTER_FRACTION = 0.5


def _is_lock_failure(text: str) -> bool:
    """Detect lock-acquisition failures across known CLI phrasings."""
    return any(p.search(text) for p in _LOCK_FAILURE_PATTERNS)


def _jittered_delay(base: float) -> float:
    """Backoff delay with ±_LOCK_JITTER_FRACTION randomization."""
    fuzz = base * _LOCK_JITTER_FRACTION
    return base + random.uniform(-fuzz, fuzz)


def _extract_cli_error_message(stderr: str, stdout: str) -> str:
    """Pull a clean error message from CLI output, preferring structured JSON stdout."""
    stdout_text = (stdout or "").strip()
    stderr_text = (stderr or "").strip()

    if stdout_text.startswith("{"):
        try:
            parsed = json.loads(stdout_text)
            if isinstance(parsed, dict) and "error" in parsed:
                err_val = parsed["error"]
                return "" if err_val is None else str(err_val)
        except json.JSONDecodeError:
            pass

    return stderr_text or stdout_text


class PlurBridgeError(PlurError):
    """Raised when CLI call fails."""


class PlurNotFoundError(PlurBridgeError, PlurNotInstalledError):
    """Raised when plur CLI binary cannot be found."""


class PlurMemoryOffError(PlurBridgeError, _CoreMemoryOffError):
    """Memory is off in the folder the CLI ran in, so it did nothing (not a failure).

    ``code`` is the CLI's: ``folder-off``, ``folder-undecided``,
    ``folder-map-unreadable`` or ``folder-unresolved``.
    """


class PlurLockError(PlurBridgeError):
    """Raised when the CLI cannot acquire the engram-store write lock."""


def _flag_value(name: str, value: str) -> str:
    """Refuse a flag value the CLI would parse as a flag (e.g. ``--path=/x``)."""
    return _core_flag_value(name, value, error_cls=PlurBridgeError)


def _memory_off(stdout: str | None) -> "PlurMemoryOffError | None":
    """The CLI's folder refusal (``{"success": false, "code": "folder-…"}``), or None."""
    return _core_memory_off(stdout, error_cls=PlurMemoryOffError)  # type: ignore[return-value]


class PlurBridge:
    """Manages subprocess calls to the plur CLI."""

    def __init__(self, plur_path: str | None = None,
                 dedup_cache_size: int = _DEFAULT_DEDUP_CACHE_SIZE,
                 dedup_cache_ttl: float | None = None):
        self._binary: str | None = None
        self._plur_path = plur_path or os.environ.get("PLUR_PATH")
        self._dedup_cache_size = max(0, dedup_cache_size)
        if dedup_cache_ttl is None:
            try:
                dedup_cache_ttl = float(
                    os.environ.get("PLUR_BRIDGE_DEDUP_TTL", str(_DEFAULT_DEDUP_CACHE_TTL)))
            except ValueError:
                dedup_cache_ttl = _DEFAULT_DEDUP_CACHE_TTL
        self._dedup_cache_ttl = dedup_cache_ttl
        self._dedup_cache: "OrderedDict[str, tuple[dict, float | None]]" = OrderedDict()
        self._timeout = int(os.environ.get("PLUR_BRIDGE_TIMEOUT", str(_DEFAULT_TIMEOUT)))
        self._inject_timeout = int(os.environ.get("PLUR_BRIDGE_INJECT_TIMEOUT", str(_DEFAULT_INJECT_TIMEOUT)))
        self._retry_enabled = os.environ.get("PLUR_BRIDGE_RETRY", "true").lower() != "false"
        # Operator default scope (#2003), pinned once at bridge construction.
        raw_scope = os.environ.get("PLUR_SCOPE")
        self._operator_scope: str | None = raw_scope.strip() if raw_scope and raw_scope.strip() else None

    @property
    def operator_scope(self) -> str | None:
        """The PLUR_SCOPE value read when this bridge started, or None."""
        return self._operator_scope

    def _child_env(self) -> dict[str, str]:
        """The CLI's environment: the current one with PLUR_SCOPE pinned to the start-time value."""
        env = dict(os.environ)
        env.pop("PLUR_SCOPE", None)
        if self._operator_scope is not None:
            env["PLUR_SCOPE"] = self._operator_scope
        return env

    @staticmethod
    def _cache_key(normalized: str, scope: str | None) -> str:
        """Scope-aware dedup cache key (formal R2 #5)."""
        return normalized if scope is None else f"{scope}\x1f{normalized}"

    def _cache_clear(self) -> None:
        self._dedup_cache.clear()

    def _cache_get(self, normalized: str) -> dict | None:
        if self._dedup_cache_size == 0 or not normalized:
            return None
        if normalized not in self._dedup_cache:
            return None
        entry, expires_at = self._dedup_cache[normalized]
        if expires_at is not None and time.monotonic() >= expires_at:
            del self._dedup_cache[normalized]
            return None
        self._dedup_cache.move_to_end(normalized)
        return entry

    def _cache_put(self, normalized: str, value: dict) -> None:
        if self._dedup_cache_size == 0 or not normalized:
            return
        expires_at = (
            time.monotonic() + self._dedup_cache_ttl
            if self._dedup_cache_ttl > 0 else None
        )
        if normalized in self._dedup_cache:
            self._dedup_cache.move_to_end(normalized)
            self._dedup_cache[normalized] = (value, expires_at)
            return
        self._dedup_cache[normalized] = (value, expires_at)
        while len(self._dedup_cache) > self._dedup_cache_size:
            self._dedup_cache.popitem(last=False)

    def _find_binary(self) -> str:
        if self._binary:
            return self._binary

        found = shutil.which("plur")
        if found:
            self._binary = found
            return found

        for path in [
            os.path.expanduser("~/.bun/bin/plur"),
            "/usr/local/bin/plur",
            os.path.expanduser("~/.npm-global/bin/plur"),
        ]:
            if os.path.isfile(path) and os.access(path, os.X_OK):
                self._binary = path
                return path

        npx = shutil.which("npx")
        if npx:
            self._binary = f"npx:@plur-ai/cli@{_NPX_CLI_VERSION}"
            return self._binary

        raise PlurNotFoundError(_NOT_FOUND_MSG)

    def call(self, command: str, args: list[str] | None = None,
             timeout: int | None = None, retries: int = _DEFAULT_RETRIES,
             stdin: str | None = None) -> dict[str, Any]:
        binary = self._find_binary()
        args = args or []
        effective_timeout = timeout if timeout is not None else self._timeout
        effective_retries = retries if self._retry_enabled else 0

        head = ["--json"] + (["--path", self._plur_path] if self._plur_path else [])
        if binary.startswith("npx:"):
            package = binary.split(":", 1)[1]
            cmd = ["npx", "-y", package, command] + head + args
        else:
            cmd = [binary, command] + head + args

        for timeout_attempt in range(effective_retries + 1):
            try:
                return self._call_with_lock_retry(cmd, command, effective_timeout, stdin)
            except subprocess.TimeoutExpired:
                if timeout_attempt < effective_retries:
                    delay = _RETRY_DELAYS[min(timeout_attempt, len(_RETRY_DELAYS) - 1)]
                    logger.warning(
                        "PLUR CLI timed out (attempt %d/%d): plur %s — retrying in %ds",
                        timeout_attempt + 1, effective_retries + 1, command, delay,
                    )
                    time.sleep(delay)
                    continue
                logger.warning(
                    "PLUR CLI timed out after %d attempt(s): plur %s — returning safe fallback",
                    effective_retries + 1, command,
                )
                return _SAFE_RESPONSE.copy()
            except FileNotFoundError:
                raise PlurNotFoundError(_NOT_FOUND_MSG)

    def _call_with_lock_retry(self, cmd: list[str], command: str, timeout: int,
                              stdin: str | None = None) -> dict[str, Any]:
        try:
            return self._invoke_cli(cmd, command, timeout, stdin)
        except PlurLockError as e:
            if not self._retry_enabled:
                raise
            last_lock_error: PlurLockError = e

        for attempt, base_delay in enumerate(_LOCK_RETRY_DELAYS, start=1):
            delay = _jittered_delay(base_delay)
            logger.warning(
                "plur %s: lock contended, retrying in %.1fs (retry %d/%d)",
                command, delay, attempt, len(_LOCK_RETRY_DELAYS),
            )
            time.sleep(delay)
            try:
                result = self._invoke_cli(cmd, command, timeout, stdin)
                logger.info("plur %s: succeeded on retry #%d", command, attempt)
                return result
            except PlurLockError as e:
                last_lock_error = e

        raise last_lock_error

    def _invoke_cli(self, cmd: list[str], command: str, timeout: int,
                    stdin: str | None = None) -> dict[str, Any]:
        env = self._child_env()
        result = (_run_in_process_group(cmd, timeout, input=stdin, env=env) if stdin is not None
                  else _run_in_process_group(cmd, timeout, env=env))

        if result.returncode == 2:
            return json.loads(result.stdout) if result.stdout.strip() else {"results": [], "count": 0}

        if result.returncode != 0:
            off = _memory_off(result.stdout)
            if off is not None:
                raise off
            error_text = (result.stderr or "") + (result.stdout or "")
            clean_msg = _extract_cli_error_message(result.stderr, result.stdout)
            if _is_lock_failure(error_text):
                raise PlurLockError(
                    f"CLI could not acquire engram-store lock (plur {command}): {clean_msg}"
                )
            raise PlurBridgeError(
                f"CLI error (exit {result.returncode}): {clean_msg}"
            )

        try:
            return json.loads(result.stdout)
        except json.JSONDecodeError:
            raise PlurBridgeError(f"Invalid JSON from CLI: {result.stdout[:200]}")

    def learn(self, statement: str, scope: str | None = None, type: str = "behavioral",
              domain: str | None = None, source: str | None = None,
              tags: list[str] | None = None, rationale: str | None = None,
              visibility: str | None = None,
              knowledge_anchors: list[dict] | None = None,
              dual_coding: dict | None = None,
              abstract: str | None = None,
              derived_from: str | None = None,
              claim_class: str | None = None,
              force: bool = False, hints: dict[str, Any] | None = None) -> dict:
        needle = statement.strip().casefold()
        key = self._cache_key(needle, scope) if needle else ""

        if not force:
            cached = self._cache_get(key)
            if cached is not None:
                return {**cached, "deduplicated": True}
            existing = self._find_duplicate(statement, scope) if scope is not None else None
            if existing is not None:
                self._cache_put(key, existing)
                return {**existing, "deduplicated": True}

        via_stdin = statement.lstrip().startswith("-")
        args = ([] if via_stdin else [statement]) + ["--type", _flag_value("type", type)]
        for flag, name, val in (
            ("--scope", "scope", scope),
            ("--domain", "domain", domain),
            ("--source", "source", source),
            ("--tags", "tags", ",".join(tags) if tags else None),
            ("--rationale", "rationale", rationale),
            ("--visibility", "visibility", visibility),
            ("--abstract", "abstract", abstract),
            ("--derived-from", "derived_from", derived_from),
            ("--claim-class", "claim_class", claim_class),
        ):
            if val is not None and (flag == "--scope" or val):
                args.extend([flag, _flag_value(name, val)])
        if knowledge_anchors:
            args.extend(["--knowledge-anchors", json.dumps(knowledge_anchors)])
        if dual_coding:
            args.extend(["--dual-coding", json.dumps(dual_coding)])
        args.extend(_hints(hints))
        result = self.call("learn", args, stdin=statement if via_stdin else None)
        if result == _SAFE_RESPONSE:
            return {**result, "timed_out": True,
                    "warning": "plur learn timed out; it is unknown whether the engram was stored — "
                               "recall it before re-learning."}
        if result.get("id"):
            self._cache_put(key, {
                "id": result["id"],
                "statement": result.get("statement", statement),
            })
        return result

    def _find_duplicate(self, statement: str, scope: str | None = None) -> dict | None:
        """Return existing engram if statement matches verbatim IN ``scope``, else None."""
        needle = statement.strip().casefold()
        if not needle:
            return None
        try:
            response = self.recall(statement, limit=3, fast=True)
        except Exception:
            return None
        for engram in response.get("results", []) or []:
            existing_statement = (engram.get("statement") or "").strip().casefold()
            if existing_statement and existing_statement == needle \
                    and (scope is None or engram.get("scope") == scope):
                return {"id": engram.get("id"), "statement": engram.get("statement")}
        return None

    def recall(self, query: str, limit: int = 10, fast: bool = False,
               hints: dict[str, Any] | None = None) -> dict:
        args = ["--limit", str(limit)] + _hints(hints)
        if fast:
            args.append("--fast")
        args += ["--", query]
        return self.call("recall", args)

    def inject(self, task: str, budget: int | None = None, fast: bool = True,
               pins: bool = True, hints: dict[str, Any] | None = None) -> dict:
        args: list[str] = []
        if budget is not None:
            args += ["--budget", str(budget)]
        if fast:
            args.append("--fast")
        if not pins:
            args.append("--no-pins")
        args += _hints(hints)
        args += ["--", task]
        # Short timeout, no retries — inject runs on the pre-LLM blocking path.
        return self.call("inject", args, timeout=self._inject_timeout, retries=0)

    def list_engrams(self, domain: str | None = None, type: str | None = None,
                     scope: str | None = None, limit: int | None = None,
                     meta: bool = False) -> dict:
        args: list[str] = []
        if domain: args.extend(["--domain", domain])
        if type: args.extend(["--type", type])
        if scope: args.extend(["--scope", scope])
        if limit is not None: args.extend(["--limit", str(limit)])
        if meta: args.append("--meta")
        return self.call("list", args)

    def forget(self, id: str | None = None, reason: str | None = None,
               search: str | None = None) -> dict:
        if not id and not search:
            raise PlurBridgeError("forget() requires either id or search parameter")
        args: list[str] = []
        if search:
            args.append("--search")
        if reason:
            args.extend(["--reason", _flag_value("reason", reason)])
        args += ["--", id or search]
        self._cache_clear()
        return self.call("forget", args)

    def feedback(self, id: str | None = None, signal: str | None = None,
                 batch: list[tuple[str, str]] | None = None,
                 hints: dict[str, Any] | None = None, source: str | None = None) -> dict:
        """Rate one memory, or several. ``source="auto"`` marks an inferred rating."""
        if batch:
            args = ["--batch", json.dumps([{"id": eid, "signal": sig} for eid, sig in batch])]
        elif id and signal:
            args = [_flag_value("id", id), _flag_value("signal", signal)]
        else:
            raise PlurBridgeError("feedback() requires id and signal, or batch parameter")
        args += _hints(hints)
        if source is not None:
            args += ["--source", _flag_value("source", source)]
        return self.call("feedback", args)

    def extensions_list(self) -> dict:
        return self.call("extensions", ["list"])

    def extensions_doctor(self) -> dict:
        return self.call("extensions", ["doctor"])

    def extension_call(self, name: str, operation: str, args: dict[str, Any] | None = None) -> dict:
        """Ask an installed extension to do something it offers."""
        return self.call("ext", [_flag_value("name", name), _flag_value("operation", operation),
                                 "--args", json.dumps(args or {})], retries=0)

    def promote(self, id: str) -> dict:
        return self.call("promote", [_flag_value("id", id)])

    def stores_add(self, path: str, scope: str = "global",
                   shared: bool = False, readonly: bool = False) -> dict:
        args = [path, "--scope", scope]
        if shared:
            args.append("--shared")
        if readonly:
            args.append("--readonly")
        return self.call("stores", ["add"] + args)

    def stores_list(self) -> dict:
        return self.call("stores", ["list"])

    def ingest(self, content: str, source: str | None = None, extract_only: bool = False,
               scope: str | None = None, domain: str | None = None) -> dict:
        args: list[str] = []
        if source:
            args.extend(["--source", _flag_value("source", source)])
        if scope:
            args.extend(["--scope", _flag_value("scope", scope)])
        if domain:
            args.extend(["--domain", _flag_value("domain", domain)])
        if extract_only:
            args.append("--extract-only")
        args += ["--", content]
        return self.call("ingest", args)

    def capture(self, summary: str, agent: str = "hermes", session: str | None = None) -> dict:
        via_stdin = summary.lstrip().startswith("-")
        args = ([] if via_stdin else [summary]) + ["--agent", agent]
        if session: args.extend(["--session", session])
        return self.call("capture", args, stdin=summary if via_stdin else None)

    def timeline(self, query: str | None = None, limit: int = 20) -> dict:
        args = ["--limit", str(limit)]
        if query: args += ["--", query]
        return self.call("timeline", args)

    def status(self) -> dict:
        return self.call("status")

    def sync(self) -> dict:
        return self.call("sync")

    def packs_list(self) -> dict:
        return self.call("packs", ["list"])

    def similarity_search(self, query: str, limit: int = 10, scope: str | None = None) -> dict:
        args = ["--limit", str(limit)]
        if scope:
            args.extend(["--scope", _flag_value("scope", scope)])
        args += ["--", query]
        return self.call("similarity-search", args)

    def packs_install(self, source: str) -> dict:
        return self.call("packs", ["install", source])
