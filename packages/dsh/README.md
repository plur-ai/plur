# @plur-ai/dsh

**Persistent memory for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). Your agent corrected on Monday remembers on Tuesday.**

English | [中文](README.zh.md)

Exposing memory as a tool is the common pattern — the model still has to decide
to call it. This one puts the memories themselves in the prompt.

## Overview

DeepSeek Harness starts every session knowing nothing about you. You re-explain
the same conventions, corrections and preferences you explained yesterday.

This plugin gives dsh a memory that survives the session: corrections you make
once, project conventions, the decisions behind them. It is for anyone who uses
dsh for real work in the same codebase more than once.

Everything stays on your machine as plain YAML you can read, edit and delete.

## Compatibility

| | |
|---|---|
| DeepSeek Harness | `0.1.x` from `0.1.0-rc.6`, and `0.2.x` from `0.2.2-rc.5` (`^0.1.0-rc.6 \|\| ^0.2.2-rc.5`) |
| Cordis | `^4.0.1` (0.2.x ships 4.1.0) |
| pnpm (inside the profile) | 12 — see the install step below |
| Node | 20, 22, 24, 26 on dsh 0.1.x; dsh 0.2.x itself needs Node 24.9 or later |
| Last verified against | dsh `0.2.2-rc.5` (pnpm 12.25.1, Node 24, Linux x64), 2026-12-02; dsh `0.1.0-rc.6`, 2026-08-15 |

**What "verified" means on 0.2.2-rc.5 (2026-12-02):** on a clean `headless`
profile, the install command below (no `--accept-risk`) left the plugin mounted
(`dsh --profile headless --dump-config` shows the `@plur-ai/dsh` layer); `scope`
and `path` set in the profile's `cordis.patch.yml` were honoured, and so were
the same keys in `$DSH_HOME/settings.yaml`; a fact learned in one headless
one-turn run (`echo "<msg>" | dsh --profile headless --json --approval-policy never -`)
was in the system prompt of the **first** model request of the next fresh
one-turn run. The model was a **local stub** speaking the DeepSeek Messages
wire format (pointed at with `DEEPSEEK_BASE_URL`), not a real DeepSeek model:
what reached the model was checked, not what a real model does with it. The
plugin's test suite passes against both the 0.1.0-rc.6 and the 0.2.2-rc.5
host packages. Not verified: the Web and Desktop surfaces on 0.2.x, and the
0.2.3 alphas.

The dsh line is pre-1.0 and moving. Peer ranges use a caret per verified line
so this plugin keeps installing as each line advances; if a future release
changes a host contract, the plugin degrades to "no memory" rather than
breaking your agent — every host registration is contained, and `/plur` will
show the failure.

## Install

```sh
dsh plugin --profile web add @plur-ai/dsh '--allow-build=!better-sqlite3,!onnxruntime-node,!protobufjs'
```

Use the profile you run (`web`, `headless`, …). Restart `dsh` and your agent has memory.

**Why the `--allow-build` flag.** pnpm 10 and later (dsh 0.2.x profiles use
pnpm 12) stop with `ERR_PNPM_IGNORED_BUILDS` when a dependency has an install
script nobody has decided on. Three of PLUR's dependencies have one, and none is
needed here: `onnxruntime-node` ships its CPU binaries in the package (the
script only fetches optional GPU ones), `protobufjs`'s script is a version
notice, and `better-sqlite3` backs only the opt-in `index: true` store index.
`!name` records "do not run it" in the profile's `pnpm-workspace.yaml`, so no
third-party install script runs. Without the flag pnpm exits 1, and dsh adds
the package without mounting it.

If you already ran the command without the flag, the package is installed but
**not mounted** — no `@plur-ai/dsh` layer in `dsh --profile <name> --dump-config`,
and no `/plur` — and running `add` again does not mount it, because dsh mounts a
bundle only when the run adds it. Remove it, then add it again with the flag:

```sh
dsh plugin --profile web remove @plur-ai/dsh
dsh plugin --profile web add @plur-ai/dsh '--allow-build=!better-sqlite3,!onnxruntime-node,!protobufjs'
```

