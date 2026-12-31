# plur-memory

**Local-first shared memory for AI agents — as a Python SDK.**

[PLUR](https://plur.ai) gives an agent persistent memory: corrections,
preferences, and conventions that survive across sessions, tools, and machines,
stored as plain YAML on your disk with zero-cost local search. `plur-memory` is the
Pythonic way to use it from any Python agent stack.

```bash
pip install plur-memory
```

> **Note:** on PyPI the package is called `plur-memory` (PyPI does not accept the name `plur-ai`, [#915](https://github.com/plur-ai/plur/issues/915)); in Python you still `import plur_ai`. For the development version: `pip install "plur-memory @ git+https://github.com/plur-ai/plur.git#subdirectory=packages/python"`.

## Quickstart

```python
from plur_ai import Plur

plur = Plur()  # uses ~/.plur (override with Plur(path=...))

plur.learn("api-service uses REST, not GraphQL", type="architectural", domain="dev/arch")
plur.learn("deploy with blue-green; never in-place restart prod", type="architectural")

for hit in plur.recall("which API style do we use", limit=5):
    print(hit["statement"])

print(plur.status())   # {'engram_count': 2, ...}
```

`learn`, `recall`, `inject`, and `status` map onto the same operations the PLUR
MCP server exposes to Claude Code and Cursor — so memory written from Python is
the *same* store your other agents read.

## Requirements

`plur-memory` is a thin wrapper over the [`@plur-ai/cli`](https://www.npmjs.com/package/@plur-ai/cli)
(Node). Install it once:

```bash
npm install -g @plur-ai/plur
```

If the CLI isn't on `PATH`, the SDK falls back to `npx @plur-ai/cli`. You can
also point at an explicit build with `Plur(binary=...)` or the `PLUR_CLI` env var.

**CLI version.** A `recall` query or `inject` task that begins with `-` is sent
after a `--` separator. Use `@plur-ai/cli` 0.22.0 or later for these queries;
a CLI without separator support reads `--` as the query. Every other query is
sent exactly as before, and a `learn` statement that begins with `-` goes on
stdin, which every CLI version reads.

## How it compares to `plur-hermes`

Both are Python and both bridge to the same CLI/store — the difference is audience:

| | `plur-memory` | `plur-hermes` |
|---|-----------|---------------|
| **What** | General-purpose memory SDK | [Hermes Agent](https://github.com/) plugin |
| **Use it for** | LangChain, llama.cpp, custom agent loops, scripts | Drop-in memory for a Hermes agent |
| **Surface** | A `Plur` client you call directly | Auto-registers via Hermes' plugin system |
| **Control** | You decide when to learn / recall / inject | Automatic inject-before-call, learn-after-response |

Reach for `plur-memory` when you're wiring memory into your own Python stack; reach
for `plur-hermes` when you're running Hermes and want it to "just work."

## Agent frameworks

| Framework | Install | Module |
|---|---|---|
| [CrewAI](#crewai) | `pip install "plur-memory[crewai]"` | `plur_ai.integrations.crewai` |
| [Pydantic AI](#pydantic-ai) | `pip install "plur-memory[pydantic-ai]"` | `plur_ai.integrations.pydantic_ai` |
| [OpenAI Agents SDK](#openai-agents-sdk) | `pip install "plur-memory[openai-agents]"` | `plur_ai.integrations.openai_agents` |
| [Google ADK](#google-adk) | `pip install "plur-memory[google-adk]"` | `plur_ai.integrations.google_adk` |
| [Strands Agents](#strands-agents) | `pip install "plur-memory[strands]"` | `plur_ai.integrations.strands` |
| [Agno](#agno) | `pip install "plur-memory[agno]"` | `plur_ai.integrations.agno` |

For LangChain and LangGraph, use the [`plur-langchain`](../langchain) package.

Each one works the same way:

- **Recall.** The memories that fit the user's message are loaded once per message and added to the model's instructions, labelled as saved notes. If PLUR fails, the agent goes on without them and a warning is logged.
- **Tools.** The model gets `plur_recall`, `plur_learn` and `plur_feedback`. You set the scope; the model cannot choose another one.
- **Capture** (off by default). What the model says it learned ("I was wrong, …", "I learned: …") is saved, marked as inferred.

Reading with a scope also returns your personal memories (`global`, `user:…`, `agent:…`) and the stores you have configured. An app that serves several people should have its own store (`plur_path=`) and keep each person's memories in a `project:` scope of their own.

The frameworks need a newer Python than `plur-memory` itself (3.10 or later). In the examples, `model` is any model of the framework.

### CrewAI

```python
from crewai import Agent, Crew, Task
from plur_ai.integrations.crewai import create_plur_tools, plur_memory

agent = Agent(
    role="Release engineer",
    goal="Answer questions about releases",
    backstory="You know this team's habits.",
    llm=model,
    tools=create_plur_tools(scope="project:my-app"),
)
task = Task(description="How do we deploy?", expected_output="A short answer", agent=agent)
with plur_memory(scope="project:my-app"):
    print(Crew(agents=[agent], tasks=[task]).kickoff())
```

Every crew and agent started inside the `with` block gets memories, chosen by each task's description. For capture, pass `capture=True`. This is beside CrewAI's own `memory=`: PLUR is not one of its storage backends, because those are searched by embedding only. An agent with a `planning_config` gets no automatic memories, because CrewAI runs its steps outside the agent's own messages; it still has the tools.

### Pydantic AI

```python
from pydantic_ai import Agent
from plur_ai.integrations.pydantic_ai import PlurMemory

agent = Agent(model, capabilities=[PlurMemory(scope="project:my-app")])
print(agent.run_sync("How do we deploy?").output)
```

The capability brings the tools with it. Memories are not written into the message history. For capture, pass `capture=True`.

### OpenAI Agents SDK

```python
from agents import Agent, RunConfig, Runner
from plur_ai.integrations.openai_agents import PlurMemory, create_plur_tools

agent = Agent("assistant", model=model, tools=create_plur_tools(scope="project:my-app"))
config = RunConfig(call_model_input_filter=PlurMemory(scope="project:my-app"))
print(Runner.run_sync(agent, "How do we deploy?", run_config=config).final_output)
```

Memories are not written into the session. For capture, pass `hooks=PlurCapture(scope="project:my-app")` to the run. When OpenAI keeps the conversation (`conversation_id`, `previous_response_id`), calls after a tool result do not carry the user's message, so only the first call of each turn gets memories.

### Google ADK

```python
from google.adk.agents import LlmAgent
from google.adk.apps import App
from google.adk.runners import InMemoryRunner
from google.genai import types
from plur_ai.integrations.google_adk import PlurPlugin, create_plur_tools

agent = LlmAgent(name="assistant", model=model, tools=create_plur_tools(scope="project:my-app"))
app = App(name="my_app", root_agent=agent, plugins=[PlurPlugin(scope="project:my-app")])
runner = InMemoryRunner(app=app)
session = runner.session_service.create_session_sync(app_name="my_app", user_id="me")
question = types.Content(role="user", parts=[types.Part(text="How do we deploy?")])
for event in runner.run(user_id="me", session_id=session.id, new_message=question):
    print(event.content.parts[0].text)
```

The plugin covers every agent of the app. Memories are not written into the session. For capture, pass `capture=True`.

### Strands Agents

```python
from strands import Agent
from plur_ai.integrations.strands import PlurMemory

agent = Agent(model=model, plugins=[PlurMemory(scope="project:my-app")])
agent("How do we deploy?")
```

The plugin brings the tools with it. Memories are not written into the agent's messages. For capture, pass `capture=True`.

### Agno

```python
from agno.agent import Agent
from agno.db.in_memory import InMemoryDb
from agno.learn import LearningMachine
from plur_ai.integrations.agno import PlurMemory

memory = PlurMemory(scope="project:my-app")
agent = Agent(model=model, db=InMemoryDb(), learning=LearningMachine(custom_stores={"plur": memory}))
print(agent.run("How do we deploy?").content)
```

The store brings the tools with it. Agno ignores `learning` when the agent has no `db`; any Agno database will do, and PLUR keeps its memories in its own store. Agno saves each run's system message, with the memories in it, in that database, but does not send it again in later runs. For capture, add `post_hooks=[memory.capture]`.

## Other patterns

Runnable patterns in [`examples/`](examples/):

- [`langchain_memory.py`](examples/langchain_memory.py) — inject PLUR memory into a LangChain prompt
- [`llamacpp_memory.py`](examples/llamacpp_memory.py) — prepend recalled memory to a llama.cpp completion

## API

| Method | Returns |
|--------|---------|
| `learn(statement, *, type, scope, domain, tags, source, rationale)` | the created engram (dict) |
| `recall(query, *, limit)` | list of matching engrams (BM25) |
| `recall_hybrid(query, *, limit)` | list of matching engrams (BM25 + embeddings) |
| `inject(task, *, budget)` | `{directives, constraints, consider, count, tokens_used}` |
| `status()` | `{engram_count, episode_count, storage_root, ...}` |

## License

Apache-2.0
