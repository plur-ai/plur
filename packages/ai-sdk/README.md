# @plur-ai/ai-sdk

[PLUR](https://plur.ai) memory for the [Vercel AI SDK](https://ai-sdk.dev) and [Mastra](https://mastra.ai): what your agent was told once is there the next time, in every tool that uses the same PLUR store.

Not published yet.

## Install

```bash
npm install @plur-ai/ai-sdk ai             # AI SDK 7
npm install @plur-ai/ai-sdk @mastra/core   # Mastra 1.91 or later
```

Needs Node.js 22.13 or later. Set `PLUR_PATH`, or pass `plurPath`, to use a store other than `~/.plur`.

PLUR works only in folders where you turned it on. In the folder your app runs in:

```bash
npx @plur-ai/cli folders set . --on
```

Where memory is off or undecided, the adapter adds nothing, saves nothing, and logs a warning that names the command. In a container, put the decision in `folders.yaml` in the PLUR home ([format](https://github.com/plur-ai/plur/blob/main/docs/folder-map.md)).

In the examples, `model` is any language model of the AI SDK.

## Vercel AI SDK

```js
import { generateText, isStepCount, wrapLanguageModel } from 'ai'
import { plurMiddleware, plurTools } from '@plur-ai/ai-sdk'

const { text } = await generateText({
  model: wrapLanguageModel({ model, middleware: plurMiddleware({ scope: 'project:my-app' }) }),
  tools: plurTools({ scope: 'project:my-app' }),
  stopWhen: isStepCount(5),
  prompt: 'How do we deploy?',
})
```

It works the same with `streamText` and agents.

## Mastra

```js
import { Agent } from '@mastra/core/agent'
import { plurProcessor, plurTools } from '@plur-ai/ai-sdk/mastra'

const plur = plurProcessor({ scope: 'project:my-app' })
const agent = new Agent({
  id: 'helper', name: 'Helper', instructions: 'You help with deployments.', model,
  tools: plurTools({ scope: 'project:my-app' }),
  inputProcessors: [plur],
  outputProcessors: [plur], // only needed for capture
})
const { text } = await agent.generate('How do we deploy?')
```

## What it does

The memories that fit the user's message are loaded once per message and added to the system prompt of each request. They are labelled as saved notes, each with its scope, and are not written into your messages or into a Mastra thread.

The tools are `plur_recall`, `plur_learn` and `plur_feedback`. You set the scope; the model cannot choose another one.

If PLUR fails, the agent goes on: a warning is logged, and a tool tells the model.

**Scopes when reading.** As everywhere in PLUR, reading with a scope also returns your personal memories (`global`, `user:…`, `agent:…`) and the stores you have configured. An app that serves several people should have its own store (`plurPath`) and keep each person's memories in a `project:` scope of their own.

**Capture.** With `capture: true`, the model is asked to end a reply with a short "🧠 I learned:" list when it learned something lasting. The list is saved, marked as inferred, and stays visible in the reply. It is off by default, and `auto_learn: false` in `config.yaml` turns it off everywhere.
