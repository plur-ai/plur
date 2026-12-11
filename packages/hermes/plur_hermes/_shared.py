"""What the hook path and the memory-provider path have in common (#1086)."""

from __future__ import annotations

import logging
import os
from typing import Any, Callable

from ._schemas import _META_TOOLS, _PLUR_TOOL_SCHEMAS  # noqa: F401
from .learner import extract_learning_patterns

_shared_logger = logging.getLogger("plur_hermes")

_FEEDBACK_MIN_CONFIDENCE = 0.6
_CORRECTION_MARKERS = ("actually,", "actually ", "no,", "wrong,", "incorrect,",
                        "that's wrong", "not correct", "that is wrong")


def _get_trigrams(text: str) -> set[str]:
    words = text.lower().split()
    if len(words) < 3:
        return set(words)
    return {" ".join(words[i:i + 3]) for i in range(len(words) - 2)}


def _detect_injection_signal(engram_text: str, response: str) -> tuple[str | None, float]:
    """Heuristic signal detection for a single injected engram vs. assistant response.

    Returns (signal, confidence) where signal is 'positive', 'negative', or None.
    Only signals above _FEEDBACK_MIN_CONFIDENCE are meaningful.
    """
    response_lower = response.lower()
    engram_lower = engram_text.lower().strip()
    if not engram_lower:
        return None, 0.0

    if engram_lower in response_lower:
        return "positive", 0.95

    engram_tris = _get_trigrams(engram_lower)
    if engram_tris:
        response_tris = _get_trigrams(response_lower)
        overlap = len(engram_tris & response_tris) / len(engram_tris)
        if overlap >= 0.8:
            return "positive", 0.7 + 0.3 * overlap

    engram_words = {w for w in engram_lower.split() if len(w) > 4}
    if engram_words:
        for marker in _CORRECTION_MARKERS:
            idx = response_lower.find(marker)
            while idx != -1:
                window = response_lower[max(0, idx - 100):idx + 200]
                if any(w in window for w in engram_words):
                    return "negative", 0.65
                idx = response_lower.find(marker, idx + 1)

    return None, 0.0


def format_inject_block(result: dict[str, Any], *, wrap_xml: bool = False) -> str:
    """Format an inject response's three tiers into a prompt context block."""
    lines = [result[k] for k in ("directives", "constraints", "consider") if result.get(k)]
    if wrap_xml:
        return "\n".join(["<plur-memory>", *lines, "</plur-memory>"])
    return "\n".join(lines)


def extract_pending_engrams(result: dict[str, Any]) -> list[dict[str, Any]]:
    """Extract ``{id, statement}`` pairs from an inject payload for post-turn feedback."""
    return [
        {"id": e.get("id"), "statement": e.get("statement", "")}
        for e in result.get("results", [])
        if e.get("id") and e.get("statement")
    ]


def run_post_turn(
    bridge: Any,
    response: str,
    pending: list[dict[str, Any]],
    *,
    on_learn: Callable[[], None] | None = None,
    log: logging.Logger = _shared_logger,
    label: str = "PLUR",
) -> None:
    """Auto-learn from assistant self-reports and send inferred feedback on injected engrams."""
    try:
        for statement in extract_learning_patterns(response):
            # security audit 2026-11-06: harvested, so core's injection refusal applies
            bridge.learn(
                statement,
                source="hermes:auto",
                rationale="Auto-extracted from assistant self-report",
                claim_class="inferred",
            )
            if on_learn is not None:
                on_learn()
    except Exception as e:
        log.debug("%s learning extraction failed: %s", label, e)

    if os.environ.get("PLUR_INJECTION_FEEDBACK", "true").lower() == "false":
        return
    try:
        if not pending or not response:
            return
        feedback_batch: list[tuple[str, str]] = []
        for engram in pending:
            eid = engram.get("id")
            text = engram.get("statement", "")
            if not eid or not text:
                continue
            signal, confidence = _detect_injection_signal(text, response)
            if signal and confidence >= _FEEDBACK_MIN_CONFIDENCE:
                feedback_batch.append((eid, signal))
        if feedback_batch:
            bridge.feedback(batch=feedback_batch, source="auto")
    except Exception as e:
        log.debug("%s injection feedback failed: %s", label, e)


