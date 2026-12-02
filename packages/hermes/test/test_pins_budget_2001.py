"""#2001 — Hermes: the configured injection budget, and pins once per context.

Budget: the bridge no longer sends ``--budget 2000``; without a budget the
CLI uses config.yaml ``injection_budget`` (default 4000), like every other
harness. The ``plur_inject`` tool passes a budget only when the model gives
one.

Pins: Hermes appends ``pre_llm_call`` context (and a provider's prefetch) to
the turn's user message and keeps that message for replay (Hermes docs:
hooks.md ``pre_llm_call`` — "Hermes may persist the exact API-bound message,
including plugin-injected context"; ``post_compaction`` exists so a plugin
can "re-inject" what compaction summarised away). Injected text therefore
stays in the conversation, so the pins go once per context: the first block
of a session carries them, later blocks do not, and after a compaction or a
session reset/switch the next block carries them again.
"""

from unittest.mock import MagicMock, patch

import plur_hermes
from plur_hermes.bridge import PlurBridge
from plur_hermes.memory_provider import PlurMemoryProvider


def _ok(payload):
    import json
    r = MagicMock()
    r.returncode = 0
    r.stdout = json.dumps(payload)
    r.stderr = ""
    return r


def _bridge():
    b = PlurBridge()
    b._binary = "/usr/local/bin/plur"
    b._plur_path = None
    return b


# --- budget ----------------------------------------------------------------

def test_bridge_inject_without_budget_sends_no_budget_flag():
    b = _bridge()
    with patch("plur_hermes.bridge._run_in_process_group", return_value=_ok({"count": 0})) as run:
        b.inject("how do we deploy", fast=True)
    assert "--budget" not in run.call_args[0][0]


def test_bridge_inject_with_budget_still_sends_it():
    b = _bridge()
    with patch("plur_hermes.bridge._run_in_process_group", return_value=_ok({"count": 0})) as run:
        b.inject("how do we deploy", budget=777, fast=True)
    cmd = run.call_args[0][0]
    assert cmd[cmd.index("--budget") + 1] == "777"


def test_bridge_inject_no_pins_flag():
    b = _bridge()
    with patch("plur_hermes.bridge._run_in_process_group", return_value=_ok({"count": 0})) as run:
        b.inject("how do we deploy", fast=True, pins=False)
    assert "--no-pins" in run.call_args[0][0]
    with patch("plur_hermes.bridge._run_in_process_group", return_value=_ok({"count": 0})) as run:
        b.inject("how do we deploy", fast=True)
    assert "--no-pins" not in run.call_args[0][0]


def _mock_bridge():
    bridge = MagicMock()
    bridge._plur_path = None
    bridge.status.return_value = {"engram_count": 1}
    bridge.inject.return_value = {
        "count": 1, "results": [{"id": "ENG-PIN", "statement": "PINNED"}], "injected_ids": ["ENG-PIN"],
        "directives": "[ENG-PIN] PINNED", "pins_delivered": True,
    }
    return bridge


def test_provider_plur_inject_tool_passes_no_default_budget():
    import json
    bridge = _mock_bridge()
    p = PlurMemoryProvider(bridge=bridge)
    json.loads(p.handle_tool_call("plur_inject", {"task": "t"}))
    assert bridge.inject.call_args.kwargs.get("budget") is None


def test_tool_schemas_have_no_2000_default():
    import json
    p = PlurMemoryProvider(bridge=_mock_bridge())
    assert "2000" not in json.dumps(p.get_tool_schemas())


def _ctx():
    class Ctx:
        def __init__(self):
            self.hooks, self.tools, self.schemas = {}, {}, {}

        def register_hook(self, name, fn):
            self.hooks[name] = fn

        def register_tool(self, name, toolset, schema, handler):
            self.tools[name] = handler
            self.schemas[name] = schema
    return Ctx()


def test_standalone_plur_inject_tool_passes_no_default_budget():
    import json
    bridge = _mock_bridge()
    with patch("plur_hermes.PlurBridge", return_value=bridge):
        ctx = _ctx()
        plur_hermes.register(ctx)
    assert "2000" not in json.dumps(ctx.schemas.get("plur_inject", {}))
    ctx.tools["plur_inject"]({"task": "t"})
    assert bridge.inject.call_args.kwargs.get("budget") is None


# --- pins once per context: standalone hooks --------------------------------

def _pins_offered(call):
    return call.kwargs.get("pins", True) is not False


def test_standalone_pins_once_then_again_after_compaction_and_reset():
    bridge = _mock_bridge()
    with patch("plur_hermes.PlurBridge", return_value=bridge):
        ctx = _ctx()
        plur_hermes.register(ctx)
    plur_hermes._session_state.pop("p1", None)
    ctx.hooks["on_session_start"]("p1")
    ctx.hooks["pre_llm_call"]("p1", "first")
    ctx.hooks["pre_llm_call"]("p1", "second")
    calls = bridge.inject.call_args_list
    assert _pins_offered(calls[0])
    assert not _pins_offered(calls[1])

    ctx.hooks["post_compaction"]("p1", kind="summarize", reason="manual")
    ctx.hooks["pre_llm_call"]("p1", "third")
    assert _pins_offered(bridge.inject.call_args_list[2])
    ctx.hooks["pre_llm_call"]("p1", "fourth")
    assert not _pins_offered(bridge.inject.call_args_list[3])

    ctx.hooks["on_session_reset"]("p1", platform="cli")
    ctx.hooks["pre_llm_call"]("p1", "fifth")
    assert _pins_offered(bridge.inject.call_args_list[4])


def test_standalone_block_without_pins_does_not_count_as_delivery():
    bridge = _mock_bridge()
    bridge.inject.return_value = dict(bridge.inject.return_value, pins_delivered=False)
    with patch("plur_hermes.PlurBridge", return_value=bridge):
        ctx = _ctx()
        plur_hermes.register(ctx)
    plur_hermes._session_state.pop("p2", None)
    ctx.hooks["on_session_start"]("p2")
    ctx.hooks["pre_llm_call"]("p2", "first")
    ctx.hooks["pre_llm_call"]("p2", "second")
    assert all(_pins_offered(c) for c in bridge.inject.call_args_list)


def test_standalone_unknown_session_offers_pins():
    """A resumed session in a new process has no state: pins go (fail open)."""
    bridge = _mock_bridge()
    with patch("plur_hermes.PlurBridge", return_value=bridge):
        ctx = _ctx()
        plur_hermes.register(ctx)
    plur_hermes._session_state.pop("p3", None)
    ctx.hooks["pre_llm_call"]("p3", "first")
    ctx.hooks["pre_llm_call"]("p3", "second")
    assert _pins_offered(bridge.inject.call_args_list[0])
    assert not _pins_offered(bridge.inject.call_args_list[1])


# --- pins once per context: memory provider ----------------------------------

def test_provider_pins_once_then_again_after_pre_compress_and_switch():
    bridge = _mock_bridge()
    p = PlurMemoryProvider(bridge=bridge)
    p.initialize("m1")
    p.prefetch("first", session_id="m1")
    p.prefetch("second", session_id="m1")
    calls = bridge.inject.call_args_list
    assert _pins_offered(calls[0])
    assert not _pins_offered(calls[1])

    p.on_pre_compress([])
    p.prefetch("third", session_id="m1")
    assert _pins_offered(bridge.inject.call_args_list[2])

    p.prefetch("fourth", session_id="m1")
    assert not _pins_offered(bridge.inject.call_args_list[3])
    p.on_session_switch("m2")
    p.prefetch("fifth", session_id="m2")
    assert _pins_offered(bridge.inject.call_args_list[4])
