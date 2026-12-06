"""Hermes's working memory as JSON, for ``plur audit``.

    python -m plur_hermes.audit_adapter emit > hermes-memory.json
    plur audit --from-json hermes-memory.json

Reads from the Hermes home (``HERMES_HOME``, else ``~/.hermes``):

- ``memories/MEMORY.md`` and ``memories/USER.md``: one entry per note.
  ``plur audit --source hermes`` reads these two by itself.
- ``state.db``: what the agent said it learned in the sessions of the last
  days. Opened read-only.

The schema is MemoryEntry in packages/cli/src/commands/audit.ts.
"""

from __future__ import annotations

import json
import os
import sqlite3
import sys
import time
from pathlib import Path
from typing import TypedDict

from .learner import extract_learning_patterns

_SESSION_DAYS = 14
_MAX_SESSION_ENTRIES = 100


class HermesMemoryEntry(TypedDict):
    source: str
    topic: str
    description: str
    body: str
    filepath: str
    ageDays: float


def _hermes_home() -> Path:
    return Path(os.environ.get("HERMES_HOME", "").strip() or Path.home() / ".hermes")


def _entry(source: str, text: str, filepath: Path, written_at: float) -> HermesMemoryEntry:
    return {
        "source": f"hermes:{source}",
        "topic": "",
        # The audit searches for topic and description, so the text is the description.
        "description": " ".join(text.split())[:200],
        "body": text[:800],
        "filepath": str(filepath),
        "ageDays": (time.time() - written_at) / 86400,
    }


def _file_entries(path: Path) -> list[HermesMemoryEntry]:
    if not path.is_file():
        return []
    # Hermes separates its notes with a line holding only "§".
    notes = (note.strip() for note in path.read_text("utf-8", errors="replace").split("\n§\n"))
    return [_entry(path.name, note, path, path.stat().st_mtime) for note in notes if note]


def _session_entries(path: Path) -> list[HermesMemoryEntry]:
    if not path.is_file():
        return []
    db = sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)
    found: dict[str, HermesMemoryEntry] = {}
    try:
        rows = db.execute(
            "SELECT content, timestamp FROM messages WHERE role = 'assistant' AND content IS NOT NULL"
            " AND timestamp > ? ORDER BY timestamp DESC",
            (time.time() - _SESSION_DAYS * 86400,),
        )
        for content, timestamp in rows:
            for statement in extract_learning_patterns(str(content)):
                found.setdefault(statement, _entry("session", statement, path, timestamp))
            if len(found) >= _MAX_SESSION_ENTRIES:
                break
    finally:
        db.close()
    return list(found.values())[:_MAX_SESSION_ENTRIES]


def load_hermes_memory() -> list[HermesMemoryEntry]:
    """Every entry. A source that cannot be read is named on stderr and left out."""
    home = _hermes_home()
    entries: list[HermesMemoryEntry] = []
    for read, name in ((_file_entries, "memories/MEMORY.md"), (_file_entries, "memories/USER.md"), (_session_entries, "state.db")):
        try:
            entries += read(home / name)
        except (OSError, sqlite3.Error) as exc:
            print(f"plur audit: could not read {home / name}: {exc}", file=sys.stderr)
    return entries


def main() -> int:
    """CLI: `python -m plur_hermes.audit_adapter emit` writes JSON to stdout."""
    if sys.argv[1:2] == ["emit"]:
        json.dump(load_hermes_memory(), sys.stdout, indent=2)
        sys.stdout.write("\n")
        return 0
    sys.stderr.write("Usage: python -m plur_hermes.audit_adapter emit\n")
    return 1


if __name__ == "__main__":
    sys.exit(main())