`/plur` cannot report this state itself: an unmounted plugin runs no code.

On dsh 0.1.x with an older pnpm, the plain `dsh plugin --profile web add @plur-ai/dsh` works too.

Requires [`@plur-ai/core`](https://www.npmjs.com/package/@plur-ai/core): the core
this plugin was last published with, or later (below 1.0; the release sets the
floor). It is a regular dependency, not a peer, so it installs
alongside the plugin: DeepSeek Harness profiles do not install peer dependencies,
and pnpm 11 in a profile does not link a package declared as both.

## Quick start

Teach it something once:

> **You:** Always use pnpm in this project — `npm install` breaks the lockfile in CI.

Nothing else to do; the correction is detected and stored. Start a new session
tomorrow, in the same directory:

> **You:** How do I install dependencies here?
>
> **Agent:** Use `pnpm install` — you mentioned npm breaks the lockfile in CI.

No reminder, no tool call. To see what it knows, run `/plur-memory`.

## Uninstall

```sh
dsh plugin --profile web remove @plur-ai/dsh
```

Your memories are not touched — they live in `~/.plur`, independently of this
plugin, and remain available to every other PLUR integration. To remove them
too, delete that directory; to remove one engram, use `plur_forget` or
[`@plur-ai/cli`](https://www.npmjs.com/package/@plur-ai/cli).

To disable without uninstalling, set `injectionMode: off` (below).

## How it works

PLUR registers a system-prompt section that DeepSeek Harness re-renders on every
request. Relevant memories are simply *there*, in front of the model, with no
tool call to decide on.

Recall runs off the turn path. The one exception is an agent's **first** prompt
assembly in a headless run, or when stdin is not a terminal
(`injectionFirstTurn: auto`, the default): it waits for recall, at most
`timeoutMs`, using keyword search while the embedding model is not loaded yet —
otherwise a one-turn run whose turn makes no tool call (one assembly) would
never see its memory. In an interactive session the block lands from the second
assembly onward and a turn is never delayed waiting on the memory store.

| | Cue-based memory | `@plur-ai/dsh` |
|---|---|---|
| Model must call a tool to recall | Yes | **No** |
| Extra round trip per recall | Yes | **No** |
| Works when the model ignores the hint | No | **Yes** |
| Tool schemas billed every request | 13 | **5** |

The distinction matters because a cue is a gamble. If the model doesn't take the
hint, the memory may as well not exist — and "why didn't it remember?" is the
complaint that kills trust in a memory system. Injected content can't be ignored.

Nothing accumulates: because memory is a rendered prompt section rather than a
message appended to the conversation, a hundred-turn session costs the same as a
one-turn session.

## Why PLUR

Search is fully local — BM25 + BGE embeddings fused with Reciprocal Rank Fusion.
Zero API calls, zero cloud, works offline. Storage is plain YAML at `~/.plur`
that you can read, edit, and delete.

We publish our retrieval numbers, measured on LongMemEval:

On a 30-question sanity subset of LongMemEval-S, PLUR's retrieval scores
**76.7% Hit@5** in the configuration this plugin ships — hybrid BM25 + BGE
embeddings, no reranker (core v0.9.13, 2026-06-27).

n=30 is a smoke test, not a leaderboard: one question is worth 3.3 points. The
reproducible harness and the raw runs are in
[plur-bench](https://github.com/plur-ai/plur-bench).

## Tools

Five, deliberately — dsh bills every registered tool's schema on every request.

| Tool | What it does |
|---|---|
| `plur_recall` | Targeted lookup beyond what's already injected |
| `plur_learn` | Store a correction, preference, or durable fact |
| `plur_forget` | Retire a memory that's wrong or out of date |
| `plur_feedback` | Rate a memory — trains what surfaces next time |
| `plur_status` | Health and this session's memory activity |

Want the full ~40-tool surface? Use [`@plur-ai/mcp`](https://www.npmjs.com/package/@plur-ai/mcp)
alongside or instead.

## Commands

Both dispatch without spending a model turn — on surfaces that dispatch slash
commands (Web, terminal). In headless mode (`dsh --profile headless`) dsh hands
the task to the agent verbatim, so a `/plur` task goes to the model as plain text
and runs no command. Ask for `plur_status` there, or run `plur status` in a terminal.

| Command | What it does |
|---|---|
| `/plur` | Memory status and this session's activity |
| `/plur-memory` | Opens the memory viewer in your browser |

## The memory viewer

`/plur-memory` starts a local page listing every engram — what was learned,
what actually gets recalled, and how often. It binds loopback only, serves
read-only, and returns a URL:

```
PLUR memory viewer: http://127.0.0.1:53119/
(local to this machine, read-only)
```

The same page `plur ui` serves, in English and 中文. It stops when the plugin
unloads.

Why a command and not a tab: dsh renders its UI as a React client assembled
over a typed slot registry, so a native tab means shipping a browser bundle
bound to that registry's pre-1.0 internals. A URL costs nothing and breaks on
nobody's upgrade.

## Permissions & data

PLUR stores everything locally in `~/.plur` and searches it locally. But injected
memories become part of the prompt your agent sends to **your configured model
provider** — for a default DeepSeek Harness install, that is DeepSeek's hosted
API at `api.deepseek.com`.

**Writes** go to the scope belonging to the workspace you are in — your
project's own `.plur.yaml` scope if it declares one and you have trusted its
directory (`plur trust <dir>`), otherwise `project:<directory name>-<short path digest>` — the digest keeps two
checkouts that happen to share a directory name apart. Nothing this plugin learns is written to `global`.

**Reads** are that same scope *plus your global engrams*. That is PLUR's own
model, not something this plugin adds: `global` is a personal scope, and
personal scopes deliberately pass every project-scoped filter, so a scoped
recall includes them. If your global store holds things you would rather a
coding harness never see, move them to a project scope or set `scope`
explicitly — `plur ui` shows you what is in there.

Two details worth knowing:

- Scope membership is exact, with no hierarchy expansion. A session scoped to
  `project:acme` does not read `project:acme:api`. This plugin's own derivation
  is flat so it never creates those, but a store populated through the CLI or
  MCP with hierarchical child scopes will not surface them here.
- A workspace's `.plur.yaml` scope is used only from a directory you have
  trusted with `plur trust <dir>` (trusting a repository root covers everything
  below it). A repository you clone can declare a scope — possibly a team store
  you have registered — so until you trust it the declaration is ignored, a
  warning names the file and the command, and the workspace default applies.
  This is the same rule `@plur-ai/opencode`, the MCP server and the CLI hooks
  follow. `scope: global` in a workspace file is never used. With a `path`
  (or `PLUR_PATH`) other than `~/.plur` the warning names `plur --path <store>
  trust <dir>`, the store this plugin reads; with a `@plur-ai/core` too old to
  check trust it says to upgrade instead of naming a command that cannot help.

A trusted workspace's own `.plur.yaml` scope wins. The `scope` setting below applies
when the workspace declares none — set it, or turn injection off entirely
(see [Configuration](#configuration) for where settings go on 0.2.x).

**Which scopes are accepted for writes.** One rule, core's (`isStorelessScope`,
shared with `plur rescope`, `forget`, `feedback` and `PLUR_SCOPE`): a local-only
store accepts `local`, `global`, `project:*`, `user:*`, `agent:*`, plus the
scope of any store you have configured (`plur stores`). Anything else — a
`team:x` or `group:<org>/<team>` with no store behind it — is refused, with a
warning naming the scope, and writes go to the workspace scope instead. Nothing
ever falls back to `global`.

`PLUR_SCOPE` in the environment of the process running dsh is the operator's
default write scope, read by core: as in every other PLUR integration it
outranks the workspace `.plur.yaml` and the configured `scope`.

**Folders where memory is off, or not decided yet.** dsh follows your folder
map (`~/.plur/folders.yaml`, managed with `plur folders`), the same policy as
the MCP server and the other harness plugins, resolved for each session's
working folder:

- `on`, or a folder with a PLUR project marker such as a `.plur.yaml`: memory
  works as described above.
- `off`: nothing is read or written; the memory tools say PLUR is off here.
- **Not decided yet** (`ask`: a folder with no entry and no PLUR project
  marker, or one set with `--ask`): also nothing is read or written. The memory
  tools say there is no decision yet, and the prompt carries a one-line notice
  instead of memories. dsh does not ask the folder question itself. There are
  two ways to decide:

  - **Interactive** (you at a terminal): `plur folders set` works only from an
    interactive terminal (stdin and stdout, in a shell no agent started), and
    the next prompt in that folder follows it. That check is friction against
    an agent, not a security boundary: a program running as you can open a
    pseudo-terminal or edit `folders.yaml`.

    ```bash
    plur folders set /path/to/project --on    # memory on here
    plur folders set /path/to/project --off   # keep it off here
    ```

    With a store other than `~/.plur`, add `--path <store>` (`plur --path <store> folders set ...`).
  - **Headless agents and containers** (no terminal; `plur folders set` refuses
    there): decide at provisioning time. Either put a `.plur.yaml` in the
    agent's workspace (an empty file is enough; it also covers subfolders, up
    to the repository root), or write the folder map into the image or volume
    before dsh starts, `<store>/folders.yaml`:

    ```yaml
    version: 1
    folders:
      - path: /workspace
        plur: on
        trusted: true   # only if the workspace's .plur.yaml settings should apply
    ```

    A `.plur.yaml` that names a `scope` turns memory on either way, but its
    scope is used only for a trusted folder (`trusted: true` above, or
    `plur trust <dir>` at a terminal); until then writes go to the workspace's
    derived scope and dsh logs a warning saying so. To set the scope without
    trusting the workspace, use `scope` in the plugin config or `PLUR_SCOPE`
    (see [Configuration](#configuration)).
- A folder map that cannot be read: off everywhere until it is fixed
  (`plur folders repair` shows the change and asks first).

`plur folders list` shows every decision.

## Configuration

**dsh 0.2.x:** settings are the `plur` row's `config` in the profile's
`$DSH_HOME/profiles/<profile>/cordis.patch.yml` (`$DSH_HOME` is usually `~/.dsh`):

```yaml
- id: plur
  config:
    scope: project:acme     # optional — omit to derive per workspace
    path: /home/me/.plur    # optional — the store
    injectionMode: content  # or: off
```

A patch replaces the row's whole `config`; keys you leave out take the defaults
below. dsh 0.2.x no longer reads `$DSH_HOME/settings.yaml`: on first start it
renames it `settings.yaml.imported`, and a `plur:` section it cannot import
stays only there. So that 0.1 setups keep working, `scope` and `path` (only
these two) still fall back, in order, to the `plur:` section of
`$DSH_HOME/settings.yaml`, then of `settings.yaml.imported`; `path` then to
`PLUR_PATH` (`PLUR_SCOPE` is core's operator default, above). `/plur` names
where each came from.

**dsh 0.1.x:** all settings live under the `plur` namespace in
`$DSH_HOME/settings.yaml`.

| Setting | Default | Meaning |
|---|---|---|
| `path` | `~/.plur` | Store location |
| `scope` | derived | Which memory scope this harness may read and write. Omitted, it derives per workspace |
| `injectionMode` | `content` | `content` injects memories; `off` disables injection |
| `injectionBudget` | PLUR's | Operator override for the injected block's token ceiling. Unset, it is PLUR's own `injection_budget` from the store's `config.yaml` (core's default, 4000, when that is unset too), the same as every other PLUR integration |
| `injectionFirstTurn` | `auto` | `wait`: an agent's first prompt assembly waits for recall, at most `timeoutMs`, with keyword search until the embedding model is loaded. `skip`: never waits (memory lands from the second assembly). `auto`: `wait` in a headless run or when stdin is not a terminal, else `skip` |
| `refreshIntervalMs` | `0` | Floor between recalls; `0` means once per turn |
| `autoLearn` | `true` | Detect corrections in your messages and store them |
| `autoCapture` | `true` | Record an episode summary at turn end |
| `timeoutMs` | `5000` | How long a memory call is waited for. A tool answers "unavailable" at this bound; a write keeps running and keeps the write queue until it finishes or 60 s (or `timeoutMs`, if larger) pass, then the queue moves on with a warning. The 60 s cap is a constant (it matches core's store-lock stale threshold), not a setting; only a larger `timeoutMs` raises it |
| `viewerEnabled` | `true` | Register the `/plur-memory` command |
| `includeGlobal` | `true` | Whether global engrams accompany the workspace scope |

**Reranking** is configured through PLUR itself, not here: set the
`PLUR_RERANKER` environment variable. It runs in the harness's own process and
`bge-reranker-v2-m3` peaks around 2GB RSS, where a native OOM cannot be caught
by a JavaScript `try`/`catch` and would take your agent down with it. Leave it
unset for interactive use; enable it for local batch work where a crash
costs you nothing.

## Troubleshooting

Run `/plur` or ask for `plur_status`. The counters tell you whether recall ran at
all, whether the block changed, and whether anything was swallowed:

```
scope: project:acme (from /home/me/.dsh/settings.yaml.imported)
injection: content
first-turn: wait
refresh_attempted: 12
blocks_written: 4
blocks_unchanged: 8
constraints_withheld: 0
degraded_refreshes: 0
errors_swallowed: 0
```

Trust the counters, not the model: asked whether it sees memory in its prompt, a
model often answers wrongly. `constraints_withheld > 0` means your constraints did
not fit `injectionBudget` and the model got a notice instead; raise the budget.
`degraded_refreshes > 0` means recall ran without the embedding model, so it
matched words only. With `first-turn: skip`, memory arrives from the second
prompt assembly, so a run with a single request gets none; use
`injectionFirstTurn: wait` there.

`errors_swallowed > 0` means PLUR failed and the plugin degraded quietly — by
design, a memory failure never fails your turn.

## Development

The plugin lives in the PLUR monorepo at
[`packages/dsh`](https://github.com/plur-ai/plur/tree/main/packages/dsh).

```sh
git clone https://github.com/plur-ai/plur && cd plur
pnpm install
pnpm --filter @plur-ai/dsh build
pnpm --filter @plur-ai/dsh test
```

The suite runs against the 0.1 host packages in `devDependencies`. To run it
against another dsh line, install that line flat and point `DSH_HOST` at it:

```sh
npm install --prefix /tmp/dsh-0.2 --ignore-scripts @deepseek-ai/dsh@0.2.2-rc.5
DSH_HOST=/tmp/dsh-0.2 pnpm --filter @plur-ai/dsh test
```

`test/host-conformance.test.ts` is the one to know about: it boots the real
`dsh-commands`, `dsh-skill`, `dsh-system-prompt` and `dsh-tools` registries
against a real store on disk, rather than a double. Every host-contract bug this
plugin has had — and there were five — survived a suite that stubbed those
registries and hand-wrote event payloads. If you touch anything the host owns,
assert against the host's own implementation.

Issues and pull requests: [github.com/plur-ai/plur](https://github.com/plur-ai/plur).

## Also available for

Claude Code and Cursor (via MCP), OpenClaw, Hermes, LangChain, and a Python SDK.
Same engrams, same store, every tool you use.

## License & security

Apache-2.0. See [LICENSE](./LICENSE).

Report a security issue privately to **security@plur.ai**, not through a public
issue. What is worth reporting here: anything that reads or writes engrams
outside the scope the session resolved, anything that gets engram text to forge
structure in the system prompt, and anything reachable on the memory viewer's
loopback port from another origin.

## Links

- [plur.ai](https://plur.ai) · [docs.plur.ai](https://docs.plur.ai)
- [github.com/plur-ai/plur](https://github.com/plur-ai/plur)
