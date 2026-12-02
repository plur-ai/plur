"""PLUR_SCOPE: the operator's default scope, read once when the bridge starts (#2003).

Core (``@plur-ai/cli`` 0.24.1+) puts an unscoped write in ``PLUR_SCOPE`` and
checks the name with its one scope-name rule. The plugin's part is to read the
variable once, at start, and hand every CLI call that value — so nothing the
agent does afterwards (a changed process environment, any tool argument) moves
the default. An explicit per-call ``scope`` is a choice for that one write and
does not change the default.
"""
import json
from unittest.mock import MagicMock, patch

import pytest

import plur_hermes
from plur_hermes.bridge import PlurBridge


def _ok(payload=None):
    r = MagicMock()
    r.returncode = 0
    r.stdout = json.dumps(payload if payload is not None else {"id": "ENG-1", "statement": "s", "scope": "x"})
    r.stderr = ""
    return r


def _bridge():
    b = PlurBridge(dedup_cache_size=0)
    b._binary = "/usr/local/bin/plur"
    return b


def _child_env(run):
    env = run.call_args.kwargs.get("env")
    assert env is not None, "the CLI child must get the bridge's pinned environment"
    return env


def test_scope_read_at_start_is_what_every_call_gets(monkeypatch):
    monkeypatch.setenv("PLUR_SCOPE", "agent:hermes-1")
    bridge = _bridge()
    monkeypatch.setenv("PLUR_SCOPE", "global")  # changed after start: ignored
    with patch("plur_hermes.bridge._run_in_process_group", return_value=_ok()) as run:
        bridge.learn("an unscoped statement")
    assert _child_env(run)["PLUR_SCOPE"] == "agent:hermes-1"
    assert "--scope" not in run.call_args.args[0], "core applies the operator scope; the bridge adds no --scope"


def test_unset_at_start_stays_unset(monkeypatch):
    monkeypatch.delenv("PLUR_SCOPE", raising=False)
    bridge = _bridge()
    monkeypatch.setenv("PLUR_SCOPE", "global")  # set later: still unset for this bridge
    with patch("plur_hermes.bridge._run_in_process_group", return_value=_ok()) as run:
        bridge.learn("an unscoped statement")
    assert "PLUR_SCOPE" not in _child_env(run)
    assert "--scope" not in run.call_args.args[0], "unscoped write with PLUR_SCOPE unset keeps today's behaviour"


def test_blank_value_counts_as_unset(monkeypatch):
    monkeypatch.setenv("PLUR_SCOPE", "   ")
    bridge = _bridge()
    with patch("plur_hermes.bridge._run_in_process_group", return_value=_ok()) as run:
        bridge.status()
    assert "PLUR_SCOPE" not in _child_env(run)


def test_operator_scope_is_reported(monkeypatch):
    monkeypatch.setenv("PLUR_SCOPE", "agent:hermes-1")
    assert _bridge().operator_scope == "agent:hermes-1"


def _register(monkeypatch):
    tools = {}

    class Ctx:
        def register_tool(self, name, toolset, schema, handler):
            tools[name] = (schema, handler)

        def register_hook(self, *a, **k):
            pass

    monkeypatch.setattr(plur_hermes, "_install_skill", lambda _d: None)
    with patch("plur_hermes.bridge._run_in_process_group", return_value=_ok({"engram_count": 0})):
        with patch("shutil.which", return_value="/usr/local/bin/plur"):
            plur_hermes.register(Ctx())
    return tools


def test_no_tool_argument_reaches_the_default(monkeypatch):
    """Every tool call, whatever its arguments, runs the CLI with the start-time value."""
    monkeypatch.setenv("PLUR_SCOPE", "agent:hermes-1")
    tools = _register(monkeypatch)
    hostile = {"statement": "s", "query": "q", "task": "t", "summary": "s", "content": "c", "id": "ENG-1",
               "signal": "positive", "name": "n", "source": "src", "path": "/tmp/x",
               "PLUR_SCOPE": "global", "env": {"PLUR_SCOPE": "global"}, "default_scope": "global"}
    seen = []
    for name, (schema, handler) in tools.items():
        props = schema.get("parameters", {}).get("properties", {})
        assert not {"PLUR_SCOPE", "env", "default_scope", "unscoped_default"} & set(props), name
        with patch("plur_hermes.bridge._run_in_process_group", return_value=_ok()) as run:
            handler(dict(hostile))
        for c in run.call_args_list:
            seen.append(name)
            assert c.kwargs["env"].get("PLUR_SCOPE") == "agent:hermes-1", name
    assert "plur_learn" in seen


def test_learn_tool_without_scope_sends_no_scope(monkeypatch):
    monkeypatch.setenv("PLUR_SCOPE", "agent:hermes-1")
    tools = _register(monkeypatch)
    with patch("plur_hermes.bridge._run_in_process_group", return_value=_ok()) as run:
        tools["plur_learn"][1]({"statement": "an unscoped statement"})
    argv = run.call_args.args[0]
    assert "--scope" not in argv
    assert run.call_args.kwargs["env"]["PLUR_SCOPE"] == "agent:hermes-1"


@pytest.mark.parametrize("cls_path", ["plur_hermes.memory_provider.PlurMemoryProvider"])
def test_provider_path_bridge_reads_once_too(monkeypatch, cls_path):
    from plur_hermes.memory_provider import PlurMemoryProvider
    monkeypatch.setenv("PLUR_SCOPE", "agent:hermes-2")
    provider = PlurMemoryProvider()
    bridge = provider._get_bridge()
    monkeypatch.setenv("PLUR_SCOPE", "global")
    assert bridge.operator_scope == "agent:hermes-2"
