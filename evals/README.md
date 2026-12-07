# Promise evals

`evals/promises.yaml` says what PLUR promises, one plain sentence each. The files
under `evals/<capability>/` are the proof. They are not part of `pnpm test`.

```bash
pnpm evals                     # scoreboard: every promise green, red or no-eval
pnpm evals:gate                # fails when a promise that was green goes red,
                               #     or the baseline is missing or unreadable
pnpm evals:gate --base origin/main   # also: no promise green on main may leave the baseline unretired
pnpm evals --exclude-kind agent      # nightly: the paid agent evals listed as not-run
python3 scripts/test_evals_harness.py   # the harness's own tests (some run real vitest: pnpm install first)
pnpm evals:bite                # every planted bug must turn its promise red
pnpm exec vitest run --config evals/vitest.config.ts evals/recall   # one folder
node evals/helpers/provision-model.mjs fetch    # put the embedding model in $PLUR_MODEL_CACHE_DIR
node evals/helpers/provision-model.mjs verify   # ...and prove it loads with downloads off
```

The `pnpm` scripts are shortcuts for people. CI calls `python3 .evals/gate.py`,
`run.py` and `bite.py` directly, because a pull request can rewrite `package.json`.

**Local first.** GitHub runs only the merge gate: pull requests into `development`
or `main`, and pushes to them. The nightly and the agent evals run on a machine of ours, with
the same steps and refusals as the workflow:

```bash
scripts/evals-local.sh gate [BASE]   # separation check, harness tests, gate against origin/BASE (default main)
scripts/evals-local.sh nightly       # model verified offline, holdout hash and labels, scoreboard with the holdout, bite
scripts/evals-local.sh agents        # agent evals, 3 runs each, subscription login only (never a paid API key)
```

A pull request into any other branch pastes the output of
`scripts/evals-local.sh gate <its base>` into its description. The nightly and
agents jobs in the workflow remain for a manual run (`workflow_dispatch`).

The scripts in `.evals/` are vendored from the Datacore dev module and are
language-agnostic. Python 3.11 with PyYAML runs them.

The evals never download anything (see the network rule below), so the quality
evals need the real embedding model in the cache before they run. CI fetches and
verifies it in its own step; locally, run the two `provision-model.mjs` commands
above once with `PLUR_MODEL_CACHE_DIR` set.

## How a promise becomes green

1. **The promise comes first.** It is one sentence in the owner's words about
   what a user observes, grouped by capability. Incidents are evidence, not
   promises.
2. **The eval is written from the promise.** Its file is
   `evals/<capability>/test_promise_<ID>_<what>.test.ts`, for example
   `test_promise_REC4_forgotten_never_returns.test.ts`.
3. **The eval is shown to bite.** `evals/mutants/<ID>-<n>.patch` is a planted
   bug: a minimal source change that breaks the promise. `bite.py` checks the
   promise is green without the patch and red with it.
   - A mutant that survives is a defect in the eval.
   - A promise whose `today` is `broken` has a red eval instead. That red output
     is the evidence, and its mutants come once it is fixed.
   - Evals that drive the MCP server load `@plur-ai/core` from its **built**
     dist, so a bug planted in core source does nothing there until
     `pnpm -r build`, which `bite.py` does not run; plant those bugs in
     `packages/mcp/src`. Real-agent evals run the built server entirely. Planted
     bugs that need a rebuild live in `evals/mutants/manual/` and are checked by
     hand.
4. **The baseline records it.** `evals/baseline.json` lists the green promises.
   From then on CI fails if one of them goes red. `--write-baseline` refuses to
   drop a promise that was green unless it is retired (or `--allow-drop`, which
   needs review); a missing or unreadable baseline fails the gate, and
   `--write-baseline` refuses to overwrite an unreadable one (restore it from
   git; only a missing file starts a new baseline).

### First baseline (bootstrap)

`gate.py --base <ref>` compares against the baseline on the target branch. The
pull request that brings the evals to a branch that has never had them has no
such baseline: the gate says plainly that the base has no evals config and
exits 1. That is never read as "nothing to gate".

For that one pull request, run the gate with `--bootstrap`. It then gates only
against the pull request's own baseline and prints that it did so; nothing on
the base can be checked for dropped promises, so the owner reviews the baseline
by hand. In CI the owner sets the repository variable `EVALS_BOOTSTRAP=true`
(pull requests cannot set it) and removes it once the evals are merged. When the
base has an evals config, `--bootstrap` is ignored and the base is gated as usual,
so a variable left on cannot weaken the gate.

## Rules for every eval (each prevents a mistake that has been made before)

