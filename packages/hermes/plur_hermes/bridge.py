"""
Thin bridge to the PLUR CLI binary.

Finds `plur` on PATH, caches the location, and wraps all calls
with --json output, timeout handling, and error parsing.
"""

import json
import logging
import os
import random
import re
import shutil
import signal
import subprocess
import time
from collections import OrderedDict
from typing import Any

logger = logging.getLogger("plur_hermes.bridge")

# npx-fallback CLI pin. The bridge's write path shells out to `plur`; when no
# local binary is found it falls back to `npx @plur-ai/cli@{_NPX_CLI_VERSION}`.
# This MUST point at a CLI that carries the current scope-routing / leak-guard
# fixes — a stale pin (e.g. a pre-0.10.0 CLI) would silently bypass write
# demotion and unscoped auto-routing on the npx-fallback path. release.sh
# rewrites this to the release version on every release (mirroring the pyproject
# bump), and check_version_sync.py enforces pin >= the published @plur-ai/cli.
#
# TODO(release): the first @plur-ai/cli after 0.20.1 is the first that honours
# `--` (recall / inject / learn / capture / …). Until this pin reaches that
# release, the npx fallback runs a CLI that reads `--` as the query: the bridge
# therefore uses `--` ONLY for text that begins with "-" (every other query and
# task keeps its pre-`--` argv), and sends learn/capture text on stdin. The bump
# itself is release.sh's job (RELEASING.md), not a hand edit.
_NPX_CLI_VERSION = "0.25.0"

_DEFAULT_DEDUP_CACHE_SIZE = 256
# TTL (seconds) on dedup-cache entries — the in-process half of #120.
#
# The #119 LRU cache made repeat learn() calls skip the CLI subprocess
# (sub-ms vs ~4s), but entries lived for the whole process lifetime. In a
# long-lived Hermes process spanning many logical sessions that means a
# `forget` (or edit) from another session is never observed: the bridge keeps
# serving `deduplicated: true` with a dangling engram id forever. The TTL
# bounds that staleness — every entry is revalidated against the store via the
# recall path once its deadline passes. Deadlines are anchored at WRITE time
# (reads never extend them), so even a continuously-hit statement revalidates
# every _DEFAULT_DEDUP_CACHE_TTL seconds.
#
# 300s balances subprocess amortization (~4s per revalidation, so amortized
# overhead is well under the 50ms/call AC at any realistic call rate) against
# cross-session visibility lag. ttl <= 0 disables expiry (pre-#120 behavior).
# The true cross-session COLD path (< 50ms with no in-process hit) needs the
# `plur serve` daemon and remains open on #120.
_DEFAULT_DEDUP_CACHE_TTL = 300.0
_DEFAULT_TIMEOUT = 30
_DEFAULT_INJECT_TIMEOUT = 5
_DEFAULT_RETRIES = 3
_RETRY_DELAYS = (5, 15, 30)

_SAFE_RESPONSE: dict = {"results": [], "count": 0, "injected_ids": []}
_AUTO_RATING_SKIPPED: dict = {"skipped": "automatic ratings need @plur-ai/cli 0.25.0 or later"}

_NOT_FOUND_MSG = (
    f"PLUR CLI not found. Install: npm install -g @plur-ai/cli@{_NPX_CLI_VERSION}"
)

# Lock-failure retry config.
#
# The CLI itself retries the O_EXCL lock 5× (100/200/400/800/1600ms = ~3.1s)
# before throwing. We add 3 outer retries on top — each retry spawns a fresh
# CLI subprocess that gets its own 3.1s budget. With jitter, worst-case wall
# time is ~20s for the full retry chain (4 × ~3.1s CLI + ~7s bridge sleeps).
# This covers bursty cron-driven contention but does NOT save you if the
# holder takes >5s to release; that needs a core-side retry-budget bump.
#
# Marker patterns must stay in sync with messages thrown by `withLock`
# (packages/core/src/sync.ts) and `withAsyncLock` (packages/core/src/store/
# async-lock.ts). Patterns are permissive — match any "acquire ... lock"
# phrasing so minor wording changes upstream don't silently disable retry.
_LOCK_FAILURE_PATTERNS = (
    re.compile(r"[Ff]ailed to acquire lock"),
    re.compile(r"[Cc]ould not acquire .*lock"),
    re.compile(r"[Ll]ock acquisition (?:failed|timed out)"),
)
_LOCK_RETRY_DELAYS = (1.0, 2.0, 4.0)  # base seconds; 3 retries, exp backoff
_LOCK_JITTER_FRACTION = 0.5  # ±50% jitter; defeats thundering-herd phase-lock


