# Writing an extension

*Experimental: `apiVersion: 1`.* For installing and approving one, see [extensions.md](extensions.md). The exact types are in [`types.ts`](../packages/core/src/extensions/types.ts), exported from `@plur-ai/core`.

## A complete example: no status reports in team memory

"PR #12 was merged" is news, not knowledge. This extension refuses such saves in team scopes, unless they state a lesson.

`package.json`:

<!-- example: no-status-reports package.json -->
```json
{
  "name": "no-status-reports",
  "version": "1.0.0",
  "type": "module",
  "exports": "./index.js",
  "plur": { "extension": { "hooks": ["beforeWrite"] } }
}
```

`index.js`:

<!-- example: no-status-reports index.js -->
```js
const TEAM = /^(group|team|org):/
const REPORT = /^(status|progress|update|done|shipped)\b\s*[:-]|\b(PR|pull request|issue) #?\d+ (was |is |has been )?(merged|closed|opened)\b|\b\d+ (of|\/) \d+ tests? pass/i
const LESSON = /\b(because|always|never|must|instead)\b/i

export default {
  apiVersion: 1,
  name: 'no-status-reports',
  version: '1.0.0',
  hooks: {
    beforeWrite({ operation, engram }) {
      const checked = operation === 'learn' || operation === 'update'
      if (!checked || !TEAM.test(engram.scope) || !REPORT.test(engram.statement) || LESSON.test(engram.statement)) return { allow: true }
      return { allow: false, reason: 'This reads as a status report. Save the lesson, or leave it out of team memory.' }
    },
  },
}
```

To review such saves instead of refusing them, return `{ hold: true, reason }`. Try it with `plur extensions add ./no-status-reports`.

## The hooks, in order

| Hook | When | What it may return | If it fails or is late |
|---|---|---|---|
| `beforeWrite` | before a learn, update, pin or promote is stored | `{ allow: true }`, `{ allow: false, reason }`, or, for a learn or update, `{ hold: true, reason }` to save it as a draft | the save is refused |
| `afterWrite` | after any write, forgets and ratings included | `data` | logged and counted |
| `sessionStart` | at a session's first injection, after `beforeServe` | `context` | skipped |
| `beforeServe` | before a search or injection | a new `query`, `expansions`, narrower `scopes`, `limit` or `criteria`, `include` (memory ids), `context` | skipped; with `beforeServeMode: 'policy'` the call is refused |
| `rank` | on the scored matches | `adjustments` by id, as a share of the score range | skipped |
| `filterServed` | on the final list | ids to `remove` | everything is withheld |
| `afterServe` | before the answer goes back | `data` for the caller, `context`, `labels` by id | skipped |
| `outcome` | when a rating names an injection | nothing | logged and counted |
| `sessionEnd` | when a session ends | `propose`: up to 5 drafts | skipped |

- Extensions run in the order of `config.yaml`. `ctx.prior` shows what earlier ones did in the same call.
- You can narrow what a caller gets, never widen it. PLUR checks every memory again after the last hook.
- A forget or a rating cannot be refused.
- Forgetting a memory that was saved twice lowers its count. `afterWrite` sees that as an `update`.
- `data` reaches the caller as `result.extensions.<name>`. Callers talk to you with `ctx.hints` (`--hint key=value`, or `hints` in MCP and Python).

### When the session hooks fire

| Client | `sessionStart` | `sessionEnd` |
|---|---|---|
| Any MCP client | `plur_session_start` | `plur_session_end` |
| Claude Code, through its hooks | the first prompt, and again after a compaction | never |
| Codex, Cursor and other editors, through their hooks | never | never |
| Your own code | `inject(task, { session_event: 'start' })` | `endExtensionSession({ summary, session_id })` |

- Closing the editor fires nothing. If the agent does not call `plur_session_end`, there is no `sessionEnd`.
- In Claude Code, `sessionStart` can fire twice: from the hook and from `plur_session_start`. The two have different `ctx.session` ids, and `sessionEnd` normally carries the second.

## Permissions

List the hooks, and what else you use, under `plur.extension` in `package.json`. A hook that is not listed stops the extension from loading.

If `beforeWrite`, `filterServed` or a policy `beforeServe` serves an optional setting, add `"defaultPolicies": []` (or the ones to start with). `plur extensions add` writes it into a new config entry as `policies`; updates leave the owner's entry alone.

| Permission | Needed for |
|---|---|
| `memory-text` | `ctx.memory` reads and `ctx.prior`. Added by itself when a listed hook receives text. |
| `write-memories` | `learn`, `update`, `noteContradiction`, and `propose` |
| `model-calls` | `ctx.llm` |
| `operations` | `operations` |
| `local-records`, `network` | shown to the user; PLUR does not check them |

`outcome` and `rank` receive ids and numbers, no text. An extension with only those can judge memories without reading them.

## Limits

| What | Limit |
|---|---|
| `beforeWrite` | 1 second each (up to 5 with `before_write_timeout_ms`), 5 seconds for all |
| Hooks of one search or injection | 250 ms each, 1 second for all |
| `setup`, `afterWrite`, `outcome`, `sessionEnd` | 5 seconds |
| Job | 10 minutes; `timeout_ms` up to 1 hour |
| Operation | 10 seconds; `timeout_ms` up to 5 minutes |
| Check, receipt line | 2 seconds |
| `data` from hooks; `slot`; rating `payload` | 8 KB each |
| Answer of a job or operation | 64 KB |
| `context` | 1,000 characters each, a quarter of the injection budget for all |
| `include` | 10 memories per call |
| `rank` | the user's `rank_cap`, 0.5 by default |
| Model calls | 50 a day, or `llm_calls_per_day` |

