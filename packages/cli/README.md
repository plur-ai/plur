# @plur-ai/cli

Persistent memory for AI agents — from the command line.

PLUR stores corrections, preferences, and patterns as **engrams** that strengthen with use and decay when irrelevant. The CLI gives you direct access to the engram engine from your terminal, scripts, and automation.

## Install

Requires Node.js 22.13 or newer. This folder is the source of the `plur` command, which ships in `@plur-ai/plur` together with the MCP server.

```bash
npm install -g @plur-ai/plur
```

To upgrade, install the latest version globally and run `plur init` again. Tool configs record the exact version, and `plur init` moves them to the new one:

```bash
npm rm -g @plur-ai/cli @plur-ai/mcp
npm install -g @plur-ai/plur@latest
plur init
plur doctor
```

Or use without installing:

```bash
npx @plur-ai/plur status
```

## Quick Start

```bash
# Configure Claude Code and detected editors (Cursor, Codex, OpenCode, Antigravity)
plur init

# Store a learning
plur learn "Always validate user input at API boundaries"

# Search memories
plur recall "validation"

# Get relevant context for a task
plur inject "fix the auth bug"

# List all engrams
plur list

# Give feedback (trains what surfaces next time)
plur feedback ENG-2026-0329-001 positive

# Retire outdated knowledge
plur forget ENG-2026-0329-001
```

## Commands

| Command | Description |
|---------|-------------|
| `plur learn <statement>` | Create a new engram |
| `plur recall <query>` | Search engrams (hybrid: BM25 + embeddings) |
| `plur inject <task>` | Get relevant engrams for a task (three-tier output) |
| `plur list` | List all engrams with optional filtering |
| `plur forget <id> [--store <store>]` | Retire an engram — a namespaced id (`ENG-GPL-…`) is routed to the store it names; `--store` picks the store when a bare id exists in more than one |
| `plur feedback <id> <signal>` | Rate an engram (positive/negative/neutral) |
| `plur capture <summary>` | Record an episode to the timeline |
| `plur timeline [query]` | Query the episodic timeline |
| `plur status` | System health check |
| `plur ui` | Open the memory viewer in a browser |
| `plur graph [--out <file>]` | Your memories as a graph that grows over time, in one offline page (see below) |
| `plur sync` | Cross-device sync via git (engram data only — secrets and derived files are never committed) |
| `plur packs list` | List installed engram packs |
| `plur packs install <source>` | Install an engram pack |
| `plur import --from <source> --file <file>` | Import memories from another system (see below) |
| `plur init` | Configure editor hooks/plugins and MCP; force OpenCode setup with `--opencode` |
| `plur doctor` | Diagnose installation health (hooks, MCP, shim, embedder) |
| `plur doctor --codex` | Check the Codex user MCP runtime version and token environment; desktop/session acceptance is separate |

## The memory viewer

```bash
plur ui                    # opens http://127.0.0.1:7777/ in your browser
plur ui --port 8080        # somewhere else
plur ui --no-open          # print the URL, don't launch a browser
```

A local page listing every engram: what was learned, what actually gets
recalled, and how often, plus a written-per-day chart and the most-recalled
list. Selecting a row expands the whole engram.

Read-only — browsing memory never mutates it, including through a lazy write
path such as decay. Available in English and 中文; it follows your browser's
`Accept-Language`, or force it with `?lang=zh`.

Binds `127.0.0.1` by default and deliberately: the viewer serves your entire
memory store. On loopback it asks for no token, so other users of the same
machine can open it too.

### Serving it to your network

```bash
plur ui --host 0.0.0.0                                # every interface
plur ui --host 192.168.1.50                           # one address
plur ui --host ::1                                    # IPv6 loopback; prints http://[::1]:7777/
plur ui --host 0.0.0.0 --allow-host my-laptop.local   # answer to an mDNS name as well
```

`--host` and `--allow-host` take a bare hostname or IP literal — IPv6 with or
without brackets, no port (that is `--port`), no scheme, no path. Anything else
is refused with a message saying why.

The viewer checks the `Host` header of every request and answers only to the
names it was started under: `localhost`, `127.0.0.1`, `::1`, the exact value of
`--host`, every interface address when bound to all interfaces, and each
`--allow-host`. A request carrying any other name gets **403**. That check is
the DNS-rebinding defence: a web page you visit can point its own domain at
your machine and read the viewer cross-origin, and what stops it is that its
requests carry *its* domain in `Host`. It is also why a client using a name
the viewer does not know — an mDNS name on a `0.0.0.0` bind, a reverse proxy's
hostname — is refused until you vouch for the name with `--allow-host`. The
names in effect are printed at startup.

**Access token.** When the viewer answers to a network name (a `--host` that is
not loopback, or a non-loopback `--allow-host`), it makes a new random token at
every start and prints it in the address. Open that address once; a cookie keeps
the browser signed in until the viewer stops. Every request without the token
gets **401**. From another device, put this machine's address in place of the
host and keep `?token=…`.

