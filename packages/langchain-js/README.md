# @plur-ai/langchain

[PLUR](https://plur.ai) memory for LangChain 1.x and LangGraph in JavaScript and TypeScript: what your agent was told once is there the next time, in every tool that uses the same PLUR store. The Python package is [`plur-langchain`](https://github.com/plur-ai/plur/tree/main/packages/langchain); both work the same way and can share a store.

## Install

```bash
npm install @plur-ai/langchain langchain @langchain/core @langchain/langgraph
```

Needs Node.js 22.13 or later. Set `PLUR_PATH`, or pass `plurPath`, to use a store other than `~/.plur`.

PLUR works only in folders where you turned it on. In the folder your app runs in:

```bash
npx @plur-ai/cli folders set . --on
```

Where memory is off or undecided, the adapter adds nothing, saves nothing, and logs one warning that names the command. In a container, put the decision in `folders.yaml` in the PLUR home ([format](https://github.com/plur-ai/plur/blob/main/docs/folder-map.md)).

In the examples, `model` and `largeModel` are any LangChain chat models.

## Memory in an agent

```js
import { createAgent } from 'langchain'
import { createPlurTools, plurMiddleware } from '@plur-ai/langchain'

const agent = createAgent({
  model,
  tools: createPlurTools({ scope: 'project:my-app' }),
  middleware: [plurMiddleware({ scope: 'project:my-app' })],
})
await agent.invoke({ messages: [{ role: 'user', content: 'How do we deploy?' }] })
```

`plurMiddleware` loads the memories that fit the user's message, once per message, and adds them to the system message of each model call. They are labelled as saved notes, each with its scope, and are not written into the conversation or its checkpoints.

The tools are `plur_recall`, `plur_learn` and `plur_feedback`. You set the scope; the model cannot choose another one.

If PLUR fails, the agent goes on: the middleware, the retriever and the store log a warning, and a tool tells the model.

**Scopes when reading.** As everywhere in PLUR, reading with a scope also returns your personal memories (`global`, `user:…`, `agent:…`) and the stores you have configured. An app that serves several people should have its own store (`plurPath`) and keep each person's memories in a `project:` scope of their own.

### Capture

With `capture: true`, the model is asked to end a reply with a short "🧠 I learned:" list when it learned something lasting. The list is saved, marked as inferred, and stays visible in the reply. It is off by default, and `auto_learn: false` in `config.yaml` turns it off everywhere.

### Model routing

If you use the `plur-router` extension, it can advise a tier for each task. Map the tiers you want followed to your own models:

```js
import { createAgent } from 'langchain'
import { plurMiddleware } from '@plur-ai/langchain'

const agent = createAgent({ model, middleware: [plurMiddleware({ models: { large: largeModel } })] })
```

A tier you did not map, or no advice, leaves the agent's own model in place.

## LangGraph store

```js
import assert from 'node:assert/strict'
import { PlurStore } from '@plur-ai/langchain'

const store = new PlurStore('project:my-app')
await store.put(['memories', 'alice'], 'drink', { text: 'Alice prefers tea' })

assert.deepEqual((await store.get(['memories', 'alice'], 'drink')).value, { text: 'Alice prefers tea' })
assert.equal((await store.search(['memories', 'alice'], { query: 'tea' }))[0].key, 'drink')

await store.delete(['memories', 'alice'], 'drink')
```

Pass it to a graph or an agent as `store`. How it differs from LangGraph's own stores:

- A namespace is exactly one PLUR scope: `['memories', 'alice']` is `project:my-app:memories:alice`. `search` looks in that namespace only, not in longer ones. `listNamespaces` lists them.
- `get` and `delete` act on exactly the key you give. Similar keys are different items.
- Namespace labels use letters, digits, `_` and `-`. The base scope starts with `project:`. Anything else throws.
- **A `put` that PLUR cannot keep does not throw.** It logs a warning with the key, so that a memory problem does not stop your graph. This covers a folder where memory is off, a value PLUR takes for a secret, and a namespace kept on a team server. The Python package raises an error instead.
- A `put` that changes an item also renews its `createdAt`. `index` is ignored.
- Items are shared with the Python package, except those with numbers the two languages write differently, such as Python's `1.0`.

## Retriever

```js
import { PlurRetriever } from '@plur-ai/langchain'

const docs = await new PlurRetriever({ scope: 'project:my-app', k: 5 }).invoke('how do we deploy?')
```

Each document's metadata has the memory's `id`, `scope`, `type`, `domain` and `strength`.

## Links

- [PLUR docs](https://plur.ai)
- [GitHub](https://github.com/plur-ai/plur)