These limits bound the wait. They cannot stop code that never gives control back.

## Records

`ctx.records` is your own storage, under `~/.plur/extensions/<name>/`. It never leaves the machine through PLUR.

```js
await ctx.records.append('seen', { id })
await ctx.records.append('chain', last => ({ n: (last?.data.n ?? 0) + 1 }))  // builds on the newest, under a lock
await ctx.records.list('seen', { limit: 100 })
await ctx.records.stamp('seen')                    // differs when something changed
ctx.records.partition('agent-1')                   // a separate set; partitions() lists them
```

In a remote-only folder nothing is written. If you cannot work without records, set `needsLocalRecords: true`, also in `package.json`. Use `migrate(fromVersion, ctx)` to change old records after an update.

For a little data on one memory, use your slot, from a job or an operation: `ctx.memory.update(id, { slot: { runs: 3 } })`.

## Jobs, operations and checks

- `jobs: [{ name, schedule, run(ctx) }]` run only with `plur extensions run-jobs`. `schedule` is advice for the user.
- `operations: { stats: { description, run(args, ctx) } }` are called with `plur ext <name> stats --args '{}'` or the MCP tool `plur_extension`.
- Both get a `ctx.memory` that can write, and `ctx.llm(prompt)`. After the time limit, both stop working, and so does `ctx.records`.
- `learn` and `update` return the memory. Without `memory-text`, or when the person asking may not read it, they return only its id and the words you gave.
- `checks: [{ name, run(ctx) }]` return `{ status: 'ok' | 'warn' | 'fail', detail }` for `plur doctor`.
- `receipt(ctx)` returns one line for `plur receipt`.

## A learning loop

A loop has three steps: collect outcomes, use them, and improve what did badly. The owner decides about each improvement, because what a job saves is a draft. Declare `"hooks": ["outcome", "rank"]` and `"permissions": ["memory-text", "write-memories", "model-calls", "local-records"]`.

<!-- example: small-loop index.js -->
```js
const RATING = { positive: 1, neutral: 0, negative: -1 }
const totals = records => {
  const sum = new Map()
  for (const { data } of records) sum.set(data.id, (sum.get(data.id) ?? 0) + data.value)
  return sum
}

export default {
  apiVersion: 1,
  name: 'small-loop',
  version: '1.0.0',
  hooks: {
    // 1. Collect. A caller can send a finer value: plur feedback <id> neutral --injection-id <id> --payload '{"value":0.4}'
    async outcome({ engramId, signal, payload }, ctx) {
      const value = typeof payload?.value === 'number' ? payload.value : RATING[signal]
      await ctx.records.append('outcome', { id: engramId, value })
    },
    // 2. Use. What helped moves up, what misled moves down.
    async rank(pool, ctx) {
      const sum = totals(await ctx.records.list('outcome', { limit: 2000 }))
      return { adjustments: Object.fromEntries(pool.filter(i => sum.get(i.id)).map(i => [i.id, sum.get(i.id) / 5])) }
    },
  },
  // 3. Improve. Propose a replacement for what misled three times.
  jobs: [{
    name: 'improve',
    schedule: '0 3 * * *',
    async run(ctx) {
      let proposed = 0
      for (const [id, sum] of totals(await ctx.records.list('outcome'))) {
        const memory = sum <= -3 ? await ctx.memory.getById(id) : null
        if (!memory) continue
        const better = (await ctx.llm(`This note misled its readers. Answer with one corrected sentence, or KEEP.\n\n${memory.statement}`)).trim()
        if (better !== 'KEEP') {
          await ctx.memory.learn(better, { scope: memory.scope, supersedes: [id] })
          proposed++
        }
        await ctx.records.update('outcome', all => all.filter(r => r.data.id !== id))  // start counting again
      }
      return { proposed }
    },
  }],
}
```

More for a loop:

- **Try something out:** return its id in `include` from `beforeServe`, and label it `untested` from `afterServe`.
- **Find what belongs together:** `ctx.memory.coInjections()` and `ctx.memory.similarity(ids)`. Reading through `ctx.memory` does not count as use.
- **Keep the judge apart:** put the judging in a second extension that has only `outcome`.

## Testing

Pass the extension in code, with a temporary home. Nothing needs approval that way, and every permission is granted unless you list `permissions`.

```js
import { Plur } from '@plur-ai/core'
import extension from './index.js'

const plur = new Plur({ path: temporaryFolder, autoDiscover: false, extensions: [{ extension, permissions: ['memory-text'] }] })
await plur.learn('Deploys run after the migrations', { scope: 'global' })
await plur.runExtensionJobs()
await plur.extensionsSettled()   // waits for afterWrite and outcome
```

Pass `extensionLlm: async prompt => 'KEEP'` to stand in for a model. Then install it once with `plur extensions add ./folder` in a throwaway `PLUR_PATH`, to check that `package.json` declares everything.

The first two code blocks and the loop on this page are run by [PLUR's own tests](../packages/core/test/extensions/docs-examples.test.ts).
