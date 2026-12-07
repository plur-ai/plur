"""One provider serves many sessions: each keeps its own state (#1083, #1084, #1086)."""
from pathlib import Path
from unittest.mock import MagicMock

import pytest

import plur_hermes
from plur_hermes import memory_provider
from plur_hermes.memory_provider import PlurMemoryProvider

LEARNED = "I learned:\n- always use pnpm not npm\n"


@pytest.fixture
def bridge():
    b = MagicMock()
    b.status.return_value = {"engram_count": 1}
    b.inject.return_value = {"count": 1, "directives": "d", "pins_delivered": True,
                             "results": [{"id": "E1", "statement": "always use pnpm"}]}
    return b


def captured(bridge):
    return [(c.args[0], c.kwargs["session"]) for c in bridge.capture.call_args_list]


def test_each_episode_has_its_own_sessions_id_platform_and_count(bridge):
    p = PlurMemoryProvider(bridge=bridge)
    p.initialize("A", platform="pa")
    p.sync_turn("u", LEARNED, session_id="A")
    p.initialize("B", platform="pb")
    p.on_session_end([])
    p.on_session_end([])
    assert captured(bridge) == [("Hermes session B [pb]", "B"), ("Hermes session A — 1 learnings captured [pa]", "A")]
    assert p._sessions == {}


def test_the_session_used_last_is_the_one_that_ends(bridge):
    p = PlurMemoryProvider(bridge=bridge)
    p.initialize("A", platform="pa")
    p.initialize("B", platform="pb")
    p.sync_turn("u", "a", session_id="A")
    p.on_session_end([])
    assert captured(bridge) == [("Hermes session A [pa]", "A")]


def test_a_session_after_a_switch_keeps_the_platform_and_gets_its_own_episode(bridge):
    p = PlurMemoryProvider(bridge=bridge)
    p.initialize("A", platform="pa")
    p.on_session_end([])
    p.on_session_switch("B", parent_session_id="A", reset=True)
    p.on_session_end([])
    assert captured(bridge)[1] == ("Hermes session B [pa]", "B")


def test_a_cron_session_beside_a_primary_one_saves_nothing(bridge):
    p = PlurMemoryProvider(bridge=bridge)
    p.initialize("cron", agent_context="cron")
    p.initialize("main", agent_context="primary")
    p.prefetch("q", session_id="cron")
    p.sync_turn("u", LEARNED, session_id="cron")
    bridge.learn.assert_not_called()
    bridge.feedback.assert_not_called()
    assert p._sessions["cron"].pending == []
    p.sync_turn("u", LEARNED, session_id="main")
    bridge.learn.assert_called_once()


def test_sessions_that_never_end_are_dropped_by_age_and_by_number(bridge, monkeypatch):
    now = [1000.0]
    monkeypatch.setattr(memory_provider.time, "monotonic", lambda: now[0])
    p = PlurMemoryProvider(bridge=bridge)
    for i in range(200):
        p.initialize(f"s{i}")
        p.prefetch("q", session_id=f"s{i}")
    assert len(p._sessions) == memory_provider._MAX_SESSIONS < 200
    assert "s199" in p._sessions and "s0" not in p._sessions
    now[0] += memory_provider._SESSION_IDLE_SECONDS - 1
    p.prefetch("q", session_id="s199")
    now[0] += 2
    p.initialize("new")
    assert list(p._sessions) == ["s199", "new"]


def test_both_paths_share_one_heuristic_and_one_set_of_schemas():
    package = Path(plur_hermes.__file__).parent
    source = "\n".join(f.read_text("utf-8") for f in package.glob("*.py"))
    for name in ("_CORRECTION_MARKERS =", "_FEEDBACK_MIN_CONFIDENCE =", "def _detect_injection_signal", '"name": "plur_learn"'):
        assert source.count(name) == 1, name
    assert plur_hermes._detect_injection_signal is memory_provider._detect_injection_signal
    ctx = MagicMock()
    with pytest.MonkeyPatch.context() as m:
        m.setattr(plur_hermes, "PlurBridge", lambda: MagicMock(_plur_path=None, operator_scope=None))
        m.setattr(plur_hermes, "_install_skill", lambda _dir: None)
        plur_hermes.register(ctx)
    registered = [c.kwargs["schema"] for c in ctx.register_tool.call_args_list]
    assert registered == PlurMemoryProvider(bridge=MagicMock()).get_tool_schemas()
    assert len(registered) == 22
