"""Re-export canonical learning extraction from ``plur_ai.learner``."""
from __future__ import annotations

from plur_ai.learner import (  # noqa: F401
    _ALT_MARKER_PATTERN,
    _BRAIN_PATTERN,
    _MEMORY_LINE_RE,
    _extract_lines,
    _is_memory_line,
    _sentence_fallback,
    extract_learning_patterns,
)

__all__ = ["extract_learning_patterns"]