def _is_lock_failure(text: str) -> bool:
    """Detect lock-acquisition failures across known CLI phrasings."""
    return any(p.search(text) for p in _LOCK_FAILURE_PATTERNS)


def _jittered_delay(base: float) -> float:
    """Compute a backoff delay with ±_LOCK_JITTER_FRACTION randomization.

    Without jitter, two concurrent bridge instances that fail at the same
    instant retry in lockstep forever (deterministic exp backoff). Jitter
    breaks the phase lock so one writer can complete while the other waits.
    """
    fuzz = base * _LOCK_JITTER_FRACTION
    return base + random.uniform(-fuzz, fuzz)


def _extract_cli_error_message(stderr: str, stdout: str) -> str:
    """Pull a clean error message from CLI output.

    The bridge always passes --json, so the CLI's error path emits
    `{"error": "..."}` on stdout via outputJson(). Try the structured stdout
    first; fall back to stderr only if stdout has no usable structured error.
    This ordering matters: npm/Node.js routinely write deprecation warnings
    to stderr, which would otherwise hide the real CLI error.
    """
    stdout_text = (stdout or "").strip()
    stderr_text = (stderr or "").strip()

    # Prefer the structured stdout error (the --json contract).
    # If the CLI emitted {"error": ...} at all — even with a null/empty value
    # — that's the authoritative signal from the --json path; prefer it over
    # stderr noise (npm warnings, deprecations, etc).
    if stdout_text.startswith("{"):
        try:
            parsed = json.loads(stdout_text)
            if isinstance(parsed, dict) and "error" in parsed:
                err_val = parsed["error"]
                if err_val is None:
                    return ""
                return str(err_val)
        except json.JSONDecodeError:
            pass  # malformed JSON — fall through to raw stdout

    # No structured error. Use stderr if it has content (real Node errors,
    # not just npm warnings: callers can grep stderr_text for noise patterns
    # if needed, but for now we just trust whatever's there over stdout junk).
    if stderr_text:
        return stderr_text

    # Last resort — raw stdout, even if it's an unrecognized JSON shape.
    return stdout_text


class PlurBridgeError(Exception):
    """Raised when CLI call fails."""
    pass


class PlurNotFoundError(PlurBridgeError):
    """Raised when plur CLI binary cannot be found."""
    pass


def _flag_value(name: str, value: str) -> str:
    """Refuse a flag value the CLI would parse as a flag (e.g. `--path=/x` re-pointing the store)."""
    if value.lstrip().startswith("-"):
        raise PlurBridgeError(f"{name} may not begin with '-': {value!r}")
    return value


class PlurMemoryOffError(PlurBridgeError):
    """Memory is off in the folder the CLI ran in, so it did nothing (not a failure).

    ``code`` is the CLI's: ``folder-off``, ``folder-undecided``,
    ``folder-map-unreadable`` or ``folder-unresolved``.
    """

    def __init__(self, message: str, code: str) -> None:
        super().__init__(message)
        self.code = code


def _memory_off(stdout: str | None) -> "PlurMemoryOffError | None":
    """The CLI's folder refusal (``{"success": false, "code": "folder-…"}``), or None."""
    try:
        payload = json.loads(stdout or "")
    except ValueError:
        return None
    code = payload.get("code") if isinstance(payload, dict) else None
    if not isinstance(code, str) or not code.startswith("folder-"):
        return None
    return PlurMemoryOffError(f"PLUR memory is off here: {payload.get('error') or code}", code)


