"""PLUR persistent memory plugin for Hermes Agent."""

import json
import logging
import os
import shutil
import time
from importlib.metadata import PackageNotFoundError, version as _pkg_version
from pathlib import Path

from ._shared import (
    _FEEDBACK_MIN_CONFIDENCE,  # noqa: F401
    _META_TOOLS,
    _PLUR_TOOL_SCHEMAS,
    _detect_injection_signal,  # noqa: F401
    _get_trigrams,  # noqa: F401
    dispatch_tool,
    extract_pending_engrams,
    format_inject_block,
    format_session_episode,
    offer_provider,
    run_post_turn,
)
from .bridge import PlurBridge, PlurNotFoundError
from .learner import extract_learning_patterns  # noqa: F401

logger = logging.getLogger("plur_hermes")

try:
    __version__ = _pkg_version("plur-hermes")
except PackageNotFoundError:
    __version__ = "0.0.0+unknown"

_session_state: dict[str, dict] = {}
_PRUNE_AGE_SECONDS = 3600


def _prune_stale_sessions():
    now = time.time()
    stale = [sid for sid, s in _session_state.items() if now - s.get("started", 0) > _PRUNE_AGE_SECONDS]
    for sid in stale:
        del _session_state[sid]


def _install_skill(plugin_dir: Path):
    skills_dir = Path.home() / ".hermes" / "skills"
    skills_dir.mkdir(parents=True, exist_ok=True)
    bundled = plugin_dir / "skills" / "plur-memory.SKILL.md"
    installed = skills_dir / "plur-memory.SKILL.md"
    if not bundled.exists():
        return

    def _get_version(path: Path) -> tuple[int, ...]:
        try:
            for line in path.read_text().splitlines():
                if line.strip().startswith("version:"):
                    ver_str = line.split(":", 1)[1].strip()
                    return tuple(int(x) for x in ver_str.split("."))
        except Exception:
            pass
        return (0, 0, 0)

    if installed.exists():
        if _get_version(installed) >= _get_version(bundled):
            return
    shutil.copy2(bundled, installed)


def register(ctx):
    """Plugin entry point — called by Hermes on startup."""
    bridge = PlurBridge()

    # Verify CLI
    try:
        status = bridge.status()
        logger.info(f"PLUR: connected — {status.get('engram_count', '?')} engrams")
        if bridge.operator_scope:
            logger.info(f"PLUR: unscoped writes go to {bridge.operator_scope} (PLUR_SCOPE, fixed for this run)")
    except PlurNotFoundError as e:
        logger.error(str(e))
        return

    # Install SKILL.md
    _install_skill(Path(__file__).parent)

    # --- Hooks ---
    def on_session_start(session_id, **kwargs):
        _prune_stale_sessions()
        _session_state[session_id] = {"count": 0, "started": time.time()}
        try:
            s = bridge.status()
            logger.info(f"PLUR session: {s.get('engram_count', '?')} engrams available")
        except Exception:
            pass

    def pre_llm_call(session_id, user_message, **kwargs):
        if not user_message:
            return
        try:
            mode = os.environ.get("PLUR_INJECT_MODE", "fast")
            fast = mode != "hybrid"
            # #2001: pins once per context; post_compaction and on_session_reset clear delivery.
            state = _session_state.setdefault(session_id, {"count": 0, "started": time.time()})
            offer_pins = not state.get("pins_delivered")
            result = bridge.inject(user_message, fast=fast) if offer_pins else bridge.inject(user_message, fast=fast, pins=False)
            if result.get("count", 0) == 0:
                return
            if offer_pins and result.get("pins_delivered") is True:
                state["pins_delivered"] = True
            injected_ids = result.get("injected_ids", [])
            injected_engrams = extract_pending_engrams(result)
            if session_id in _session_state:
                _session_state[session_id]["injected_ids"] = _session_state[session_id].get("injected_ids", []) + injected_ids
                _session_state[session_id]["injected_engrams"] = _session_state[session_id].get("injected_engrams", []) + injected_engrams
            return {"context": format_inject_block(result, wrap_xml=True), "injected_ids": injected_ids}
        except Exception as e:
            logger.debug(f"PLUR inject failed: {e}")
            return None

    def post_llm_call(session_id, assistant_response, **kwargs):
        response = assistant_response or ""
        pending = (_session_state.get(session_id) or {}).get("injected_engrams", [])

        def _bump_count():
            if session_id in _session_state:
                _session_state[session_id]["count"] += 1

        run_post_turn(bridge, response, pending, on_learn=_bump_count, log=logger, label="PLUR")
        if session_id in _session_state and pending and response and os.environ.get("PLUR_INJECTION_FEEDBACK", "true").lower() != "false":
            _session_state[session_id]["injected_engrams"] = []

    def on_session_end(session_id, completed=False, interrupted=False, **kwargs):
        try:
            session = _session_state.get(session_id, {})
            summary = format_session_episode(
                session_id,
                session.get("count", 0),
                kwargs.get("platform", "unknown"),
                interrupted=interrupted,
            )
            bridge.capture(summary, agent="hermes", session=session_id)
        except Exception as e:
            logger.debug(f"PLUR session capture failed: {e}")
        finally:
            _session_state.pop(session_id, None)

    ctx.register_hook("on_session_start", on_session_start)
    ctx.register_hook("pre_llm_call", pre_llm_call)
    ctx.register_hook("post_llm_call", post_llm_call)
    ctx.register_hook("on_session_end", on_session_end)

    # #2001: compaction or reset starts a fresh context; re-offer pins on next pre_llm_call.
    def _forget_pins(session_id="", old_session_id="", **kwargs):
        for sid in (session_id, old_session_id, kwargs.get("new_session_id", "")):
            if sid and sid in _session_state:
                _session_state[sid].pop("pins_delivered", None)

    for _name in ("post_compaction", "on_session_reset"):
        try:
            ctx.register_hook(_name, _forget_pins)
        except Exception as e:  # an older Hermes without the hook
            logger.debug(f"PLUR: hook {_name} not registered: {e}")

    # --- Tools (18 core + 4 meta) ---
    from .meta_pipeline import MetaPipeline
    pipeline = MetaPipeline(bridge, plur_path=bridge._plur_path)

    def _make_handler(tool_name: str):
        def handler(args: dict, **kwargs) -> str:
            try:
                result = dispatch_tool(
                    bridge,
                    tool_name,
                    args,
                    get_meta_pipeline=lambda: pipeline,
                    session_id=kwargs.get("session_id", "default"),
                )
                return json.dumps(result)
            except Exception as e:
                return json.dumps({"error": str(e)})
        return handler

    for schema in _PLUR_TOOL_SCHEMAS:
        name = schema["name"]
        toolset = "plur-meta" if name in _META_TOOLS else "plur"
        ctx.register_tool(name=name, toolset=toolset, schema=schema, handler=_make_handler(name))

    logger.info(f"PLUR registered: 4 hooks + {len(_PLUR_TOOL_SCHEMAS)} tools (incl. meta)")

    # Offer provider when supported; delegated to _shared.offer_provider so
    # Hermes's 8192-char entry-point scanner never classifies this module as exclusive.
    if offer_provider(ctx, bridge):
        logger.debug("PLUR provider offered to Hermes (memory_providers path)")
