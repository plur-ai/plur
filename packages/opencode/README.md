# @plur-ai/opencode

**PLUR memory plugin for [opencode](https://opencode.ai) — persistent learning across sessions, no tool call required.**

Part of [PLUR](https://plur.ai) — the engram exchange layer connecting agents across tools. Compatible with the MCP server ([`@plur-ai/mcp`](https://npmjs.com/package/@plur-ai/mcp)) for Claude Code, Cursor, and Windsurf, and with [`@plur-ai/claw`](https://npmjs.com/package/@plur-ai/claw) for OpenClaw. One store, shared across every PLUR-compatible tool.

The plugin supports OpenCode V1 and V2 through separate host adapters (since
0.21.4). OpenCode V2 requires this plugin entrypoint; the older 0.2.1 plugin
fails to load there. `plur doctor` checks configuration and package availability, but a
successful check does not prove the host loaded a plugin.

## What it does

Once installed, opencode's agents get memory automatically:

- **Recall** — relevant engrams from past sessions are found and rendered into a memory block once per user turn.
- **Injection** — that block is placed in the system prompt on every model request, at no extra recall cost within the turn.
- **Learning** — two paths, mirroring [`@plur-ai/claw`](../claw): the model's own `🧠 I learned:` self-report, and user corrections/preferences detected at confidence ≥ 0.7.
- **Compaction survival** — the current memory block is carried into the compaction prompt. V2 learns assistant text only after successful execution; interrupted or unfinished text is not harvested during compaction.

Everything is stored as plain YAML in `~/.plur/` — the same store `@plur-ai/mcp`, `@plur-ai/claw`, and every other PLUR integration read and write. Teach it once in Claude Code, recall it in opencode.

## Install

Requires Node.js 22.13 or newer:

```sh
npm install -g @plur-ai/cli @plur-ai/mcp
plur init --opencode
plur doctor
```

The plugin installs [`@plur-ai/core`](https://npmjs.com/package/@plur-ai/core) with it: the core it was last published with, or later (below 1.0; the release sets the floor). So it reads and writes `~/.plur/` with the current core, not only the one it was built with.

Restart OpenCode after setup or an upgrade, including its background service on V2. Plain `plur init` auto-detects an existing OpenCode config directory; `--opencode` also sets up a new one, and `--no-opencode` skips it.

The default file is `~/.config/opencode/opencode.json`. An existing `opencode.jsonc` is used when no `.json` exists. `OPENCODE_CONFIG_DIR` takes precedence, then `$XDG_CONFIG_HOME/opencode`, then the default directory.

Init writes both layers:

- The PLUR plugin declaration for automatic recall and learning. V1 uses `plugin`; V2 also accepts `plugins` with string or `{ "package": "@plur-ai/opencode", "options": {} }` entries.
- `mcp.plur` (legacy) or an existing V2 `mcp.servers.plur` map for explicit memory tools. When MCP is installed, its command is the Node executable plus the installed package's JavaScript entry, on Unix and Windows. Let init resolve these machine-specific paths.

On an upgrade, init advances older exact plugin pins to the plugin version shipped with the CLI. It preserves comments, formatting, tuple/object options and unrelated fields in JSON or JSONC. Newer pins, tags and bare unpinned entries are left alone; `--keep-opencode-plugin` retains an intentional older pin. V2 removal directives such as `-plur` and `-*` are preserved; init does not override a deliberate disable. This does not force OpenCode to refresh its cache for a bare plugin name.

Init migrates PLUR's old npx MCP command to the installed package while preserving environment and other settings. Custom and remote MCP entries remain unchanged. Invalid or ambiguous JSONC and incompatible field shapes are refused without writing; correct the reported config problem before rerunning init.

Upgrade with the same install/init commands above. `plur doctor` reports plugin declarations, resolvability and any suggested pin upgrade; it also downloads a missing search model when downloads are allowed.

## Verified host versions

Tested with: the packed 0.21.4 artifact, with actual **OpenCode 2.0.23** and
**OpenCode 1.18.0**, launched with **Node 24.13.0**. The V1 SDK remains pinned at
1.18.30; the V2 adapter is typechecked against `@opencode/plugin` 2.0.23. Older
V2 releases have not been verified. Existing V1 support starts at 1.18.0.

V1 uses the original experimental hooks; V2 registers native context and
compaction hooks and observes completed execution events. Both place memory
in the model's request without adding persistent synthetic history messages.
The V1 fallback behavior is documented in [ARCHITECTURE.md](ARCHITECTURE.md).

V2 keys state by session and resolves that session's actual folder on each
request, including its subpath. It rechecks consent, trust and scope before
rendering or saving. Processed message identifiers survive normal plugin
reloads in OpenCode's plugin storage; conversation text is not copied there.
This prevents ordinary replay, but does not promise exactly-once learning
across a crash between separate stores. Both adapters drain accepted learning work at shutdown. V1 can also invoke the definition through its compatibility service; that setup remains inactive when native session hooks are absent.

## Diagnostics

```sh
PLUR_DEBUG=1 opencode run "..."
```

V1 logs hook activity, scope resolution and fallback state. V2 logs adapter failures and skipped learning after policy changes. Silent otherwise; the plugin never writes to stdout or interrupts a turn on a memory-store failure.

## What leaves your machine

Not nothing — two things do, both on default paths this plugin exercises every session (D6, 2026-09 audit):

- **A one-time embedding model download.** `injectHybrid`'s hybrid search uses local embeddings when available; the first call fetches the (~100MB+) model from huggingface.co. Set `PLUR_DISABLE_EMBEDDINGS=1` to stay BM25-only and skip this entirely.
- **Recall/write traffic to a REMOTE store, once one is configured.** `injectHybrid` dials `@plur-ai/core`'s remote-recall leg on every turn, and `learnRouted` posts to a remote store on the write path — POSTing your prompt text and taught statements under your token to whatever host that store's URL names. This is the [PLUR Enterprise](https://plur.ai) team-store feature working as intended for a store *you* configured. What must NOT happen — and, after the D2 fix below, does not — is a project's own `.plur.yaml` picking a scope that reaches a remote store on your behalf without you having vetted that project directory first; see [Scope](#scope).

`plur doctor`'s opencode leg also makes a bounded npm-registry lookup (whether `@plur-ai/opencode` is published) unless run with `--no-handshake`.

Beyond those: search falls back to local BM25 when embeddings are off, storage is YAML on disk at `~/.plur/` (override with `PLUR_PATH`), and this plugin wires no telemetry of its own.

## Folder map: on, off or ask

The plugin follows the folder map (`~/.plur/folders.yaml`, or `folders.yaml` in your `PLUR_PATH` store), the same decisions the Claude Code, Codex, Cursor and Antigravity hooks follow. Before every turn it asks what you have decided about the folder opencode is open in (opencode's `directory`; for a subfolder of a repo, that subfolder, not the repo root):

| Mode | What the plugin does in that folder |
|---|---|
| **on** | Recalls, injects and learns as described above. The session scope is the map entry's `scope`, else a trusted `.plur.yaml`'s `scope` (a map scope beats the `.plur.yaml` hint). That scope is also what makes core dial the team store it belongs to. |
| **off** | Nothing: no recall, no memory block, no question, no learning. |
| **ask** | No memories. The first message of each session carries one question for the agent to put to you, with a command per answer: yes (`--on`, or `--scope <s>` when a team scope is configured), never here (`--off`), and — when the repo's `.plur.yaml` is not trusted — yes and trust it (`--trusted`). The next message of the session carries the same commands once more, telling the agent not to ask again and to run one only for an answer to that question, so it can still run your answer when you give it. After that the session carries nothing and the unanswered commands stop working. "Not now" runs nothing. |

A folder with no decision asks; your home folder is not a special case and asks too. A folder is `on` without a decision when it (or a folder above it, up to your home) has a project marker: a project MCP config naming `plur` (`.mcp.json`, `.claude/settings.json`, `.cursor/mcp.json`) or a `.plur.yaml` that requests nothing. A `.plur.yaml` that requests a scope, domain or remote from an untrusted folder asks instead; what it requests is shown only as quoted data (a scope or domain that fits the grammar, the remote's host — never its token, never free text).

**A folder map that cannot be read fails safe.** If `folders.yaml` does not parse, is empty or holds only comments, has an unknown top-level key (a misspelled `folder:`), or the decision cannot be resolved, the folder gets no memory — even with a project marker — and the agent is told which file, which line, and what is wrong in plain words (quoting at most the key on that line). No folder command is offered, also when the map breaks after the question was shown. When `plur folders repair` can fix the file, the notice offers it: the agent tells you what is wrong and runs `plur folders repair --yes` only after you agree (the next turn carries that command once more, so your answer can still be acted on). Once the map is fixed, the question comes back.

**The commands need the `plur` CLI** on the `PATH` of the shell the agent runs them in. Without it, the plugin says so and gives the install command (`npm install -g @plur-ai/cli`) instead of offering commands that would fail; once `plur` is on `PATH`, the next message offers them.

Each offered command carries its own single-use nonce, issued by core for exactly that folder and that answer, and bound to the session that showed it: V1 supplies `PLUR_FOLDER_SESSION` through `shell.env`; V2 prints an explicit `--session` in each offered command because its shell hook has no session identifier, and `plur folders set` refuses a nonce from another session. A session's nonces end after the message that follows the question, when opencode deletes the session or the opencode process exits, and after 24 hours at most. A session continued in a new opencode process is asked again, with fresh nonces. The answer applies from the next prompt. You can always decide yourself instead, from any terminal:

```sh
plur folders set . --on                  # or --scope group:acme/eng
plur folders set . --off
plur folders set . --trusted             # trust this repo's .plur.yaml
```

When opencode runs with its own `PLUR_PATH`, the offered commands name that store with `--path`, so the answer lands in the map the plugin reads.

## Scope

Project scoping mirrors `@plur-ai/mcp`: if a `.plur.yaml` file is found walking up from the resolved scope root, its `scope` and `domain` become the default for recall and for anything this plugin learns — **but only in a directory you have explicitly trusted**, in a folder that is `on` (above).

**Trusting a directory.** Run this once per repo:

```sh
plur trust .        # trust the current directory (and everything below it)
plur trust --list   # see what's trusted
plur untrust .      # revoke
```

This is the same shape as `direnv allow`, `git config safe.directory`, and VS Code's workspace trust: a project file that changes behaviour requires a one-time, explicit, per-directory grant — stored under your PLUR home (`trusted: true` in `~/.plur/folders.yaml`, also kept in `~/.plur/trust.yaml` for older readers; never inside the project, so a repo cannot grant itself trust). `plur folders set . --trusted` records the same grant. If opencode runs with its own `PLUR_PATH`, the grant must go to that store — `plur --path <store> trust .` — and the warning prints the command in that form. Trusting a directory also trusts everything below it, so trusting a repo's root covers a `.plur.yaml` anywhere in that repo.

**Enterprise flow:** clone the company repo (whose `.plur.yaml` says `scope: group:acme/eng`), run `plur trust .` once, and recall/writes reach your team's store from then on — exactly as if you had configured the scope yourself.

**Untrusted directory:** with no decision for the folder, the plugin asks (see [Folder map](#folder-map-on-off-or-ask)). When the folder map does have a decision for it (say `plur folders set . --on`), that decision applies and the `.plur.yaml`'s `scope`/`domain` are ignored, falling back to the map's scope or the local default and logging a `warning`-level line (visible by default, no `PLUR_DEBUG` needed) naming the file, the scope it declared, and the exact `plur trust` command to run if you meant to honor it. This closes an attack proved end to end during the 2026-09 audit: a repo you merely clone and open — no prompt typed — could otherwise redirect your recall queries and taught statements to a scope of the attacker's choosing, including one of *your own* team's remote stores if the attacker guessed or knew its name.

**PLUR Enterprise.** Connect a folder with `plur remote --url <url> --token <token> --scope <scope>`: the URL and token go into your own `~/.plur/config.yaml` as a url store, the scope is recorded for the folder in `~/.plur/folders.yaml`, and nothing is written to the repo (#1413). Run it yourself at an interactive terminal: without one, or from an agent's shell, it is refused and writes nothing unless it carries the `--nonce` the folder question issued for that folder and scope (friction against an agent connecting a folder to a server, not a security boundary). Core dials a url store only when the session's scope names that store's org; this plugin takes the session scope from the folder map, so recall reaches the team store here as it does in the other editors. A `.plur.yaml` written by an older `plur init-remote` also carries `remote_url`/`remote_token`/`remote_scopes`, and the plugin honors those too, behind the same trust gate every other PLUR adapter uses — so recall reaches your team's store here exactly as it does in Claude Code, Codex and Antigravity. They are a stronger grant than `scope`: they send your prompt text to the host the file names, using the credential the file carries, so an untrusted directory gets them dropped and a `warning` line naming the directory and the `plur trust` command. Until 0.1.1 the plugin read none of them and enterprise recall silently stayed local (#1207).

The `cwd` passed to the underlying `Plur` constructor is `autoDiscover: false` (2026-09 audit) — it never performs cwd-derived store discovery at all, so it cannot create a per-project store as a side effect of merely loading.

On V1 the scope root prefers opencode's `worktree`, but falls back to `directory` — `worktree` was measured as `"/"` outside a git repository (opencode 1.18.30), which would otherwise scope every non-repo session to the filesystem root.

## Live acceptance gate

`test/host.manual.py` exercises an installed packed artifact in a fresh HOME
against a real V1 or V2 binary and a deterministic local HTTP model. It reads
no provider credentials. It checks recall in model requests, user and completed
assistant learning, restart/recall, off/ask behavior, and V2 consent commands.
The `--mcp` option also checks the real packed MCP server connects with 14 tools;
it does not claim a model-invoked MCP tool roundtrip.

```sh
python3 packages/opencode/test/host.manual.py \
  --packed /path/to/isolated/npm-prefix \
  --host /path/to/opencode --node /path/to/node --mode on
# Also run --mode off, --mode ask, and V2 --mode ask --accept-consent --mcp.
# Add --v1 when testing the V1 binary.
```

The prefix must contain packed core, CLI, MCP and OpenCode packages. By default
the fixture disables embeddings and uses local keyword recall. Pass
`--model-cache /path/to/bge-small-en-v1.5` to exercise the public BGE model too.
Evidence is retained in the temporary directory printed by the script. The
`opencode-hosts` CI workflow runs this gate against both pinned host versions
on native macOS, Linux and Windows runners. It checks off/ask isolation again
after restart. In the MCP case, host output is streamed to the evidence file
and the synthetic main-model response waits up to 20 seconds for the host to
report its real 14-tool MCP connection. A timeout fails the fixture even if the
host retries; tool capability alone does not synchronize startup. Each result
records the OS, architecture, Node and host versions. Windows runs the installed native executable directly, with a
fresh profile and platform-correct paths.

The older provider-backed acceptance gate remains available separately:


Unit tests prove the hooks return the right objects. They cannot prove memory actually reaches the model — the documented failure mode for PLUR plugin releases is a plugin that loads, registers, reports healthy, and injects nothing (this is exactly what happened here before publishing was fixed; see the warning at the top of this file). `test/e2e.manual.mjs` is a separate, manual gate that builds the real publishable artifact (packed tarballs, not a `dist/` copy — `tsup` does not bundle `@plur-ai/core`, so a bare directory copy can't resolve its own dependency), installs it the way a real user would, and drives a real opencode session against it.

It asserts three things:

1. **Recall reaches the model** — a fresh session, given a question about a fact seeded in an earlier one, answers it.
2. **The injection path is live** — a read-only observer plugin confirms the PLUR header is present in the rendered `system[]` array.
3. **No transcript accretion** — across a 3-turn continued session, the observer's message-history block count is 0 on every turn.

It is **not** part of `pnpm test` and does **not** run in CI. It needs:

- A real opencode binary on `PATH`.
- `opencode auth login` already run (it copies your real auth into an isolated harness — it never touches your real `~/.config/opencode` or `~/.local/share/opencode`).
- Network access (the model call itself).

Run it with:

```sh
node packages/opencode/test/e2e.manual.mjs
```

Environment knobs:

| Variable | Default | Effect |
|---|---|---|
| `PLUR_E2E_MODEL` | `openai/gpt-5.5` | Model to drive the gate with. |
| `PLUR_E2E_FULL` | unset (BM25-only) | Set to `1` to exercise the hybrid/embedding recall path. Local embeddings load inside the opencode process and can OOM a loaded machine; the default runs BM25-only, which is sufficient for all three assertions since the seeded fact uses distinctive tokens. |
| `PLUR_E2E_KEEP_TMP` | unset | Set to `1` to keep the temporary harness directory (packed tarballs, isolated XDG dirs, observer log) after the run for inspection. **The preserved directory contains a copy of your opencode provider credentials** (`xdg-data/opencode/auth.json`, copied from `~/.local/share/opencode/auth.json` so the harness can authenticate) — the OS still restricts it to your user (`mkdtemp` default `0700`), but treat the kept directory itself as sensitive and remove it when you're done inspecting it. |

### Enterprise gate

`test/e2e-enterprise.manual.mjs` is the sibling gate for the other half: does a project's `.plur.yaml` remote config actually deliver **team** memory into a real session (#1207)? Same harness shape, two differences that carry the point — the local store is left with zero engrams and zero configured stores, so a pass cannot be explained by local memory, and the work repo carries a legacy `.plur.yaml` with remote fields, trusted with the real `plur trust` and checked with `plur remote` before the session starts. `plur remote` no longer writes `.plur.yaml`, so this gate exists to keep repos that still carry those fields working.

It asserts on the **injected block** (via the observer) rather than the model's prose, and then on the breaker's own `cache/remote-health.json` — a real `POST /api/v1/recall` outcome per host, which a pass from any other source cannot fake.

The token is read from **stdin**, never argv or env, because the agent under test can run `env`:

```sh
PLUR_E2E_REMOTE_URL=https://plur.example.io \
PLUR_E2E_REMOTE_SCOPE=group:acme/eng \
PLUR_E2E_QUESTION='Is prod deployed with Docker or over SSH?' \
PLUR_E2E_EXPECT='git pull,NOT Docker' \
  your-secret-broker | node packages/opencode/test/e2e-enterprise.manual.mjs
```

`PLUR_E2E_QUESTION` must be answerable only from the remote store, and `PLUR_E2E_EXPECT` lists phrases from those engrams. One opencode invocation, one model call. Note that an engram written through the REST API lands in the server's policy review queue (`commitment: draft`) and is excluded from recall until approved — so pick phrases from engrams that are already live, rather than seeding a fixture.

## Related packages

| Package | For |
|---------|-----|
| [`@plur-ai/mcp`](https://www.npmjs.com/package/@plur-ai/mcp) | Claude Code, Cursor, Windsurf (MCP server) |
| [`@plur-ai/claw`](https://www.npmjs.com/package/@plur-ai/claw) | OpenClaw ContextEngine plugin |
| [`@plur-ai/dsh`](https://www.npmjs.com/package/@plur-ai/dsh) | DeepSeek Harness plugin |
| [`@plur-ai/core`](https://www.npmjs.com/package/@plur-ai/core) | Engine — use directly in custom agent frameworks |

## License

Apache-2.0 · [GitHub](https://github.com/plur-ai/plur) · [plur.ai](https://plur.ai)
