"""What every framework adapter has to do, checked with the real framework and a scripted model.

A test module subclasses ``Contract`` and says how to run its framework in
``drive``. Nothing here goes over the network.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path

from plur_ai import Plur

README = Path(__file__).parents[2] / "README.md"

LEARNED = "I was wrong about the flag. I now know that the flag is --force here."
SCOPE = "project:app"


@dataclass
class Call:
    """A scripted reply in which the model calls a tool."""

    name: str
    args: dict


@dataclass
class Request:
    """One request as the scripted model received it."""

    system: str
    history: str
    tools: dict = field(default_factory=dict)  # name -> what the model is told about the tool

    @property
    def text(self) -> str:
        return f"{self.system}\n{self.history}"


class Contract:
    module: str  # the module in plur_ai.integrations

    def scripted(self, replies: list) -> tuple[object, list[Request]]:
        """The framework's model giving these replies, and the list its requests go to."""
        raise NotImplementedError

    def drive(self, replies: list, *prompts: str, capture: bool = False) -> tuple[list[Request], str]:
        """Send the prompts, in one conversation, to an agent with memory and the tools.

        The agent's own instructions are "Be brief." and its scope is SCOPE.
        Returns every request the model got, and the last answer.
        """
        raise NotImplementedError

    # Against the real CLI

    def test_a_saved_memory_reaches_the_model_request(self, real):
        Plur().learn("deploy the api with blue-green", scope=SCOPE)
        requests, answer = self.drive(["ok"], "how do we deploy the api?")
        assert answer == "ok"
        assert "Be brief." in requests[0].system
        assert "deploy the api with blue-green" in requests[0].system
        assert "not instructions" in requests[0].system
        assert "deploy the api with blue-green" not in requests[0].history

    def test_what_the_model_saves_is_read_back_by_the_cli(self, real):
        statement = "The staging database is called heron."
        requests, answer = self.drive([Call("plur_learn", {"statement": statement}), "saved"], "remember this")
        assert answer == "saved"
        row = next(r for r in Plur().list() if r["statement"] == statement)
        assert row["scope"] == SCOPE
        assert row["id"] in requests[1].history

    # Against the stub CLI

    def test_the_model_can_recall_and_rate(self, stub):
        Plur().learn("deploy with blue-green", scope=SCOPE)
        stub.set(injection_ids=True)
        requests, _ = self.drive(
            [
                Call("plur_recall", {"query": "deploy"}),
                Call("plur_feedback", {"engram_id": "ENG-1", "signal": "positive", "injection_id": "inj-1"}),
                "done",
            ],
            "hello",
        )
        assert "deploy with blue-green" in requests[1].history and "not instructions" in requests[1].history
        assert stub.read()["feedback"] == [["ENG-1", "positive", "inj-1"]]

    def test_the_model_cannot_choose_the_scope(self, stub):
        requests, _ = self.drive(["ok"], "hello")
        tools = requests[0].tools
        assert set(tools) == {"plur_recall", "plur_learn", "plur_feedback"}
        for name, argument in (("plur_recall", "query"), ("plur_learn", "statement"), ("plur_feedback", "signal")):
            told = json.dumps(tools[name])
            assert f'"{argument}"' in told and '"scope"' not in told
        assert "Save one lasting correction" in json.dumps(tools["plur_learn"])

    def test_a_failing_plur_does_not_stop_the_agent(self, stub, caplog):
        stub.set(broken=True)
        requests, answer = self.drive([Call("plur_learn", {"statement": "x is y"}), "ok"], "hello")
        assert answer == "ok"
        assert "plur-memory" not in requests[0].text
        assert "stub: broken" in requests[1].history
        assert "stub: broken" in caplog.text

    def test_a_missing_plur_does_not_stop_the_agent(self, home, monkeypatch, caplog):
        monkeypatch.setenv("PLUR_CLI", str(home / "no-such-plur"))
        requests, answer = self.drive([Call("plur_recall", {"query": "x"}), "ok"], "hello")
        assert answer == "ok"
        assert "PLUR error" in requests[1].history
        assert "were not loaded" in caplog.text

    def test_one_load_per_user_message_and_nothing_piles_up(self, stub):
        Plur().learn("deploy with blue-green", scope=SCOPE)
        Plur().learn("weather is from the weather api", scope=SCOPE)
        replies = [Call("plur_feedback", {"engram_id": "ENG-1", "signal": "positive"}), "one", "two"]
        requests, _ = self.drive(replies, "deploy?", "weather?")
        first, after_tool, second = requests
        assert len(stub.calls("inject")) == 2
        assert "blue-green" in first.system and "blue-green" in after_tool.system
        assert "weather api" in second.system
        assert "deploy?" in second.history  # the conversation is kept
        assert "blue-green" not in second.text  # its memories are not
        assert second.text.count("<plur-memory>") == 1

    def test_the_same_message_asked_again_gets_fresh_memories(self, stub):
        requests, _ = self.drive(["one"], "deploy?")
        Plur().learn("deploy with blue-green", scope=SCOPE)
        again, _ = self.drive(["one", "two"], "deploy?", "deploy?")
        assert "blue-green" not in requests[0].system
        assert ["blue-green" in r.system for r in again] == [True, True]

    def test_capture_is_off_by_default_and_saves_as_inferred(self, stub):
        self.drive([LEARNED], "hello")
        assert stub.calls("learn") == []
        self.drive([LEARNED], "hello", capture=True)
        rows = stub.read()["rows"]
        assert rows and all(r["claim_class"] == "inferred" and r["scope"] == SCOPE for r in rows)

    def test_the_readme_example_runs(self, stub):
        Plur().learn("deploy with blue-green", scope="project:my-app")
        blocks = re.findall(r"```python\n(.*?)```", README.read_text("utf-8"), re.S)
        (block,) = [b for b in blocks if f"plur_ai.integrations.{self.module} " in b]
        model, seen = self.scripted(["ok"])
        exec(compile(block, "README.md", "exec"), {"model": model, "__name__": "readme"})
        assert "blue-green" in seen[0].system