Two risks remain:

- **Plain http** — someone who can watch the network can read the token and the
  pages. Share the printed address only with people who may read every memory.
- **DNS rebinding** — closed by the `Host` check for every browser that sends
  the header, which is all of them. A network you do not control, or a browser
  vulnerability, can still defeat it.

The **Open folder** button, which starts a file manager on the desktop, is
served only on a loopback bind with no non-loopback `--allow-host`, and only to
connections from this machine.

Only run widened on a network you fully control, and stop the viewer when you
are done.

## The graph

```bash
plur graph                         # write the page to a private temporary folder and open it
plur graph --out graph.html        # keep it (the file is readable by you only)
plur graph --anonymise --out g.html   # to share: no ids, text, scopes, domains or store path
```

Dots are engrams, lines are associations: memories that were recalled together. Play it
from the first engram to today, search it, or export the timeline or a New Year card as a
video (Chrome and Edge give an MP4).

- Without `--anonymise` the page holds memory text, like your store. Dates, types and the
  shape of the graph stay in an anonymised page.
- The page is one file and loads nothing from a network. Forgotten memories are not in it.
- From this version on, every recall that changes a link records its strength in the history
  log, and the graph shows those values. For older changes only the latest strength is known,
  so the page draws the rise to it as a straight line and says so.

## Importing from other memory systems

Bring existing memory with you — `plur import` migrates competitor exports
into engrams, routed through the same dedup gates as `plur learn` (duplicates
are skipped, never re-added), and prints a migration report: N imported,
M skipped (dedup), K conflicts.

```bash
# Gentleman-Programming/engram (Go + SQLite memory tool)
plur import --from gp-engram --file ~/.engram/engram.db

# mem0 JSON export (Memory.get_all() shape)
plur import --from mem0 --file ./memories.json

# Any JSON / JSONL / CSV export, optionally with a field-mapping config
plur import --from generic --file ./export.csv
plur import --from generic --file ./export.json --mapping ./mapping.json

# Preview without writing
plur import --from mem0 --file ./memories.json --dry-run
```

Flags: `--dry-run` (report only), `--scope <scope>` (force a scope for all
imported engrams), `--mapping <file>` (generic only: `{"fields": {"statement":
"text", "domain": "meta.area"}, "defaults": {...}}` with dot-path support).

> `--file` is the input. `--path`, as everywhere else, is the PLUR store.

Temporal metadata is preserved where the source has it (`created_at` →
`temporal.learned_at`, last access → `activation.last_accessed`, expiry →
`temporal.valid_until`). Zep and Letta adapters are registered but stubbed —
export to JSON and use `--from generic` in the meantime.

## Global Flags

| Flag | Description |
|------|-------------|
| `--json` | Force JSON output (auto-detected when piped) |
| `--path <dir>` | Override storage path (default: `~/.plur`) |
| `--fast` | BM25-only search (skip embeddings, faster) |
| `--quiet` | Suppress non-essential output (see below) |

### What `--quiet` suppresses

`--quiet` silences chatter, not answers:

- **Suppressed** — progress lines, confirmations of requested mutations
  (`Learned: …`, `Feedback recorded`), banners, hints/next-step suggestions,
  summary footers (`Total: 5`).
- **Preserved** — the primary output (recall results, listings, status
  fields, doctor/audit reports), warnings that the outcome differs from what
  was requested (e.g. a scope demotion, a failed index rebuild), all errors
  (stderr), exit codes, and `--json` output (unaffected by `--quiet`).

```bash
plur learn "prefer tabs" --quiet        # exit 0, no output
plur recall "tabs" --quiet              # results still print
plur sync --quiet                       # silent unless the index broke
```

## JSON Output

Output is automatically JSON when piped, human-readable in a terminal:

```bash
# Human-readable
plur recall "testing"

# JSON (piped)
plur recall "testing" | jq '.results[0].statement'

# Force JSON
plur recall "testing" --json
```

## Use with AI Agents

The CLI is the universal bridge for AI agent integrations. It's used by:

- **[plur-hermes](https://pypi.org/project/plur-hermes/)** — Hermes Agent plugin (auto-installs via npx if not found)
- **[@plur-ai/mcp](https://www.npmjs.com/package/@plur-ai/mcp)** — MCP server for Claude Code, Cursor, Windsurf
- **[@plur-ai/claw](https://www.npmjs.com/package/@plur-ai/claw)** — OpenClaw plugin

## How It Works

Engrams are stored as plain YAML at `~/.plur/`. Search is fully local — BM25 keyword matching plus BGE-small embeddings with Reciprocal Rank Fusion. Zero API calls, zero cloud, works offline.

The `--fast` flag skips embedding model loading (~2s) and uses BM25 only — useful for scripts and automation where speed matters more than semantic similarity.

## License

Apache-2.0
