/**
 * `plur --help`: commands grouped by what they are for. In a terminal the
 * headings and command names are coloured; piped, the text is plain. The
 * internal hook handlers are listed only with `plur --help --all`.
 */
import { colorEnabled, paint } from './lib/style.js'

type Entry = readonly [cmd: string, desc: string, ...more: string[]]

const SECTIONS: ReadonlyArray<readonly [title: string, entries: readonly Entry[]]> = [
  ["Memory", [
    ["learn <statement>", "Create a new engram"],
    ["recall <query>", "Search engrams"],
    ["inject <task>", "Get relevant engrams for a task"],
    ["list", "List all engrams"],
    ["forget <id>", "Retire an engram [--scope <scope>] (target one store)"],
    ["restore [--list|--yes]", "Inspect or restore a daily store snapshot"],
    ["ingest <content>", "Extract and save engrams from content"],
    ["import", "Import memories from another system", "--from <generic|gp-engram|mem0> --path <input-file>", "[--dry-run] [--scope <s>] [--mapping <f>] [--store <dir>]", "(for import, --path is the INPUT file; --store overrides storage)"],
    ["feedback <id> <signal>", "Rate an engram (positive|negative|neutral)"],
    ["capture <summary>", "Record an episode"],
    ["timeline [query]", "Query episode timeline"],
    ["similarity-search <q>", "Search by cosine similarity with scores"],
    ["promote <id>", "Promote an engram to active"],
    ["tensions [--scan]", "List or scan for engram contradictions"],
    ["audit [--source X]", "Audit working memory (claude-code|claw|hermes) for conflicts vs engrams"],
  ]],
  ["Pins", [
    ["pin <id> / unpin <id>", "Pin or unpin an engram (the owner's pin; [--scope <s>])"],
    ["pin", "Pinned set: priority, cost, the pinned share, what does not fit,", "and pending pin requests [--budget N]"],
    ["pin priority <id> <n>", "Set a pin's priority (1-100, higher loads first)"],
    ["pin review", "Pending pin requests; pin review approve|reject <id...>"],
    ["pin audit", "Ask the host model which pins apply to every task (proposal file;", "changes nothing) [--out <file>] [--llm-cmd <cmd> | PLUR_LLM_CMD]"],
    ["pin apply <file>", "Apply a reviewed proposal, journalled [--limit N] --yes"],
    ["pin undo <change-id>", "Undo a pin apply"],
  ]],
  ["Stores, teams and packs", [
    ["sync", "Cross-device sync"],
    ["packs list", "List installed packs"],
    ["packs install <source>", "Install engram pack (--force: accept an integrity mismatch)"],
    ["packs export <name>", "Export engrams as a pack"],
    ["packs migrate-integrity", "Re-baseline installed packs to sha256:v2: (dry run; --yes applies)"],
    ["rescope <id...> --to <scope>", "Move engram(s) to another scope", "[--keep-local] [--dry-run]; also: promote <id> --to <scope>"],
    ["rescope --plan|--apply <file>|--undo <change>", "Propose scopes for global engrams from covers, apply as one undoable change"],
    ["upload", "Preview local memories for authorized team scopes", "--yes sends; --only <id,…> limits the selection"],
    ["stores list", "List configured stores"],
    ["stores add <path>", "Add a knowledge store"],
    ["stores add --url <u>", "Add a remote store (verified; --scope, --token-env)"],
    ["stores prune", "Remove config.yaml store entries that name the primary store file"],
    ["remote", "Show this folder's team-store connection and check it"],
    ["remote --url <u> --token <t> --scope <s>", "Connect this folder to a team store (verified; [--scopes a,b])"],
    ["scopes", "List authorized-but-unregistered shared scopes"],
    ["scopes register <scope>", "Register one; scopes dismiss <scope>; scopes --reoffer"],
    ["outbox", "Show team-scoped writes queued for an unreachable store", "[--flush] to retry them now"],
    ["login <host>", "Sign this device in to a PLUR server and save it (device flow)"],
    ["login --status", "Enterprise token validity per host (probe + expiry)"],
  ]],
  ["Folders", [
    ["folders list", "Your per-folder decisions (~/.plur/folders.yaml)"],
    ["folders repair [--yes]", "Fix a broken folders.yaml: shows the change, asks, keeps a backup"],
    ["folders set <folder>", "--scope <s> | --on | --off | --ask  [--trusted|--no-trusted] [--nonce <n>]"],
    ["folders rm <folder>", "Remove a folder's entry"],
  ]],
  ["Setup and health", [
    ["status", "System health check"],
    ["dashboard", "Open the memory dashboard in a browser (alias: ui)", "[--port N] [--host <addr>] [--allow-host <name>]... [--no-open]"],
    ["migrate [up|down|status]", "Run schema migrations"],
    ["reindex-tokens", "Re-derive BM25 tokens after a tokenizer change (Postgres only)"],
    ["reindex-hashes", "Repair engrams whose content_hash is stale or missing"],
    ["init", "Wire PLUR into detected harnesses (Claude Code, Cursor, Codex, Antigravity)"],
    ["init --keep-opencode-plugin", "Keep an intentionally older OpenCode plugin pin"],
    ["init --keep-codex-mcp", "Keep an intentionally older Codex MCP launch entry"],
    ["doctor --codex", "Check Codex MCP version and token forwarding in this environment"],
    ["doctor", "Diagnose Claude Code / Claude Desktop / Cursor / Codex / Antigravity / opencode integration"],
    ["rerank-eval", "Per-store reranker self-eval gate (advisory)", "[--reranker <name>] [--sample N] [--seed N] [--force]"],
  ]],
  ["Provenance and integrity", [
    ["provenance <id|search>", "Where a memory came from, and whether you may reuse it"],
    ["identity [value]", "Who your memories are attributed to (--clear to unset)"],
    ["receipt [--days N]", "What your memory retrieved for you"],
    ["checkpoint", "Emit a checkpoint event — SHA-256 of the store + chain linkage"],
    ["verify", "Verify the history chain — exit 0 ok / 1 broken / 2 cannot verify"],
    ["verify --manifest <f|ref>", "Check a session memory manifest, from a file or Swarm"],
    ["manifest --session <id>", "Which engrams a session had in context, with hashes; --anchor stores it on Swarm"],
    ["keys init [--identity]", "Generate Ed25519 key pair for signing checkpoints"],
    ["keys list", "List registered public keys for this store"],
  ]],
  ["Internal hook handlers (run by your editor, not by hand)", [
    ["hook-inject", "(internal) Hook handler for engram injection"],
    ["hook-observe", "(internal) Hook handler for observation capture"],
    ["hook-learn-check", "(internal) Hook handler for learning reflection"],
    ["hook-session-guard", "(internal) Hook handler for session enforcement"],
    ["hook-session-end", "(internal) SessionEnd hook — auto-close memory lifecycle"],
    ["hook-session-mark", "(internal) Hook handler for session sentinel"],
    ["hook-session-remind", "(internal) Hook handler for session start reminder"],
    ["hook-session-resume", "(internal) SessionStart(resume) hook: re-ask the folder question"],
    ["hook-correction-detect", "(internal) UserPromptSubmit hook — detect corrections"],
    ["hook-revert-detect", "(internal) PostToolUse hook — detect revert operations"],
    ["hook-cursor-session-start", "(internal) Cursor sessionStart hook handler"],
    ["hook-cursor-guard", "(internal) Cursor preToolUse hook handler"],
    ["hook-cursor-post-tool", "(internal) Cursor postToolUse hook handler"],
    ["hook-cursor-stop", "(internal) Cursor stop hook handler"],
    ["hook-auto-rate <editor>", "(internal) End-of-turn hook — rate injected engrams from the reply"],
    ["hook-codex-session-start", "(internal) Codex SessionStart hook handler"],
    ["hook-codex-inject", "(internal) Codex UserPromptSubmit hook handler"],
    ["hook-codex-guard", "(internal) Codex PreToolUse hook handler"],
    ["hook-codex-post-tool", "(internal) Codex PostToolUse hook handler"],
    ["hook-codex-session-end", "(internal) Codex SessionEnd hook handler"],
    ["hook-agy-pre-invocation", "(internal) Antigravity PreInvocation hook handler"],
    ["hook-agy-guard", "(internal) Antigravity PreToolUse hook handler"],
  ]],
]