class PlurLockError(PlurBridgeError):
    """Raised when the CLI cannot acquire the engram-store write lock.

    Lock failures are usually transient — another writer is holding the
    O_EXCL .lock file. The bridge already retries; callers seeing this
    error have exhausted those retries and the contention is sustained.
    """
    pass


def _run_in_process_group(cmd: list[str], timeout: int, input: str | None = None,
                          env: dict[str, str] | None = None) -> subprocess.CompletedProcess:
    """subprocess.run(timeout=), but killing the whole process group.

    subprocess.run's timeout path calls Popen.kill() — SIGKILL to the DIRECT
    CHILD ONLY. That is safe when the child is the CLI itself (the `plur`
    binary is `#!/usr/bin/env node`, so node is exec'd in place), but the
    npx fallback in _find_binary() is two levels deep:

        npx -y @plur-ai/cli   <- direct child, gets SIGKILL
        └── node .../plur     <- grandchild, SURVIVES and reparents to PID 1

    The orphan is mid-BGE-embedder-load, so it spins at ~300% CPU and never
    exits on its own (there is no self-watchdog in the CLI). Under a bridge
    that injects on every turn these stack until the box dies — observed as
    31 orphans / load 307 on a Datacore host (datacore-one/datacore#33).

    start_new_session=True puts the child in its own process group; on timeout
    we signal the whole group, so the node grandchild dies with its parent.
    Raises subprocess.TimeoutExpired exactly as subprocess.run would, so the
    retry layers above are unchanged.
    """
    # `input` (formal Adapters #7): a statement that must not travel in argv
    # is written to the child's stdin; `plur learn` reads it there when no
    # positional statement is given. Without it, stdin stays inherited.
    with subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE if input is not None else None,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
        env=env,
    ) as proc:
        try:
            stdout, stderr = proc.communicate(input=input, timeout=timeout)
        except subprocess.TimeoutExpired:
            _kill_process_group(proc)
            # Reap, then re-raise so call()'s outer retry sees a normal timeout.
            try:
                proc.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                pass
            raise
        return subprocess.CompletedProcess(cmd, proc.returncode, stdout, stderr)


def _kill_process_group(proc: subprocess.Popen) -> None:
    """SIGTERM then SIGKILL the child's process group. Falls back to killing
    just the child if the group is already gone (or on platforms without
    killpg), so this can never raise out of a timeout handler."""
    try:
        pgid = os.getpgid(proc.pid)
    except (ProcessLookupError, OSError):
        return
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(pgid, sig)
        except (ProcessLookupError, OSError):
            return
        try:
            proc.wait(timeout=2)
            return  # died on SIGTERM; no need to escalate
        except subprocess.TimeoutExpired:
            continue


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


