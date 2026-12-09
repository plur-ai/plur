"""#2001 — the Python client leaves the budget to config.yaml when none is given."""

from __future__ import annotations

import subprocess

from plur_ai import Plur
from plur_ai import bridge


def _capture(monkeypatch, out='{"count":0}\n'):
    seen: dict = {}

    def fake(cmd, *, env, timeout, input=None):
        seen["cmd"] = cmd
        seen["input"] = input
        return subprocess.CompletedProcess(cmd, 0, out, "")

    monkeypatch.setattr(bridge, "_run_in_process_group", fake)
    return seen




def test_inject_without_budget_leaves_it_to_config(monkeypatch):
    """#2001: no budget given means no --budget flag, so the CLI uses
    config.yaml injection_budget (default 4000) like every other harness."""
    seen = _capture(monkeypatch)
    Plur(binary="plur").inject("how do we deploy")
    assert "--budget" not in seen["cmd"]
    assert seen["cmd"] == ["plur", "inject", "--json", "--", "how do we deploy"]
