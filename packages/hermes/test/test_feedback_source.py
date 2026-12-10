"""What the plugin infers from a reply is sent as an automatic rating (#1421)."""
import json
import os
import stat
import sys
from unittest.mock import MagicMock

import pytest

from plur_hermes.bridge import PlurBridge, PlurBridgeError
from plur_hermes.memory_provider import PlurMemoryProvider

RULE = "always use pnpm for installs"


def fake_cli(tmp_path, body):
    cli = tmp_path / "plur"
    cli.write_text(f'#!/bin/sh\necho "$@" >> "{tmp_path}/calls"\n{body}\n')
    cli.chmod(cli.stat().st_mode | stat.S_IXUSR)
    bridge = PlurBridge()
    bridge._binary = str(cli)
    return bridge, lambda: (tmp_path / "calls").read_text().splitlines()


def test_both_paths_mark_inferred_signals_and_a_tool_rating_stays_explicit():
    import plur_hermes
    bridge = MagicMock(_plur_path=None, operator_scope=None)
    bridge.inject.return_value = {"count": 1, "directives": RULE, "results": [{"id": "E1", "statement": RULE}]}
    ctx = MagicMock(spec=["register_hook", "register_tool"])
    with pytest.MonkeyPatch.context() as m:
        m.setattr(plur_hermes, "PlurBridge", lambda: bridge)
        m.setattr(plur_hermes, "_install_skill", lambda _dir: None)
        plur_hermes.register(ctx)
    hooks = {c.args[0]: c.args[1] for c in ctx.register_hook.call_args_list}
    hooks["pre_llm_call"]("s", "q")
    hooks["post_llm_call"]("s", RULE)
    bridge.feedback.assert_called_once_with(batch=[("E1", "positive")], source="auto")
    bridge.feedback.reset_mock()
    p = PlurMemoryProvider(bridge=bridge)
    p.prefetch("q", session_id="s")
    p.sync_turn("u", RULE, session_id="s")
    bridge.feedback.assert_called_once_with(batch=[("E1", "positive")], source="auto")
    bridge.feedback.reset_mock()
    p.handle_tool_call("plur_feedback", {"id": "E1", "signal": "positive"})
    bridge.feedback.assert_called_once_with("E1", "positive")


@pytest.mark.skipif(sys.platform == "win32", reason="a shell script stands in for the CLI")
def test_feedback_passes_source_flag_when_provided(tmp_path):
    bridge, calls = fake_cli(tmp_path, 'echo \'{"ok": true}\'')
    assert bridge.feedback(batch=[("ENG-1", "positive")], source="auto") == {"ok": True}
    assert "--source auto" in calls()[0]
    assert bridge.feedback("ENG-1", "positive") == {"ok": True}
    assert "--source" not in calls()[1]


@pytest.mark.skipif(sys.platform == "win32", reason="a shell script stands in for the CLI")
def test_a_cli_without_the_flag_gets_no_automatic_ratings_and_is_asked_once(tmp_path, caplog):
    refuse = "case \"$*\" in *--source*) printf 'Unrecognised flag:\\n  --source\\n' >&2; exit 1 ;; esac; echo '{\"ok\": true}'"
    bridge, calls = fake_cli(tmp_path, refuse)
    with caplog.at_level("WARNING", logger="plur_hermes.bridge"):
        for _ in range(2):
            assert "skipped" in bridge.feedback(batch=[("ENG-1", "positive")], source="auto")
    assert len(calls()) == 1
    assert [r.getMessage() for r in caplog.records].count(
        "PLUR: automatic ratings are skipped: they need @plur-ai/cli 0.25.0 or later") == 1
    assert bridge.feedback("ENG-1", "positive") == {"ok": True}
    assert "--source" not in calls()[1]


@pytest.mark.skipif(sys.platform == "win32", reason="a shell script stands in for the CLI")
def test_any_other_failure_is_still_an_error(tmp_path):
    bridge, _ = fake_cli(tmp_path, "echo 'no such memory' >&2; exit 1")
    with pytest.raises(PlurBridgeError, match="no such memory"):
        bridge.feedback("ENG-1", "positive", source="auto")


@pytest.mark.skipif(not os.environ.get("PLUR_CLI"), reason="set PLUR_CLI to the built CLI (node .../packages/cli/dist/index.js)")
def test_an_inferred_positive_leaves_commitment_unchanged(tmp_path):
    store = tmp_path / "store"
    store.mkdir()
    here = json.dumps(os.path.realpath(os.getcwd()))
    (store / "folders.yaml").write_text(f"version: 1\nfolders:\n  - path: {here}\n    plur: on\n")
    cli = tmp_path / "plur"
    cli.write_text(f'#!/bin/sh\nexec {os.environ["PLUR_CLI"]} "$@"\n')
    cli.chmod(0o755)
    bridge = PlurBridge()
    bridge._binary, bridge._plur_path = str(cli), str(store)

    def rows():
        text = (store / "engrams.yaml").read_text()
        return [line.strip() for line in text.splitlines() if line.strip().startswith("commitment:")]

    eid = bridge.learn(RULE, scope="global")["id"]
    before = rows()
    for _ in range(4):
        result = bridge.feedback(batch=[(eid, "positive")], source="auto")
        assert result["success"] is True
    assert rows() == before
    for _ in range(4):
        bridge.feedback(batch=[(eid, "positive")])
    assert rows() != before
