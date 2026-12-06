# Extensions v1

**Status:** draft for review (#1915). No hook code is written until this is approved.
**Ships in:** 0.25.0, marked experimental (`apiVersion: 1`).

An extension is a package that adds behaviour around PLUR's engine without forking it. It can
refuse or hold a save, adjust ranking within limits, remove items from what is served, observe
writes and injections, keep its own records, declare maintenance jobs, and return data to the
caller. It cannot widen what anyone may read or write, and it cannot change the engram format.

This page settles the interface, the rules every hook follows, how extensions are installed and
approved, and the two example extensions that ship with it.

---

## 1. Names

Three things in PLUR are called "hooks". This page is about the first.

| Name | What it is |
|---|---|
| **Extension hooks** (this page) | Functions an extension registers with core. Core calls them during `learn`, `recall`, `inject` and the other operations. |
| **Editor hooks** | Commands `plur init` installs into Claude Code, Cursor, Codex, Antigravity (`plur hook-*`). They call core; they are not extensions. |
| **Plugins** | Harness packages: `@plur-ai/claw`, `@plur-ai/opencode`, `plur-hermes`, the Claude directory plugin. Unchanged. |

In user-facing text an extension is always "an extension", never "a plugin", so the two stay apart.

---

## 2. Rules

**Extensions are trusted code.** An extension runs inside the PLUR process with the owner's file
permissions, and core does not sandbox it. The rules below are what core's interface offers an
extension and what core does around it. They are not limits on what the extension's own code can
do, which is why approval (§8) names the exact version and shows what the extension says it
uses.

These hold for every hook. The tests in §11 check each one.

1. **Permissions are a parameter, not a hook.** The scopes a caller may read (`scopes`) and the
   write authority are inputs to core. A hook may narrow or refuse. It never widens what anyone
   may read or write.
2. **No format changes.** An extension never adds top-level fields to an engram. It may change an
   engram's existing fields only through the public API, as an actor named `extension:<name>`
   (L3, L4), and it has one slot of its own, `structured_data.<name>`. Everything else lives in its
   own records (§7) or in the data it returns (§5). An extension never deletes a memory and never
   overwrites a statement. To change what a memory says, it saves a new memory that supersedes
   the old one, and the old text is kept.
3. **Registration order.** Hooks of one kind run in the order extensions are listed.
4. **Policy hooks fail closed.** If `beforeWrite`, `filterServed` or a policy `beforeServe` throws
   or misses its time limit, the write or call is refused, or the item is withheld. The result names the extension and the reason.
5. **Observers fail open.** If an observer (`afterWrite`, `afterServe`, `outcome`) throws, core
   logs a warning naming the extension, and the operation's result is unchanged.
6. **Time limits.** Every hook runs under a time limit (§6). A `rank` hook that misses it is
   skipped and the result says so.
7. **Atomic needs stay in the store.** Anything that must commit in the same transaction as the
   write belongs in the store, not in an `afterWrite` hook. `afterWrite` runs after the commit.
8. **No background process.** Core never schedules anything. Jobs are declared by extensions and
   run by the host (§9).
9. **Nothing installed, nothing changes.** With no extensions, every existing suite, the eval
   gate and `bench:micro` give the same results, and no hook machinery runs on the hot path.

---

## 3. The shape of an extension

```ts
import type { PlurExtension } from '@plur-ai/core'

const extension: PlurExtension = {
  apiVersion: 1,
  name: 'plur-router',          // unique; also the name of its records and returned data
  version: '0.1.0',
  setup(ctx) { /* optional: read options, open nothing long-lived */ },
  hooks: {
    beforeWrite, afterWrite,          // around every write
    beforeServe, rank, filterServed, afterServe,   // around what recall and inject serve
    outcome,                          // when feedback arrives for something served
  },
  jobs: [{ name: 'nightly-rollup', schedule: '0 3 * * *', run }],
}
export default extension
```

Every hook receives a context:

```ts
interface HookContext {
  extension: { name: string; version: string; options: Record<string, unknown> }
  operation: 'learn' | 'update' | 'forget' | 'pin' | 'promote' | 'feedback' | 'recall' | 'inject'
  scopes?: readonly string[]        // the caller's readable scopes, when the operation has them
  actor?: string                    // who is acting (agent, user, cli), as core knows it today
  hints: Readonly<Record<string, unknown>>  // opaque values the caller passed (§5.2)
  remoteOnly: boolean               // true when this folder keeps nothing on this machine
  records: ExtensionRecords         // this extension's own records (§7)
  deadline: { at: number; remainingMs(): number }
  log: { warn(msg: string): void; info(msg: string): void }
}
```

`setup` runs once, when core loads the extension. It may not call back into the `Plur` instance.

---

## 4. The hooks

Two groups, named for what they wrap: **writes** (`beforeWrite`, `afterWrite`) and **what is
served** (`beforeServe`, `rank`, `filterServed`, `afterServe`).

| Hook | When | What it may do | If it throws or is late |
|---|---|---|---|
| `beforeWrite(event, ctx)` | Before the store write of a learn, update, pin or promote. It is not called for a forget or for feedback: an extension cannot stop the owner forgetting or rating a memory (owner, 2026-12-06); `afterWrite` sees both. For learn it runs after dedup and validation, so the event holds exactly the engram that will be saved. `learnBatch` / `learnAsync` reach it through `learn`. `event.operation` says which write it is. | Return `{ allow: true }`, `{ allow: false, reason }`, or, for learn and update, `{ hold: true, reason }` (saved as `commitment: draft`, which core already never injects). May return `data`. | Refused, with the reason. |
| `afterWrite(event, ctx)` | After the store commits a learn, update, forget, pin, promote or feedback. Uses core's existing after-commit callback. | Observe; write its own records; return `data`. | Warning logged; result unchanged. |
| `beforeServe(request, ctx)` | `recall` and `inject`, before retrieval. Request: `{ operation, task, scopes, limit, budget }`. | Shape the query (§4.2): rewrite or expand the search text, add criteria (domains, kinds, a minimum closeness), narrow the scopes, lower the limit; return `data`; add a short block of context for the model. Never widen. | A shaping hook is skipped and the original query runs; a hook registered as policy refuses the call (§4.2). |
| `rank(pool, ctx)` | `recall` (hybrid and keyword) and `inject`, on the scored candidate list before it is cut to size. | Nudge scores up or down by id, within a cap (§4.3). Cannot add or remove ids. | Skipped; `extensions.report` lists it. |
| `filterServed(items, ctx)` | `recall` and `inject`, on the final list before it is returned or formatted. | Return ids to remove, with a reason. | Every item is withheld for that call (fail closed). |
| `afterServe(event, ctx)` | After `recall` or `inject` has its final list, before the result goes back to the caller. Event: `{ operation, task, items, injectionId? }`. `task` is the query or task text; each item carries its id, statement, kind, score and, when an embedder ran, `closeness` (cosine similarity to the task). | Read what is being served together with the task; write records; **return `data` to the caller**. This is the router's hook. | Warning logged; result unchanged. |
| `outcome(event, ctx)` | When feedback is given for a served engram (core's existing single outcome point). Event: `{ injectionId, engramId, signal, source }`. | Observe; write records. | Warning logged. |

`feedback` is a write for `afterWrite`, but it cannot be refused: refusing a rating would hide
evidence, not protect anything.

Where they attach in the current code (for the implementer, as of `development` b59819ee):

- `beforeWrite`: `plur/learn.ts` after `_assertHardTierFits` and before `_appendEngram` (the remote and outbox branches call it too, before the request leaves); `plur/feedback-pin.ts` `_updateEngramReturning` for updates (promote goes through update) and `setPinned` for pins. Forget has no `beforeWrite` attach point.
- `afterWrite`: next to the existing `_maybeWriteProvenance` calls and the `history` writes for each operation, inside `_afterStoreCommit`.
- `beforeServe`: the start of `recallWithMeta` / `recallHybridWithMeta` (`plur/recall.ts`) and of `_formatInjection` (`plur/injection.ts`), before the candidate pool is built and before the scope allow-list is applied, so a narrowed scope list goes through the same filter.
- `rank`: `plur/recall.ts` on keyword, semantic and hybrid recall, replacing `applyFeedbackOrder` (which becomes the first built-in adjuster); `plur/injection.ts` on the ranked list before `packUnified`, and before `fillTokenBudget` in legacy selection.
- `filterServed`: `plur/recall.ts` after the final `slice`; `plur/injection.ts` before formatting.
- `afterServe`: right after `filterServed`, on the same list, awaited (it returns data).
- `outcome`: `_logInjectionOutcome`. The injection id core already generates becomes part of `InjectionResult`.

### 4.2 Shaping the query: `beforeServe`

`beforeServe` runs before anything is retrieved. It may return:

```ts
{
  query?: string                  // replaces the search text (the task text the model sees is unchanged)
  expansions?: string[]           // extra search phrasings, searched alongside the query
  criteria?: {
    domains?: string[]            // only these domains
    kinds?: string[]              // only these engram types
    minCloseness?: number         // drop matches less close than this (when an embedder runs)
  }
  scopes?: string[]               // must be a subset of the caller's scopes; anything else is ignored and reported
  limit?: number                  // may only lower the limit or budget
  context?: string                // a short block for the model (below)
  data?: unknown                  // returned to the caller (§5)
}
```

- **Narrow only.** Scopes, limit and budget can only shrink. Criteria only remove candidates.
- **Context for the model.** `context` is text the extension wants the model to read with the
  memories: a criterion ("prefer engrams about the billing service"), a reminder, or the router's
  recommendation. Core places it in the injected block under a heading with the extension's name,
  capped at 1,000 characters per extension and counted against the injection budget. For `recall`
  it comes back in `extensions` instead, since recall has no block. `afterServe` may add context
  the same way. This is how an extension's advice reaches the model in harnesses where a hook
  cannot change anything else, such as Claude Code.
- **Two modes.** An extension registers `beforeServe` as `shape` (the default) or `policy`. A
  shaping hook that throws or is late is skipped and the original query runs: a broken query
  rewriter must not take recall down. A policy hook (for example one that limits a deployment's
  users to certain domains) that throws or is late refuses the call, because running the unshaped
  query would serve what the policy meant to withhold.
- **Tools are not part of this.** Adding tools the model can call is a different surface (the MCP
  tool list is fixed when the server starts, and a tool runs extension code on the model's
  request). It is listed under "Not in v1" (§15).

### 4.3 The rank cap

`rank` lets an extension move items up or down, for example from its own record of which memories
helped. The cap limits how far the extension can move an item, as a share of the score range.

**The cap is the user's setting**, per extension, in its config entry (`rank_cap`, 0 to 1). A
library caller sets it in code. At 1 the extension can reorder the list completely; at 0 its
`rank` hook has no effect. The default is 0.5: enough to move an item well up or down the list,
not enough to put the weakest match above the strongest. Extensions' adjustments are summed, and
the sum is capped at the highest `rank_cap` among them. Core logs every adjustment it applies,
and `plur doctor` shows each extension's cap.

### Why `filterServed` returns ids, not a list

A hook that returned a list could put an engram back that the scope filter had removed. Returning
only the ids to remove makes widening impossible by construction. Core still checks: any id not
in the list it passed in is ignored and reported.

### Why `beforeWrite` runs after dedup

At that point the final engram exists, so the hook sees exactly what will be saved. Exact
duplicates return before it, which is right: nothing new is written.

---

## 5. Returning data to the caller

Owner decision (2026-12-05): hooks can return data to the caller. This is what lets an extension
such as the router hand a recommendation back, without core knowing what a model is.

### 5.1 How

Any hook may return `{ data }` alongside its normal answer. Core collects it under the
extension's name in the operation's result:

```ts
const result = await plur.inject(task, { hints: { shape: 'open' } })
result.extensions?.['plur-router']   // → { tier: 'balanced', model: '…', reason: 'open task' }
result.extensions?.report            // → { skipped: [], refused: [], warnings: [] }
```

- `data` must be JSON-serialisable and at most 8 KB per extension per call; larger data is dropped
  and reported.
- When several hooks of one extension return data in one operation, later keys win.
- Returned data never changes engrams, scores, ordering or permissions. It sits beside the result.
- `result.extensions` is absent when no extension returned anything, so existing results are
  unchanged byte for byte.

### 5.2 Hints: what the caller tells extensions

`recall`, `inject` and `learn` take an optional `hints` object. Core passes it through to every
hook unchanged and never reads it. The router reads `hints.shape`; a policy extension might read
`hints.ticket`. Hints are not stored.

### 5.3 Through MCP, the CLI and Python

- **MCP:** tools that run these operations add `extensions` to their structured result, and accept
  `hints` as an optional argument. Text output gets one line per extension, prefixed with its name.
- **CLI:** `--json` output carries `extensions`; `--hint key=value` is repeatable.
- **Python:** the client passes `hints` through and returns `extensions` on its result objects
  (§10).

---

## 6. Time limits

| Hook | Limit |
|---|---|
| `beforeServe`, `rank`, `filterServed` | The operation's own deadline (recall and inject already have one). If none is set: 250 ms. |
| `afterServe` | Same as `rank`: it is awaited because it returns data. A late one returns nothing and is reported. |
| `beforeWrite` | 1 s (writes have no deadline today). Configurable per extension, up to 5 s. |
| `afterWrite`, `outcome` | Not awaited on the response path. Each gets 5 s; a late one is logged. |

A skipped or late hook appears in `result.extensions.report` with the extension's name and
which limit it missed, in the same style as the existing `degraded_reason` fields.

---

## 7. An extension's own records

```ts
interface ExtensionRecords {
  append(kind: string, data: unknown): Promise<void>
  list(kind: string, options?: { since?: string; limit?: number }): Promise<ExtensionRecord[]>
}
```

- Stored under the PLUR home, beside history: `extensions/<name>/<kind>/YYYY-MM.jsonl`, one JSON
  object per line, with a timestamp. Owner-only permissions, like the rest of the home folder.
- An extension sees only its own records.
- In a remote-only folder nothing may stay on the machine, so `append` does nothing and
  `ctx.remoteOnly` is true. The extension decides whether to work without records.
- A deployment that runs core on a database store can pass its own records sink
  (`new Plur({ extensionRecords })`). Core ships the file sink and an in-memory one for tests.

---

## 8. Installing and approving

### 8.1 As a library

```ts
import router from 'plur-router'
const plur = new Plur({ path, extensions: [router] })
```

The caller has chosen the code, so there is no approval step.

### 8.2 From config (CLI, MCP, editors, Python)

```yaml
# ~/.plur/config.yaml
extensions:
  - name: plur-router
    options:
      tiers: { fast: claude-haiku-5-5, balanced: claude-sonnet-5-5, thorough: claude-opus-5-5 }
```

- `plur extensions add <package>` installs the package into a folder PLUR owns
  (`~/.plur/extensions/`), records the exact version and the package's integrity hash, and adds
  the config entry. `plur extensions remove <name>` undoes it.
- **Approval, once:** a configured extension is not loaded until the owner runs
  `plur extensions approve <name>`. The approval records the name, version and hash in
  `~/.plur/extensions-approved.yaml`, the same pattern as folder trust. If the installed package
  changes (version or hash), it is not loaded until approved again.
- Approval needs a terminal command, as folder answers do, and no memory tool can record one. This is friction, not a security boundary: a program running as the owner can answer the prompt.
- Loading is asynchronous, so the first operation after start waits for it. An extension that
  fails to load is skipped, and `plur doctor` and the session-start message say so. Core does not
  fail to start.
- In a folder where memory is off, no operation runs, so no hook runs.

### 8.3 `plur doctor`

Lists each extension: configured, installed version, approved or not, hooks it registers, jobs it
declares, and the last error it raised. An unapproved or changed extension is a warning, not a
failure.

---

## 9. Jobs

```ts
jobs: [{ name: 'nightly-rollup', schedule: '0 3 * * *', run: async (ctx) => { … } }]
```

- Core never runs a job by itself. `plur extensions run-jobs [--name <ext>] [--job <job>]` runs
  them once; the host schedules that command (cron, a systemd timer, a server's own scheduler).
- `schedule` is advice for the host, shown by `plur doctor`. A job can tell whether it is due from
  its own records.
- A job gets the same context as a hook, plus read access through the public `Plur` API under the
  same scopes as the command that runs it.

---

## 10. Python

Owner decision: Python in 0.25.0 too.

The Python client (`plur-ai`) and `plur-hermes` reach core through the CLI, so extensions
configured in `config.yaml` run for them without change. 0.25.0 adds:

- `hints=` on `recall`, `inject` and `learn`;
- `extensions` on their results;
- `client.extensions.list()` / `.doctor()`, wrapping the CLI.

Writing an extension in Python is not in v1 (owner decision): TypeScript extensions first, then
Python. It needs a process boundary for every hook call, which is its own design.

---

## 11. Tests that prove the rules

Two extensions in core's test suite exercise every hook: a policy one and a ranking one.

- A `beforeWrite` that throws: the save is refused, and the result names the extension.
- A `beforeWrite` that holds: the engram is saved as draft and does not inject.
- A forget with a `beforeWrite` that would refuse everything installed: the engram is forgotten, and `afterWrite` sees the forget.
- An `afterServe` that returns data: the caller gets it under the extension's name; a late one returns nothing and is reported.
- An `afterWrite` that throws: the save succeeds and a warning is logged.
- A `filterServed` that returns an id not in the list it was given: core ignores it and reports it.
  No hook can make an engram outside `scopes` appear in a result.
- A slow `rank`: skipped at the deadline, and `extensions.report.skipped` names it.
- `rank` adjustments are clamped to the user's `rank_cap`; at 0 they have no effect, at 1 they can reorder fully.
- A `beforeServe` that returns scopes outside the caller's: they are ignored and reported; a raised limit is ignored.
- A shaping `beforeServe` that throws: the original query runs. A policy `beforeServe` that throws: the call is refused.
- `beforeServe` context lands in the injected block under the extension's name, within the budget and the 1,000-character cap.
- Returned data appears under the extension's name, oversized data is dropped and reported, and
  with no extension the result has no `extensions` key.
- A changed package is not loaded until approved again.
- In a remote-only folder, `records.append` writes nothing.
- With no extensions: the existing suites, the eval gate and `bench:micro` are unchanged.

---

## 12. The two example extensions

Each one is its own package in its own repository (owner decision), built only on the public
interface, and documented as a starting point for third parties.

### 12.1 Provenance (`plur-provenance`, #1962)

- **Hooks:** `afterWrite` for learn, update and forget.
- **Does:** builds a provenance record with the public `buildProvenanceRecord` and saves it through
  the public provenance store, the same record format and location as today
  (`provenance/<engram id>/<time>.jsonld`).
- **Replaces** the built-in per-save wiring for `provenance.generate: always` (owner decision).
  0.25.0 removes the built-in path outright: a user who wants a record per save installs and
  approves the extension. `plur doctor` warns when the config says `always` and the extension is
  not loaded, and the changelog says so plainly. Pack provenance, the records that travel with an
  exported pack, stays in core.
- **Tests:** records for learn, update and forget through the hooks alone; the existing provenance
  tests pass with the extension loaded in place of the built-in wiring.

### 12.2 Model router (`plur-router`, #1963)

- **Hooks:** `afterServe` to choose; `outcome` to record how it went.
- **Does:** reads the task and what recall or inject is serving for it, picks a model tier from a
  small rule table, and returns the instruction: `{ tier, model, reason }`. **The harness runs the
  model.** The router never calls one (§12.3). Signals:
  - `hints.shape` from the caller: `lookup`, `fix` or `open`;
  - the best match's `closeness`, when an embedder ran.
- **Default rule table** (all values in options, none of them claimed as measured):
  - open task → `balanced`;
  - lookup or fix with a close match → `fast`;
  - lookup or fix with no close match → `thorough`.
- **Records** every choice and its outcome in its own records, so a user can see what it chose and
  whether it worked.
- **Tests:** a small task and a large task are routed differently, and the choice is recorded.
- **Does not** call any model or any network service. It recommends; the caller decides.

### 12.3 Who runs the model: the harness

The router returns an instruction and the harness acts on it. It does not call the model and
return the answer, for three reasons:

- **PLUR is not in the model call.** It runs before the call, when the harness asks for memory.
  The harness owns the conversation, the credentials and the bill. A router that called models
  itself would need its own API keys and would duplicate the harness.
- **Core makes no network calls** (a standing rule), and an extension that did would make every
  recall depend on a model provider being up.
- **One call gives both.** The harness already calls `inject` or `recall` for memory; the
  recommendation comes back in the same result, so routing adds no extra round trip.

How it is acted on depends on the harness:

| Harness | How the instruction is used |
|---|---|
| Your own agent loop, the Agent SDK, LangChain, scripts | Call `inject` / `recall`, read `extensions['plur-router'].model`, call that model. Full control. |
| Hermes, OpenClaw, OpenCode | Their PLUR plugin reads the field before the model call. Each harness decides whether it lets a plugin pick the model; the plugin does it only where the harness offers that. |
| Claude Code, Codex, Cursor | The model of a running session is chosen by the person and cannot be switched by a hook mid-turn. The router adds its recommendation as context in the injected block (§4.2), and it applies where the agent chooses a model itself: subagents and background tasks (`model` on the Agent tool), and headless runs (`claude -p --model …`) that an orchestrator starts. |

So the router is the same everywhere; how much of its advice is followed depends on what each
harness allows. The README of `plur-router` says this plainly, harness by harness.

---

## 13. Testing and benchmarks

Four levels, each a gate for the next. The aim for the router: know, harness by harness, whether
its advice arrives, whether it can be followed, and whether following it pays.

### 13.1 Core

- The tests in §11, on the file, PGlite and Postgres paths, in CI.
- The eval gate and `check-guarantees`, unchanged.
- `bench:micro` three ways: no extensions (must match the previous release), a do-nothing extension
  on every hook (the cost of the machinery), and `plur-router` loaded. Target: hooks add no more
  than 20 ms at p95 to recall and inject in process. The numbers go in the pull request.

### 13.2 Each extension's own repository

- Unit tests for the extension's logic (the router's rule table; provenance records for learn,
  update and forget).
- Integration tests against the **packed** `@plur-ai/core` of the release candidate, and against
  the latest published core, in that repository's CI.

### 13.3 The harness matrix

This extends the existing pre-release integration check: packed tarballs installed into a
throwaway home folder, real editors driven headless, nothing touching anyone's real store.

1. Install the release candidate and both extensions from their packed tarballs
   (`plur extensions add <tarball>`), then approve them.
2. Drive each harness with a fixed set of tasks of each shape.
3. Record, per harness:
   - **Delivered:** the recommendation and any `beforeServe` context appear where the model sees
     them (the injected block, or the tool result).
   - **Acted on:** which model actually ran. Where the harness reports it (`claude -p
     --output-format json` reports model usage; the Agent SDK and scripts by construction), check it.
     Where the harness cannot act on it, the row says so and why.
   - **Isolation:** a deliberately broken extension does not break the session; an unapproved or
     changed one is not loaded; `plur doctor` reports both.
   - **Cost of routing:** time added to session start and to each prompt.

| Harness | How it is driven |
|---|---|
| Claude Code | `claude -p`, headless; subagent dispatch for the "acted on" check |
| Codex | `codex exec` |
| OpenCode | `opencode run` |
| Agent SDK loop, Python client, LangChain | Scripted; the script follows the recommendation |
| Hermes, OpenClaw | On the hosts where they run, through their own PLUR plugins |
| Claude Desktop extension, Cursor | Manual checklist (no headless mode on the test machine) |

The result is a table committed as a release report. It becomes the harness section of the
`plur-router` README.

### 13.4 Benchmarking the router

In plur-bench's agent-task harness (`agent-bench`), as a new routing track. It has two jobs:

- **Internally, choose between router implementations.** Any router is an arm: the example rule
  table, a similarity gate, a task-shape rule, a learned router, or a third party's. Each is an
  extension, so the benchmark loads it the way a user would and compares them on the same tasks.
- **Externally, let anyone check a router.** The harness, the task set and the scoring are public
  in plur-bench, so another team can run its own router against ours. Results are published only
  when the owner decides.

- **Arms:** always the strong model with memory; always the middle one with memory; always the
  cheap one with memory; the router, acting on its recommendation; the router in shadow mode
  (logs its pick, the default model runs).
- **Tasks**, by shape, each with a check that decides pass or fail:
  - single-answer lookups whose answer is in seeded memories;
  - well-specified code fixes, graded by the fix's own hidden test;
  - open investigations, graded by a blind judge against a known verdict;
  - controls that need no memory.
  A new task set, written before the rule table is tuned, so the router is not scored on the tasks
  it was tuned on.
- **Measures:** solve rate; cost per solved task; input and output tokens; wall time; time added
  by routing; whether the same task reworded gets the same pick; and whether any fixed arm is
  both better and cheaper than the router (if one is, the router is not worth it).
- **Across harnesses:** the router arm runs in every harness that can act on it (an SDK loop,
  `claude -p --model` started by an orchestrator, Claude Code subagents, `codex exec`,
  `opencode run`), to see whether the result holds outside a script.
- **Repeats:** at least three runs per task and arm. A difference smaller than the gap between two
  runs of the same arm is reported as a tie.
- **Clean runs:** each model call runs from an isolated home folder with no user hooks or
  instruction files, so memory reaches only the arms meant to have it.
- **Cost:** each run starts with a cost estimate the owner approves.

### 13.5 Shadow mode in real use

Before the router's advice is followed anywhere by default, it runs in shadow mode on the
maintainers' own machines: it records its pick, the task shape, the best match's closeness and
the outcome, and changes nothing. The comparison of its picks with what was actually used goes to
the owner.

### 13.6 Release gate for 0.25.0

- Core: §13.1 green, `bench:micro` with no extensions unchanged, hook cost within target.
- Harness matrix: every harness has a row, including the ones that cannot act and why.
- Router benchmark: run complete and reported to the owner. The router ships marked experimental.
  Benchmark results are published only when the owner decides; the benchmark code can be public.

---

## 13a. What a learning-loop extension needs (proposed, for decision)

A learning loop is the hardest extension we know of, so it is the test of this interface. It
chooses what to serve, records what the agent did and how it turned out, scores memories by how
much they helped, captures new ones under a policy, holds them for approval, and runs a nightly
pass that consolidates, rewrites and retires memories with a model's help, every change undoable.

Checked against such a loop, v1 as written above covers shaping the query, removing items,
ranking (with `rank_cap` set to 1) and observing what is served. It does not cover the rest.
The additions it needs, smallest first:

| # | Addition | Why the loop needs it |
|---|---|---|
| L1 | `afterServe` always carries an `injectionId`, for recall too. The `outcome` event carries an opaque `payload` (a value, a channel, a baseline, who judged), and `feedback` accepts `hints`. | Outcomes are numbers per decision, not just a positive or negative rating per engram. |
| L2 | `beforeServe` may return `include`: ids to add to what is served (reserved slots). Core checks them against the caller's scopes, exactly as it checks `filterServed` ids. | Always-on rules and resurfaced memories are additions, which `rank` cannot make. |
| L3 | Rule 2 is restated: an extension may write an engram's existing fields through the public API (tags, commitment, status, relations), and gets one reserved slot, `structured_data.<extension name>`. It still may not add new top-level fields. | Graduating, demoting and linking memories write existing fields. |
| L4 | Jobs, and the extension operations in L5, get **write** access through the public API: `learn` (including a superseding learn), `update` of fields other than the statement, scope and visibility, and recording a tension (never resolving one, because resolving retires a memory). There is no `forget` and no statement rewrite, so `plur_extension` is never a destructive tool. Each write is stamped `actor: extension:<name>`; write hooks run on it, with a guard so an extension's own hooks do not re-enter. | The nightly pass writes. |
| L5 | **Extension operations.** An extension may declare named operations: `plur.extensions.call(name, op, args)` in the library, `plur ext <name> <op> --json` on the command line, and one MCP tool, `plur_extension`, that passes calls through (folder-gated like every memory tool). This replaces "no CLI commands or MCP tools" in §15 with one fixed, generic surface. | The host has to tell the loop what the agent did, how it went, and what to approve or undo. Core never sees those. |
| L6 | `ctx.records` gains a partition key (one loop serving several agents), a locked full read, and a host-readable listing (`plur extensions records <name>`). An extension can declare that it needs local records; in a remote-only folder it is then not loaded, and `plur doctor` says why. | The loop's ledgers are its working state. A silent no-op would corrupt it. |
| L7 | `ctx.llm`: a model function the **host** supplies: a function passed in code, or a command the user names in config, which core runs with the prompt on stdin. An endpoint the user names is called by the CLI or MCP layer through one bounded model bridge, never by core. Per-extension daily budget. Core itself still makes no network calls. A policy check too slow for `beforeWrite` holds the save as a draft and decides in a job. | Capture policy and the nightly pass call a model. |
| L8 | Read helpers on the job's handle and on `ctx`: retrieval that does not count as use (`track: false`), exact-scope listing, a clock the host can set (for replay), co-injection history, and pairwise similarity. | The nightly pass reads these today through core internals. |
| L9 | A standard **pending** list (drafts waiting for approval, by extension), shown by `plur doctor` and the memory viewer, approved through L5. Open for review: whether a held save may be released only by the owner, or also by the extension that held it. | Approval needs one place to look. |

Not proposed: letting `beforeWrite` turn a save into an update of a neighbour. The loop can do
that itself through L4 and L5.

With L1 to L9 a learning loop runs as an extension with no core internals. **Decided (owner,
2026-12-05): L1 to L18 and the core changes in 13a.1 are all in 0.25.0. Memory sources (L10)
have their own design track and review (`memory-sources.md`).**

### 13a.1 Core changes outside the hook interface (planned for 0.25.0)

A learning loop built on core today works around thirteen gaps in core's public API (a
fourteenth, the pinned share of an injection, is already fixed on `development`). The interface
above replaces four of the core changes such a loop would otherwise ask for with something
generic, so core does not take on one loop's vocabulary:

| Gap | Instead of | Closed by |
|---|---|---|
| `inject` returns no injection id; `feedback` cannot name the injection it is about | — | L1: `InjectionResult.injection_id` (core already generates it and writes it to history), recall gets one too, and `feedback` accepts it and credits exactly that injection's engrams |
| No reserved slot for always-on items | a `reserved` option on `inject` | L2: `beforeServe` returns `include` |
| Ranking is by relevance only (no recency-of-use or exploration term) | an `activation` option on `inject` | `rank` with the user's `rank_cap`, plus use history from L8 |
| History events are a closed list | adding the loop's own events to core | L6: the extension's records |
| No exact-scope listing; no pairwise similarity; no settable clock | — | L8 |
| CLI drops `injected_ids` from `inject --json` and refuses `--tags` on recall | a loop subcommand | L5, and the two flag fixes |

The rest are ordinary core changes, each with a failing test first:

| Gap | Change |
|---|---|
| `learn` with a `project:`/`space:` scope writes to the primary store unless a remote store claims the scope | Route a scoped engram to the local store registered for that scope |
| The `scope` argument of `feedback` and `forget` names a store target, not an engram scope | Rename it `store`; keep `scope` as a deprecated alias for one release |
| `nearDuplicates` without an embedding model is hash-only, and its scores have no documented scale (an exact restatement scored about 0.87) | A lexical mode when no model is present, reported as `mode: 'lexical'`, and a documented score scale |
| `derived_from` is a single string | `string \| string[]`; readers (TypeScript and Python) accept both |
| Every timestamp uses the wall clock | A `now` option on `Plur` used for every timestamp and for decay (this is L8's clock) |
| A tension pair must be two engrams | One side may be an external pointer `{ source_id, ref, statement }` |

`derived_from` and the tension pointer change stored formats. Both widen what is accepted, and old
records stay valid, but the Python client and the store contract kit must read the new forms.

### 13a.2 Other kinds of extension

The learning loop is one kind. Checked against the other kinds of extension we expect, the
interface also lacks:

| # | Addition | Which extensions need it |
|---|---|---|
| L10 | **Memory sources.** An extension kind that registers a source: core keeps a pointer, the content stays in the source. Designed separately, for review: `docs/design/memory-sources.md`. | Connectors to the harness's own memory, documents, mail, tickets, photos, without copying content into engrams. |
| L11 | **Session hooks.** `sessionStart` (may add to the start injection, within its budget) and `sessionEnd` (sees the summary, may propose captures as drafts). `ctx` carries a session id. | Capture at the end of a session, and anything that keeps per-session working state. |
| L12 | **What earlier extensions did in the same call.** `ctx.prior`: read-only data returned by extensions earlier in the order, for the same call. | The router should see how a policy extension narrowed the query before it advises a model. |
| L13 | **Permissions shown at approval.** An extension declares what it uses (writes, model calls, network use, reads of served memory text, local records, operations, sources), and `plur extensions approve` shows the list, like app permissions on a phone. A new permission in an upgrade asks for approval again. | Every extension, once L4, L5, L7 and L10 exist. |
| L14 | **Upgrade and removal.** `migrate(fromVersion)` for an extension's own records and its `structured_data` slot; on removal its data stays, inert, until `plur extensions purge <name>`. | Any extension that keeps state. |
| L15 | **Health checks.** An extension may contribute checks to `plur doctor`. | Extensions that can fail quietly: a source that cannot connect, a job that stopped running. |
| L16 | **Per-item labels.** `afterServe` may attach one short label (at most 24 characters, plain words) to an item it serves, shown next to that item in the injected block. | A loop that injects an untested lesson as a hypothesis, or a source that marks an item as outside content. |
| L17 | **Outcome-only permission.** An extension may be approved for `outcome` and its own records only, with no write access to engrams. | A judge that grades outcomes but must not be able to change the memory it grades. |
| L18 | **Receipt sections.** An extension may add a short section to `plur_receipt` and `plur doctor --json`. Core itself lists, per extension, how many memories it refused, held or withheld in the session, whether or not the extension adds a section. | A loop's learning report, a router's advice-taken rate. |

Left out on purpose: a hook that changes how the injected block is written (the context block in
§4.2 is the only text an extension adds), and hooks on sync and team stores (§15).

---

## 14. Decisions and remaining questions

Decided (owner, 2026-12-05):

1. **Names:** `plur-router` and `plur-provenance`, each its own repository and npm package.
2. **Python-written extensions:** later. TypeScript first; Python callers get hints and returned data.
3. **`provenance.generate: always`:** removed from core in 0.25.0; the extension replaces it.
4. **Rank cap:** the user's setting per extension, default 0.5 (§4.3).
5. **Hook names:** `beforeWrite` / `afterWrite` around writes; `beforeServe` / `rank` /
   `filterServed` / `afterServe` around what is served. `beforeServe` shapes the query and can add
   context for the model (§4.2).
6. **Router:** returns an instruction; the harness runs the model (§12.3).
7. **Scope of v1:** everything in 13a (L1 to L18) and the core changes in 13a.1 ship in 0.25.0.
   This replaces the "no MCP tools or CLI commands" line in §15 with the one generic surface of L5.
8. **Two inputs for every revision of this spec:** a real learning loop as the test of what the
   hooks must carry, and the brain model as the vision: core is the index that points into
   memory, and extensions are the other parts (sources, executive control, reward, sleep).

9. **Server deployments (owner, 2026-12-05):** a server passes its extensions in code; config
   loading is off when core runs as a server. Which extensions a team server runs is approved by
   its admin in the server's admin dashboard (an enterprise feature), not at a terminal.
10. **Feedback ordering** is the first `rank` adjustment, under the same score-range cap, on
    keyword, semantic and hybrid recall and on inject; automatic ratings count separately and
    rank at reduced weight only, never changing confidence.
11. **A held save to a team store** goes to the team server's review queue as a draft, by
    default. It is never served to the team before someone approves it. A server that does not
    advertise draft support gets nothing until the save is approved locally.

12. **Extensions cannot refuse a forget** in 0.25.0, and never feedback (owner, 2026-12-06).
13. **Extension data stays local.** An extension's records, and its `structured_data.<name>` slot,
    never leave the machine through a shared repository, a pack or a team server. Extensions do
    not run in a folder where memory is off or undecided. Text an extension adds to the agent's
    context is labelled with the extension's name.
14. **The owner can always switch an extension off** from a terminal, without loading it.
15. **An outside audit gates the 0.25.0 release** (owner, 2026-12-06).

---

## 15. Not in v1

- Extensions that add their own MCP tools or CLI commands (they get the one generic surface, L5).
- Hooks inside the store's transaction.
- New top-level engram fields from extensions (their one slot is `structured_data.<name>`, L3).
- Hooks on `sync`, packs or the outbox.
- Extensions that delete memories or overwrite statements (owner, 2026-12-05: later).
- A marketplace or registry of extensions.
