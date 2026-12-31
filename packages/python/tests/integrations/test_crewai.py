"""plur_memory around a real CrewAI agent and crew, with a scripted BaseLLM."""
import asyncio
import json
from types import SimpleNamespace

import pytest

pytest.importorskip("crewai")

from crewai import Agent, BaseLLM, Crew, Task

from contract import LEARNED, SCOPE, Call, Contract, Request
from plur_ai import Plur
from plur_ai.integrations.crewai import create_plur_tools, plur_memory


class Scripted(BaseLLM):
    replies: list
    seen: list

    def call(self, messages, tools=None, available_functions=None, **kwargs):
        messages = [{"role": "user", "content": messages}] if isinstance(messages, str) else messages
        system = "\n".join(str(m["content"]) for m in messages if m["role"] == "system")
        history = json.dumps([m for m in messages if m["role"] != "system"], default=str)
        self.seen.append(Request(system, history, {t["function"]["name"]: t for t in tools or []}))
        reply = self.replies.pop(0)
        if not isinstance(reply, Call):
            return reply
        function = SimpleNamespace(name=reply.name, arguments=json.dumps(reply.args))
        return [SimpleNamespace(id=f"c{len(self.seen)}", type="function", function=function)]

    def supports_function_calling(self):
        return True


def build(model) -> Agent:
    return Agent(role="helper", goal="Be brief.", backstory="none", llm=model, tools=create_plur_tools(scope=SCOPE))


def crew(agent, *descriptions) -> Crew:
    tasks = [Task(description=d, expected_output="text", agent=agent) for d in descriptions]
    return Crew(agents=[agent], tasks=tasks)


class TestCrewAI(Contract):
    module = "crewai"

    def scripted(self, replies):
        model = Scripted(model="scripted", replies=list(replies), seen=[])
        return model, model.seen

    def drive(self, replies, *prompts, capture=False):
        model, seen = self.scripted(replies)
        agent, conversation = build(model), []
        for prompt in prompts:
            conversation.append({"role": "user", "content": prompt})
            with plur_memory(scope=SCOPE, capture=capture):
                answer = agent.kickoff(conversation).raw
            conversation.append({"role": "assistant", "content": answer})
        return seen, answer

    def test_each_task_of_a_crew_gets_its_own_memories(self, stub):
        Plur().learn("deploy with blue-green", scope=SCOPE)
        Plur().learn("weather is from the weather api", scope=SCOPE)
        model, seen = self.scripted(["one", LEARNED])
        with plur_memory(scope=SCOPE, capture=True):
            crew(build(model), "deploy {what}", "weather").kickoff(inputs={"what": "now"})
        assert "blue-green" in seen[0].system and "weather api" in seen[1].system
        assert "blue-green" not in seen[1].text
        assert [c[2] for c in stub.calls("inject")] == ["deploy now", "weather"]
        assert stub.read()["rows"][-1]["claim_class"] == "inferred"

    def test_async_and_only_inside_the_with_block(self, stub):
        Plur().learn("deploy with blue-green", scope=SCOPE)
        model, seen = self.scripted(["one", "two"])
        agent = build(model)
        with plur_memory(scope=SCOPE):
            asyncio.run(crew(agent, "deploy").kickoff_async())
        crew(agent, "deploy").kickoff()
        assert ["blue-green" in r.text for r in seen] == [True, False]

    def test_an_agent_without_a_system_prompt(self, stub):
        Plur().learn("deploy with blue-green", scope=SCOPE)
        model, seen = self.scripted(["one"])
        agent = build(model)
        agent.use_system_prompt = False
        with plur_memory(scope=SCOPE):
            crew(agent, "deploy").kickoff()
        assert seen[0].system == "" and "blue-green" in seen[0].history

    def test_a_repeated_recall_is_not_answered_from_a_cache(self, stub):
        Plur().learn("deploy with blue-green", scope=SCOPE)
        recall = Call("plur_recall", {"query": "deploy"})
        model, _ = self.scripted([recall, recall, "done"])
        crew(build(model), "hello").kickoff()
        assert len(stub.calls("recall")) == 2