class PlurBridge:
    """Manages subprocess calls to the plur CLI."""

    def __init__(self, plur_path: str | None = None,
                 dedup_cache_size: int = _DEFAULT_DEDUP_CACHE_SIZE,
                 dedup_cache_ttl: float | None = None):
        self._binary: str | None = None
        self._no_feedback_source = False  # this CLI refused `feedback --source`
        self._plur_path = plur_path or os.environ.get("PLUR_PATH")
        self._dedup_cache_size = max(0, dedup_cache_size)
        # TTL resolution: explicit arg > PLUR_BRIDGE_DEDUP_TTL env > default.
        # ttl <= 0 means entries never expire (pre-#120 infinite lifetime).
        if dedup_cache_ttl is None:
            try:
                dedup_cache_ttl = float(
                    os.environ.get("PLUR_BRIDGE_DEDUP_TTL", str(_DEFAULT_DEDUP_CACHE_TTL)))
            except ValueError:
                dedup_cache_ttl = _DEFAULT_DEDUP_CACHE_TTL
        self._dedup_cache_ttl = dedup_cache_ttl
        # Values are (entry, expires_at) pairs; expires_at is a time.monotonic()
        # deadline, or None when TTL is disabled.
        self._dedup_cache: "OrderedDict[str, tuple[dict, float | None]]" = OrderedDict()
        self._timeout = int(os.environ.get("PLUR_BRIDGE_TIMEOUT", str(_DEFAULT_TIMEOUT)))
        self._inject_timeout = int(os.environ.get("PLUR_BRIDGE_INJECT_TIMEOUT", str(_DEFAULT_INJECT_TIMEOUT)))
        self._retry_enabled = os.environ.get("PLUR_BRIDGE_RETRY", "true").lower() != "false"
        # The operator's default scope (#2003), read ONCE, here. Every CLI call
        # gets this value (or no PLUR_SCOPE at all), so neither a later change
        # to the process environment nor any tool argument moves the default.
        # Core applies it to unscoped writes and checks the name with its
        # scope-name rule (@plur-ai/cli 0.24.1+).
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
        """Dedup-cache key (formal R2 #5). Core's content-hash dedup is
        scope-aware — the same statement in another scope is a new engram — so
        the bridge's shortcut is keyed by the REQUESTED scope too. An unscoped
        request keeps the bare statement as its key: its entry only ever comes
        from a real learn, i.e. from core's own routing decision."""
        return normalized if scope is None else f"{scope}\x1f{normalized}"

    def _cache_clear(self) -> None:
        self._dedup_cache.clear()

    def _cache_get(self, normalized: str) -> dict | None:
        if self._dedup_cache_size == 0 or not normalized:
            return None
        if normalized not in self._dedup_cache:
            return None
        entry, expires_at = self._dedup_cache[normalized]
        # Reads never refresh the deadline — the staleness bound is anchored
        # at write time so hot statements still revalidate every TTL seconds.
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

        # Global flags go straight after the command, before any argument
        # (audit 1228-c): the CLI reads them anywhere before a `--` separator,
        # and inserting `--path` before the first "--" in the argv split a
        # flag from a VALUE that happened to be "--" (forget(search="--")).
        head = ["--json"] + (["--path", self._plur_path] if self._plur_path else [])
        if binary.startswith("npx:"):
            package = binary.split(":", 1)[1]
            cmd = ["npx", "-y", package, command] + head + args
        else:
            cmd = [binary, command] + head + args

        # Two-layer retry:
        #   OUTER (Miles's, slow 5/15/30s) — TimeoutExpired = hung CLI.
        #     Returns _SAFE_RESPONSE on exhaustion so the LLM turn doesn't abort.
        #   INNER (lock retry, fast jittered 1/2/4s) — PlurLockError = lock contention.
        #     Re-raises typed exception on exhaustion so callers can react.
        # Both honor `_retry_enabled` (PLUR_BRIDGE_RETRY=false disables everything).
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
        """Inner retry layer — handles PlurLockError (lock contention) with
        fast jittered backoff. Propagates TimeoutExpired and FileNotFoundError
        so the outer layer in call() can handle them.

        Lock retries also honor PLUR_BRIDGE_RETRY=false (disables all retries).
        """
        # First attempt — no delay, no log.
        try:
            return self._invoke_cli(cmd, command, timeout, stdin)
        except PlurLockError as e:
            if not self._retry_enabled:
                raise
            last_lock_error: PlurLockError = e

        # Retries — only entered on lock failure. Each retry uses jittered
        # exp backoff to avoid phase-locking with concurrent bridge instances.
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

        # All retries exhausted. last_lock_error was set by the initial attempt
        # above (not behind an assert so it remains valid under `python -O`).
        raise last_lock_error

    def _invoke_cli(self, cmd: list[str], command: str, timeout: int,
                    stdin: str | None = None) -> dict[str, Any]:
        """Single CLI invocation. Returns the parsed response dict on success.

        Raises PlurLockError on lock contention (caught by _call_with_lock_retry).
        Lets subprocess.TimeoutExpired and FileNotFoundError propagate (caught
        by call()'s outer layer). All other CLI failures raise PlurBridgeError.
        """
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

        # Success case — parse JSON response.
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
            # Scope-aware (formal R2 #5): a recall hit counts only when it is in
            # the scope this write names. An UNSCOPED write goes to core, whose
            # routing (auto-route / unscoped_default) picks the scope and whose
            # own dedup is scope-aware — the bridge cannot know that scope, and
            # a false dedup loses the write (a missed one costs a recurrence).
            existing = self._find_duplicate(statement, scope) if scope is not None else None
            if existing is not None:
                self._cache_put(key, existing)
                return {**existing, "deduplicated": True}

        # Scope is OMITTED when the caller didn't specify one (#9): passing no
        # --scope lets the CLI omit the scope key entirely, so core's unscoped
        # routing (_resolveUnscopedScope → auto-route or unscoped_default,
        # default global) applies — same contract as the CLI/MCP/claw paths.
        # Hard-coding --scope global here would bypass auto-route-to-team and
        # opt Hermes out of the 0.10.0 routing behavior. An explicit scope is
        # honored as-is.
        # A statement is data, not argv (formal Adapters #7). The CLI reads a
        # leading `--name=value` token — or an exact flag such as `--json` —
        # as a FLAG, and `plur learn` does not honour `--`, so a statement
        # like "--dry-run=true is required" was refused ("Unrecognised
        # flag") and "--path=/x …" re-pointed the store. When the statement
        # could be read as a flag it goes on stdin, which `plur learn` reads
        # when no positional is given; every other statement stays in argv.
        via_stdin = statement.lstrip().startswith("-")
        args = ([] if via_stdin else [statement]) + ["--type", _flag_value("type", type)]
        if scope is not None:
            args.extend(["--scope", _flag_value("scope", scope)])
        if domain:
            args.extend(["--domain", _flag_value("domain", domain)])
        if source:
            args.extend(["--source", _flag_value("source", source)])
        if tags:
            args.extend(["--tags", _flag_value("tags", ",".join(tags))])
        if rationale:
            args.extend(["--rationale", _flag_value("rationale", rationale)])
        if visibility:
            args.extend(["--visibility", _flag_value("visibility", visibility)])
        if knowledge_anchors:
            args.extend(["--knowledge-anchors", json.dumps(knowledge_anchors)])
        if dual_coding:
            args.extend(["--dual-coding", json.dumps(dual_coding)])
        if abstract:
            args.extend(["--abstract", _flag_value("abstract", abstract)])
        if derived_from:
            args.extend(["--derived-from", _flag_value("derived_from", derived_from)])
        # security audit 2026-11-06: harvesters pass "inferred" so core's injection refusal applies
        if claim_class:
            args.extend(["--claim-class", _flag_value("claim_class", claim_class)])
        args.extend(_hints(hints))
        result = self.call("learn", args, stdin=statement if via_stdin else None)
        if result == _SAFE_RESPONSE:
            # call() collapses an exhausted timeout into the read-path safe
            # fallback. For a WRITE that reads as an empty success; say what
            # happened instead — the CLI was killed, so whether the engram
            # landed is unknown (formal Adapters #7).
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
        """Return existing engram if statement matches verbatim IN `scope`, else None.

        A hit whose scope differs from (or does not report) the requested scope
        is not a duplicate: core would store the statement there (formal R2 #5).

        Falls through silently on any recall failure so learn() never blocks
        on a bridge issue.
        """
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
        # A query is data (formal R2 follow-up): one that begins with "-" could
        # be read as a flag, so it travels after "--", which `plur recall`
        # honours. Every other query keeps its argv shape.
        flag_like = query.lstrip().startswith("-")
        args = ([] if flag_like else [query]) + ["--limit", str(limit)] + _hints(hints)
        if fast:
            args.append("--fast")
        if flag_like:
            args += ["--", query]
        return self.call("recall", args)

    def inject(self, task: str, budget: int | None = None, fast: bool = True,
               pins: bool = True, hints: dict[str, Any] | None = None) -> dict:
        # No budget: no --budget flag, so the CLI uses config.yaml
        # injection_budget (default 4000), the same budget as every harness
        # (#2001). pins=False adds --no-pins: the context already holds them.
        # The task is the user's message — data, not argv (audit 1228-c). One
        # that begins with "-" ("--path=/x …") was read by the CLI's global
        # parser: it re-pointed the store, or the CLI exited 1 and the turn had
        # no memory. It travels after "--" (`plur inject` honours it since the
        # release after 0.20.1); every other task keeps its argv shape.
        flag_like = task.lstrip().startswith("-")
        args = [] if flag_like else [task]
        if budget is not None:
            args += ["--budget", str(budget)]
        if fast:
            args.append("--fast")
        if not pins:
            args.append("--no-pins")
        args += _hints(hints)
        if flag_like:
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
        # security audit 2026-11-06: the target travels after "--" so it cannot re-point the store
        args: list[str] = []
        if search:
            args.append("--search")
        if reason:
            args.extend(["--reason", _flag_value("reason", reason)])
        args += ["--", id or search]
        # A forget invalidates the dedup cache (formal R2 #5): a cached entry
        # would otherwise report a retired engram as the live duplicate until
        # its TTL runs out. Cleared before the call — a failed or timed-out
        # forget may still have retired something.
        self._cache_clear()
        return self.call("forget", args)

    def feedback(self, id: str | None = None, signal: str | None = None,
                 batch: list[tuple[str, str]] | None = None,
                 hints: dict[str, Any] | None = None, source: str | None = None) -> dict:
        """Rate one memory, or several. ``source="auto"`` is for a rating nobody
        gave by hand: it moves ranking, not commitment (#1421)."""
        if batch:
            args = ["--batch", json.dumps([{"id": eid, "signal": sig} for eid, sig in batch])]
        elif id and signal:
            # security audit 2026-11-06: feedback/promote do not honour "--", so flag-like values are refused
            args = [_flag_value("id", id), _flag_value("signal", signal)]
        else:
            raise PlurBridgeError("feedback() requires id and signal, or batch parameter")
        args += _hints(hints)
        if source is None:
            return self.call("feedback", args)
        if self._no_feedback_source:
            return _AUTO_RATING_SKIPPED.copy()
        try:
            return self.call("feedback", args + ["--source", _flag_value("source", source)])
        except PlurBridgeError as e:
            # A CLI from before 0.25.0 refuses the flag and records nothing.
            # Without it the rating would count as given by hand, so it is dropped.
            if "Unrecognised flag" not in str(e) or "--source" not in str(e):
                raise
            self._no_feedback_source = True
            logger.warning("PLUR: automatic ratings are skipped: they need @plur-ai/cli 0.25.0 or later")
            return _AUTO_RATING_SKIPPED.copy()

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
        # security audit 2026-11-06: content travels after "--" so it cannot re-point the store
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
        # A summary that begins with "-" goes on stdin, which `plur capture`
        # reads when argv carries none — on every CLI version, unlike "--"
        # (audit 1228-c). Every other summary keeps its argv shape.
        via_stdin = summary.lstrip().startswith("-")
        args = ([] if via_stdin else [summary]) + ["--agent", agent]
        if session: args.extend(["--session", session])
        return self.call("capture", args, stdin=summary if via_stdin else None)

    def timeline(self, query: str | None = None, limit: int = 20) -> dict:
        # security audit 2026-11-06: the query travels after "--" so it cannot re-point the store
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
        # security audit 2026-11-06: the query travels after "--" so it cannot re-point the store
        args = ["--limit", str(limit)]
        if scope:
            args.extend(["--scope", _flag_value("scope", scope)])
        args += ["--", query]
        return self.call("similarity-search", args)

    def packs_install(self, source: str) -> dict:
        return self.call("packs", ["install", source])
