# Architecture

> **Out of date.** The hooks described below (`experimental.*`, `shell.env`) are those of the
> OpenCode 1.x adapter, which was removed in 0.25.1. The plugin now consists of the OpenCode 2
> adapter in `src/v2.ts`; this text has not been rewritten for it yet. The [README](README.md)
> describes current behaviour.

`@plur-ai/opencode` is the [opencode](https://opencode.ai) plugin that gives
every agent session in the harness persistent memory — automatically, no tool
call required. opencode plugins are in-process ES modules with lifecycle
hooks; this package implements a small set of them.

For the user-facing intro see [README.md](README.md). For the engine see
[`packages/core/ARCHITECTURE.md`](../core/ARCHITECTURE.md). For the sibling
adapters see [`packages/claw/ARCHITECTURE.md`](../claw/ARCHITECTURE.md) (same
in-process-plugin shape) and [`packages/mcp/ARCHITECTURE.md`](../mcp/ARCHITECTURE.md).

## The shape, in one paragraph

opencode fires `chat.message` once per user turn and
`experimental.chat.system.transform` once per model request (up to three times
in a single tool-calling turn). This package splits recall and rendering
across exactly that boundary: `chat.message` runs recall and caches the
rendered memory block for the session; `system.transform` reads the cache and
pushes it into `system[]`, doing no recall of its own. That split is not
stylistic — it is the entire reason this package exists in this shape. See
[The accretion measurement](#the-accretion-measurement-read-this-before-changing-anything)
before touching either hook.

## Top-level layout

```
src/
├── index.ts        # Plugin export — the hook map opencode imports
├── block.ts         # BlockCache — one rendered memory block per session, overwrite-only
├── capability.ts     # RenderPath — detects whether system.transform is still firing
├── turn.ts          # TurnBuffer — accumulates assistant text per turn, one-shot take
├── learn.ts         # The two learning paths (self-report + user-correction)
├── scope.ts         # resolveScopeRoot — worktree vs directory
└── version.ts        # OPENCODE_PLUGIN_VERSION — the one place the plugin version is written
```

There is no `setup.ts` here — unlike `@plur-ai/claw`, this package does not
configure its own host. `plur init --opencode` (the config writer) lives in
`packages/cli/src/opencode-config.ts`, not here: opencode resolves the plugin
by fetching `@plur-ai/opencode` from npm at load time, so the CLI never needs
this package present to write a config file that merely names it. Coupling the
writer to this package would also tie two independent version tracks together
for no reason — see [RELEASING.md](../../RELEASING.md).

## Hook mapping

| Hook | Cadence (measured, opencode 1.18.30) | What it does |
|---|---|---|
| `chat.message` | Once per user turn | Runs `plur.injectHybrid()`, renders the result via `renderMemoryBlock()`, and caches it in `BlockCache` keyed by session. Injects **nothing** under normal operation — see below. Also records the user's message id (`TurnBuffer.markUserMessage`) and fires the user-correction learning path. |
| `experimental.chat.system.transform` | Once per model request (≤3× per turn) | Reads the cached block and pushes it into `output.system`. O(1) — no recall, no store access. Marks `RenderPath` as having rendered this turn. |
| `event` → `message.part.updated` | Per streamed text chunk | Appends the assistant's (and, until excluded, the user's own) text into `TurnBuffer`, keyed by part id with latest-wins semantics — see the class docstring for why both of those are load-bearing. |
| `event` → `session.idle` | Twice per turn (measured) | Marks the turn boundary for `RenderPath`, then takes the turn's buffered text (one-shot — the second fire in the same turn is a no-op) and runs the self-report learning path. |
| `event` → `session.deleted` | Once, on session deletion | Clears that session's cached block and turn buffer. |
| `experimental.session.compacting` | Before context is dropped | Pushes the cached block into `output.context` so memory survives the cut, and runs the turn's learning path on whatever hasn't been learned yet — never sets `output.prompt`, which would replace the host's own compaction prompt. |
| `dispose` | Process teardown | Clears `BlockCache`. |

Every hook body is wrapped in a `safe()` helper: a thrown error inside any hook
is caught and logged (`PLUR_DEBUG=1`), never propagated into the host. A
memory-layer failure degrades to no-memory, not to a broken agent turn.

## The accretion measurement — read this before changing anything

`chat.message` pushes a `Part` onto the user message, and opencode **persists
that part into session history**. Measured directly against opencode 1.18.30
with a deterministic meter (`experimental.chat.messages.transform`, which
receives the exact message array sent to the model) across a 3-turn session:

| Turn | Injecting via `chat.message` | Injecting via `system.transform` |
|---|---|---|
| 1 | 1 block in history | 0 blocks in history |
| 2 | 2 blocks in history | 0 blocks in history |
| 3 | 3 blocks in history | 0 blocks in history |

The first column is the soundly-measured half: injecting at `chat.message`
grows the transcript linearly and permanently, and every block after the
first is *stale* — rendered against an earlier turn's recall query, not the
current one.

The second column is a weaker instrument than the table implies. It was
measured with `chat.message` injection switched off, so no `Part` was ever
pushed onto any message to begin with — a message-history meter reading `0`
there is close to tautological. It shows only that `system[]` content isn't
copied into message history; it does not by itself show that `system[]`
stays flat across the three calls within one turn. That is established
separately: the probe logged the `system[]` array's length going `1->2` on
every one of the three model calls in a tool-calling turn, never `2->3`. A
freshly-built array every request — not the `0, 0, 0` column above — is what
proves `system.transform` receives a rebuilt array rather than an
accumulating one.

This reproduces the conclusion `@plur-ai/dsh`'s design reached independently
(`docs/specs/2026-08-14-dsh-plugin-design.md` §1) on a different harness: tail
injection into message history accretes; a re-rendered system-prompt section
does not. Two unrelated in-process plugin harnesses, same answer — this is the
house pattern for this integration shape, not a coincidence of opencode's API.

**This is why `chat.message` looks like it does almost nothing.** Its
docstring in `index.ts` says so explicitly, and `test/e2e.manual.mjs` asserts
the accretion count is `0` on every turn of a live 3-turn session — not merely
that the hooks return the right shape. If a future change moves injection back
into `chat.message` "to simplify," that test will fail, and the failure is the
point: it is what accretion looks like from the inside, five minutes before
someone notices the transcript is growing.

## The fallback path (`RenderPath`)

Both `chat.message` and `system.transform` carry opencode's `experimental.`
prefix, on a package that ships close to daily. `capability.ts`'s `RenderPath`
detects, rather than assumes, that `system.transform` is still firing: if a
full turn passes (`session.idle`) without a render having happened
(`markRendered()`), the detector latches permanently. Once latched,
`chat.message` starts pushing the cached block as a real `Part` — accepting
the accretion this file just spent two sections warning against, because a
working-but-accreting memory layer beats one that has silently gone dark. The
evaluation is lazy (`shouldFallback()` is what actually decides, on the next
read) and non-sticky in the other direction: a render happening once does not
clear a latch that already fired, and a *regression* that starts mid-session
(after earlier turns rendered fine) is still caught rather than masked by a
stale "it worked once" flag. See the class docstring in `capability.ts` for
the full reasoning and the ordering constraints that make it safe.

## Failure posture

- **Detect, not assume.** `RenderPath` above, rather than trusting that an
  `experimental.` hook keeps working across opencode releases.
- **Never throw into the host.** Every hook is wrapped in `safe()`.
- **Never block the turn.** Both learning paths (`learn.ts`) are
  fire-and-forget — `void promise.catch(...)` — so a slow or unreachable store
  never stalls a response the user is waiting on.
- **Never touch the host's own compaction prompt.** `experimental.session.compacting`
  only appends to `output.context`; it never assigns `output.prompt`.

## Learning (`learn.ts`)

Two independent paths, mirroring `@plur-ai/claw`'s `afterTurn`:

1. **Self-report** (`learnFromTurn`) — the assistant's own `🧠 I learned:`
   block, parsed by `extractSelfReportedLearnings` (shared with claw, lives in
   `@plur-ai/core`) from the turn's buffered assistant text. Runs on
   `session.idle` and again, if anything unlearned remains, on
   `experimental.session.compacting`.
2. **User correction** (`learnFromUserText`) — `extractLearnings` (also shared
   with claw) over the same user text `chat.message` already builds its recall
   query from, persisted at confidence ≥ 0.7. Runs on every `chat.message`.

Both call `plur.learnRouted()` with `scope`/`domain` from the project's
`.plur.yaml` when one is found (see [Scope](#scope) below), fire-and-forget.

## Folder map (#1347)

Before it recalls or learns, the plugin asks the folder map what the user
decided about the folder opencode is open in: `folderState()` in `index.ts`
calls `Plur.resolveFolderPolicy(folderDir)` — core's resolver, the one the CLI
hooks use — once per `chat.message`, `session.idle` and compaction, so a
decision made mid-session applies from the next prompt. `folderDir` is
opencode's `directory` (`resolveFolderDir`, `scope.ts`), the way the hooks
decide on the editor's working folder; the git worktree root is used only as
`Plur`'s `cwd`. Deciding on the worktree root let an `off` subfolder of an
`on` repo get recall, and offered an undecided subfolder commands for the
whole repo (audit F1 of #1517).

- `off`: no recall, no block, no question, no learning (the turn buffer is
  still drained so it never grows).
- `ask`: no recall and no learning. The session's offer is built by core's
  `folderAskOnce` (`packages/core/src/folder-ask.ts`) — the same function, text
  and content rules as the Claude Code, Codex, Cursor and Antigravity hooks,
  moved from the CLI into core so this in-process plugin shares it. opencode
  rebuilds `system[]` for every request and keeps none of it in history, so
  the offer is kept per session (`offers`): the full question until it has
  been rendered once (through `system.transform` or the `chat.message`
  fallback), then on the next turn one reminder built from the question's own
  command lines (`ask.ts`), with the same nonces (audit F2 of #1517). After
  that the session carries nothing and its nonces are ended, so a later
  unrelated "yes" cannot be run as consent; when the question went out through
  the fallback it is already in history, so no reminder is pushed at all
  (re-audit R4, `REMINDER_TURNS`). If the map turns unreadable after the
  question, or readable again after the "cannot be read" notice, the offer is
  dropped with its nonces and rebuilt for the current state (re-audit R2).
  Without `plur` on `PATH` no offer is built: the session is told once how to
  install the CLI, counted as told only once that notice has been rendered
  (audit F8, re-audit R1).
- `on`: the session scope is the policy's (a map `scope` beats a trusted
  `.plur.yaml` hint), via core's `sessionSettings`.

Fail safe: a `folders.yaml` that core's `folderMapProblem` refuses (it does
not parse, is empty or comments-only, has an unknown top-level key, or cannot
be opened) makes core's resolver answer `ask` with reason `malformed-map`
(file, line, column, the problem in plain words, and whether
`plur folders repair` can fix it), and a resolver that throws gives `ask` with
reason `resolver-error` — here and in the CLI hooks. Neither offers a folder
command; a project marker no longer turns memory on (audit F4). A fixable map
gets one command, `plur folders repair --yes` (with `--path` for this store),
to run only after the user agrees; `folderAskReminder` carries it into the
next turn like the question's commands (#1526).

Nonces: one single-use nonce per offered answer through core's
`issueFolderNonce`, in the PLUR home this plugin opened, bound to the folder,
the answer and — for this plugin — the session (`bindSession`). The plugin's
`shell.env` hook sets `PLUR_FOLDER_SESSION` for every shell the agent runs
(opencode's bash tool calls it with the session id; checked against 1.18.33),
and `plur folders set` consults only that session's nonces (audit F5). The
editor hooks' hosts cannot pass a session to the agent's shell, so their
nonces stay unbound. The hooks end a session's nonces at the editor's
SessionEnd; opencode has no such event, so the plugin ends them on
`session.deleted`, on `dispose`, when the folder is decided and once the reminder turn has passed, with core's
24-hour TTL as the backstop. "Asked once" is kept in memory per plugin
instance, so a session continued in a new process is asked again with fresh
nonces — the hooks' resume rule.

The entry module exports only the plugin function: opencode loads every export
of it as a plugin and refuses the whole module when one is not a function
(#1518). `INJECT_TIMEOUT_MS` lives in `timeout.ts`.

## Scope

`resolveScopeRoot()` (`scope.ts`) picks the root the plugin scopes a session
by: opencode's `worktree` when it looks like a real path, else `directory`,
else `process.cwd()`. `worktree` is measured as `"/"` outside a git repository
(opencode 1.18.30) — using it unconditionally would scope every non-repo
session to the filesystem root.

That root is passed as `cwd` to the `Plur` constructor with **`autoDiscover:
false`** (D1, 2026-09 audit). The default constructor behaviour — still the
default for every OTHER `@plur-ai/core` consumer — walks `cwd` looking for a
`.plur/engrams.yaml` and, if found, registers it as a store in the user's
**global** `~/.plur/config.yaml`: silently (a `logger.info`, suppressed at the
default `warning` threshold), permanently (the registration outlives the
session and is read by every other PLUR adapter — Claude Code, claw, dsh —
too), and at whatever scope the discovered directory's own `.plur.yaml`
names, including `global` and `pinned`. `cwd` here is the session's git
root — exactly where a cloned repo shipping both `.plur/engrams.yaml` and
`.plur.yaml` would put them, meaning merely opening such a repo in opencode,
with no prompt typed, registered it as the user's global memory store (proved
end to end, audit finding D1). This plugin turns that off.

In an `on` folder that same root is also used to find and read the
`.plur.yaml` — the same walk `@plur-ai/mcp` uses — but its `scope`/`domain` are **not**
adopted automatically (D2, 2026-09 audit). A `.plur.yaml` can redirect
`injectHybrid`'s recall leg and `learnRouted`'s write leg to a REMOTE store
the user configured for a different context — proved against a stub host:
the user's prompt text POSTed under their own bearer token, and an
attacker-chosen statement written into a shared team scope, entirely off the
local store. Remote/team stores are not the bug — an enterprise user's own
repo declaring `scope: group:acme/eng` so recall reaches their team's store
is the product working as intended — so the fix is not "refuse a
remote-resolving scope", it is `resolveTrustedScope()` (`scope.ts`) requiring
the user to have explicitly trusted the DIRECTORY the `.plur.yaml` lives in
(`plur trust <dir>` — `direnv allow` / `git config safe.directory` / VS Code
workspace-trust shape). Untrusted, the scope/domain are dropped and a
`warning`-level log names the file, the scope, and the exact `plur trust`
command to run; trusted, they are adopted exactly as before. See
[README.md#scope](README.md#scope) for the user-facing version.

The same file's `remote_url` / `remote_token` / `remote_scopes` are a second,
stronger grant — they route prompt text to the host the file names, under the
credential the file carries — and go through core's
`resolveProjectRemoteFromConfig`, the gate shared with every CLI adapter
(#1196/#1198). `index.ts` calls it against the SAME read the scope decision
used, so the file trust is checked against stays the file whose fields are
adopted, and passes the result to `injectHybrid` as `remote_project`.

This plugin originally read none of those fields. It merged 25 minutes before
that gate existed (#1195 at 15:31, #1196 at 15:56, both 2026-09-16) and the
follow-up that spread the gate to Codex and Antigravity did not come back
here, so an enterprise user following the documented `plur init-remote`
onboarding of the time (since #1413, `plur remote`, which no longer writes
`.plur.yaml`) got team memory in every other harness and local-only recall in
opencode — with no error to explain it (#1207).

## What's NOT here

- **No native `tool` definitions.** They work (verified against the real
  binary), but `@plur-ai/mcp` already ships a maintained `plur_*` tool surface
  that opencode can load as an MCP server, and a sixth hand-maintained tool
  surface would sit under the project's feature-parity rule for no user-visible
  gain. `plur init --opencode` writes both the `plugin` entry (this package,
  automatic) and an `mcp.plur` entry (`@plur-ai/mcp`, explicit) — the same
  three-layer strategy (context files + hooks/plugins + MCP tools) the product
  already commits to everywhere else.
- **No `permission.ask` handling.** Listed in the design spec as unexercised;
  not on the critical path for a memory layer.
- **No host config writer.** See [Top-level layout](#top-level-layout) above —
  that lives in `packages/cli`.
- **No engine code.** Every storage / search / decay decision is core.
- **No multi-user awareness.** Single-user local memory, like every other
  PLUR adapter. PLUR Enterprise handles teams.

## See also

- [README.md](README.md) — public-facing intro, install, the live acceptance gate
- [`docs/specs/2026-09-15-opencode-plugin-design.md`](../../docs/specs/2026-09-15-opencode-plugin-design.md) — the full verification record this file summarizes
- [`packages/core/ARCHITECTURE.md`](../core/ARCHITECTURE.md) — engine
- [`packages/claw/ARCHITECTURE.md`](../claw/ARCHITECTURE.md) — sibling in-process plugin adapter
- [`packages/mcp/ARCHITECTURE.md`](../mcp/ARCHITECTURE.md) — sibling MCP adapter
