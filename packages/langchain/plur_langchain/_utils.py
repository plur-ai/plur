"""The shared adapter of ``plur_ai``, logging as ``plur_langchain``."""
from __future__ import annotations

import logging
from functools import partial

from plur_ai import adapter
from plur_ai.adapter import make_bridge

logger = logging.getLogger("plur_langchain")

load_memories = partial(adapter.load_memories, log=logger)
save_inferred = partial(adapter.save_inferred, log=logger)

__all__ = ["load_memories", "make_bridge", "save_inferred"]
