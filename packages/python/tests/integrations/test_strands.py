"""PlurMemory in a real Strands agent, with a scripted Model."""
import json

import pytest

pytest.importorskip("strands")

from strands import Agent
from strands.models import Model

from contract import SCOPE, Call, Contract, Request
from plur_ai import Plur
from plur_ai.integrations.strands import PlurMemory


class Scripted(Model):
    def __init__(self, replies) -> None:
        self.replies, self.seen = iter(replies), []

    async def stream(self, messages, tool_specs=None, system_prompt=None, *, system_prompt_content=None, **kwargs):
        system = "\n".join(b.get("text", "") for b in system_prompt_content or []) or system_prompt or ""
        self.seen.append(Request(system, json.dumps(messages), {t["name"]: t for t in tool_specs or []}))
        reply = next(self.replies)
        yield {"messageStart": {"role": "assistant"}}
        if isinstance(reply, Call):
            use = {"toolUseId": f"t{len(self.seen)}", "name": reply.name}
            yield {"contentBlockStart": {"start": {"toolUse": use}}}
            yield {"contentBlockDelta": {"delta": {"toolUse": {"input": json.dumps(reply.args)}}}}
        else:
            yield {"contentBlockStart": {"start": {}}}
            yield {"contentBlockDelta": {"delta": {"text": reply}}}
        yield {"contentBlockStop": {}}
        yield {"messageStop": {"stopReason": "tool_use" if isinstance(reply, Call) else "end_turn"}}

    def update_config(self, **config):
        pass

    def get_config(self):
        return {}

    def structured_output(self, *args, **kwargs):
        raise NotImplementedError


class TestStrands(Contract):
    module = "strands"

    def scripted(self, replies):
        model = Scripted(replies)
        return model, model.seen

    def drive(self, replies, *prompts, capture=False, system="Be brief."):
        model, seen = self.scripted(replies)
        plugin = PlurMemory(scope=SCOPE, capture=capture)
        self.agent = Agent(model=model, system_prompt=system, plugins=[plugin], callback_handler=None)
        for prompt in prompts:
            result = self.agent(prompt)
        return seen, str(result).strip()

    def test_memories_are_not_in_the_messages_or_the_agents_prompt(self, stub):
        Plur().learn("deploy with blue-green", scope=SCOPE)
        for system in (None, "Be brief.", [{"text": "Be brief."}, {"cachePoint": {"type": "default"}}]):
            requests, _ = self.drive(["ok"], "deploy?", system=system)
            assert "blue-green" in requests[0].system
            assert "blue-green" not in f"{self.agent.messages} {self.agent.system_prompt}"
