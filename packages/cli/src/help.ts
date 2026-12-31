/**
 * `plur --help`: commands grouped by what they are for. In a terminal the
 * headings are bold and command names cyan; piped, the text is plain. The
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
    ["forget <id>", "Retire an engram [--store <store>] (target one store)"],
    ["restore [--list|--yes]", "Inspect or restore a daily store snapshot"],
    ["ingest <content>", "Extract and save engrams from content"],
    ["import", "Import memories from another system", "--from <generic|gp-engram|mem0> --file <input-file>", "[--dry-run] [--scope <s>] [--mapping <f>]"],
    ["feedback <id> <signal>", "Rate an engram (positive|negative|neutral)"],
    ["capture <summary>", "Record an episode"],
    ["timeline [query]", "Query episode timeline"],
    ["similarity-search <q>", "Search by cosine similarity with scores"],
    ["promote <id>", "Promote an engram to active"],
    ["tensions [--scan]", "List or scan for engram contradictions"],
    ["audit [--source X]", "Audit working memory (claude-code|hermes|cursor|all|engrams) vs engrams", "[--reconcile [--apply]] [--scope <s>] [--domain <d>] [--from-json <f>]"],
    ["pin <id> / unpin <id>", "Pin or unpin an engram (the owner's pin; [--scope <s>])"],
    ["pin", "Pinned set: priority, cost, the pinned share, what does not fit,", "and pending pin requests [--budget N]"],
    ["pin priority <id> <n>", "Set a pin's priority (1-100, higher loads first)"],
    ["pin review", "Pending pin requests; pin review approve|reject <id...>"],
    ["pin audit", "Ask the host model which pins apply to every task (proposal file;", "changes nothing) [--out <file>] [--llm-cmd <cmd> | PLUR_LLM_CMD]"],
    ["pin apply <file>", "Apply a reviewed proposal, journalled [--limit N] --yes"],
    ["pin undo <change-id>", "Undo a pin apply"],
  ]],
  ["Stores, teams and folders", [
    ["sync", "Cross-device sync"],
    ["packs list", "List installed packs"],
    ["packs install <source>", "Install engram pack (--force: accept an integrity mismatch)"],
    ["packs export <name>", "Export engrams as a pack"],
    ["packs migrate-integrity", "Re-baseline installed packs to sha256:v2: (dry run; --yes applies)"],
    ["rescope <id...> --to <scope>", "Move engram(s) to another scope", "[--keep-local] [--dry-run] [--include-private]; also: promote <id> --to <scope>"],
    ["rescope --plan|--apply <file>|--undo <change>", "Propose scopes for global engrams from covers, apply as one undoable change"],
    ["upload", "Preview local memories for authorized team scopes", "--yes sends; --only <id,…> limits the selection; --include-private also sends memories marked private"],
    ["stores list", "List configured stores"],
    ["stores add <path>", "Add a knowledge store"],
    ["stores add --url <u>", "Add a remote store (verified; --scope, --token-env)"],
    ["stores prune", "Remove config.yaml store entries that name the primary store file"],
    ["remote", "Show this folder's team-store connection and check it"],
    ["remote --url <u> --token <t> --scope <s>", "Connect this folder to a team store (verified; [--scopes a,b])"],
    ["scopes", "List authorized-but-unregistered shared scopes"],
    ["scopes register <scope>", "Register one; scopes dismiss <scope>; scopes refresh; scopes accept; scopes --reoffer"],
    ["outbox", "Show team-scoped writes queued for an unreachable store", "[--flush] to retry them now"],
    ["login <host>", "Sign this device in to a PLUR server and save it (device flow)"],
    ["login --status", "Enterprise token validity per host (probe + expiry)"],
    ["folders list", "Your per-folder decisions (~/.plur/folders.yaml)"],
    ["folders repair [--yes]", "Fix a broken folders.yaml: shows the change, asks, keeps a backup"],
    ["folders set <folder>", "--scope <s> | --on | --off | --ask  [--trusted|--no-trusted] [--nonce <n>]"],
    ["folders rm <folder>", "Remove a folder's entry"],
  ]],
  ["Setup and health", [
    ["status", "System health check"],
    ["dashboard", "Open the memory dashboard in a browser (alias: ui)", "[--port N] [--host <addr>] [--allow-host <name>]... [--no-open]"],
    ["graph [--out <file>]", "Your memories as a graph that grows over time, in one offline page", "[--anonymise] (no ids, text, scopes or domains, to share it) [--no-open]"],
    ["migrate [up|down|status]", "Run schema migrations"],
    ["reindex-tokens", "Re-derive BM25 tokens after a tokenizer change (Postgres only)"],
    ["reindex-hashes", "Repair engrams whose content_hash is stale or missing"],
    ["init", "Wire PLUR into detected harnesses (Claude Code, Cursor, Codex, OpenCode, Antigravity, Vibe, VS Code / Copilot CLI)"],
    ["init --project", "Put hooks, CLAUDE.md and AGENTS.md in this folder instead of your user settings"],
    ["init --no-claude", "Skip Claude Code (default: set up when it is found; --claude forces it)"],
    ["init --no-embedder", "Do not install the embedding library (~/.plur/embedder); search is keyword only"],
    ["init --keep-opencode-plugin", "Keep an intentionally older OpenCode plugin pin"],
    ["init --keep-codex-mcp", "Keep an intentionally older Codex MCP launch entry"],
    ["init --packs", "Also install the bundled knowledge packs (what plur-mcp init does)"],
    ["mcp", "Start the MCP server over stdio (the same as plur-mcp)"],
    ["uninstall", "Remove PLUR from every client; your memories stay", "[--dry-run]"],
    ["uninstall --purge-data", "Also delete the memories on this machine (lists them, then asks you)", "[--dry-run]"],
    ["doctor --codex", "Check Codex MCP version and token forwarding in this environment"],
    ["doctor", "Diagnose Claude Code / Claude Desktop / Cursor / Codex / Antigravity / opencode / Vibe / VS Code / Copilot CLI integration"],
    ["extensions", "List extensions and whether each runs (PLUR_EXTENSIONS=off runs none)"],
    ["extensions add <package>", "Install one without running it; then: extensions approve <name>"],
    ["extensions disable <name>", "Switch one off; also: enable, remove, purge, records"],
    ["extensions run-jobs", "Run the extensions' jobs once (for your scheduler; PLUR starts none itself)"],
    ["extensions pending", "Memories an extension holds for your review; then release or reject <id>"],
    ["extensions doctor", "What each extension does, its own checks, and what went wrong"],
    ["ext <name> <operation>", "Ask an extension to do something it offers (ext alone lists them)"],
    ["rerank-eval", "Per-store reranker self-eval gate (advisory)", "[--reranker <name>] [--sample N] [--seed N] [--force]"],
  ]],
  ["Provenance and integrity", [
    ["provenance <id|search>", "Where a memory came from, and whether you may reuse it"],
    ["identity [value]", "Who your memories are attributed to (--clear to unset)"],
    ["receipt [--days N] [--session ID]", "What your memory retrieved for you"],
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
    ["hook-host <host> <event>", "(internal) Mistral Vibe and GitHub Copilot CLI hook handler"],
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

/**
 * One line per command at the top level. A command with several forms
 * (subcommands, alternative flags) gets a summary that names them; its full
 * forms are in `plur <command> --help`. `unpin` is shown under `pin`.
 */
