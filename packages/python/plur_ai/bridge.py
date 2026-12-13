"""Thin stdlib bridge to the PLUR CLI binary.

Resolves the ``plur`` command, runs a subcommand with ``--json``, and parses the
result. Shared by ``plur-memory``, ``plur-hermes``, and ``plur-langchain`` so
process-group teardown, binary lookup, error extraction, lock retry,
folder-off handling, hint encoding, and exit-code-2 semantics live in one place.

Resolution order:
  1. an explicit ``binary`` passed to :class:`plur_ai.Plur`
  2. the ``PLUR_CLI`` env var (a full command, shell-split — handy for tests/CI,
     e.g. ``PLUR_CLI="node /path/to/packages/cli/dist/index.js"``)
  3. a ``plur`` binary on ``PATH`` (plus optional ``extra_paths``)
  4. an ``npx @plur-ai/cli`` fallback if Node is installed
"""
from __future__ import annotations

import json
import logging
import os
import random
import re
import shlex
import shutil
import signal
import subprocess
import time
from typing import Any, Callable, Sequence, TypeVar

# Canonical @plur-ai/cli pin for the npx fallback across plur-memory, plur-hermes,
# and plur-langchain. Enforced by packages/hermes/scripts/check_version_sync.py.
_NPX_CLI_VERSION = "0.25.1"
_DEFAULT_TIMEOUT = 30

# Outer retry on lock-acquisition failures (CLI itself retries O_EXCL 5x).
_LOCK_FAILURE_PATTERNS = (
    re.compile(r"[Ff]ailed to acquire lock"),
    re.compile(r"[Cc]ould not acquire .*lock"),
    re.compile(r"[Ll]ock acquisition (?:failed|timed out)"),
)
_LOCK_RETRY_DELAYS = (1.0, 2.0, 4.0)
_LOCK_JITTER_FRACTION = 0.5

_T = TypeVar("_T")


class PlurError(RuntimeError):
    """A PLUR CLI invocation failed."""


class PlurNotInstalledError(PlurError):
    """Neither a `plur` binary nor Node/npx could be found."""


class PlurLockError(PlurError):
    """Raised when the CLI cannot acquire the engram-store write lock."""


class PlurMemoryOffError(PlurError):
    """Memory is off in the folder this process runs in, so the CLI did nothing.

    Not a failure: the folder map turns memory off here (``code`` is
    ``folder-off``), nobody has decided about the folder yet
    (``folder-undecided``), or the map cannot be read
    (``folder-map-unreadable``, ``folder-unresolved``). The message says what
    the user can run to change it.
    """

    def __init__(self, message: str, code: str) -> None:
        super().__init__(message)
        self.code = code


def _is_lock_failure(text: str) -> bool:
    """Detect lock-acquisition failures across known CLI phrasings."""
    return any(p.search(text) for p in _LOCK_FAILURE_PATTERNS)


def _jittered_delay(
    base: float,
    *,
    uniform: Callable[[float, float], float] = random.uniform,
) -> float:
    """Backoff delay with ±_LOCK_JITTER_FRACTION randomization."""
    fuzz = base * _LOCK_JITTER_FRACTION
    return base + uniform(-fuzz, fuzz)


def _extract_cli_error_message(stderr: str | None, stdout: str | None) -> str:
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


def run_with_lock_retry(
    fn: Callable[[], _T],
    *,
    command: str,
    retry_enabled: bool = True,
    lock_error_cls: type[Exception] = PlurLockError,
    delays: Sequence[float] = _LOCK_RETRY_DELAYS,
    log: logging.Logger | None = None,
    sleep: Callable[[float], None] = time.sleep,
    uniform: Callable[[float, float], float] = random.uniform,
) -> _T:
    """Invoke ``fn`` and, when ``retry_enabled``, retry lock contention with jittered backoff."""
    try:
        return fn()
    except lock_error_cls as exc:
        if not retry_enabled:
            raise
        last_lock_error: Exception = exc

    for attempt, base_delay in enumerate(delays, start=1):
        delay = _jittered_delay(base_delay, uniform=uniform)
        if log is not None:
            log.warning(
                "plur %s: lock contended, retrying in %.1fs (retry %d/%d)",
                command, delay, attempt, len(delays),
            )
        sleep(delay)
        try:
            result = fn()
            if log is not None:
                log.info("plur %s: succeeded on retry #%d", command, attempt)
            return result
        except lock_error_cls as exc:
            last_lock_error = exc

    raise last_lock_error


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


