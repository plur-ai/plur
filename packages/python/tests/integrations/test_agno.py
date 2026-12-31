"""PlurMemory in a real Agno agent, with a scripted Model."""
import asyncio
import json
from dataclasses import dataclass, field

import pytest

pytest.importorskip("agno")

from agno.agent import Agent
from agno.db.in_memory import InMemoryDb
from agno.learn import LearningMachine
from agno.models.base import Model
from agno.models.response import ModelResponse

from contract import LEARNED, SCOPE, Call, Contract, Request
from plur_ai import Plur
from plur_ai.integrations.agno import PlurMemory


@dataclass
class Scripted(Model):
    id: str = "scripted"
    replies: list = field(default_factory=list)
    seen: list = field(default_factory=list)

    def invoke(self, messages, tools=None, **kwargs):
        system = "\n".join(str(m.content) for m in messages if m.role == "system")
        history = "\n".join(str(m.content) for m in messages if m.role != "system")
        self.seen.append(Request(system, history, {t["function"]["name"]: t for t in tools or []}))
        reply = self.replies.pop(0)
        if isinstance(reply, Call):
            call = {"name": reply.name, "arguments": json.dumps(reply.args)}
            return ModelResponse(role="assistant", tool_calls=[{"id": "1", "type": "function", "function": call}])
        return ModelResponse(role="assistant", content=reply)

    async def ainvoke(self, *args, **kwargs):
        return self.invoke(*args, **kwargs)

    def invoke_stream(self, *args, **kwargs):
        raise NotImplementedError

    ainvoke_stream = _parse_provider_response = _parse_provider_response_delta = invoke_stream


def build(replies, capture=False) -> Agent:
    memory = PlurMemory(scope=SCOPE)
    return Agent(
        model=Scripted(replies=replies),
        instructions="Be brief.",
        db=InMemoryDb(),
        session_id="s",
        learning=LearningMachine(custom_stores={"plur": memory}),
        post_hooks=[memory.capture] if capture else None,
        add_history_to_context=True,
        telemetry=False,
    )


class TestAgno(Contract):
    module = "agno"

    def scripted(self, replies):
        model = Scripted(replies=list(replies))
        return model, model.seen

    def drive(self, replies, *prompts, capture=False):
        agent = build(list(replies), capture)
        for prompt in prompts:
            result = agent.run(prompt)
        return agent.model.seen, result.content

    def test_async(self, stub):
        Plur().learn("deploy with blue-green", scope=SCOPE)
        agent = build([Call("plur_recall", {"query": "deploy"}), LEARNED], capture=True)
        asyncio.run(agent.arun("deploy?"))
        first, second = agent.model.seen
        assert "blue-green" in first.system and "blue-green" in second.history
        assert stub.read()["rows"][-1]["claim_class"] == "inferred"
