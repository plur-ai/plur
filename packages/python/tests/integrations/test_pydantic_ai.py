"""PlurMemory in a real Pydantic AI agent, with a scripted FunctionModel."""
import pytest

pytest.importorskip("pydantic_ai")

from pydantic_ai import Agent
from pydantic_ai.messages import ModelMessagesTypeAdapter, ModelResponse, TextPart, ToolCallPart
from pydantic_ai.models.function import FunctionModel

from contract import SCOPE, Call, Contract, Request
from plur_ai import Plur
from plur_ai.integrations.pydantic_ai import PlurMemory


def body(messages) -> str:
    """The conversation without the instructions, which each saved request also names."""
    return "\n".join(str(p) for m in messages for p in m.parts)


class TestPydanticAI(Contract):
    module = "pydantic_ai"

    def scripted(self, replies):
        seen, script = [], iter(replies)

        def model(messages, info):
            tools = {t.name: [t.description, t.parameters_json_schema] for t in info.function_tools}
            seen.append(Request(info.instructions or "", body(messages), tools))
            reply = next(script)
            part = ToolCallPart(reply.name, reply.args) if isinstance(reply, Call) else TextPart(reply)
            return ModelResponse(parts=[part])

        return FunctionModel(model), seen

    def drive(self, replies, *prompts, capture=False):
        model, seen = self.scripted(replies)
        agent = Agent(model, instructions="Be brief.", capabilities=[PlurMemory(scope=SCOPE, capture=capture)])
        self.saved = []
        for prompt in prompts:
            result = agent.run_sync(prompt, message_history=self.saved)
            self.saved = result.all_messages()
        return seen, result.output

    def test_memories_are_not_in_the_saved_messages(self, stub):
        Plur().learn("deploy with blue-green", scope=SCOPE)
        requests, _ = self.drive(["ok"], "deploy?")
        assert "blue-green" in requests[0].system
        assert b"blue-green" not in ModelMessagesTypeAdapter.dump_json(self.saved)