const SUMMARY: Record<string, string> = {
  pin: 'Pin an engram, or manage the pinned set (priority, review, audit, apply, undo)',
  packs: 'Engram packs (list, install, export, migrate-integrity)',
  rescope: 'Move engrams to another scope, or plan scopes for global ones (--plan, --apply, --undo)',
  stores: 'Configured stores (list, add, add --url, prune)',
  remote: "This folder's team-store connection (show it, or connect with --url)",
  scopes: 'Shared scopes you may register (register, dismiss, --reoffer)',
  folders: 'Per-folder memory decisions (list, set, rm, repair)',
  login: 'Sign this device in to a PLUR server (--status: token validity per host)',
  init: 'Wire PLUR into detected harnesses (Claude Code, Cursor, Codex, OpenCode, Antigravity, Vibe, VS Code / Copilot CLI)',
  uninstall: 'Remove PLUR from every client; memories stay (--purge-data deletes them too)',
  doctor: 'Diagnose the PLUR setup in every detected harness (--codex: Codex only)',
  verify: 'Verify the history chain, or a session manifest (--manifest)',
  keys: 'Signing keys (init, list)',
}

const head = (e: Entry): string => e[0].split(' ')[0]

/** The top-level rows: one per command, in the section's order. */
function topLevel(entries: readonly Entry[]): Entry[] {
  const out: Entry[] = []
  const seen = new Set<string>()
  for (const e of entries) {
    const name = head(e)
    if (seen.has(name)) continue
    seen.add(name)
    const forms = entries.filter(x => head(x) === name)
    if (forms.length === 1 && !SUMMARY[name]) out.push([e[0], e[1]])
    else out.push([name, SUMMARY[name] ?? e[1]])
  }
  return out
}

/** Every form of one command, with its options, or null for an unknown name. */
export function commandHelpText(version: string, name: string, opts: { color?: boolean } = {}): string | null {
  const on = opts.color ?? colorEnabled()
  const key = name === 'unpin' ? 'pin' : name
  for (const [title, entries] of SECTIONS) {
    const forms = entries.filter(e => head(e) === key)
    if (forms.length === 0) continue
    const lines = [`${paint('bold', `plur ${key}`, on)} — ${SUMMARY[key] ?? forms[0][1]}`, '', paint('bold', 'Usage:', on)]
    for (const e of forms) lines.push(...renderEntry(e, on, title.startsWith('Internal')))
    lines.push('', 'Global flags (`plur --help`) work with every command.')
    return lines.join('\n')
  }
  return null
}

function renderEntry([cmd, desc, ...more]: Entry, on: boolean, internal: boolean): string[] {
  const name = internal ? paint('dim', cmd, on) : paint('cyan', cmd, on)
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
  lines.push(`${paint('bold', `PLUR v${version}`, on)} — persistent memory for AI agents`)
  lines.push('')
  lines.push('Usage: plur <command> [options]')
  for (const [title, entries] of SECTIONS) {
    const internal = title.startsWith('Internal')
    if (internal && !opts.all) continue
    lines.push('')
    lines.push(paint('bold', `${title}:`, on))
    for (const e of internal ? entries : topLevel(entries)) lines.push(...renderEntry(e, on, internal))
  }
  lines.push('')
  lines.push(paint('bold', 'Global flags:', on))
  for (const e of GLOBAL_FLAGS) lines.push(...renderEntry(e, on, false))
  lines.push('')
  lines.push(`Run ${paint('cyan', 'plur <command> --help', on)} for a command's subcommands and options.`)
  if (!opts.all) lines.push(paint('dim', 'Internal hook handlers are listed with `plur --help --all`.', on))
  return lines.join('\n')
}
