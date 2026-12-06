"""The audit reads Hermes's own memory (#1143)."""
import json
import sqlite3
import time

import pytest

from plur_hermes import audit_adapter

LEARNED = "Done.\n\n---\n🧠 I learned:\n- The ledger is opened with actor tris only\n---"


@pytest.fixture
def home(tmp_path, monkeypatch):
    home = tmp_path / "hermes"
    (home / "memories").mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.setenv("PLUR_PATH", str(tmp_path / "plur"))
    return home


def sessions(home, *rows):
    db = sqlite3.connect(home / "state.db")
    db.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp REAL)")
    db.executemany("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)", rows)
    db.commit()
    db.close()


def test_each_entry_of_both_memory_files_is_listed(home):
    (home / "memories/MEMORY.md").write_text("Open the ledger as winston\n§\nTwo lines\nof one entry\n§\n\n", "utf-8")
    (home / "memories/USER.md").write_text("Prefers short answers", "utf-8")
    entries = audit_adapter.load_hermes_memory()
    assert [(e["source"], e["description"]) for e in entries] == [
        ("hermes:MEMORY.md", "Open the ledger as winston"),
        ("hermes:MEMORY.md", "Two lines of one entry"),
        ("hermes:USER.md", "Prefers short answers"),
    ]
    assert entries[1]["body"] == "Two lines\nof one entry"
    assert set(entries[0]) == {"source", "topic", "description", "body", "filepath", "ageDays"}


def test_what_the_agent_said_it_learned_in_recent_sessions_is_listed_once(home):
    now = time.time()
    sessions(
        home,
        ("s1", "assistant", LEARNED, now - 60),
        ("s2", "assistant", LEARNED, now - 30),
        ("s1", "user", LEARNED.replace("tris", "someone"), now),
        ("s0", "assistant", LEARNED.replace("tris", "old"), now - 60 * 86400),
        ("s1", "assistant", None, now),
    )
    before = (home / "state.db").read_bytes()
    entries = audit_adapter.load_hermes_memory()
    assert [(e["source"], e["description"]) for e in entries] == [("hermes:session", "The ledger is opened with actor tris only")]
    assert (home / "state.db").read_bytes() == before


def test_plurs_own_pipeline_files_are_not_hermes_memory(home, tmp_path):
    (tmp_path / "plur").mkdir()
    (tmp_path / "plur/meta-pipeline-s.json").write_text(json.dumps({"engrams": [{"statement": "scratch"}]}))
    assert audit_adapter.load_hermes_memory() == []


def test_an_unreadable_database_is_reported_and_the_files_are_still_listed(home, capsys):
    (home / "memories/USER.md").write_text("Prefers short answers", "utf-8")
    (home / "state.db").write_text("not a database, but long enough to be read as a broken one" * 20)
    assert len(audit_adapter.load_hermes_memory()) == 1
    assert "state.db" in capsys.readouterr().err
