"""PlurPlugin in a real Google ADK runner, with a scripted BaseLlm."""
import json

import pytest

pytest.importorskip("google.adk")

from google.adk.agents import LlmAgent
from google.adk.apps import App
from google.adk.models import BaseLlm, LlmResponse
from google.adk.runners import InMemoryRunner
from google.genai import types

from contract import SCOPE, Call, Contract, Request
from plur_ai import Plur
from plur_ai.integrations.google_adk import PlurPlugin, create_plur_tools


class Scripted(BaseLlm):
    model: str = "scripted"
    replies: list
    seen: list = []

    async def generate_content_async(self, llm_request, stream=False):
        declared = [d for t in llm_request.config.tools or [] for d in t.function_declarations]
        told = {d.name: json.loads(d.model_dump_json(exclude_none=True)) for d in declared}
        history = json.dumps([c.model_dump(mode="json", exclude_none=True) for c in llm_request.contents])
        self.seen.append(Request(str(llm_request.config.system_instruction or ""), history, told))
        reply = self.replies.pop(0)
        if isinstance(reply, Call):
            part = types.Part.from_function_call(name=reply.name, args=reply.args)
        else:
            part = types.Part(text=reply)
        yield LlmResponse(content=types.Content(role="model", parts=[part]))


class TestGoogleADK(Contract):
    module = "google_adk"

    def scripted(self, replies):
        model = Scripted(replies=list(replies), seen=[])
        return model, model.seen

    def drive(self, replies, *prompts, capture=False):
        model, seen = self.scripted(replies)
        agent = LlmAgent(name="a", model=model, instruction="Be brief.", tools=create_plur_tools(scope=SCOPE))
        app = App(name="app", root_agent=agent, plugins=[PlurPlugin(scope=SCOPE, capture=capture)])
        runner = InMemoryRunner(app=app)
        session = runner.session_service.create_session_sync(app_name="app", user_id="u")
        for prompt in prompts:
            message = types.Content(role="user", parts=[types.Part(text=prompt)])
            events = list(runner.run(user_id="u", session_id=session.id, new_message=message))
        self.session = runner.session_service.get_session_sync(app_name="app", user_id="u", session_id=session.id)
        return seen, events[-1].content.parts[0].text

    def test_memories_are_not_in_the_session(self, stub):
        Plur().learn("deploy with blue-green", scope=SCOPE)
        requests, _ = self.drive(["ok"], "deploy?")
        assert "blue-green" in requests[0].system
        assert "deploy?" in self.session.model_dump_json() and "blue-green" not in self.session.model_dump_json()