def _flag_value(name: str, value: str, *, error_cls: type[Exception] = PlurError) -> str:
    """Refuse a flag value the CLI would parse as a flag (e.g. ``--path=/x``)."""
    if value.lstrip().startswith("-"):
        raise error_cls(f"{name} may not begin with '-': {value!r}")
    return value


def _parse_json_tail(out: str) -> Any:
    """Return the last JSON object/array line in ``out``, or ``None`` if none.

    The CLI may emit log lines before the JSON payload; take the last JSON line.
    """
    # Not splitlines(): a memory may contain U+2028 and the like, unescaped.
    for line in reversed(out.split("\n")):
        line = line.strip()
        if line.startswith(("{", "[")):
            try:
                return json.loads(line)
            except json.JSONDecodeError:
                continue
    return None


def _memory_off(
    stdout: str | None,
    *,
    error_cls: type[PlurMemoryOffError] = PlurMemoryOffError,
) -> "PlurMemoryOffError | None":
    """The CLI's folder refusal (``{"success": false, "code": "folder-…"}``), or None."""
    payload = _parse_json_tail(stdout or "")
    code = payload.get("code") if isinstance(payload, dict) else None
    if not isinstance(code, str) or not code.startswith("folder-"):
        return None
    return error_cls(f"PLUR memory is off here: {payload.get('error') or code}", code)


def find_plur_binary(
    explicit_bin: str | None = None,
    *,
    check_env: bool = True,
    extra_paths: Sequence[str] = (),
    error_cls: type[Exception] = PlurNotInstalledError,
    not_found_msg: str | None = None,
) -> list[str]:
    """Locate the PLUR CLI command as an argv prefix."""
    if explicit_bin:
        return [explicit_bin]
    if check_env:
        env_cli = os.environ.get("PLUR_CLI")
        if env_cli:
            return shlex.split(env_cli)
    found = shutil.which("plur")
    if found:
        return [found]
    for candidate in extra_paths:
        expanded = os.path.expanduser(candidate)
        if os.path.isfile(expanded) and os.access(expanded, os.X_OK):
            return [expanded]
    npx = shutil.which("npx")
    if npx:
        return [npx, "-y", f"@plur-ai/cli@{_NPX_CLI_VERSION}"]
    raise error_cls(
        not_found_msg
        or (
            "PLUR CLI not found. Install Node, then `npm install -g @plur-ai/cli`, "
            "or set PLUR_CLI to a full command."
        )
    )


def _resolve_base_command(explicit_bin: str | None = None) -> list[str]:
    return find_plur_binary(explicit_bin)


def _kill_process_group(proc: "subprocess.Popen[str]", *, grace: float = 0.5) -> None:
    """SIGTERM (then SIGKILL) the child's *entire* process group.

    The child is started with ``start_new_session=True`` so it leads its own
    process group; any grandchild it spawns (e.g. the ``node`` CLI under an
    ``npx`` parent) inherits that group. Killing the group — not just the direct
    child — is what stops the grandchild from orphaning to PID 1 and spinning.

    POSIX only; on other platforms fall back to killing the direct child.
    """
    if os.name != "posix":
        proc.kill()
        return
    try:
        pgid = os.getpgid(proc.pid)
    except (ProcessLookupError, OSError):
        return
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(pgid, sig)
        except (ProcessLookupError, OSError):
            return
        if sig == signal.SIGTERM:
            try:
                proc.wait(timeout=grace)  # brief grace for SIGTERM before escalating
                return
            except subprocess.TimeoutExpired:
                continue