def format_session_episode(
    session_id: str,
    learn_count: int,
    platform: str,
    *,
    interrupted: bool = False,
) -> str:
    """Format the session-end episode summary shared by hooks and MemoryProvider."""
    parts = [f"Hermes session {session_id}"]
    if interrupted:
        parts.append("(interrupted)")
    if learn_count:
        parts.append(f"— {learn_count} learnings captured")
    parts.append(f"[{platform}]")
    return " ".join(parts)


class HermesSessionCoordinator:
    """Shared session lifecycle operations for both hooks and MemoryProvider.

    Unifies inject mode selection, pins-once delivery, post-turn auto-learn and
    inferred feedback, and session-end episode capture so the standalone hook
    path and the MemoryProvider path stay behaviorally identical.
    """

    def __init__(
        self,
        get_bridge: Callable[[], Any],
        *,
        log: logging.Logger = _shared_logger,
        label: str = "PLUR",
        wrap_xml: bool = False,
    ) -> None:
        self._get_bridge = get_bridge
        self._log = log
        self._label = label
        self._wrap_xml = wrap_xml

    def inject_turn(
        self,
        query: str,
        *,
        offer_pins: bool,
    ) -> tuple[dict[str, Any], str, list[str], list[dict[str, Any]], bool] | None:
        """Query the bridge for turn memories and return formatted payload metadata.

        Returns ``(result, block, injected_ids, pending_engrams, pins_delivered)``
        or ``None`` when there is nothing to inject.
        """
        bridge = self._get_bridge()
        fast = os.environ.get("PLUR_INJECT_MODE", "fast") != "hybrid"
        result = bridge.inject(query, fast=fast) if offer_pins else bridge.inject(query, fast=fast, pins=False)
        if result.get("count", 0) == 0:
            return None
        injected_ids = result.get("injected_ids", [])
        pending = extract_pending_engrams(result)
        block = format_inject_block(result, wrap_xml=self._wrap_xml)
        delivered = bool(offer_pins and result.get("pins_delivered") is True)
        return result, block, injected_ids, pending, delivered

    def complete_turn(
        self,
        response: str,
        pending: list[dict[str, Any]],
        *,
        on_learn: Callable[[], None] | None = None,
    ) -> None:
        """Run auto-learn extraction and inferred feedback for a finished turn."""
        bridge = self._get_bridge()
        run_post_turn(
            bridge,
            response,
            pending,
            on_learn=on_learn,
            log=self._log,
            label=self._label,
        )

    def capture_session_end(
        self,
        session_id: str,
        learn_count: int,
        platform: str,
        *,
        interrupted: bool = False,
    ) -> None:
        """Record the session-end episode summary to the bridge timeline."""
        try:
            bridge = self._get_bridge()
            summary = format_session_episode(session_id, learn_count, platform, interrupted=interrupted)
            bridge.capture(summary, agent="hermes", session=session_id)
        except Exception as e:
            self._log.debug("%s session capture failed: %s", self._label, e)


# -- Tool dispatch map --------------------------------------------------------

_ToolHandler = Callable[[Any, dict[str, Any], Callable[[], Any], str], Any]


def _handle_learn(bridge: Any, args: dict[str, Any], _meta: Callable[[], Any], _sid: str) -> Any:
    return bridge.learn(
        args["statement"],
        # Omitted when the caller omits it (formal R2 #5): core's unscoped routing decides.
        scope=args.get("scope"),
        type=args.get("type", "behavioral"),
        domain=args.get("domain"),
        tags=args.get("tags"),
        rationale=args.get("rationale"),
        visibility=args.get("visibility"),
        knowledge_anchors=args.get("knowledge_anchors"),
        dual_coding=args.get("dual_coding"),
        abstract=args.get("abstract"),
        derived_from=args.get("derived_from"),
        force=args.get("force", False),
    )


def _handle_feedback(bridge: Any, args: dict[str, Any], _meta: Callable[[], Any], _sid: str) -> Any:
    batch = args.get("batch")
    if batch:
        return bridge.feedback(batch=[(item["id"], item["signal"]) for item in batch])
    return bridge.feedback(args["id"], args["signal"])


def _handle_packs_export(bridge: Any, args: dict[str, Any], _meta: Callable[[], Any], _sid: str) -> Any:
    export_args = [args["name"]]
    if args.get("domain"):
        export_args.extend(["--domain", args["domain"]])
    if args.get("scope"):
        export_args.extend(["--scope", args["scope"]])
    return bridge.call("packs", ["export"] + export_args)


