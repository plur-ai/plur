"""What the hook path and the memory-provider path have in common (#1086)."""

from __future__ import annotations

from typing import Any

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


# 18 core tools, then the 4 meta-engram tools.
_PLUR_TOOL_SCHEMAS: list[dict[str, Any]] = [
    {
        "name": "plur_learn",
        "description": "Create a new engram — store a correction, preference, pattern, or decision",
        "parameters": {
            "type": "object",
            "properties": {
                "statement": {"type": "string", "description": "The knowledge assertion"},
                "scope": {"type": "string", "description": "Target scope. Omit to let PLUR route it (auto-route rules, else the configured unscoped default)."},
                "type": {
                    "type": "string",
                    "enum": ["behavioral", "terminological", "procedural", "architectural"],
                    "default": "behavioral",
                },
                "domain": {"type": "string"},
                "tags": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Classification tags",
                },
                "rationale": {"type": "string", "description": "Why this knowledge matters"},
                "visibility": {
                    "type": "string",
                    "enum": ["private", "public", "template"],
                    "description": "Who this memory is shared with beyond its scope. Omit it unless the user has said: with nothing set the memory is treated as private for packs and shared git sync, and a team-scope save still goes to its team store. An explicit \"private\" keeps a team-scope save on this machine and stops it being uploaded later.",
                },
                "knowledge_anchors": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "path": {"type": "string"},
                            "relevance": {"type": "number"},
                            "snippet": {"type": "string"},
                        },
                    },
                    "description": "Related file references",
                },
                "dual_coding": {
                    "type": "object",
                    "properties": {
                        "example": {"type": "string"},
                        "analogy": {"type": "string"},
                    },
                    "description": "Concrete example and analogy",
                },
                "abstract": {"type": "string", "description": "One-line abstract"},
                "derived_from": {
                    "type": "string",
                    "description": "Source engram ID this was derived from",
                },
                "force": {
                    "type": "boolean",
                    "default": False,
                    "description": "Skip duplicate detection and always create a new engram",
                },
            },
            "required": ["statement"],
        },
    },
    {
        "name": "plur_recall",
        "description": "Search engrams by topic",
        "parameters": {
            "type": "object",
            "properties": {
                "query": {"type": "string"},
                "limit": {"type": "integer", "default": 10},
                "fast": {"type": "boolean", "default": False},
            },
            "required": ["query"],
        },
    },
    {
        "name": "plur_inject",
        "description": "Get relevant engrams for a task (three-tier output)",
        "parameters": {
            "type": "object",
            "properties": {
                "task": {"type": "string"},
                "budget": {"type": "integer", "description": "Token budget; default: injection_budget in PLUR config.yaml"},
                "fast": {"type": "boolean", "default": False},
            },
            "required": ["task"],
        },
    },
    {
        "name": "plur_list",
        "description": "List all engrams with optional filtering",
        "parameters": {
            "type": "object",
            "properties": {
                "domain": {"type": "string"},
                "type": {"type": "string"},
                "scope": {"type": "string"},
                "limit": {"type": "integer"},
                "meta": {"type": "boolean", "default": False},
            },
        },
    },
    {
        "name": "plur_forget",
        "description": "Retire an engram by ID or search query",
        "parameters": {
            "type": "object",
            "properties": {
                "id": {"type": "string"},
                "search": {
                    "type": "string",
                    "description": "Forget engrams matching this search query",
                },
                "reason": {"type": "string"},
            },
        },
    },
    {
        "name": "plur_feedback",
        "description": "Rate an engram (positive|negative|neutral) — supports single or batch mode",
        "parameters": {
            "type": "object",
            "properties": {
                "id": {"type": "string"},
                "signal": {
                    "type": "string",
                    "enum": ["positive", "negative", "neutral"],
                },
                "batch": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "id": {"type": "string"},
                            "signal": {"type": "string"},
                        },
                    },
                    "description": "Batch feedback: list of {id, signal} pairs",
                },
            },
        },
    },
    {
        "name": "plur_capture",
        "description": "Record an episode to the timeline",
        "parameters": {
            "type": "object",
            "properties": {"summary": {"type": "string"}},
            "required": ["summary"],
        },
    },
    {
        "name": "plur_timeline",
        "description": "Query the episodic timeline",
        "parameters": {
            "type": "object",
            "properties": {
                "query": {"type": "string"},
                "limit": {"type": "integer", "default": 20},
            },
        },
    },
    {
        "name": "plur_status",
        "description": "Check PLUR system health",
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "name": "plur_sync",
        "description": "Cross-device sync via git",
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "name": "plur_packs_list",
        "description": "List installed engram packs",
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "name": "plur_packs_install",
        "description": "Install an engram pack",
        "parameters": {
            "type": "object",
            "properties": {"source": {"type": "string"}},
            "required": ["source"],
        },
    },
    {
        "name": "plur_ingest",
        "description": "Extract and save engrams from content (text, logs, conversations)",
        "parameters": {
            "type": "object",
            "properties": {
                "content": {
                    "type": "string",
                    "description": "Text content to extract engrams from",
                },
                "source": {"type": "string", "description": "Source identifier"},
                "extract_only": {
                    "type": "boolean",
                    "default": False,
                    "description": "If true, extract but don't save",
                },
                "scope": {"type": "string"},
                "domain": {"type": "string"},
            },
            "required": ["content"],
        },
    },
    {
        "name": "plur_packs_export",
        "description": "Export engrams as a shareable pack",
        "parameters": {
            "type": "object",
            "properties": {
                "name": {"type": "string"},
                "domain": {"type": "string"},
                "scope": {"type": "string"},
            },
            "required": ["name"],
        },
    },
    {
        "name": "plur_promote",
        "description": "Promote an engram — increase its activation and priority",
        "parameters": {
            "type": "object",
            "properties": {"id": {"type": "string"}},
            "required": ["id"],
        },
    },
    {
        "name": "plur_stores_add",
        "description": "Add a knowledge store path",
        "parameters": {
            "type": "object",
            "properties": {
                "path": {"type": "string"},
                "scope": {"type": "string", "default": "global"},
                "shared": {"type": "boolean", "default": False},
                "readonly": {"type": "boolean", "default": False},
            },
            "required": ["path"],
        },
    },
    {
        "name": "plur_stores_list",
        "description": "List configured knowledge stores",
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "name": "plur_similarity_search",
        "description": (
            "Search engrams by cosine similarity, returning scores. "
            "Scores > 0.9 indicate duplicates, 0.7-0.9 related, < 0.7 new."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Search query"},
                "limit": {"type": "integer", "default": 10},
                "scope": {"type": "string"},
            },
            "required": ["query"],
        },
    },
    # Meta-engram tools (4) — mirrors the standalone path's META_TOOL_SCHEMAS.
    {
        "name": "plur_extract_meta",
        "description": "Start meta-engram extraction — distills cross-domain principles",
        "parameters": {
            "type": "object",
            "properties": {"dry_run": {"type": "boolean", "default": False}},
        },
    },
    {
        "name": "plur_meta_submit_analysis",
        "description": "Submit analysis responses for active meta-extraction pipeline",
        "parameters": {
            "type": "object",
            "properties": {
                "responses": {"type": "array", "items": {"type": "string"}},
            },
            "required": ["responses"],
        },
    },
    {
        "name": "plur_meta_engrams",
        "description": "List meta-engrams — cross-domain principles",
        "parameters": {
            "type": "object",
            "properties": {
                "domain": {"type": "string"},
                "min_confidence": {"type": "number"},
            },
        },
    },
    {
        "name": "plur_validate_meta",
        "description": "Test a meta-engram against a new domain",
        "parameters": {
            "type": "object",
            "properties": {
                "id": {"type": "string"},
                "domain": {"type": "string"},
            },
            "required": ["id", "domain"],
        },
    },
]
_META_TOOLS = frozenset(s["name"] for s in _PLUR_TOOL_SCHEMAS[18:])
