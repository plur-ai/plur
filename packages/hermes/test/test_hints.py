"""Hints and extension calls reach the CLI as arguments."""
from plur_hermes.bridge import PlurBridge


def test_hints_and_extension_calls(monkeypatch):
    seen = []
    bridge = PlurBridge()
    monkeypatch.setattr(bridge, "call", lambda command, args=None, **_: seen.append([command, *(args or [])]) or {})
    bridge.recall("q", hints={"shape": "lookup"})
    bridge.inject("-task", hints={"v": "3"})
    bridge.extensions_doctor()
    bridge.extension_call("router", "stats", {"day": 1})
    assert seen == [
        ["recall", "--limit", "10", "--hint", "shape=lookup", "--", "q"],
        ["inject", "--fast", "--hint", 'v="3"', "--", "-task"],
        ["extensions", "doctor"],
        ["ext", "router", "stats", "--args", '{"day": 1}'],
    ]
