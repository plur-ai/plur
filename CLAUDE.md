# CLAUDE.md

## What is PLUR

Persistent memory for AI agents. An agent corrected on Monday remembers on Tuesday — across sessions, tools, and machines.

Knowledge is stored as **engrams** — small assertions that strengthen with use and decay when irrelevant, modeled on human memory (ACT-R activation). Storage is plain YAML on disk. Search is fully local: BM25 + BGE embeddings + Reciprocal Rank Fusion. Zero API calls, zero cloud.

Nine packages (six npm, three Python/PyPI):

```
@plur-ai/plur        — what users install: `plur` and `plur-mcp` (built from packages/cli and packages/mcp)
@plur-ai/core        — engram engine (learn, recall, inject, search, decay, sync)
@plur-ai/mcp         — MCP server (Claude Code, Cursor, Windsurf)
@plur-ai/claw        — OpenClaw ContextEngine plugin
@plur-ai/opencode    — opencode plugin (recall + render hooks, no tool call)
@plur-ai/cli         — CLI (plur learn / recall / inject / status)
plur-hermes          — Hermes Agent plugin (Python, via CLI bridge)
plur-memory          — Python SDK (LangChain, llama.cpp, scripts); import name plur_ai
@plur-ai/langchain   — LangChain 1.x for JavaScript: middleware, LangGraph store, retriever, tools (packages/langchain-js)
@plur-ai/ai-sdk      — Vercel AI SDK middleware and tools; `/mastra` has the Mastra processor (private until its first release)
@plur-ai/pi          — Pi coding agent extension (private until its first release)
@plur-ai/cline       — Cline plugin (private until its first release)
plur-langchain       — LangChain 1.x middleware, LangGraph store, retriever, tools, chat history
```

Core is the engine. MCP and Claw are thin wrappers — MCP exposes tools via Model Context Protocol, Claw hooks into OpenClaw's lifecycle (auto-inject on session start, auto-learn on corrections).

## Development

pnpm monorepo. From repo root:

```
pnpm install
pnpm build
pnpm test
```

~3500 tests across ~200 files (Vitest + Python suites). All must pass before committing.

### Branches

`development` is the integration branch; `main` is the release branch.

- Branch from `origin/development` and open pull requests against `development` (`gh pr create --base development`). Never branch from or target `main` for feature or ordinary fix work, even though a fresh clone and `gh pr create` may default to `main`.
- `main` receives release promotions from `development` and release-time fixes (for example a changelog correction the manifest gate asks for). The only direct push to `main` is the release commit that `scripts/release.sh` makes. Anything merged into `main` goes back to `development` through a `main` → `development` pull request.
- A fix for an already published version: ask the maintainers before targeting `main`.
- A pull request that depends on another open pull request may branch from, and target, that pull request's branch.
- Closing keywords (`Closes #N`) do not fire on pull requests into `development` while `main` is the default branch. Keep them, repeated for every issue, and close each linked issue by hand after the merge (`Part of #N` for partial work).
- `integration/**` branches are where the overnight agent stacks its work. Pull requests into them skip the GitHub test matrix; the full CI runs when the integration branch comes into `development`. Instead, `stacked-local-proof.yml` requires a `Promises: ID, ID` line in the description (promises not yet in the baseline, green when re-run) and refuses any change outside product source and product tests (`packages/*/src`, `packages/*/test` outside `test/helpers`): no manifest, lockfile, config, workflow, script, helper, eval or docs. Fork pull requests are not run.

Details: `CONTRIBUTING.md`, "Making a change", "Reviewing and merging" and "Releases".

## Package dependency

```
@plur-ai/core  ←  @plur-ai/mcp, @plur-ai/cli          (workspace:*, published as the exact core)
               ←  @plur-ai/claw, @plur-ai/opencode    (peer + dependency, workspace:>=<floor> <1,
                                                        published as the range >=<floor> <1;
                                                        release.sh sets <floor> to the released core)
               ←  @plur-ai/dsh, @plur-ai/langchain     (dependency only, same range)
```