| Rule | The mistake it prevents |
|---|---|
| Expected values are **literals taken from the promise**. Never import a constant from the code under test to compute what to expect. | `feedback.test.ts` took its expected value from `POSITIVE_STRENGTH_DELTA`, so any change to that constant passed. |
| Every "at most", "never more than" or "not included" check also asserts that a **precondition holds**: the result is non-empty, and the thing excluded was really there to exclude. | A "≤ 3 results" test passed on zero results. |
| Assert **behaviour**, not shape. `toBeDefined`, `typeof`, "is a function" and snapshot-only checks are not evals. | Tool-registration tests proved a tool existed, not that it worked. |
| Drive the **public surface** (`new Plur`, `learn`, `recall*`, `inject*`, the MCP server, the CLI). Import package **source**, never `dist`, so a planted bug takes effect without a rebuild. | Tests of a private helper passed while the public path skipped it. |
| Use the **embedder the promise needs**. Keyword-only or the bag-of-words stub is for deterministic promises; the real model is for quality promises only. A meaning eval must also be failed by a keyword-only **control arm**. | Every recall test could pass with embeddings off. |
| A quality eval reads **frozen labels** from `evals/gold/` and compares against a **literal floor** the owner set. Labels are written from the promise by someone who has not read the code, and they are versioned, never edited in place. | A score tuned against its own test set; labels written by the implementer. |
| **Failure messages say in plain words** what was expected and what was seen. | Triage that cannot tell why a promise is red. |
| No eval reads or writes the real `~/.plur` (`helpers/setup.ts` moves `HOME`) or reaches the network. Team-store evals use the in-process stub server. `setup.ts` makes `fetch` to anything but this machine fail, but only inside the vitest process: a child process an eval spawns (the CLI, hooks, git) and other transports (`node:http`, sockets) are not covered by it, so an eval that spawns one must point it at a local stub itself. | Evals that pass on one machine only. |
| **Skipped means red.** Never use `it.skip` or `skipIf` to get past a missing dependency; the eval must fail and say what was missing. | A suite that silently skipped whenever nothing was built. |

## Shared tools for "never" and "every" promises

An audit on 2026-12-06 found that most evals proved only part of their sentence,
for three reasons that are about the harness, not about any one eval. Each reason
now has a tool. They are for new and revised evals; no existing eval was changed.

| The reason an eval proved less than its sentence | The tool | Use it when |
|---|---|---|
| The team server stub is always honest, and "nothing was sent" was read off one counter of one route. | `helpers/hostile-server.ts`: the same stub behind one interception point. It records **every** request (method, path, query, headers, full body; refused, hung and child-process requests too) and can be scripted to lie with named, composable `lie.*` values: rows from a scope nobody asked for, pinned or locked rows, local-only markers and colliding ids, instruction text, a credential, a 1 MB statement, 10,000 rows, a widened `/api/v1/me`, a write acknowledged but not stored / stored twice / answered with another id, slow, hung, cut mid-body. | The promise is about what a team server may receive ("never sent", "nothing over the network"): assert over `requests` / `mentions(text)`, not over a counter. The promise is about what a server can do to the local store or the agent: script the lie, and assert `fired[name] > 0` as the precondition that it was told. |
| Nobody had the list of paths, so "whichever way" meant the one or two ways the author thought of. | `helpers/surface-registry.ts` enumerates every public `Plur` method, MCP tool, CLI command and network or process call site **from the code**. `surfaces/registry.yaml` classifies each by hand (write, read, egress, other) with one status per promise group. `forEachWritePath` / `forEachReadPath` (`helpers/surface-paths.ts`) drive every path that has an adapter through one loop, with `pathHarness(store)` supplying the MCP client and the CLI child process. | The promise says never, every, always or whichever way about saving, reading back or sending. |
| Every eval ran on the YAML store; a store past about 5,000 memories runs on the SQLite index. | `helpers/backends.ts`: `describeEachBackend(name, ({ backend, open }) => ...)` runs the suite once per embedded backend (`EVAL_BACKENDS`: yaml, sqlite, pglite), selected by `backend:` in config.yaml as an install does. `indexFacts(dir)` reads the index from outside the engine, for the precondition that the run used the backend it names. | The promise is about what is stored, found or given, unless it names one backend. PGLite costs about 3 seconds per store; an eval that leaves a backend out says why. |