const GLOBAL_FLAGS: readonly Entry[] = [
  ["--json", "Force JSON output (auto-detected when piped)"],
  ["--path <dir>", "Override storage path (default: ~/.plur)"],
  ["--fast", "Use BM25-only search (skip embeddings)"],
  ["--quiet", "Suppress non-essential output (progress, confirmations, hints;", "results, warnings and errors still print)"],
  ["--version", "Print version"],
  ["--help", "Show this help"],
]

const COLUMN = 28

function renderEntry([cmd, desc, ...more]: Entry, on: boolean, internal: boolean): string[] {
  const name = internal ? paint('dim', cmd, on) : paint(['bold', 'green'], cmd, on)
  const pad = ' '.repeat(Math.max(1, COLUMN - cmd.length))
  const out = cmd.length > COLUMN - 2
    ? [`  ${name}`, `  ${' '.repeat(COLUMN)}${internal ? paint('dim', desc, on) : desc}`]
    : [`  ${name}${pad}${internal ? paint('dim', desc, on) : desc}`]
  for (const m of more) out.push(`  ${' '.repeat(COLUMN)}${paint('dim', m, on)}`)
  return out
}

export function helpText(version: string, opts: { all?: boolean; color?: boolean } = {}): string {
  const on = opts.color ?? colorEnabled()
  const lines: string[] = []
  lines.push(`${paint('bold', `PLUR v${version}`, on)} ${paint('dim', '— persistent memory for AI agents', on)}`)
  lines.push('')
  lines.push(`${paint('bold', 'Usage:', on)} plur ${paint('green', '<command>', on)} ${paint('dim', '[options]', on)}`)
  for (const [title, entries] of SECTIONS) {
    const internal = title.startsWith('Internal')
    if (internal && !opts.all) continue
    lines.push('')
    lines.push(paint(['bold', 'cyan'], `${title}:`, on))
    for (const e of entries) lines.push(...renderEntry(e, on, internal))
  }
  lines.push('')
  lines.push(paint(['bold', 'cyan'], 'Global flags:', on))
  for (const e of GLOBAL_FLAGS) lines.push(...renderEntry(e, on, false))
  if (!opts.all) {
    lines.push('')
    lines.push(paint('dim', 'Internal hook handlers are listed with `plur --help --all`.', on))
  }
  return lines.join('\n')
}
