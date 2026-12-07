"""PLUR persistent memory plugin for Hermes Agent."""

import json
import logging
import os
import shutil
import time
from importlib.metadata import PackageNotFoundError, version as _pkg_version
from pathlib import Path

from ._shared import (
    _FEEDBACK_MIN_CONFIDENCE, _META_TOOLS, _PLUR_TOOL_SCHEMAS, _detect_injection_signal, _get_trigrams,  # noqa: F401
)
from .bridge import PlurBridge, PlurNotFoundError
from .learner import extract_learning_patterns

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
            # #2001: pins once per context. Hermes appends this context to the
            # turn's user message and replays it, so the pins stay in the
            # conversation; post_compaction and on_session_reset clear the
            # delivery. A session with no state (a resume in a new process)
            # starts without one: pins offered (fail open).
            state = _session_state.setdefault(session_id, {"count": 0, "started": time.time()})
            offer_pins = not state.get("pins_delivered")
            if offer_pins:
                result = bridge.inject(user_message, fast=fast)
            else:
                result = bridge.inject(user_message, fast=fast, pins=False)
            if result.get("count", 0) == 0:
                return
            if offer_pins and result.get("pins_delivered") is True:
                state["pins_delivered"] = True
            injected_ids = result.get("injected_ids", [])
            injected_engrams = [
                {"id": e.get("id"), "statement": e.get("statement", "")}
                for e in result.get("results", [])
                if e.get("id") and e.get("statement")
            ]
            if session_id in _session_state:
                prev_ids = _session_state[session_id].get("injected_ids", [])
                prev_engrams = _session_state[session_id].get("injected_engrams", [])
                _session_state[session_id]["injected_ids"] = prev_ids + injected_ids
                _session_state[session_id]["injected_engrams"] = prev_engrams + injected_engrams
            lines = ["<plur-memory>"]
            if result.get("directives"):
                lines.append(result["directives"])
            if result.get("constraints"):
                lines.append(result["constraints"])
            if result.get("consider"):
                lines.append(result["consider"])
            lines.append("</plur-memory>")
            return {"context": "\n".join(lines), "injected_ids": injected_ids}
        except Exception as e:
            logger.debug(f"PLUR inject failed: {e}")
            return None

    def post_llm_call(session_id, assistant_response, **kwargs):
        response = assistant_response or ""
        try:
            learnings = extract_learning_patterns(response)
            for statement in learnings:
                # security audit 2026-11-06: harvested, so core's injection refusal applies
                bridge.learn(statement, source="hermes:auto",
                             rationale="Auto-extracted from assistant self-report",
                             claim_class="inferred")
                if session_id in _session_state:
                    _session_state[session_id]["count"] += 1
        except Exception as e:
            logger.debug(f"PLUR learning extraction failed: {e}")

        if os.environ.get("PLUR_INJECTION_FEEDBACK", "true").lower() == "false":
            return
        try:
            injected_engrams = (_session_state.get(session_id) or {}).get("injected_engrams", [])
            if not injected_engrams or not response:
                return
            feedback_batch: list[tuple[str, str]] = []
            for engram in injected_engrams:
                eid = engram.get("id")
                text = engram.get("statement", "")
                if not eid or not text:
                    continue
                signal, confidence = _detect_injection_signal(text, response)
                if signal and confidence >= _FEEDBACK_MIN_CONFIDENCE:
                    feedback_batch.append((eid, signal))
            if feedback_batch:
                bridge.feedback(batch=feedback_batch, source="auto")
            if session_id in _session_state:
                _session_state[session_id]["injected_engrams"] = []
        except Exception as e:
            logger.debug(f"PLUR injection feedback failed: {e}")

    def on_session_end(session_id, completed=False, interrupted=False, **kwargs):
        try:
            parts = [f"Hermes session {session_id}"]
            if interrupted:
                parts.append("(interrupted)")
            session = _session_state.get(session_id, {})
            learn_count = session.get("count", 0)
            if learn_count:
                parts.append(f"— {learn_count} learnings captured")
            platform = kwargs.get("platform", "unknown")
            parts.append(f"[{platform}]")
            bridge.capture(" ".join(parts), agent="hermes", session=session_id)
        except Exception as e:
            logger.debug(f"PLUR session capture failed: {e}")
        finally:
            _session_state.pop(session_id, None)

    ctx.register_hook("on_session_start", on_session_start)
    ctx.register_hook("pre_llm_call", pre_llm_call)
    ctx.register_hook("post_llm_call", post_llm_call)
    ctx.register_hook("on_session_end", on_session_end)

    # #2001: a compaction summarises away the block that held the pins, and a
    # reset starts a new context: the next pre_llm_call carries them again.
    def _forget_pins(session_id="", old_session_id="", **kwargs):
        for sid in (session_id, old_session_id, kwargs.get("new_session_id", "")):
            if sid and sid in _session_state:
                _session_state[sid].pop("pins_delivered", None)

    for _name in ("post_compaction", "on_session_reset"):
        try:
            ctx.register_hook(_name, _forget_pins)
        except Exception as e:  # an older Hermes without the hook
            logger.debug(f"PLUR: hook {_name} not registered: {e}")

    # --- Tools ---
    def _make_handler(tool_name: str):
        def handler(args: dict, **kwargs) -> str:
            try:
                if tool_name == "plur_learn":
                    result = bridge.learn(args["statement"], scope=args.get("scope"),  # omitted → core routes (formal R2 #5)
                                          type=args.get("type", "behavioral"), domain=args.get("domain"),
                                          tags=args.get("tags"), rationale=args.get("rationale"),
                                          visibility=args.get("visibility"),
                                          knowledge_anchors=args.get("knowledge_anchors"),
                                          dual_coding=args.get("dual_coding"),
                                          abstract=args.get("abstract"),
                                          derived_from=args.get("derived_from"),
                                          force=args.get("force", False))
                elif tool_name == "plur_recall":
                    result = bridge.recall(args["query"], limit=args.get("limit", 10), fast=args.get("fast", False))
                elif tool_name == "plur_inject":
                    result = bridge.inject(args["task"], budget=args.get("budget"), fast=args.get("fast", False))
                elif tool_name == "plur_list":
                    result = bridge.list_engrams(domain=args.get("domain"), type=args.get("type"),
                                                  scope=args.get("scope"), limit=args.get("limit"), meta=args.get("meta", False))
                elif tool_name == "plur_forget":
                    result = bridge.forget(id=args.get("id"), reason=args.get("reason"),
                                           search=args.get("search"))
                elif tool_name == "plur_feedback":
                    batch = args.get("batch")
                    if batch:
                        result = bridge.feedback(batch=[(item["id"], item["signal"]) for item in batch])
                    else:
                        result = bridge.feedback(args["id"], args["signal"])
                elif tool_name == "plur_capture":
                    result = bridge.capture(args["summary"])
                elif tool_name == "plur_timeline":
                    result = bridge.timeline(query=args.get("query"), limit=args.get("limit", 20))
                elif tool_name == "plur_status":
                    result = bridge.status()
                elif tool_name == "plur_sync":
                    result = bridge.sync()
                elif tool_name == "plur_ingest":
                    result = bridge.ingest(args["content"], source=args.get("source"),
                                           extract_only=args.get("extract_only", False),
                                           scope=args.get("scope"), domain=args.get("domain"))
                elif tool_name == "plur_packs_list":
                    result = bridge.packs_list()
                elif tool_name == "plur_packs_install":
                    result = bridge.packs_install(args["source"])
                elif tool_name == "plur_packs_export":
                    export_args = [args["name"]]
                    if args.get("domain"):
                        export_args.extend(["--domain", args["domain"]])
                    if args.get("scope"):
                        export_args.extend(["--scope", args["scope"]])
                    result = bridge.call("packs", ["export"] + export_args)
                elif tool_name == "plur_promote":
                    result = bridge.promote(args["id"])
                elif tool_name == "plur_stores_add":
                    result = bridge.stores_add(args["path"], scope=args.get("scope", "global"),
                                               shared=args.get("shared", False),
                                               readonly=args.get("readonly", False))
                elif tool_name == "plur_stores_list":
                    result = bridge.stores_list()
                elif tool_name == "plur_similarity_search":
                    result = bridge.similarity_search(args["query"], limit=args.get("limit", 10), scope=args.get("scope"))
                else:
                    result = {"error": f"Unknown tool: {tool_name}"}
                return json.dumps(result)
            except Exception as e:
                return json.dumps({"error": str(e)})
        return handler

    for schema in _PLUR_TOOL_SCHEMAS:
        name = schema["name"]
        if name not in _META_TOOLS:
            ctx.register_tool(name=name, toolset="plur", schema=schema, handler=_make_handler(name))

    # --- Meta-Engram Tools (4) ---
    from .meta_pipeline import MetaPipeline
    pipeline = MetaPipeline(bridge, plur_path=bridge._plur_path)

    def _make_meta_handler(tool_name: str):
        def handler(args: dict, **kwargs) -> str:
            try:
                session_id = kwargs.get("session_id", "default")
                if tool_name == "plur_extract_meta":
                    result = pipeline.start_extraction(session_id, dry_run=args.get("dry_run", False))
                elif tool_name == "plur_meta_submit_analysis":
                    result = pipeline.submit_analysis(session_id, args["responses"])
                elif tool_name == "plur_meta_engrams":
                    result = bridge.list_engrams(meta=True, domain=args.get("domain"))
                elif tool_name == "plur_validate_meta":
                    result = {
                        "status": "prompts_ready",
                        "prompts": [
                            f"Test this meta-engram in the domain '{args['domain']}':\n"
                            f"ID: {args['id']}\n\n"
                            f"Does the principle hold? Return JSON: "
                            f"{{\"holds\": true/false, \"evidence\": \"...\", \"confidence\": <0-1>}}"
                        ],
                    }
                else:
                    result = {"error": f"Unknown meta tool: {tool_name}"}
                return json.dumps(result)
            except Exception as e:
                return json.dumps({"error": str(e)})
        return handler

    for schema in _PLUR_TOOL_SCHEMAS:
        name = schema["name"]
        if name in _META_TOOLS:
            ctx.register_tool(name=name, toolset="plur-meta", schema=schema, handler=_make_meta_handler(name))

    total_tools = len(_PLUR_TOOL_SCHEMAS)
    logger.info(f"PLUR registered: 4 hooks + {total_tools} tools (incl. meta)")

    # --- MemoryProvider path ---
    # Offer PlurMemoryProvider to Hermes when the context supports it
    # (Hermes Herald Release and later).  Standalone plugin contexts from older
    # Hermes versions lack register_memory_provider() — guard with hasattr so
    # those hosts keep working unchanged.  Hermes 0.23.5 records it only when it
    # is an instance of its MemoryProvider ABC, which PlurMemoryProvider inherits
    # whenever Hermes is importable (see memory_provider._resolve_memory_provider_base);
    # it becomes the active provider only with `memory.provider: plur`.
    # Keep this import lazy and near the end of the file: Hermes classifies an
    # entry-point plugin by scanning the first 8192 characters of this module,
    # and a provider marker there would file plur as an "exclusive" plugin that
    # the general loader skips (no hooks, no tools).
    if hasattr(ctx, "register_memory_provider"):
        from .memory_provider import PlurMemoryProvider
        ctx.register_memory_provider(
            PlurMemoryProvider(bridge=bridge, standalone_hooks_active=True)
        )
        logger.debug("PLUR MemoryProvider offered to Hermes (hermes_agent.memory_providers path)")
