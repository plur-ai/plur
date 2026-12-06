# plur-langchain

[PLUR](https://plur.ai) memory for LangChain 1.x and LangGraph: what your agent was told once is there the next time, in every tool that uses the same PLUR store.

## Install

```bash
pip install "plur-langchain @ git+https://github.com/plur-ai/plur.git#subdirectory=packages/langchain"
npm install -g @plur-ai/plur
```

> **Note:** `plur-langchain` is not yet on PyPI. Use the git install above until [#915](https://github.com/plur-ai/plur/issues/915) is resolved.

Needs Python 3.10 or later and Node.js: PLUR runs through the `plur` command. Set `PLUR_PATH`, or pass `plur_path=`, to use a store other than `~/.plur`.

In the examples, `model` and `large_model` are any LangChain chat models, and `chain` is any runnable.

## Memory in an agent

```python
from langchain.agents import create_agent
from plur_langchain import PlurMiddleware, create_plur_tools

agent = create_agent(
    model,
    tools=create_plur_tools(scope="project:my-app"),
    middleware=[PlurMiddleware(scope="project:my-app")],
)
agent.invoke({"messages": [{"role": "user", "content": "How do we deploy?"}]})
```

`PlurMiddleware` loads the memories that fit the user's message, once per message, and adds them to the system message of each model call. They are labelled as saved notes, each with its scope, and are not written into the conversation or its checkpoints. If PLUR fails, the agent goes on without memories and a warning is logged.

The tools are `plur_recall`, `plur_learn` and `plur_feedback`. You set the scope; the model cannot choose another one.

**Scopes when reading.** As everywhere in PLUR, reading with a scope also returns your personal memories (`global`, `user:…`, `agent:…`) and the stores you have configured. An app that serves several people should have its own store (`plur_path`) and keep each person's memories in a `project:` scope of their own.

### Capture

With `capture=True`, what the model says it learned ("I was wrong, …", "I learned: …") is saved, marked as inferred. It is off by default.

```python
PlurMiddleware(scope="project:my-app", capture=True)
```

### Model routing

If you use the `plur-router` extension, it can advise a tier for each task. Map the tiers you want followed to your own models:

```python
agent = create_agent(model, middleware=[PlurMiddleware(models={"large": large_model})])
```

A tier you did not map, or no advice, leaves the agent's own model in place.

## LangGraph store

```python
from plur_langchain import PlurStore

store = PlurStore("project:my-app")
store.put(("memories", "alice"), "drink", {"text": "Alice prefers tea"})

assert store.get(("memories", "alice"), "drink").value == {"text": "Alice prefers tea"}
assert store.search(("memories", "alice"), query="tea")[0].key == "drink"

store.delete(("memories", "alice"), "drink")
```

Pass it to a graph or an agent as `store=store`. How it differs from LangGraph's own stores:

- A namespace is exactly one PLUR scope: `("memories", "alice")` is `project:my-app:memories:alice`. `search` looks in that namespace only, not in longer ones. `list_namespaces` lists them.
- `get` and `delete` act on exactly the key you give. Similar keys are different items.
- Namespace labels use letters, digits, `_` and `-`. The base scope starts with `project:`. Anything else is refused, and so is a namespace whose scope is kept on a team server.
- A value PLUR takes for a secret is refused.
- Item times are exact to the day. `ttl` is not supported and `index` is ignored.

## Retriever

```python
from plur_langchain import PlurRetriever

docs = PlurRetriever(scope="project:my-app", k=5).invoke("how do we deploy?")
```

Each document's metadata has the memory's `id`, `scope`, `type`, `domain` and `strength`.

## Chat history

For chains that use `RunnableWithMessageHistory` (deprecated in recent LangChain releases; new code should use an agent with `PlurMiddleware`):

```python
from langchain_core.runnables.history import RunnableWithMessageHistory
from plur_langchain import PlurChatMessageHistory

chain_with_history = RunnableWithMessageHistory(
    chain,
    lambda session_id: PlurChatMessageHistory(session_id=session_id),
    input_messages_key="input",
    history_messages_key="chat_history",
)
```

The memories that fit the last user message come first, as a `SystemMessage`. Corrections the AI makes to itself are saved, marked as inferred; pass `auto_learn=False` to turn that off.

## Upgrading from 0.10

The `BaseMemory` adapter was removed, because LangChain 1.x no longer has it. Use `PlurMiddleware` in an agent, or `PlurChatMessageHistory` in a chain.

## Links

- [PLUR docs](https://plur.ai)
- [npm: @plur-ai/cli](https://www.npmjs.com/package/@plur-ai/cli)
- [GitHub](https://github.com/plur-ai/plur)