Beside these: `helpers/surfaces.ts` (`openSurface`: one store driven as engine, CLI, MCP or
hook), `helpers/extensions.ts` (add-ons, in process or installed and approved at a
pseudo-terminal) and `helpers/npm-stub.ts` (sees the update check's child process).

**The rule.** A promise that says *never*, *every* or *whichever way* is proven only
when (1) its eval loops over `forEachWritePath` / `forEachReadPath` instead of naming
paths, and (2) `surfaces/registry.yaml` shows no `not-covered` for that promise. Until
both hold, the promise's `evidence` in `promises.yaml` says which paths are proven and
that the rest are not; the table the self-test prints is where to read that off.

How the registry stays true:

- The list of items is never typed in. A new public method, tool, command or `fetch`
  makes `surfaces/surfaces.unit.test.ts` fail and name it until someone classifies it.
  The same test fails for an entry the code no longer has, a missing or malformed
  status, and a `covered-by` that names no eval or an eval that never names the path.
- `not-covered` is allowed: it is an honest gap, and the test prints how many there are
  per promise group. `out-of-scope` needs a reason, and when in doubt the answer is
  `not-covered`, because what a promise means is the owner's to decide.
- `adapter: todo` marks a write or read path the loops cannot drive yet. Writing the
  adapter (one `save` or `read` function in `surface-paths.ts`) is part of writing the
  eval that needs it.
- A new source path and its registry entry cannot go in one pull request (the
  separation rule below). The code lands first; the self-test is then red until the
  entry follows. It is not part of the gate for that reason, so run it when you touch
  either side.

These tools test themselves (not promise evals, never on the scoreboard):

```bash
pnpm exec vitest run --config evals/vitest.diagnostics.config.ts evals/helpers
#   hostile-server.unit.test.ts     every lie does what its name says; the recorder misses nothing
#   backends.unit.test.ts           save and find on each backend; the sqlite run reads the SQLite index
#   surfaces-registry.unit.test.ts  brings in surfaces/surfaces.unit.test.ts: the registry matches the
#                                   code, the check bites, every adapter round-trips; prints the table
```

Two things the tools cannot do for an eval. `setup.ts` and the hostile server see
traffic to themselves only: a child process that reaches somewhere else (the update
check runs `npm view` in a child of the MCP server) is invisible to both, so
`pathHarness` switches the update check off unless asked not to. And the list covers
the engine, the MCP server and the CLI; the plugin packages that call the engine in
process are not enumerated yet (the registry header says which).

## Who may change what

- **Implementers never edit evals.** An existing eval, mutant or gold set is
  changed only with the approval of a code owner (`.github/CODEOWNERS`). If an
  eval looks wrong, report it. Do not weaken it.
- **A change to an eval goes in its own pull request**, never in the same one as
  the code it judges.
- **A promise that changes meaning gets a new id.** The old id is listed under
  `retired:` in `evals/promises.yaml` with what replaced it and why, and its eval
  file is moved to the new id. Only a retired id may leave the baseline.
  Every retired entry needs `id`, `reason` and `replaced_by` naming a promise
  that is still active; the id must no longer be active. Otherwise the gate and
  the scoreboard stop with "could not tell" and exit 1.
- **The judge is everything that decides a verdict**: all of `evals/`, `.evals/`,
  the harness tests, the evals workflow, CODEOWNERS, the root `package.json` and
  shared test fixtures under `packages/*/test/helpers/`
  (`scripts/check-eval-separation.py`).

## Promise metadata: surfaces and threat models

Promises in security and integrity capabilities (`privacy`, `folders`, `team`,
`sync`, `packs`, `durability`, `provenance`, `extensions`, `security`) declare
three fields checked by `scripts/check-promise-status.py`:

- `surfaces`: every user-facing surface the promise's wording claims to cover
  (`core`, `cli`, `mcp`, `hooks`, `dsh`, `claw`, `opencode`, `python`, `hermes`, `ui`).
- `covered_surfaces`: the subset of `surfaces` actually driven by the current
  eval. When `covered_surfaces` is smaller than `surfaces`, `check-promise-status.py`
  reports the promise as **partial-surface** so gaps cannot hide behind a green
  `holds` status.
- `threat_model`: which adversary models apply (`benign`, `hostile-pack`,
  `dishonest-server`, `untrusted-repo`, `multi-process`, `agent-misuse`,
  `tampered-store`).

## Kinds

| Kind | When | Where it runs |
|---|---|---|
| deterministic | the code decides it | every pull request (the gate) |
| quality | "the right memory" on labelled data | dev set: every pull request; private holdout: nightly, locally (`scripts/evals-local.sh nightly`) |
| formal | "never / always" over all states | `spec/formal`, every pull request |
| agent | what a real agent does with PLUR attached; it must pass all three runs (fewer runs never certify) | weekly, locally (`scripts/evals-local.sh agents`), and by hand before each release (RELEASING.md, pre-release step 5); costs subscription usage |
