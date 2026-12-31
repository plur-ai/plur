"""PlurMemory in a real OpenAI Agents SDK run, with a scripted Model."""
import json

import pytest

pytest.importorskip("agents")

from agents import Agent, Model, ModelResponse, RunConfig, Runner, SQLiteSession, Usage
from openai.types.responses import ResponseFunctionToolCall, ResponseOutputMessage, ResponseOutputText

from contract import SCOPE, Call, Contract, Request
from plur_ai import Plur
from plur_ai.integrations.openai_agents import PlurCapture, PlurMemory, create_plur_tools


class Scripted(Model):
    def __init__(self, replies) -> None:
        self.replies, self.seen = iter(replies), []

    async def get_response(self, system_instructions, input, model_settings, tools, *args, **kwargs):
        told = {t.name: [t.description, t.params_json_schema] for t in tools}
        self.seen.append(Request(system_instructions or "", json.dumps(input), told))
        reply, n = next(self.replies), str(len(self.seen))
        if isinstance(reply, Call):
            item = ResponseFunctionToolCall(
                type="function_call", name=reply.name, arguments=json.dumps(reply.args), call_id=f"call-{id(self)}-{n}"
            )
        else:
            text = ResponseOutputText(type="output_text", text=reply, annotations=[])
            item = ResponseOutputMessage(id=n, type="message", role="assistant", status="completed", content=[text])
        return ModelResponse(output=[item], usage=Usage(), response_id=None)

    def stream_response(self, *args, **kwargs):
        raise NotImplementedError


class TestOpenAIAgents(Contract):
    module = "openai_agents"

    def scripted(self, replies):
        model = Scripted(replies)
        return model, model.seen

    def drive(self, replies, *prompts, capture=False):
        model, seen = self.scripted(replies)
        agent = Agent("a", instructions="Be brief.", model=model, tools=create_plur_tools(scope=SCOPE))
        session = SQLiteSession("s")
        config = RunConfig(call_model_input_filter=PlurMemory(scope=SCOPE), tracing_disabled=True)
        hooks = PlurCapture(scope=SCOPE) if capture else None
        for prompt in prompts:
            result = Runner.run_sync(agent, prompt, session=session, run_config=config, hooks=hooks)
        return seen, result.final_output

    def test_an_agent_without_instructions(self, stub):
        Plur().learn("deploy with blue-green")
        model, seen = self.scripted(["ok"])
        config = RunConfig(call_model_input_filter=PlurMemory(), tracing_disabled=True)
        message = {"role": "user", "content": [{"type": "input_text", "text": "deploy?"}]}
        Runner.run_sync(Agent("a", model=model), [message], run_config=config)
        assert "blue-green" in seen[0].system