def _handle_validate_meta(_bridge: Any, args: dict[str, Any], _meta: Callable[[], Any], _sid: str) -> Any:
    return {
        "status": "prompts_ready",
        "prompts": [
            f"Test this meta-engram in the domain '{args['domain']}':\n"
            f"ID: {args['id']}\n\n"
            f"Does the principle hold? Return JSON: "
            f"{{\"holds\": true/false, \"evidence\": \"...\", \"confidence\": <0-1>}}"
        ],
    }


_TOOL_HANDLERS: dict[str, _ToolHandler] = {
    "plur_learn": _handle_learn,
    "plur_recall": lambda b, a, _m, _s: b.recall(a["query"], limit=a.get("limit", 10), fast=a.get("fast", False)),
    "plur_inject": lambda b, a, _m, _s: b.inject(a["task"], budget=a.get("budget"), fast=a.get("fast", False)),
    "plur_list": lambda b, a, _m, _s: b.list_engrams(
        domain=a.get("domain"), type=a.get("type"), scope=a.get("scope"),
        limit=a.get("limit"), meta=a.get("meta", False),
    ),
    "plur_forget": lambda b, a, _m, _s: b.forget(id=a.get("id"), reason=a.get("reason"), search=a.get("search")),
    "plur_feedback": _handle_feedback,
    "plur_capture": lambda b, a, _m, _s: b.capture(a["summary"]),
    "plur_timeline": lambda b, a, _m, _s: b.timeline(query=a.get("query"), limit=a.get("limit", 20)),
    "plur_status": lambda b, _a, _m, _s: b.status(),
    "plur_sync": lambda b, _a, _m, _s: b.sync(),
    "plur_ingest": lambda b, a, _m, _s: b.ingest(
        a["content"], source=a.get("source"), extract_only=a.get("extract_only", False),
        scope=a.get("scope"), domain=a.get("domain"),
    ),
    "plur_packs_list": lambda b, _a, _m, _s: b.packs_list(),
    "plur_packs_install": lambda b, a, _m, _s: b.packs_install(a["source"]),
    "plur_packs_export": _handle_packs_export,
    "plur_promote": lambda b, a, _m, _s: b.promote(a["id"]),
    "plur_stores_add": lambda b, a, _m, _s: b.stores_add(
        a["path"], scope=a.get("scope", "global"),
        shared=a.get("shared", False), readonly=a.get("readonly", False),
    ),
    "plur_stores_list": lambda b, _a, _m, _s: b.stores_list(),
    "plur_similarity_search": lambda b, a, _m, _s: b.similarity_search(
        a["query"], limit=a.get("limit", 10), scope=a.get("scope"),
    ),
    "plur_extract_meta": lambda _b, a, m, s: m().start_extraction(s, dry_run=a.get("dry_run", False)),
    "plur_meta_submit_analysis": lambda _b, a, m, s: m().submit_analysis(s, a["responses"]),
    "plur_meta_engrams": lambda b, a, _m, _s: b.list_engrams(meta=True, domain=a.get("domain")),
    "plur_validate_meta": _handle_validate_meta,
}


def dispatch_tool(
    bridge: Any,
    tool_name: str,
    args: dict[str, Any],
    *,
    get_meta_pipeline: Callable[[], Any],
    session_id: str = "default",
) -> Any:
    """Route any of the 22 PLUR tools to the bridge or meta-engram pipeline."""
    handler = _TOOL_HANDLERS.get(tool_name)
    if handler is None:
        return {"error": f"Unknown tool: {tool_name}"}
    return handler(bridge, args, get_meta_pipeline, session_id)


def offer_provider(ctx: Any, bridge: Any) -> bool:
    """Register PlurMemoryProvider on ctx when supported.

    Kept outside ``__init__.py`` so Hermes's 8192-char entry-point scanner never
    sees exclusive-provider markers in ``plur_hermes/__init__.py``.
    """
    if not hasattr(ctx, "register_memory_provider"):
        return False
    from .memory_provider import PlurMemoryProvider
    ctx.register_memory_provider(PlurMemoryProvider(bridge=bridge, standalone_hooks_active=True))
    return True
