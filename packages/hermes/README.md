# plur-hermes

Persistent memory plugin for [Hermes Agent](https://github.com/NousResearch/hermes-agent). Your agent corrected on Monday remembers on Tuesday.

## Install

```bash
pip install plur-hermes
hermes plugins enable plur
```

Install into the Python environment Hermes runs from. Hermes then discovers the plugin, and
`hermes plugins list` shows `plur` as `not enabled`: Hermes plugins are opt-in, and only names listed
under `plugins.enabled` in Hermes's `config.yaml` load. A package cannot add itself to that list, so the
second command is required. Run it once per Hermes profile. After that, `hermes plugins list` shows
`plur` as `enabled`, and the hooks and tools below load on the next start.

Optional: `hermes config set memory.provider plur` also makes PLUR Hermes's external memory provider
(`hermes memory status` then shows `plur ← active`). The hooks and tools work without this step.

## What happens

Once installed, PLUR runs invisibly in the background:

- **Every turn**: relevant memories are injected into the agent's context (via `pre_llm_call` hook)
- **Every response**: corrections and insights are captured automatically (via `post_llm_call` hook)
- **Every session**: episodes are recorded to a timeline (via `on_session_end` hook)

The agent also gets 22 tools it can call explicitly:

| Tool | What it does |
|------|-------------|
| `plur_learn` | Store a correction, preference, or pattern |
| `plur_recall` | Search memories by topic |
| `plur_inject` | Get relevant context for a task |
| `plur_list` | List all stored engrams |
| `plur_forget` | Retire outdated knowledge |
| `plur_feedback` | Rate a memory (trains what surfaces next time) |
| `plur_capture` | Record an episode |
| `plur_timeline` | Query past episodes |
| `plur_status` | Health check |
| `plur_sync` | Cross-device sync via git |
| `plur_packs_list` | List installed knowledge packs |
| `plur_packs_install` | Install a community knowledge pack |
| `plur_packs_export` | Export a pack to a shareable file |
| `plur_extract_meta` | Distill cross-domain principles from your memories |
| `plur_meta_engrams` | List extracted meta-engrams |
| `plur_meta_submit_analysis` | Continue multi-turn extraction |
| `plur_validate_meta` | Test a principle against a new domain |
| `plur_ingest` | Ingest a message into the memory pipeline |
| `plur_promote` | Promote an engram to higher confidence |
| `plur_similarity_search` | Embedding-based similarity search |
| `plur_stores_add` | Register an additional engram store |
| `plur_stores_list` | List all registered stores |

## How it works

Knowledge is stored as **engrams** — small assertions that strengthen with use and decay when irrelevant. Storage is plain YAML on disk at `~/.plur/`. Search is fully local (BM25 + embeddings). Zero API calls, zero cloud, works offline.

The plugin calls the [PLUR CLI](https://www.npmjs.com/package/@plur-ai/cli) under the hood via subprocess. If the CLI isn't installed globally, it auto-resolves via `npx` on first use (cached after that).

**CLI version.** Text that begins with `-` (a recall query or an injected message such as `--dry-run …`) is sent after a `--` separator. Use `@plur-ai/cli` 0.22.0 or later for these queries. A CLI without separator support reads `--` as the text itself; every other query is sent exactly as before, and statements / summaries that begin with `-` go on stdin, which every CLI version reads.

## What makes PLUR different from Hermes built-in memory

Hermes has MEMORY.md (2,200 chars) and session search (FTS5). PLUR adds:

- **Feedback-trained retrieval** — rate memories, good ones surface more, bad ones fade
- **Forgetting** — retire outdated knowledge instead of growing forever
- **Hybrid search** — BM25 + local embeddings + Reciprocal Rank Fusion
- **Cross-device sync** — git-based, works across machines
- **Meta-engram extraction** — distill transferable principles across domains
- **Knowledge packs** — share curated engrams between agents

PLUR sits alongside Hermes memory, not replacing it. Your MEMORY.md and USER.md continue to work as before.

**Checking the two against each other.** `plur audit --source hermes` compares each note in MEMORY.md and USER.md with your engrams and flags conflicts and duplicates. To include what the agent said it learned in the sessions of the last 14 days:

```bash
python -m plur_hermes.audit_adapter emit > hermes-memory.json
plur audit --from-json hermes-memory.json
```

Set `HERMES_HOME` if Hermes does not live in `~/.hermes`.

**As Hermes's memory provider.** `memory.provider: plur` in Hermes's `config.yaml` selects PLUR as the active provider. Notes Hermes writes to MEMORY.md are not copied into PLUR; the audit shows where they differ.

## Configuration

The plugin works with zero configuration. Optional env vars:

| Variable | Default | Description |
|----------|---------|-------------|
| `PLUR_PATH` | `~/.plur` | Storage directory |
| `PLUR_INJECT_MODE` | `fast` | Set to `hybrid` for embedding-based injection (slower, more accurate) |
| `PLUR_SCOPE` | unset | The operator's default scope. A memory saved without a scope goes here instead of the default (`global`, or wherever auto-routing sends it). Read once when Hermes starts; no tool argument changes it. A `scope` passed with one `plur_learn` call still applies to that call. |

**`PLUR_SCOPE`** is for an agent you deploy, for example one container per agent:
`PLUR_SCOPE=agent:support-bot`. The value must be `local`, `global`, `project:<name>`, `user:<name>`,
`agent:<name>`, or the scope of a store you have configured. Any other value (for example `Agent:bot`, or
a team scope with no store) makes every unscoped save fail with an error naming `PLUR_SCOPE`, rather than
landing in `global`. Needs `@plur-ai/cli` 0.24.1 or later. An older CLI ignores the variable.

## Requirements

- Hermes Agent v0.5.0+ (registration checked against v0.23.5)
- Python 3.10+
- Node.js 22.13+ (for CLI, auto-resolved via npx if not installed globally)

## Links

- [PLUR.ai](https://plur.ai)
- [GitHub](https://github.com/plur-ai/plur)
- [@plur-ai/cli](https://www.npmjs.com/package/@plur-ai/cli) — standalone CLI
- [@plur-ai/mcp](https://www.npmjs.com/package/@plur-ai/mcp) — MCP server for Claude Code, Cursor, Windsurf
- [@plur-ai/claw](https://www.npmjs.com/package/@plur-ai/claw) — OpenClaw plugin

## License

Apache-2.0
