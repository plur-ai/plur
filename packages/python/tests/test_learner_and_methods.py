"""Tests for canonical plur_ai.learner and upgraded Plur SDK methods."""
from __future__ import annotations

import subprocess
import pytest

from plur_ai import Plur, PlurError, bridge, extract_learning_patterns


def _capture(monkeypatch, out: str = "{}\n"):
    seen: dict = {}

    def fake(cmd, *, env, timeout, input=None):
        seen["cmd"] = cmd
        seen["input"] = input
        return subprocess.CompletedProcess(cmd, 0, out, "")

    monkeypatch.setattr(bridge, "_run_in_process_group", fake)
    return seen


def test_learner_filters_memory_footer_lines():
    text = (
        "---\n🧠 I learned:\n"
        "- Always pin dependencies to exact versions\n"
        "Memory — recalled 2 · used: ENG-2026-0101-001 · written: ENG-2026-0101-002\n"
        "- Memory — none\n"
        "---"
    )
    assert extract_learning_patterns(text) == ["Always pin dependencies to exact versions"]


def test_list_returns_engrams_and_checks_shape(monkeypatch):
    seen = _capture(monkeypatch, '{"engrams": [{"id": "ENG-1"}]}\n')
    rows = Plur(binary="plur").list(scope="project:app", domain="ops", limit=10)
    assert rows == [{"id": "ENG-1"}]
    assert seen["cmd"] == [
        "plur", "list", "--json", "--scope", "project:app", "--domain", "ops", "--limit", "10",
    ]

    _capture(monkeypatch, '{"unexpected": true}\n')
    with pytest.raises(PlurError, match="did not return a list"):
        Plur(binary="plur").list()


def test_forget_feedback_stores_list_and_scoped_recall(monkeypatch):
    seen = _capture(monkeypatch, '{"ok": true}\n')
    Plur(binary="plur").forget("ENG-1", scope="primary", reason="stale")
    assert seen["cmd"] == ["plur", "forget", "--json", "ENG-1", "--reason", "stale", "--scope", "primary"]

    seen = _capture(monkeypatch, '{"ok": true}\n')
    Plur(binary="plur").forget("--path=/elsewhere", search=True)
    assert seen["cmd"] == ["plur", "forget", "--json", "--search", "--", "--path=/elsewhere"]

    seen = _capture(monkeypatch, '{"ok": true}\n')
    Plur(binary="plur").feedback("ENG-1", "positive", injection_id="inj-1", source="auto")
    assert seen["cmd"] == [
        "plur", "feedback", "--json", "ENG-1", "positive", "--injection-id", "inj-1", "--source", "auto",
    ]

    seen = _capture(monkeypatch, '{"stores": [{"scope": "team:eng", "url": "https://example.invalid"}]}\n')
    assert Plur(binary="plur").stores_list() == [{"scope": "team:eng", "url": "https://example.invalid"}]
    assert seen["cmd"] == ["plur", "stores", "--json", "list"]

    seen = _capture(monkeypatch, '{"results": [], "injection_id": "inj-2"}\n')
    raw = Plur(binary="plur").recall_raw("deploy", scope="project:app", domain="ops", limit=5)
    assert raw["injection_id"] == "inj-2"
    assert seen["cmd"] == [
        "plur", "recall", "--json", "--scope", "project:app", "--domain", "ops", "deploy", "--limit", "5",
    ]