def _run_in_process_group(
    cmd: list[str],
    timeout: float = _DEFAULT_TIMEOUT,
    *,
    env: dict[str, str] | None = None,
    input: str | None = None,
) -> "subprocess.CompletedProcess[str]":
    """``subprocess.run``-equivalent with process-group teardown on timeout.

    ``subprocess.run(cmd, timeout=...)`` SIGKILLs only the *direct* child, so a
    grandchild (the ``node`` CLI spawned by an ``npx`` parent) is orphaned to
    PID 1 and keeps running — the leak this guards against. Here the child leads
    its own session/process group and, on timeout, we kill the whole group, then
    re-raise ``subprocess.TimeoutExpired`` so callers behave exactly as they did
    under ``subprocess.run``.

    ``input``, when given, is written to the child's stdin (then closed); when
    ``None`` stdin is inherited, exactly as before.
    """
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE if input is not None else None,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
        start_new_session=True,
    )
    try:
        stdout, stderr = proc.communicate(input=input, timeout=timeout)
    except subprocess.TimeoutExpired:
        _kill_process_group(proc)
        # Drain pipes / reap the direct child so we don't leak fds or a zombie.
        try:
            stdout, stderr = proc.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            stdout, stderr = proc.communicate()
        raise subprocess.TimeoutExpired(cmd, timeout, output=stdout, stderr=stderr)
    return subprocess.CompletedProcess(cmd, proc.returncode, stdout, stderr)


def run_json(
    args: Sequence[str],
    *,
    binary: str | None = None,
    path: str | None = None,
    timeout: float = _DEFAULT_TIMEOUT,
    input: str | None = None,
    retry_on_lock: bool = False,
) -> Any:
    """Run ``plur <subcommand> --json <rest>`` and return the parsed JSON (dict/list/None).

    ``input`` is sent on the CLI's stdin. ``plur learn`` reads its statement
    from stdin when argv carries none, which is how a statement starting with
    ``-`` reaches it verbatim instead of being parsed as a flag.
    """
    raw_args = list(args)
    command = raw_args[0] if raw_args else ""
    # Place `--json` immediately after the subcommand so it always precedes any
    # `--` separator and never splits a flag from a value that happens to be `--`.
    cli_args = (raw_args[:1] + ["--json"] + raw_args[1:]) if raw_args else ["--json"]
    cmd = _resolve_base_command(binary) + cli_args
    env = dict(os.environ)
    if path:
        env["PLUR_PATH"] = path

    def _invoke() -> Any:
        try:
            proc = _run_in_process_group(cmd, env=env, timeout=timeout, input=input)
        except FileNotFoundError as exc:  # binary vanished between resolve and run
            raise PlurNotInstalledError(str(exc)) from exc
        except subprocess.TimeoutExpired as exc:
            raise PlurError(
                f"PLUR CLI timed out after {timeout}s: plur {' '.join(cli_args)}"
            ) from exc

        # Exit 2 is the CLI's "empty result set" signal — normal no-match, not an error. (#495)
        if proc.returncode == 2:
            parsed = _parse_json_tail(proc.stdout.strip())
            return parsed if parsed is not None else {"results": [], "count": 0}

        if proc.returncode != 0:
            off = _memory_off(proc.stdout)
            if off is not None:
                raise off
            error_text = (proc.stderr or "") + (proc.stdout or "")
            clean_msg = _extract_cli_error_message(proc.stderr, proc.stdout)
            if _is_lock_failure(error_text):
                raise PlurLockError(
                    clean_msg or f"PLUR CLI could not acquire lock (exit {proc.returncode})"
                )
            raise PlurError(
                clean_msg or f"PLUR CLI exited with code {proc.returncode}"
            )

        out = proc.stdout.strip()
        if not out:
            return None
        parsed = _parse_json_tail(out)
        if parsed is not None:
            return parsed
        raise PlurError(f"Could not parse JSON from CLI output: {out[:200]}")

    return run_with_lock_retry(_invoke, command=command, retry_enabled=retry_on_lock)
