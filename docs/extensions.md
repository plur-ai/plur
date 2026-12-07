# Using extensions

*Experimental in 0.25.*

An extension is a package that adds behaviour to PLUR. It can check what is saved, reorder what is found, add a note for your agent, or run a job you schedule. PLUR ships with none. To write one, see [writing-extensions.md](writing-extensions.md).

## Install and approve

Run these in your own terminal. They are refused in a shell an agent started.

```bash
plur extensions add plur-router        # a package name, a folder or a .tgz
plur extensions approve plur-router    # shows what it says it does, then asks you
plur extensions list
```

`add` needs npm 11.9 or newer. It runs none of the package's code. The extension starts working only after you approve it, and only in folders where memory is on.

## What approval means

- You approve the exact files, dependencies included. PLUR checks them each time it starts. If one byte changed, the extension does not run until you approve it again.
- A PLUR that is already running, such as your editor's MCP server, keeps the approved code it loaded until it restarts. Code it loads later is checked then. Files the extension opens by itself, and programs it starts, are not checked.
- The question shows what the extension says it does: reading memory text, saving memories, calling a model, using the network, refusing saves or searches.

## What approval does not protect you from

**An approved extension is a program that runs as you.** It can read and change your files and use the network, whatever it declared. PLUR checks the declared permissions only for what goes through PLUR. The terminal check stops an agent from approving by accident; it does not stop a program that already runs as you. Approve only what you trust.

Through PLUR, an extension cannot delete, reword, move, pin, lock or share a memory, and it cannot stop you forgetting or rating one.

## Memories waiting for you

What an extension saves, or holds back from saving, is a draft. Your agent does not get it automatically.

```bash
plur extensions pending          # what is waiting
plur extensions release <id>     # keep it
plur extensions reject <id>      # drop it
```

A held team save goes to the team server as a draft if that server accepts drafts. It is then reviewed there, and `pending` tells you so.

## When an extension blocks you

An extension that can refuse saves or hide memories also blocks them while it cannot run, for example after an update you have not approved. The message names the command to approve it again. To go on without its decisions, set this in `~/.plur/config.yaml`:

```yaml
extensions:
  - name: my-extension
    policies: []      # or keep some: [beforeWrite, beforeServe, filterServed]
```

## Jobs

PLUR never starts a job by itself. Run them by hand or from cron, in a folder where memory is on:

```bash
plur extensions run-jobs
```

If a job needs a model, name a command in `PLUR_LLM_CMD`. Each extension gets 50 model calls a day unless its entry sets `llm_calls_per_day`.

## Switch off and remove

| Command | What it does |
|---|---|
| `plur extensions disable <name>` | Switches it off. Its approval and data stay. `enable` switches it on again. |
| `plur extensions remove <name>` | Removes its files and its approval. Its data stays, unused. |
| `plur extensions purge <name>` | After `remove`: deletes its data. |
| `PLUR_EXTENSIONS=off` | Runs PLUR without any extension, also one a program passes in itself. |

`disable`, `remove` and `purge` do not load the extension, so they work when it hangs or crashes.

## What the receipt shows

`plur receipt` counts, for each extension, what it refused, held, withheld, added, reordered, saved, changed and ran, how many held saves went to a team server, and how often it failed. `--session <id>` counts one session. An extension can add one line of its own.

The receipt counts what an extension does through PLUR. It cannot see what the extension's code does by itself.

Each entry is written to disk before the search answers, so a crash does not lose it. In our test on a busy machine that added about 13 ms to a typical search in which an extension did something.

`plur extensions doctor` shows each extension's hooks, jobs, its own checks and any problem.

## On a team server

A server loads no extension from `config.yaml`. It runs only the ones its own code passes in, and its admin decides which.
