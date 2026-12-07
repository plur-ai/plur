# When a hook times out and no memory is injected

Symptom: the agent starts without memory, or the harness reports a hook timeout.
Reported against Codex; the reasoning applies to every synchronous harness.

## Why these hooks are synchronous, and therefore bounded

An async hook's `additionalContext` is delivered at the harness's "next safe
point", which is **not the turn that triggered it**: a first reply that uses no
tools gets no memory, and a one-shot (`codex exec`, `claude -p`) never does. So
every injection hook is synchronous, and a synchronous hook has a hard budget.
Claude Code's `hook-inject` was async with a 90s timeout until #1313.

| Harness | Hook | Budget |
|---|---|---|
| Codex | `SessionStart`, `UserPromptSubmit` | 25s |
| Antigravity | pre-invocation | 20s |
| Cursor | `sessionStart` | 10s |
| Claude Code | `UserPromptSubmit`, `SessionStart` (matcher `compact`) | 20s; the hook exits itself at 15s (`PLUR_HOOK_CEILING_MS`) |
| Claude Code | events: `EnterPlanMode`, `Skill`, `Agent`, `SubagentStart` (`hook-inject --event`) | 20s since the injection overhaul (10s before; `plur doctor` flags the old value). The run bounds itself inside the old 10s either way: hybrid on a 4s soft deadline (`PLUR_HOOK_EVENT_DEADLINE_MS`), then keyword search, under a 9s self-watchdog (`PLUR_HOOK_EVENT_CEILING_MS`) |
| All four | end-of-turn auto-rate (`hook-auto-rate`, #1310) | 10s (sync), self-capped at 9s from process start, plus up to 0.8s waiting for an in-flight store write |

Codex's own default is 600s. PLUR's are deliberately tight so a wedged hook
cannot hang a turn.

In Claude Code only the first prompt of a session and the rehydrate after
compaction do the full injection. Later prompts check the session marker and
exit: 68 to 101ms on a 10,000-engram store, against 34ms for a bare
`node -e 0`. Re-run `plur init` to move an existing async registration to sync.

A store with no embedding cache misses the hybrid deadline on its first
prompt, because the cache is saved only when a hybrid search finishes. The
Claude Code hook then starts one background build of the cache
(`hook-inject --warm-embeddings`, lowest CPU priority, marker
`.embeddings-warming` in the store, stopped after `PLUR_WARM_CEILING_MS`), so
the next session's first prompt takes the hybrid path.

The auto-rate hook never opens the store. It costs a Node start, a few small
file reads, and when something is pending, one queue append and the start of a
detached worker. The worker does the store work outside the editor's budget:
it reads the pending ids and writes one feedback signal per verdict. It dials
a remote store only to rate one of that store's engrams. That costs at most one
bounded `/me` call per process, to check for the `feedback.source` capability,
plus the feedback call if the server has it.

- `PLUR_AUTO_RATE=0` turns auto-rate off.
- `PLUR_AUTO_RATE_CEILING_MS` moves the hook's self-cap.
- `PLUR_AUTO_RATE_WORKER_CEILING_MS` (default 15 min) moves the worker's
  guard against an immortal process.

## What actually consumes the budget

A synchronous injection runs hybrid search first and falls back to BM25 on a
soft deadline (`injectWithFallback`):

1. **Hybrid deadline** — `PLUR_HOOK_HYBRID_DEADLINE_MS`, default **8s**.
2. **BM25 fallback** — runs *after* the deadline is missed. Sub-second on a few
   thousand engrams; longer on a very large store.
3. **Remote recall** (PLUR Enterprise) — `PLUR_REMOTE_RECALL_TIMEOUT_MS`,
   default **2s**, and it runs *before* the local pipeline, so its real cost is
   `max(0, remote − local)` rather than a straight addition.
4. **Recall deadline** — `PLUR_RECALL_DEADLINE_MS`, default **10s**. One
   end-to-end bound on a recall or a hybrid injection (local search, remote
   leg, the freshness write after it). It is enforced by a timer, so it only
   fires once the event loop is free: it cannot interrupt a synchronous step
   such as the first parse of a very large YAML store or loading the embedder.
   A reply can therefore arrive later than the deadline on a cold, blocked
   process; it says what is missing (`results_complete: false`) when it does.

The expensive item is not in that list: **loading the BGE embedder takes ~20s
cold** once a store passes a few thousand engrams. The 8s deadline exists to
abandon it — but the wait still happened, so the worst case is
`8s + BM25`, not `8s`.

## Two failures that look identical and want opposite fixes

**A. The deadline was missed, BM25 served the turn.** You will see on stderr:

```
[plur] hybrid injection exceeded 8000ms — falling back to BM25 for this turn.
```

Memory was injected, just keyword-only. If this is routine and you want
embeddings back, **raise** the deadline — and keep it below the harness budget
in the table above, or you convert this case into case B.

**B. The hook was killed at the harness budget, nothing was injected.** The
harness reports a timeout. Here you must **lower** the deadline, not raise it,
so the BM25 fallback starts sooner and the hook finishes inside its budget:

```sh
PLUR_HOOK_HYBRID_DEADLINE_MS=3000
```

If it still times out, the local embedder is the cost. Take it out of the hot
path entirely — recall stays keyword-only and `plur doctor` reports it:

```yaml
# ~/.plur/config.yaml
embeddings:
  enabled: false
```

The stderr message in case A recommends *raising* the deadline. That advice is
correct for A and wrong for B — read which one you have before acting on it.

## A hook that exits on its own must not leave the store lock

Every Codex and Antigravity hook force-exits when it is done, and the Claude
Code hook force-exits past a missed hybrid deadline and on its 15s watchdog.
`process.exit()` does not wait for in-flight work, and the abandoned hybrid
search still records its injection under `engrams.yaml.lock`. Exiting inside
that write leaves the lock file behind. Since 0.25 another PLUR 0.25 process
replaces it at once: the kernel lock beside it (`.engrams.yaml.lockdb`) ended
with the process. A 0.24 client on the same store still judges the file itself,
and waits 10s for an empty one.

So each of those exits first waits, bounded, until the process has no lock
operation in flight (core's `pendingStoreLockOps()`, which also sees a create
that is issued but not yet on disk) and no lock file of its own
(`lib/store-lock-exit.ts`): 5s after a finished run, 3s once the Claude Code
watchdog has fired (15s + 3s stays below the 20s budget). A lock left by a
hook that was *killed* at the harness budget is not covered — that is case B
above. If one is there and no PLUR process is running, it is safe to delete.

## The lock files in a store

- `.<file>.lockdb` stays on disk and is always empty. It carries a lock held by
  the operating system, which ends with the process. It is not synced.
- `<file>.lock` exists while a process holds the lock. It keeps 0.24 clients out.

On a network drive or a container mount the operating system's lock may not
reach the other machine. If the filesystem refuses it, PLUR warns once ("no
kernel lock for …") and uses the lock file alone, as 0.24 did. If the filesystem
accepts it without telling the other machine, nothing can be detected; the lock
file still decides between machines: a crashed writer there is replaced after
60s, and two machines with the same hostname cannot be told apart. A folder
synced by copying (Dropbox, Syncthing) has no lock that works between machines:
use `plur sync` instead.

## If the store is remote

A slow or unreachable PLUR Enterprise host cannot hang the hook — the dial is
bounded at 2s and fast-fails a host for 60s after a network-level failure. To
rule it out anyway:

```sh
PLUR_REMOTE_RECALL=0        # kill-switch, local only
PLUR_REMOTE_RECALL_TIMEOUT_MS=500
```

## Confirm before and after

```sh
plur doctor                 # embedder state, hook wiring, remote health
time plur inject 'test'     # BM25-only cost for your store
```

A store whose BM25 pass alone approaches the harness budget wants
`plur forget`/decay attention, not a larger timeout.

## Outbox flush at session end (#1269)

Session-end and stop hooks also retry queued team writes (the outbox). They
are bounded so they cannot cost the hook its budget:

| Harness | Hook | Hook timeout | Flush budget |
|---|---|---|---|
| Claude Code | `SessionEnd` | 5s | 2.5s |
| Codex | `SessionEnd` | 3s (clamped by Codex) | 1.2s |
| Cursor | `stop` | 3s | 1.2s |

With nothing queued the flush is skipped after one file read. Cursor's `stop`
fires on every turn, so it retries at most once every five minutes. A throttle
marker dated in the future, from clock skew, counts as expired. When the budget
runs out the in-flight push is cut, nothing further starts, and every
undelivered write stays queued. A cut is our time running out, not a failure
of the remote, so it does not count toward the host's circuit breaker. The
budget starts after the local store load. A push cut mid-flight is recorded
and retried on the next flush with the same idempotency key, so a
key-honouring server keeps one copy however slow it is
(`docs/remote-store-contract.md`).

```sh
PLUR_HOOK_OUTBOX_FLUSH=0        # turn the hook flush off
PLUR_HOOK_OUTBOX_FLUSH_MS=800   # smaller budget; keep it well below the hook timeout
```

`plur sync` and `plur outbox --flush` flush without a budget (each request is
still bounded at 30s).