MCP and CLI depend on core via `workspace:*`. The plugins are on their own version tracks, so they depend on core by range, and `release.sh` checks that range against every core release (#1831; see RELEASING.md). **Claw imports from core's built dist, not source** — after changing core, rebuild before running claw tests:

```
pnpm --filter @plur-ai/core build
```

`packages/cli` and `packages/mcp` are source folders. `scripts/assemble-packages.mjs`
builds the published packages from them: `@plur-ai/plur` (both, side by side), and
for 0.25 also `@plur-ai/cli` and `@plur-ai/mcp` as small packages that forward to
it. Never publish from `packages/cli` or `packages/mcp` directly. The embedding
library (`@huggingface/transformers`) is a dev dependency of core only; users get
it from `plur init`, into `~/.plur/embedder`, at the versions locked in
`packages/cli/src/embedder/`.

## Version bumps

`scripts/release.sh` is the authoritative source. Every package ships at the release version (owner decision, 0.24.0); `scripts/test/adapter-version-parity.test.ts` guards the adapters.

**Standard release** (core / plur / mcp / cli / hermes / python — always bumped together):

1. `packages/core/package.json`
2. `packages/mcp/package.json`
3. `packages/cli/package.json` and `packages/plur/package.json`
4. `packages/mcp/src/version.ts` — `export const VERSION` (index.ts and server.ts import it; version-parity.test.ts guards it)
5. `packages/cli/src/version.ts` — `CLI_VERSION` (index.ts and mcp-config.ts import it; pins npx-fallback MCP entries, #1069; version-parity.test.ts guards it)
6. `packages/mcp/test/server.test.ts` — version assertions
7. `packages/hermes/pyproject.toml`
8. `packages/hermes/plugin.yaml` — top-level `version:` field
9. `packages/hermes/plur_hermes/skills/plur-memory.SKILL.md` — frontmatter `version:`
10. `packages/hermes/pyproject.toml` and `packages/langchain/pyproject.toml` — the `plur-memory>=` minimum (both plugins need the plur-memory of the release; RELEASING.md, "Python packages: plur-memory first")
12. `packages/python/pyproject.toml`
13. `packages/python/plur_ai/bridge.py` — `_NPX_CLI_VERSION` (the one copy; `plur-hermes` imports it)
14. `skills/plur-memory/SKILL.md` — frontmatter `version:` (standalone skills.sh copy)
15. `server.json` — both top-level `version` and `packages[0].version` (MCP Registry / ClawHub listing)
16. `plugins/plur/.claude-plugin/plugin.json` and `plugins/plur/.mcp.json` — plugin version and exact `npx` pin (Claude directory listing; `directory-plugin.test.ts` guards them)
17. `extensions/claude-desktop/manifest.json` — `version` of the Claude Desktop extension (`.mcpb`, built at step 3.95 and attached to the GitHub release; `desktop-extension.test.ts` guards it)

**Claw** (at the release version; `--claw <ver>` overrides):

- `packages/claw/package.json`
- `packages/claw/src/version.ts` — `CLAW_VERSION` (index.ts and context-engine.ts import it; version-parity.test.ts guards it)
- `packages/claw/openclaw.plugin.json` — `version` field
- `packages/claw/test/hello.test.ts` — version assertion

**dsh** (at the release version; `--dsh <ver>` overrides):

- `packages/dsh/package.json`
- `packages/dsh/src/index.ts` — `export const VERSION`

`packages/dsh/test/manifest.test.ts` asserts these two agree, so a half-done bump
fails the suite rather than shipping. dsh depends on a pre-1.0 DeepSeek Harness
line (`0.1.0-rc.6`); that dependency moves on its own, dsh's version does not.

**opencode** (at the release version; `--opencode <ver>` overrides):

- `packages/opencode/package.json`
- `packages/opencode/src/version.ts` — `OPENCODE_PLUGIN_VERSION` (version-parity.test.ts guards the pair)

**langchain (JavaScript)** (at the release version, no override flag):

- `packages/langchain-js/package.json` (`packages/langchain` is the Python package)

**ui — no track, not published.** `packages/ui` is `private: true`. The memory
viewer is the pages behind `plur ui` and `/plur-memory`, not a library anyone
installs, so it is bundled into `@plur-ai/cli` and `@plur-ai/dsh` at build time
(`noExternal: ['@plur-ai/ui']`) rather than shipped as its own package. That
costs ~45KB in each consumer and buys back a name, a version track, a publish
ordering constraint and a support surface. Extracting and publishing it later
stays possible; npm burns a name and a version permanently, so this is the
reversible direction.

**Langchain track** (independent — bumped separately when `plur-langchain` ships):

- `packages/langchain/pyproject.toml`
- `packages/langchain/plur_langchain/__init__.py` — `__version__`

## Changing the instructions PLUR installs

The sections `plur init` (`plur-mcp init` runs it) and the Claw plugin write into a
user's CLAUDE.md / AGENTS.md / `.cursor/rules/plur-memory.mdc` / SYSTEM.md are
upgraded in place only when the installed text is, line for line, one PLUR
shipped (`packages/core/src/instruction-section.ts`). The shipped texts live in
`packages/core/src/instruction-history.ts`. To change a section:

1. Edit the text (`packages/cli/src/commands/init.ts`, `packages/claw/src/system-prompt.ts`).
2. Bump the marker `plur-instructions-vN` in all of them together.
3. Run `node scripts/extract-plur-section-history.mjs` and commit `instruction-history.ts` with the change.

The cli and claw tests fail while the section they install is missing
from that list.

## Publishing

See [RELEASING.md](RELEASING.md) for the authoritative publish procedure (including the manifest gate that runs before any irreversible step). Quick reference for npm packages — authenticate as `plur9` first, publish core before dependents:

```
pnpm build && node scripts/assemble-packages.mjs
pnpm --filter @plur-ai/core publish --access public --no-git-checks
for p in plur cli mcp; do (cd packages/plur/dist/$p && pnpm publish --access public --no-git-checks); done
pnpm --filter @plur-ai/claw publish --access public --no-git-checks
```

Python packages (`plur-hermes`, `plur-memory`, `plur-langchain`) ship via PyPI — see RELEASING.md for the build/twine workflow.

## Testing a change

### Unit tests

```
pnpm test                                    # all packages
pnpm test -- packages/core/test/sync.test.ts # specific file
```

### Manual testing

Install the MCP server locally and test with Claude Code:

```json
{
  "mcpServers": {
    "plur": {
      "command": "node",
      "args": ["packages/mcp/dist/index.js"],
      "env": { "PLUR_PATH": "/tmp/plur-test" }
    }
  }
}
```

Then ask Claude to learn something, recall it, and check if injection works.

### Integration tests (remote store)

```
pnpm test:integration
```

Tests RemoteStore against an in-process HTTP stub server (real TCP, no fetch mocking). The stub implements the `/api/v1/engrams` REST surface and lives at `packages/core/test/helpers/stub-server.ts`. When RemoteStore adds new endpoints, add the corresponding handler to the stub.

### Production smoke tests

```
PLUR_REMOTE_TEST_URL=https://plur.datafund.io \
PLUR_REMOTE_TEST_TOKEN=<token> \
PLUR_REMOTE_TEST_SCOPE=group:plur/test/smoke \
pnpm test:smoke
```

Runs a full roundtrip (append → getById → load → remove) against the live enterprise server. Skipped automatically when env vars are not set. Run after publishing to verify the deployment. All test engrams are tagged with a unique run ID and cleaned up in `afterAll`.

### Benchmarking a PR

All memory-quality benchmarks live in the consolidated repo **[plur-ai/plur-bench](https://github.com/plur-ai/plur-bench)**, which measures three axes and never conflates them: retrieval recall (LongMemEval-S R@K, MRR, nDCG), the editability dividend (does correcting or deleting a memory change outcomes), and agent-task A/B (does memory change what the agent does, with vs without PLUR, including token and cost economics). Its retrieval harness vendors this repo's production `searchEngrams` / `hybridSearchWithMeta` / `applyReranker`, so it exercises the code path users actually run. Offline smoke paths: `pnpm stats:test`, `pnpm editability:smoke`, `pnpm agent-bench:demo`. Add new retrieval or A/B benchmarks there, not here.

The one benchmark that stays in this repo is the core-operation latency micro-benchmark at `benchmark/micro.ts`, run via `pnpm bench:micro`. It measures `learn()` / `recall()` / `inject()` latency against the live core package across branches, which plur-bench's retrieval-only vendored core cannot do:

```bash
pnpm bench:micro                                 # full suite
npx tsx benchmark/micro.ts --label main          # tag a run
npx tsx benchmark/micro.ts --compare main pr     # compare two labelled runs
```

Run it on any core change that could affect learn/recall/inject latency, and cite deltas in your PR description.

### Current numbers (v0.9.13, ed98d52, 2026-06-27)

Historical in-repo numbers below are superseded by plur-bench; run the plur-bench
suites for current figures. The last in-repo hybrid run is archived in
plur-ai/plur-bench at `results/monorepo/2026-04-07-hybrid.json` (LongMemEval n=30
sanity subset); result JSONs are no longer committed here (#336).

| Metric | Score | Config |
|--------|-------|--------|
| LongMemEval Hit@5 (hybrid, n=30) | 76.7% | reranker off — **shipping default** |
| LongMemEval Hit@5 (hybrid + ms-marco, n=30) | 83.3% | ms-marco-minilm-l6 — recommended opt-in |
| LongMemEval Hit@5 (hybrid + bge-reranker, n=30) | **90.0%** | bge-reranker-v2-m3 — max quality |
| temporal_reasoning R@5 | 60% / 80% / **100%** | off / ms-marco / bge |
| multi_session_reasoning R@5 | 40% / 60% / 60% | off / ms-marco / bge |
| A/B win rate (31W/4L) | 89% | |
| House rules | 12–0 | |

**Reranker latency (fixture, loaded machine — idle machine will be lower):** ms-marco p50≈245ms; bge-reranker p50≈5s, p95≈10s, peak RSS≈2GB. ms-marco is production-viable; bge is suitable for offline/batch only. Set via `PLUR_RERANKER=ms-marco-minilm-l6` or `PLUR_RERANKER=bge-reranker-v2-m3`.

The earlier v0.2.1 baseline (86.7% overall / 93.3% Hit@10) is still cited in
`docs/benchmarks/phase2-methodology.md` as the self-calibration target; plur-bench
is the reproducible harness that realises it. That doc tracks methodology, not
current scores. If your PR improves any of these, mention it in the PR description.

## Developer documentation

| Document | What it covers |
|----------|---------------|
| [docs/test-pyramid.md](docs/test-pyramid.md) | Test architecture — when to write unit vs integration vs smoke tests, why there are no Docker integration tests |
| [docs/adr/README.md](docs/adr/README.md) | ADR index — architecture decisions (ADR-0001: YAML-as-truth, ADR-0002: derived-state provenance) |
| [docs/runbooks/store-consolidation.md](docs/runbooks/store-consolidation.md) | Runbook for destructive store merges — read before touching `plur sync --consolidate` |
| [docs/runbooks/hook-timeouts.md](docs/runbooks/hook-timeouts.md) | Why synchronous hooks are bounded, what consumes the budget, and the two timeout failures that want opposite fixes |
| [docs/telemetry-design.md](docs/telemetry-design.md) | Opt-in telemetry design — what is collected, what is not, the no-external-calls-in-core invariant |
| [docs/provenance.md](docs/provenance.md) | Recording where a memory came from — turning it on, where records go, what they do and do not prove |
| [ROADMAP.md](ROADMAP.md) | Prioritized feature roadmap |
| [RELEASING.md](RELEASING.md) | Authoritative publish procedure, manifest gate, version tracks |

## Conventions

- **Claim before you code**: before starting a GitHub issue, self-assign it
  (`gh issue edit <n> --add-assignee @me`); if it is already assigned to someone
  else, coordinate on the issue rather than opening a duplicate parallel fix.
  This binds automated runs too — self-assign or skip if already claimed. See
  `CONTRIBUTING.md`.
- **Labels are signals, not assignments**: a label or an @-mention is triage/FYI
  and never a work order — only assignment means someone is on it. Working on
  it? Assign yourself. Want another party to do it? Assign it to *them* (don't
  just label or @-mention). Handing off? Reassign. Unassigned = nobody is on it,
  however many labels it carries.
- **No AI attribution in commits, PRs, or issues**: do not add `Co-Authored-By:` AI
  lines, `🤖 Generated with` footers, or any other AI-assistant credit to commits,
  PR descriptions, or issue comments. Automated runs may tag their output with a
  role marker (e.g. `🤖 heartbeat —`) in issue comments, but not in git history.
- TypeScript, Vitest, tsup, Zod for validation
- No external API calls in core — search must work offline at zero cost
- YAML for all persistent storage (not JSON, not SQLite for primary data; SQLite is used only as an optional read index — YAML is always the source of truth)
- Tests in `packages/*/test/`, named `*.test.ts`
- Apache-2.0 license

## Key files

| File | What it does |
|------|-------------|
| `packages/core/src/index.ts` | Plur class — the full public API |
| `packages/core/src/fts.ts` | BM25 search over enriched engram text |
| `packages/core/src/embeddings.ts` | BGE-small-en-v1.5 local embeddings |
| `packages/core/src/hybrid-search.ts` | RRF fusion of BM25 + embeddings |
| `packages/core/src/inject.ts` | Context-aware engram selection + spreading activation |
| `packages/core/src/sync.ts` | Git-based sync across machines |
| `packages/core/src/schemas/engram.ts` | Engram schema (Zod) — the core data model |
| `packages/core/src/tensions.ts` | Contradiction scan — three-stage pre-filter + LLM judge |
| `packages/core/src/dedup.ts` | LLM dedup prompt (ADD/UPDATE/MERGE/NOOP) |
| `packages/mcp/src/tools.ts` | All MCP tool definitions |
| `packages/claw/src/assembler.ts` | Context assembly for OpenClaw |
| `packages/claw/src/learner.ts` | Auto-extraction of learnings from conversation |

## Datacore Space Context

This project lives inside a Datacore space. Session lifecycle commands are available:

- `/wrap-up` — write session entry to team journal, commit and push
- `/continue` — resume from yesterday's continuation notes; `--save` persists current work
- `/standup` — generate/post standup from recent team journals
- `/today` — daily briefing (incremental if already generated)

Journal and org paths are workspace-local — they vary per machine and are not tracked here.

When `/wrap-up` runs, use the team journal schema: `## @contributor` narrative sections + `## Session Metadata` YAML block.

## PLUR Memory

You have persistent memory via PLUR. Corrections, preferences, and conventions persist across sessions as engrams.

### Architecture

PLUR is installed **globally** — one MCP server, one engram store (`~/.plur/`), available in every project. You do NOT need per-project installation. The `plur` MCP server provides tools named `plur_session_start`, `plur_learn`, `plur_recall`, `plur_feedback`, `plur_session_end`, etc. If you cannot find these tools, run `plur doctor` to diagnose. Do **not** substitute tools from other MCP servers (e.g. `datacore_*`) — those belong to a different system.

A PreToolUse guard enforces that `plur_session_start` is called at the beginning of every session. All other tools are blocked until this is done. The flow is: ToolSearch to load `plur_session_start` → call it with a task description → proceed.

### Session Workflow

1. **Start**: Call `plur_session_start` with task description — enforced by guard hook
2. **Learn**: When corrected or discovering something new, call `plur_learn` immediately
3. **Recall**: Before answering factual questions, call `plur_recall` — check memory first
4. **Feedback**: Rate injected engrams with `plur_feedback` (positive/negative) — trains relevance
5. **End**: Call `plur_session_end` with summary + engram_suggestions

Do not ask permission to use these tools — they are your memory system.

### Scope selection (per engram, by content)

PLUR uses `domain` and `scope` fields to separate knowledge. **Set `scope` on every `plur_learn` call, chosen by the engram's content** — one session spans multiple scopes. Scoped recall automatically includes global engrams.

- Team/shared knowledge → the matching team scope (e.g. `group:<org>/<team>`); `plur_session_start` lists the writable ones.
- This project's details → `project:my-app` (a `.plur.yaml` with `scope:` makes it the default).
- Personal preferences / your workflow → leave at the default/local scope.
- Don't omit `scope` for team-relevant knowledge — it falls back to `global`, which leaks into every project and never reaches the team store. Reserve `global` for genuinely cross-project facts.

### Domain convention

**Always set `domain` on every `plur_learn` call.** An engram without a `domain` cannot auto-route to a team scope — it falls to `global` regardless of its content. Domain is the primary routing signal; omitting it makes the engram effectively invisible to scope routing.

Use dotted namespace `plur.<team>.<area>`:

| Team | Domain prefix | Example |
|------|--------------|---------|
| Engineering | `plur.engineering` | `plur.engineering.search`, `plur.engineering.mcp` |
| Comms / Marketing | `plur.comms` | `plur.comms.positioning`, `plur.comms.release` |
| Research | `plur.research` | `plur.research.benchmarks`, `plur.research.competitors` |
| Leadership / Strategy | `plur.leadership` | `plur.leadership.roadmap`, `plur.leadership.hiring` |
| Company / Org | `plur.company` | `plur.company.legal`, `plur.company.finance` |
| Personal workflow | (omit or `personal.*`) | — |

The convention is **free-form with documented shape** — a soft convention, not a validated registry. Unknown teams or cross-cutting domains are fine (`plur.infra`, `plur.security`); the table above covers the common cases. A conforming `plur.<team>` domain auto-routes at ≥0.5 confidence after the covers are set (see #668).

### When to check memory

Before reaching for web search, file reads, or guessing — apply this priority:
1. Is the answer already in engrams? → `plur_recall`
2. Is the answer in the local filesystem? → Read/Grep/Glob
3. Is the answer derivable from context already loaded? → Just answer
4. Only if 1-3 fail → Use external tools

### When corrected

When the user corrects you ("no, use X not Y", "that's wrong"):
1. Call `plur_learn` immediately — before continuing the task
2. Call `plur_feedback` with negative signal on the wrong engram if one was injected
3. Then continue with the corrected approach
