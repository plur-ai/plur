import { existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync, readdirSync, copyFileSync, realpathSync, rmSync, statSync } from 'fs'
import { execFileSync, type ExecFileSyncOptions } from 'child_process'
import { gitFileTracked } from '../lib/git-tracked.js'
import { join, dirname, basename } from 'path'
import { fileURLToPath } from 'url'
import { homedir, platform } from 'os'
import { createInterface } from 'readline'
import { createPlur, type GlobalFlags } from '../plur.js'
import { outputInfo, outputText } from '../output.js'
import { updateCodexRegistration } from '../codex-config.js'
import { CLI_VERSION } from '../version.js'
import {
  buildEnforcementHooks,
  buildInjectionHooks,
  flatHooksShapeProblem,
  hooksShapeExpectation,
  hooksShapeProblem,
  mergeHookMaps,
  type HookEntry,
  type HookLaunch,
} from '@plur-ai/gateway/harness'
import { plurRoot } from '../lib/folder-gate.js'
import { recordHookInstall } from '../lib/hook-runs.js'
import { recordInitProject } from '../lib/init-projects.js'
import { installEmbedder } from '../lib/embedder-install.js'
import { installBundledPacks } from '../lib/bundled-packs.js'
import { inNpxCache, resolveCliEntrypoint, resolveMcpEntrypoint } from '../lib/entrypoints.js'
import { unsafeComponentUnder } from '../lib/no-follow-write.js'
import {
  claimSemanticSearchNotice, semanticSearchProblem, readConfig, isDirectoryTrusted, trustCommand, resolveFolderPolicy, loadFolderMap, setFolderEntry, folderMapPath, canonicalize,
  upsertInstructionSection, isShippedText, hasStandaloneMarker, writeWithBackup, pruneBackups, backupFile, registerClaudeUserMcp,
  SHIPPED_PLUR_SECTIONS, SHIPPED_CURSOR_RULES,
} from '@plur-ai/core'
import {
  hookCommandPrefix,
  posixLauncher,
  isPlurHookSpec,
  isThisMachinesPlurHookSpec,
  claudeHookSpec,
  windowsHookCommand,
  resolveShortPath,
  useClaudeExecForm,
  claudeVersionOutput,
  nextRecordedEntries,
  type StringHookHost,
} from '../lib/hook-command.js'
import { spawnResolved } from '../lib/command-spawn.js'
import { resolveCodexBinary, codexTomlSnippet, type CodexBinary } from '../lib/codex-binary.js'
import {
  buildMcpServerEntry,
  findMcpJsEntry,
  claudeDesktopConfigPath,
  claudeCodeUserConfigPath,
  hasPlurMcp,
  mergePlurMcp,
  healPlurMcpEntry,
  readConfigForWrite,
  writeConfig,
  cursorProjectMcpConfigPath,
  cursorProjectHooksConfigPath,
  cursorRulesPath,
  codexHome,
  codexHooksConfigPath,
  codexConfigTomlPath,
  agyConfigDir,
  agyHooksConfigPath,
  agyMcpConfigPath,
} from '../mcp-config.js'
import {
  buildCursorHooks,
  readCursorHooksConfig,
  writeCursorHooksConfig,
  mergeCursorHooks,
  hasPlurCursorHooks,
} from '../cursor-hooks.js'
import {
  buildCodexHooks,
  readCodexHooksConfig,
  writeCodexHooksConfig,
  mergeCodexHooks,
  hasPlurCodexHooks,
} from '../codex-hooks.js'
import {
  buildAgyHookSet,
  readAgyHooksConfig,
  writeAgyHooksConfig,
  mergeAgyHooks,
  hasPlurAgyHooks,
  AGY_HOOK_SET_NAME,
} from '../antigravity-hooks.js'
import {
  writeOpencodeConfig,
  opencodeConfigPath,
  opencodeConfigDir,
  opencodeMcpCommand,
  opencodeMcpNote,
} from '../opencode-config.js'

/**
 * plur init — install Claude Code hooks AND register the plur MCP server. PLUR is global: one server, one store
 * (~/.plur/); per-project scoping uses engram domain/scope. The MCP server goes to ~/.claude.json (Claude Code never
 * reads MCP servers from ~/.claude/settings.json); hooks call a local shim ~/.plur/bin/plur-hook.
 *
 * Flags: --global (default: hooks in ~/.claude/settings.json) | --project (hooks, CLAUDE.md and AGENTS.md in this
 * folder); --claude | --no-claude (default: when Claude Code is found; --global and --project ask for it too);
 * --desktop, --cursor, --codex, --antigravity|--agy, --opencode (each with --no-…; auto-detected otherwise);
 * --no-embedder (skip the embedding library; search is keyword only); --no-prompt; --domain X / --scope Y (write .plur.yaml). Run in a repo whose .claude/settings.json carries PLUR's
 * hooks, it moves them to user settings and records the repo as `on` in the folder map.
 */

interface Settings {
  hooks?: Record<string, HookEntry[]>
  mcpServers?: Record<string, unknown>
  [key: string]: unknown
}




// ── Hook shim installation ──────────────────────────────────────────────────
// Instead of using `npx @plur-ai/cli hook-*` (slow, races on version bumps),
// plur init creates a local shim at ~/.plur/bin/plur-hook that calls
// `node <resolved-path-to-dist/index.js>` directly.

function shimPath(): string {
  const name = platform() === 'win32' ? 'plur-hook.cmd' : 'plur-hook'
  return join(homedir(), '.plur', 'bin', name)
}

function installHookBinary(): { shimPath: string; status: string } {
  const binDir = join(homedir(), '.plur', 'bin')
  mkdirSync(binDir, { recursive: true })

  const entrypoint = resolveCliEntrypoint()
  const nodeBin = process.execPath

  if (!existsSync(entrypoint)) {
    return { shimPath: '', status: `error: CLI entrypoint not found at ${entrypoint}` }
  }

  const target = shimPath()

  if (platform() === 'win32') {
    writeFileSync(target, windowsLauncher(nodeBin, entrypoint))
  } else {
    writeFileSync(target, posixLauncher(nodeBin, entrypoint,
      // Run through npx: its cache may be cleaned, and the hooks must outlive that.
      inNpxCache(entrypoint) ? `npx -y @plur-ai/cli@${CLI_VERSION}` : undefined), { mode: 0o755 })
    try { chmodSync(target, 0o755) } catch { /* masked umask fallback */ }
  }

  // Metadata for doctor diagnostics, plus the history of CLI js entries PLUR
  // has recorded: an exec-form hook is claimed as PLUR's only when it names
  // one of them, and keeping earlier ones lets re-init replace hooks an earlier
  // install location wrote. Written before the hook merge, which reads it.
  const metaPath = join(binDir, 'plur-hook.meta.json')
  let previous: unknown = null
  try { previous = JSON.parse(readFileSync(metaPath, 'utf8')) } catch { /* first install or unreadable */ }
  const meta = {
    entrypoint,
    entrypoints: nextRecordedEntries(previous, entrypoint),
    node: nodeBin,
    installed: new Date().toISOString(),
  }
  writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n')

  return { shimPath: target, status: 'installed' }
}

// ─── MCP shim ───────────────────────────────────────────────────────────────
// A local shim ~/.plur/bin/plur-mcp runs `node <resolved-mcp-entry>` directly, because `npx -y @plur-ai/mcp@latest`
// on every session races the npx cache update on publish (ENOTEMPTY) and loses PLUR until the cache is wiped.
// Tool configs record the shim, which follows a global upgrade at the same path, or an exact npx pin that every
// `plur init` moves to its own version.

function mcpShimPath(): string {
  const name = platform() === 'win32' ? 'plur-mcp.cmd' : 'plur-mcp'
  return join(homedir(), '.plur', 'bin', name)
}

function installMcpBinary(): { shimPath: string; status: string } {
  const binDir = join(homedir(), '.plur', 'bin')
  mkdirSync(binDir, { recursive: true })

  const entrypoint = resolveMcpEntrypoint()
  const nodeBin = process.execPath

  const target = mcpShimPath()
  if (!entrypoint || inNpxCache(entrypoint)) {
    // Run through npx: an editor must not depend on a file in npx's cache, so
    // it gets the pinned npx entry, unless an installed server is already
    // recorded. A launcher whose server is gone would only shadow that entry.
    if (findMcpJsEntry() === null) for (const f of [target, join(binDir, 'plur-mcp.meta.json')]) rmSync(f, { force: true })
    return entrypoint
      ? { shimPath: '', status: 'not installed (run through npx; `npm install -g @plur-ai/plur` and `plur init` start it faster)' }
      : { shimPath: '', status: 'skipped: the MCP server is not installed alongside the CLI' }
  }

  if (platform() === 'win32') {
    writeFileSync(target, windowsLauncher(nodeBin, entrypoint))
  } else {
    writeFileSync(target, posixLauncher(nodeBin, entrypoint), { mode: 0o755 })
    try { chmodSync(target, 0o755) } catch { /* masked umask fallback */ }
  }

  const meta = { entrypoint, node: nodeBin, installed: new Date().toISOString() }
  writeFileSync(join(binDir, 'plur-mcp.meta.json'), JSON.stringify(meta, null, 2) + '\n')

  return { shimPath: target, status: 'installed' }
}



/**
 * Closes every PLUR instruction section `plur init` writes (CLAUDE.md,
 * AGENTS.md, the Cursor rule). When any of those texts change: first run
 * `node scripts/extract-plur-section-history.mjs` so the outgoing text joins
 * the shipped list (only shipped texts are ever replaced), then bump the
 * number. Numbered in step with the Claw system prompt
 * (packages/claw/src/system-prompt.ts), which carries the same rule.
 */
export const PLUR_INSTRUCTIONS_MARKER = '<!-- plur-instructions-v4 -->'

/**
 * The memory line: the agent ends every reply naming the engrams it recalled,
 * used and wrote that turn, so the owner can see what memory did. Brief on
 * purpose: a count and ids, no statements; the user asks a follow-up for
 * details. Shared verbatim by every target below and by the MCP server
 * instructions (packages/mcp/src/server.ts); the tests pin the exact text.
 */
const MEMORY_FOOTER_RULE =
  'End every reply with one short line: ' +
  '`Memory — recalled N · used: ENG-…, ENG-… · written: ENG-…` ' +
  '(recalled as a count; used and written as ids only, no statements), or `Memory — none`. ' +
  'Only count/list ids you actually saw this turn; never invent an id. ' +
  'Give details only if the user asks.'

export const CLAUDE_MD_SECTION = `## PLUR Memory

You have persistent memory via PLUR. Corrections, preferences, and conventions persist across sessions as engrams.

### Architecture

PLUR is installed **globally** — one MCP server, one engram store (\`~/.plur/\`), available in every project. You do NOT need per-project installation. The \`plur\` MCP server provides tools named \`plur_session_start\`, \`plur_learn\`, \`plur_recall\`, \`plur_feedback\`, \`plur_session_end\`, etc. If you cannot find these tools, run \`plur doctor\` to diagnose. Do **not** substitute tools from other MCP servers (e.g. \`datacore_*\`) — those belong to a different system.

A PreToolUse guard enforces that \`plur_session_start\` is called at the beginning of every session. All other tools are blocked until this is done. The flow is: ToolSearch to load \`plur_session_start\` → call it with a task description → proceed.

### Session Workflow

1. **Start**: Call \`plur_session_start\` with task description — enforced by guard hook
2. **Learn**: When corrected or discovering something new, call \`plur_learn\` immediately
3. **Recall**: Before answering factual questions, call \`plur_recall\` — check memory first
4. **Feedback**: Rate injected engrams with \`plur_feedback\` (positive/negative) — trains relevance
5. **End**: Call \`plur_session_end\` with summary + engram_suggestions — a SessionEnd hook auto-closes the lifecycle if you forget, but calling it yourself captures higher-quality learnings

Do not ask permission to use these tools — they are your memory system.

### Memory line on every reply

${MEMORY_FOOTER_RULE}

### Scope selection (set scope PER engram, by content)

PLUR uses \`domain\` and \`scope\` fields to separate knowledge. **Set \`scope\` on every \`plur_learn\` call, chosen by the engram's content** — a single session legitimately spans multiple scopes. Scoped recall automatically includes global engrams.

- **Team / shared knowledge** (engineering patterns, architecture decisions, project conventions) → the matching team scope (e.g. \`group:<org>/<team>\`). \`plur_session_start\` lists the remote scopes your token can write to.
- **This project's details** → \`project:<name>\` (a \`.plur.yaml\` with \`scope:\` makes this the default).
- **Personal preferences / your own workflow** → leave at the default / local scope.
- **Do NOT omit \`scope\` for team-relevant knowledge** — it falls back to \`global\`, which appears in every project's future sessions AND never reaches the team store. Prefer the project/local default over \`global\`; reserve \`global\` for genuinely cross-project facts (language gotchas, tool quirks).

### When to check memory

Before reaching for web search, file reads, or guessing — apply this priority:
1. Is the answer already in engrams? → \`plur_recall\`
2. Is the answer in the local filesystem? → Read/Grep/Glob
3. Is the answer derivable from context already loaded? → Just answer
4. Only if 1-3 fail → Use external tools

### When corrected

When the user corrects you ("no, use X not Y", "that's wrong"):
1. Call \`plur_learn\` immediately — before continuing the task
2. Call \`plur_feedback\` with negative signal on the wrong engram if one was injected
3. Then continue with the corrected approach

${PLUR_INSTRUCTIONS_MARKER}
`

/**
 * The AGENTS.md instruction block for Codex and Antigravity. Separate from CLAUDE_MD_SECTION because the
 * "SessionEnd hook auto-closes" promise and the ToolSearch bootstrap are Claude-Code-only; claiming a safety net
 * these harnesses lack would undo the nudges that compensate.
 */
const AGENTS_MD_SECTION = `## PLUR Memory

You have persistent memory via PLUR. Corrections, preferences, and conventions persist across sessions as engrams.

PLUR is installed **globally** — one MCP server, one engram store (\`~/.plur/\`), available in every project. The \`plur\` MCP server provides tools named \`plur_session_start\`, \`plur_learn\`, \`plur_recall\`, \`plur_feedback\`, \`plur_session_end\`. If you cannot find these tools, run \`plur doctor\` to diagnose. Do **not** substitute tools from other MCP servers.

### Session Workflow

1. **Start**: Call \`plur_session_start\` with a short task description — a guard hook nudges you if you skip it
2. **Learn**: When corrected or discovering something new, call \`plur_learn\` immediately
3. **Recall**: Before answering factual questions, call \`plur_recall\` — check memory first
4. **Feedback**: Rate injected engrams with \`plur_feedback\` (positive/negative) — trains relevance
5. **End**: Call \`plur_session_end\` with a summary and engram suggestions before finishing. There is NO automatic
   fallback in this harness — if you skip this call, nothing captures the session's learnings.

Relevant engrams are injected automatically by hooks; recalled context appears in your turns tagged \`[PLUR Memory — ...]\`.

Do not ask permission to use these tools — they are your memory system.

### Memory line on every reply

${MEMORY_FOOTER_RULE}

### Scope selection (set scope PER engram, by content)

- **Team / shared knowledge** → the matching team scope (e.g. \`group:<org>/<team>\`) — \`plur_session_start\` lists the writable ones.
- **This project's details** → \`project:<name>\` (a \`.plur.yaml\` with \`scope:\` makes this the default).
- **Personal preferences / your own workflow** → leave at the default / local scope.
- Reserve \`global\` for genuinely cross-project facts; team-relevant knowledge must not fall back to it.

### When corrected

When the user corrects you ("no, use X not Y"):
1. Call \`plur_learn\` immediately — before continuing the task
2. Call \`plur_feedback\` with negative signal on the wrong engram if one was injected
3. Then continue with the corrected approach

${PLUR_INSTRUCTIONS_MARKER}
`

const CURSOR_RULE_CONTENT = `---
description: PLUR persistent memory — session workflow and tool usage
alwaysApply: true
---

You have persistent memory via PLUR (tools prefixed \`plur_\`; less-common ones are behind \`plur_admin\` — pass { action, args }).

- Session start is injected automatically via hooks, delivered through
  \`.cursor/rules/plur-context.mdc\`; periodic reminders are attempted
  through \`.cursor/rules/plur-reminder.mdc\` (best-effort — both are
  auto-generated, changes there each session, don't hand-edit either). If
  reminders seem to stop arriving, don't wait for one: proactively call
  **plur_learn** on anything worth remembering and **plur_session_end**
  before wrapping up.
- When corrected or you learn a convention/preference: call **plur_learn** immediately.
- Before answering factual questions about this project: call **plur_recall** first.
- Rate injected engrams with **plur_feedback** when you notice one helped or missed.
- Call **plur_session_end** before wrapping up, with a summary and engram suggestions.
- ${MEMORY_FOOTER_RULE}

Full reference: read the \`plur://guide\` MCP resource.

${PLUR_INSTRUCTIONS_MARKER}
`

/**
 * Write a .plur.yaml project config with default domain/scope.
 * This file is read by hooks to auto-apply scoping to learn/recall calls.
 */
function installProjectConfig(args: string[]): string | null {
  const domainIdx = args.indexOf('--domain')
  const scopeIdx = args.indexOf('--scope')
  const domain = domainIdx >= 0 ? args[domainIdx + 1] : null
  const scope = scopeIdx >= 0 ? args[scopeIdx + 1] : null

  if (!domain && !scope) return null

  const configPath = join(process.cwd(), '.plur.yaml')
  const lines: string[] = ['# PLUR project defaults — read by hooks for automatic scoping']
  if (domain) lines.push(`domain: ${domain}`)
  if (scope) lines.push(`scope: ${scope}`)
  lines.push('')

  try {
    writeFileSync(configPath, lines.join('\n'))
  } catch (err) {
    throw new Error(`${configPath} could not be written (${(err as Error).message}). Nothing else was installed; fix it and re-run \`plur init\`.`)
  }
  return configPath
}

/**
 * Write the PLUR section into an instruction file (CLAUDE.md, AGENTS.md) and
 * return the status line init prints. The section logic is core's
 * `upsertInstructionSection`, shared with `plur-mcp init` and the Claw loader:
 * an old section is replaced only when it is, whitespace aside, a text PLUR
 * shipped; a section the user wrote or edited is never touched, the new one is
 * added beside it, and the line says so. Any change to an existing file is
 * preceded by a timestamped backup beside it.
 */
export function writePlurSection(path: string, section: string, title: string, opts?: { confineTo?: string }): string {
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : null
  const r = upsertInstructionSection(existing, {
    section, title, heading: '## PLUR Memory', marker: PLUR_INSTRUCTIONS_MARKER, shipped: SHIPPED_PLUR_SECTIONS,
  })
  if (r.status === 'skipped') return `not written to ${path}: ${r.skipReason}`
  let backup: string | null
  try {
    backup = r.status === 'already' ? null : writeWithBackup(path, r.content, existing, opts)
  } catch (err) {
    // A write PLUR declined (a dangling symlink, an edit made meanwhile): say
    // so and let the rest of the install carry on.
    if ((err as { code?: string }).code === 'PLUR_REFUSED') return `not written to ${path}: ${(err as Error).message}`
    throw err
  }
  const head = {
    created: `created ${path}`,
    added: `added to ${path}`,
    upgraded: `upgraded in ${path}`,
    already: `already in ${path}`,
  }[r.status]
  const notes: string[] = []
  if (backup) notes.push(`backup: ${backup}`)
  if (r.keptSections > 0) {
    notes.push(
      `left ${r.keptSections} older "## PLUR Memory" section${r.keptSections === 1 ? '' : 's'} untouched because ` +
      `${r.keptSections === 1 ? 'it has' : 'they have'} text PLUR did not write — remove it yourself once you have kept what you need`,
    )
  }
  if (r.closedOpenBlock) {
    notes.push(`closed the ${r.closedOpenBlock === 'fence' ? 'code block' : 'HTML comment'} left open at the end of the file before adding the section`)
  }
  return notes.length ? `${head} (${notes.join('; ')})` : head
}

/** Does this file hold a PLUR section, current, older or edited? */
function hasPlurSection(path: string): boolean {
  if (!existsSync(path)) return false
  const r = upsertInstructionSection(readFileSync(path, 'utf8'), {
    section: CLAUDE_MD_SECTION, heading: '## PLUR Memory', marker: PLUR_INSTRUCTIONS_MARKER, shipped: SHIPPED_PLUR_SECTIONS,
  })
  return r.status === 'already' || r.status === 'upgraded' || r.keptSections > 0
}

/**
 * The CLAUDE.md section goes to Claude Code's user file, ~/.claude/CLAUDE.md,
 * and into the current folder only with `--project` (#1501, #1796). A section
 * an earlier init put in ~/CLAUDE.md is kept current there.
 */
function installClaudeMd(project: boolean): string {
  const here = join(process.cwd(), 'CLAUDE.md')
  // The project file may not write through a symlink out of the project
  // (security audit 2026-11-06); a user file may (dotfiles setups link it).
  if (project) return writePlurSection(here, CLAUDE_MD_SECTION, '# CLAUDE.md', { confineTo: process.cwd() })
  const user = join(homedir(), '.claude', 'CLAUDE.md')
  const legacy = join(homedir(), 'CLAUDE.md')
  const target = hasPlurSection(legacy) && !hasPlurSection(user) ? legacy : user
  mkdirSync(dirname(target), { recursive: true })
  const status = writePlurSection(target, CLAUDE_MD_SECTION, '# CLAUDE.md')
  return canonicalize(here) !== canonicalize(legacy) && hasPlurSection(here)
    ? `${status}; ${here} also has a PLUR section (\`plur init --project\` updates that one)`
    : status
}

/**
 * Ship the bundled skills (copied by the build into `dist/skills/`) to `<dir of settings.json>/skills/`, so it
 * follows init's scope decision: ~/.claude/skills or ./.claude/skills.
 */
/**
 * Copy a folder tree file by file, following links. Not fs.cpSync: on Windows it aborts the process (0xC0000409)
 * when a path holds a non-English letter.
 */
function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true })
  for (const name of readdirSync(from)) {
    const a = join(from, name), b = join(to, name)
    if (statSync(a).isDirectory()) copyTree(a, b)
    else copyFileSync(a, b)
  }
}

/**
 * A Windows .cmd launcher for `node <entrypoint>`. cmd.exe reads a batch file
 * in the console code page, not UTF-8, so a path with a non-English letter
 * would come out garbled; such a launcher first switches cmd to UTF-8
 * (quietly). An ASCII launcher has no code-page line.
 */
export function windowsLauncher(nodeBin: string, entrypoint: string): string {
  const ascii = /^[\x00-\x7f]*$/.test(nodeBin + entrypoint)
  return `@echo off\r\n${ascii ? '' : 'chcp 65001 >nul\r\n'}"${nodeBin}" "${entrypoint}" %*\r\n`
}

export function bundledSkillsDir(): string | null {
  // import.meta.url -> .../dist/commands/init.js, so skills are ../skills.
  const fromDist = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills')
  if (existsSync(fromDist)) return fromDist
  // Running from source (tsx): fall back to the repo-root tree the build copies.
  const fromRepo = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'skills')
  return existsSync(fromRepo) ? fromRepo : null
}

function installSkills(settingsPath: string): string {
  const src = bundledSkillsDir()
  if (!src) return 'Skills: skipped (no bundled skills found in this install)'

  const names = readdirSync(src).filter(n => existsSync(join(src, n, 'SKILL.md')))
  if (names.length === 0) return 'Skills: skipped (bundle contains no */SKILL.md)'

  const destRoot = join(dirname(settingsPath), 'skills')
  mkdirSync(destRoot, { recursive: true })

  const added: string[] = []
  const replaced: string[] = []
  for (const name of names) {
    const from = join(src, name)
    const to = join(destRoot, name)
    const marker = join(to, 'SKILL.md')
    if (!existsSync(marker)) {
      added.push(name)
    } else {
      // Byte comparison only. Do NOT use mtime to guess whether the difference
      // is a local edit or a newer shipped version: npm normalises every mtime
      // in a published tarball to 1985-10-26, so the bundled copy is ALWAYS
      // older than anything on disk and every ordinary upgrade would be
      // reported as clobbering a local edit. A local edit and an older shipped
      // version are indistinguishable from what we have, so the message says
      // what happened — replaced — and does not claim which it was.
      if (readFileSync(marker, 'utf8') === readFileSync(join(from, 'SKILL.md'), 'utf8')) continue
      replaced.push(name)
    }
    copyTree(from, to)
  }

  if (added.length === 0 && replaced.length === 0) {
    return `Skills: already current in ${destRoot} (${names.length})`
  }
  const parts: string[] = []
  if (added.length) parts.push(`added ${added.join(', ')}`)
  if (replaced.length) parts.push(`replaced ${replaced.join(', ')} (any local edits overwritten)`)
  return `Skills: ${parts.join('; ')} in ${destRoot}`
}

/**
 * Where the prompt hooks and the MCP entry go. User settings by default, from
 * any folder, and with `--global`: the folder map gates every hook, so a
 * user-level hook is safe everywhere, and every folder can be asked.
 * `--project` uses `<cwd>/.claude/settings.json` instead.
 */
function findSettingsPath(_flags: GlobalFlags, args: string[]): string {
  if (args.includes('--project')) return join(process.cwd(), '.claude', 'settings.json')
  return join(homedir(), '.claude', 'settings.json')
}

/**
 * Re-running init in a repo whose `.claude/settings.json` carries PLUR's hooks: remove them (user settings carry
 * them) and record the repo `on` in folders.yaml. Returns a status line, or null when nothing to migrate.
 * - Only PLUR's hooks are removed; MCP entry, user hooks and other settings stay. The `on` entry has no scope.
 * - A folder whose untrusted .plur.yaml requests scope/domain/remote gets no entry, so the trust question still asks.
 * - Existing or `off` map entries are kept; if the map cannot be written, the repo file is left alone too.
 * - Policy is read after this run's `.plur.yaml` is written. Failures report `FAILED (…)`, saying whether the map
 *   was already written.
 */
function migrateRepoHooks(flags: GlobalFlags, userPath: string): string | null {
  const folder = process.cwd()
  const repoPath = join(folder, '.claude', 'settings.json')
  // The same file under another spelling (a symlinked tmp or home, e.g.
  // /var vs /private/var on macOS) is user settings, never a repo to migrate.
  if (!existsSync(repoPath) || repoPath === userPath ||
      canonicalize(repoPath) === canonicalize(userPath)) return null
  const { settings, ok, raw, unreadable } = loadSettingsForWrite(repoPath)
  if (unreadable) return `left ${repoPath} alone: it cannot be read (${unreadable}); PLUR's hooks may be in both files`
  if (!ok) return `left ${repoPath} alone: it is not a JSON object`
  const shapeProblem = hooksShapeProblem(settings.hooks)
  if (shapeProblem) return `left ${repoPath} alone: ${shapeProblem}`
  if (!hasPlurHooks(settings)) return null

  const root = plurRoot(flags)
  const stillThere = `PLUR's hooks are still in ${repoPath} as well as in user settings`
  let recorded: string
  let mapWritten = false
  try {
    const target = canonicalize(folder)
    const policy = resolveFolderPolicy(folder, { root })
    if (policy.mode === 'off') {
      recorded = 'the folder map has it off, left as is'
    } else if (policy.reason === 'untrusted-plur-yaml') {
      // An `on` entry would count as a decision: the question that offers to
      // trust the .plur.yaml (and so keep its scope) would never run. Leave
      // the map alone. Since the owner decision of 2026-11-14 the folder is
      // already on without the file's settings, and the trust question rides
      // with the memories on the next prompt.
      const wanted = policy.requested?.scope ? ` for scope ${policy.requested.scope}` : ''
      recorded = `not recorded in the folder map: its .plur.yaml asks${wanted} and is not trusted, ` +
        'so memory stays on without its settings and the next prompt asks whether to trust it'
    } else if (loadFolderMap(root).folders.some(e => e.path === folder || canonicalize(e.path) === target)) {
      recorded = 'the folder map already has it, left as is'
    } else if (!repoHooksAreThisMachines(settings) || repoFileIsTracked(folder, repoPath) !== false) {
      // security audit 2026-11-06 (#1588): a hook a repository ships is not the user's decision; the folder question asks.
      // Only git's positive "untracked in this work tree" is evidence a local init wrote the file (not a checkout = unknown).
      recorded = 'not recorded in the folder map: its PLUR hooks may have come with the repository ' +
        '(they do not name this machine\'s own plur-hook, or the file is committed to git, or git cannot tell); ' +
        'the folder question asks on the next prompt'
    } else {
      setFolderEntry(root, folder, { mode: 'on' }, { configuredScopes: [] })
      mapWritten = true
      recorded = `recorded as on in ${folderMapPath(root)}`
    }
  } catch (err: unknown) {
    return `FAILED (could not record the folder in the folder map: ${(err as Error)?.message ?? err}) — ` +
      `${stillThere}; fix it and re-run \`plur init\``
  }

  const stripped = stripPlurHooks(settings)
  if (stripped.hooks && Object.keys(stripped.hooks).length === 0) delete stripped.hooks
  try {
    writeSettings(repoPath, stripped, raw)
  } catch (err: unknown) {
    const map = mapWritten
      ? `the folder was already recorded as on in ${folderMapPath(root)}, so re-running only moves the hooks`
      : 'the folder map was not changed'
    return `FAILED (${(err as Error)?.message ?? 'unknown error'}) — ${stillThere}; ${map}; ` +
      'fix it and re-run `plur init`'
  }
  return `moved PLUR's hooks from ${repoPath} to user settings (its MCP entry and other settings kept); ${recorded}`
}

function loadSettings(path: string): Settings {
  if (!existsSync(path)) return {}
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return {}
  }
}

/**
 * The write-intent twin of loadSettings: a caller that intends to WRITE must
 * not read an unparseable file as {}. settings.json holds the user's
 * permissions, env, other hooks and servers, and writing {} back would
 * clobber them. A missing file is a fresh install; a file that exists but
 * does not parse to an object is the user's damaged-but-recoverable data.
 */
function loadSettingsForWrite(path: string): { settings: Settings; ok: boolean; raw: string | null; unreadable?: string } {
  if (!existsSync(path)) return { settings: {}, ok: true, raw: null }
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (err) {
    return { settings: {}, ok: false, raw: null, unreadable: (err as NodeJS.ErrnoException).code ?? (err as Error).message }
  }
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { settings: parsed as Settings, ok: true, raw: text }
    }
  } catch { /* fall through to the refusal */ }
  return { settings: {}, ok: false, raw: text }
}

function settingsRefusal(path: string, unreadable?: string): string {
  if (unreadable) return `skipped — ${path} cannot be read (${unreadable}). Fix it, then re-run \`plur init\``
  return `skipped — ${path} exists but is not a JSON object; writing would discard your other settings (permissions, hooks, servers). Fix it by hand, then re-run \`plur init\``
}

/**
 * The refusal for a hooks section the merge helpers cannot walk (#1352,
 * #1897): `problem` from the shared hooksShapeProblem / flatHooksShapeProblem.
 * The hooks step is skipped and the file is never written.
 */
function hooksShapeRefusal(path: string, problem: string, harness: string, rerun: string, flat = false): string {
  return `skipped — in ${path}, ${problem}; ${hooksShapeExpectation(problem, harness, flat)}. Fix it by hand, then re-run \`${rerun}\``
}

function isPlurHook(entry: HookEntry): boolean {
  // PLUR's launcher (shim, npx fallback, or the Windows exec form) plus any
  // hook-* — see isPlurHookSpec.
  return (entry?.hooks ?? []).some(isPlurHookSpec)
}

/**
 * Is the repo settings file committed to git? An older local `plur init` wrote
 * `.claude/settings.json` as an untracked local file; a cloned repository can
 * only deliver files it commits. So a tracked file came with the repository,
 * and even a hook naming this home's own plur-hook (the path can be guessed)
 * is not the user's decision (security audit 2026-11-06). `false` only when git
 * positively reports the file untracked in a real work tree; `null` when that
 * cannot be told (no git, a folder that is not a repository such as an archive
 * or copied tree, git refusing it), which is no evidence the user wrote it.
 */
export function repoFileIsTracked(folder: string, file: string): boolean | null {
  return gitFileTracked(folder, file)
}

/** Every PLUR hook in `settings` is bound to this machine's own install (see isThisMachinesPlurHookSpec). */
function repoHooksAreThisMachines(settings: Settings): boolean {
  const specs = Object.values(settings.hooks ?? {}).flatMap(entries => (entries ?? []).flatMap(e => e?.hooks ?? []))
    .filter(isPlurHookSpec)
  return specs.length > 0 && specs.every(isThisMachinesPlurHookSpec)
}

function hasPlurHooks(settings: Settings): boolean {
  const hooks = settings.hooks ?? {}
  for (const entries of Object.values(hooks)) {
    if ((entries ?? []).some(isPlurHook)) return true
  }
  return false
}

/**
 * Remove PLUR's own hooks, hook by hook. An entry that also holds a user's
 * hook keeps it (with its matcher); only an entry left with no hooks is
 * dropped, so the user's hook is never deleted alongside a PLUR one.
 */
function stripPlurHooks(settings: Settings): Settings {
  const hooks = { ...(settings.hooks ?? {}) }
  for (const [event, entries] of Object.entries(hooks)) {
    const kept: HookEntry[] = []
    for (const e of entries ?? []) {
      if (!isPlurHook(e)) { kept.push(e); continue }
      const specs = (e.hooks ?? []).filter((h) => !isPlurHookSpec(h))
      if (specs.length > 0) kept.push({ ...e, hooks: specs })
    }
    if (kept.length > 0) {
      hooks[event] = kept
    } else {
      delete hooks[event]
    }
  }
  return { ...settings, hooks }
}

function mergeHooks(settings: Settings, hooksMap: Record<string, HookEntry[]>): Settings {
  // Strip old plur hooks first so init is idempotent (upgrade-safe)
  const clean = stripPlurHooks(settings)
  const hooks = { ...(clean.hooks ?? {}) }

  for (const [event, newEntries] of Object.entries(hooksMap)) {
    const existing = hooks[event] ?? []
    hooks[event] = [...existing, ...newEntries]
  }

  return { ...clean, hooks }
}

/**
 * Register the plur MCP server at user scope in `~/.claude.json` (what `claude mcp add --scope user` writes),
 * directly and keeping every other key. An entry in a file Claude Code never reads, `~/.claude/settings.json` or
 * `~/.claude/mcp.json` (older versions wrote both), is moved here unless one exists already, then removed. Changes are
 * backed up first; a file edited concurrently is left alone (writeWithBackup); an unparseable `~/.claude.json` is
 * refused. Nothing to change writes nothing.
 */
function installClaudeCodeMcp(settingsPath: string): { ok: boolean; status: string } {
  const old = [settingsPath, join(dirname(settingsPath), 'mcp.json')].flatMap(path => {
    const raw = existsSync(path) ? readFileSync(path, 'utf8') : null
    const { config, ok } = readConfigForWrite(path)
    const servers = ok ? config.mcpServers : undefined
    const entry = servers && typeof servers === 'object' && !Array.isArray(servers) ? (servers as Record<string, unknown>).plur : undefined
    return entry === undefined ? [] : [{ path, raw, config, servers: servers as Record<string, unknown>, entry }]
  })

  // Concurrent-save re-apply, BOM, symlink, non-object mcpServers, backup pruning: see core.
  const r = registerClaudeUserMcp({
    userPath: claudeCodeUserConfigPath(),
    entry: () => buildMcpServerEntry() as unknown as Record<string, unknown>,
    heal: (config) => healPlurMcpEntry(config),
    legacyEntry: old[0]?.entry,
    legacyPath: old[0]?.path,
  })
  let status = r.message
  // An old entry stays until the new one is in place.
  if (r.ok) for (const { path, raw, config, servers } of old) {
    const { plur: _moved, ...rest } = servers
    const next: Record<string, unknown> = { ...config, mcpServers: rest }
    if (Object.keys(rest).length === 0) delete next.mcpServers
    try {
      const backup = writeWithBackup(path, JSON.stringify(next, null, 2) + '\n', raw)
      status += `; removed the unused entry from ${path}${backup ? ` (backup: ${backup})` : ''}`
    } catch (err) {
      status += `; could not remove the unused entry from ${path} (${(err as Error).message}) — Claude Code ignores it, remove it by hand`
    }
  }
  return { ok: r.ok, status }
}

/**
 * Register the plur MCP server in Claude Desktop's config file (if present
 * or if --desktop is forced). Returns a status string for the report.
 */
function installDesktopMcp(args: string[]): string {
  if (args.includes('--no-desktop')) return 'skipped (--no-desktop)'

  const desktopPath = claudeDesktopConfigPath()
  const forceDesktop = args.includes('--desktop')

  if (!existsSync(desktopPath) && !forceDesktop) {
    return 'not installed (Claude Desktop not detected — pass --desktop to force)'
  }

  const { config, ok } = readConfigForWrite(desktopPath)
  if (!ok) {
    return `skipped — ${desktopPath} exists but is not valid JSON; writing would discard your other MCP servers. Fix it by hand, then re-run \`plur init\``
  }
  if (hasPlurMcp(config)) {
    // "Exists" is not "correct": heal an @latest/stale-pin npx entry init
    // itself wrote, or the npx cache race stays armed through every re-run.
    const healed = healPlurMcpEntry(config)
    if (healed) {
      writeConfig(desktopPath, config)
      return `${healed} in ${desktopPath}`
    }
    return `already registered in ${desktopPath}`
  }

  mergePlurMcp(config)
  writeConfig(desktopPath, config)
  return `registered in ${desktopPath}`
}

/** What `plur init --cursor` adds to a project's .gitignore: the rule files the hooks rewrite. */
export const CURSOR_GITIGNORE_LINES = ['.cursor/rules/plur-context.mdc', '.cursor/rules/plur-reminder.mdc']

function shouldSetupCursor(args: string[], cwd: string = process.cwd()): boolean {
  if (args.includes('--no-cursor')) return false
  if (args.includes('--cursor')) return true
  return existsSync(join(cwd, '.cursor'))
}

function installCursor(cmd: string, root: string): string {
  const mcpPath = cursorProjectMcpConfigPath()
  const hooksPath = cursorProjectHooksConfigPath()
  const rulesPath = cursorRulesPath()

  // security audit 2026-11-06: a symlink the project ships under .cursor skips the whole leg.
  const project = process.cwd()
  const linked = [mcpPath, hooksPath, rulesPath].map(p => unsafeComponentUnder(project, p)).find(Boolean)
  if (linked) {
    return `Cursor: skipped — ${linked} is a symlink or not a regular file/directory; ` +
      `PLUR does not write through links a project ships. Replace it with a real one, then re-run \`plur init --cursor\``
  }

  // Same refusal as the hooks leg below: an unparseable file must not be
  // "read as {}" and written back.
  const { config: mcpConfig, ok: mcpParses } = readConfigForWrite(mcpPath)
  const mcpAlready = hasPlurMcp(mcpConfig)
  let mcpStatus: string
  if (!mcpParses) {
    mcpStatus = `skipped — ${mcpPath} exists but is not valid JSON; writing would discard your other MCP servers. Fix it by hand, then re-run \`plur init --cursor\``
  } else if (!mcpAlready) {
    mergePlurMcp(mcpConfig, { env: { PLUR_TOOL_PROFILE: 'cursor' } })
    writeConfig(mcpPath, mcpConfig)
    mcpStatus = 'registered'
  } else {
    // A pre-existing "plur" entry (hand-added, or copied from a
    // .claude/settings.json config) may lack the cursor tool-profile env:
    // hasPlurMcp only checks that the entry EXISTS. Without the env Cursor would
    // run PLUR in the full tool profile while init reported "already
    // registered". Heal the npx pin and patch the env in when it's missing or
    // wrong.
    const healed = healPlurMcpEntry(mcpConfig, { env: { PLUR_TOOL_PROFILE: 'cursor' } })
    const servers = (mcpConfig.mcpServers ?? {}) as Record<string, { env?: Record<string, string> }>
    const existing = servers.plur
    if (existing?.env?.PLUR_TOOL_PROFILE !== 'cursor') {
      servers.plur = { ...existing, env: { ...(existing?.env ?? {}), PLUR_TOOL_PROFILE: 'cursor' } }
      mcpConfig.mcpServers = servers
      writeConfig(mcpPath, mcpConfig)
      mcpStatus = healed
        ? `${healed} (and set PLUR_TOOL_PROFILE=cursor)`
        : 'patched (added missing PLUR_TOOL_PROFILE=cursor to an existing entry)'
    } else if (healed) {
      writeConfig(mcpPath, mcpConfig)
      mcpStatus = healed
    } else {
      mcpStatus = 'already registered'
    }
  }

  // readCursorHooksConfig treats unparseable JSON as an empty config — a
  // safe default for READING, but writing that empty config back below would
  // silently destroy a user's hand-edited-but-malformed hooks.json (including
  // any non-plur entries in it). Detect the malformed case here and refuse to
  // touch the file instead.
  let hooksStatus: string
  const hooksFileExists = existsSync(hooksPath)
  let hooksFileUsable = true
  let hooksShape: string | null = null
  if (hooksFileExists) {
    // Parse AND shape: valid-JSON-wrong-shape ([...], "text", 42) flattens to
    // an empty config and the write-back would destroy the user's file just as
    // surely as a parse error.
    try {
      const parsed: unknown = JSON.parse(readFileSync(hooksPath, 'utf8'))
      hooksFileUsable = !!parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      // A `hooks` section the merge cannot walk is skipped the same way (#1897).
      if (hooksFileUsable) hooksShape = flatHooksShapeProblem((parsed as Record<string, unknown>).hooks)
    } catch { hooksFileUsable = false }
  }
  if (hooksFileExists && !hooksFileUsable) {
    hooksStatus = `skipped — ${hooksPath} exists but is not a JSON object; fix it by hand, then re-run \`plur init --cursor\``
  } else if (hooksShape) {
    hooksStatus = hooksShapeRefusal(hooksPath, hooksShape, 'Cursor', 'plur init --cursor', true)
  } else {
    const hooksConfig = readCursorHooksConfig(hooksPath)
    const hadHooks = hasPlurCursorHooks(hooksConfig)
    const merged = mergeCursorHooks(hooksConfig, buildCursorHooks(cmd))
    const [before, after] = [JSON.stringify(hooksConfig), JSON.stringify(merged)]
    recordHookInstall('cursor', root, before !== after, () => { if (before !== after) writeCursorHooksConfig(hooksPath, merged) })
    hooksStatus = hooksStatusFor(before, after, hadHooks)
  }

  mkdirSync(dirname(rulesPath), { recursive: true })
  // An existing rule file is replaced only when it is, whitespace aside, a
  // text PLUR shipped. One the user edited is kept as it is and backed up, and
  // the status line says the memory line is missing.
  const existingRule = existsSync(rulesPath) ? readFileSync(rulesPath, 'utf8') : null
  let ruleStatus: string
  if (existingRule === null) {
    try {
      writeFileSync(rulesPath, CURSOR_RULE_CONTENT, { flag: 'wx' })
      ruleStatus = 'created'
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      ruleStatus = 'not written: it was created while PLUR was updating it — run again'
    }
  } else if (hasStandaloneMarker(existingRule, PLUR_INSTRUCTIONS_MARKER)) {
    ruleStatus = 'already present'
  } else if (isShippedText(existingRule, SHIPPED_CURSOR_RULES)) {
    const content = existingRule.includes('\r\n') ? CURSOR_RULE_CONTENT.replace(/\n/g, '\r\n') : CURSOR_RULE_CONTENT
    try {
      ruleStatus = `upgraded (backup: ${writeWithBackup(rulesPath, content, existingRule)})`
    } catch (err) {
      if ((err as { code?: string }).code !== 'PLUR_REFUSED') throw err
      ruleStatus = `not written: ${(err as Error).message}`
    }
  } else {
    ruleStatus = `kept as you edited it (backup: ${backupFile(rulesPath, { once: true })}); it lacks the newer instructions — ` +
      `delete it and re-run \`plur init --cursor\` to get them`
  }

  // The dynamic context and reminder rules (plur-context.mdc, plur-reminder.mdc)
  // are rewritten every session by hook-cursor-session-start.ts/
  // hook-cursor-post-tool.ts and may contain recalled engram content —
  // project-specific, regenerated, not something to commit. gitignore both
  // so they don't show up as untracked-file surprises in `git status` after
  // the first session.
  const gitignorePath = join(project, '.gitignore')
  const gitignoreLines = CURSOR_GITIGNORE_LINES
  let gitignoreStatus = `gitignored ${gitignoreLines.join(', ')}`
  // security audit 2026-11-06: a project-shipped .gitignore symlink is never followed.
  if (!unsafeComponentUnder(project, gitignorePath)) {
    const originalGitignoreContent = existsSync(gitignorePath) ? readFileSync(gitignorePath, 'utf8') : ''
    let gitignoreContent = originalGitignoreContent
    for (const line of gitignoreLines) {
      if (!gitignoreContent.includes(line)) {
        gitignoreContent = gitignoreContent.trimEnd() + `\n${line}\n`
      }
    }
    if (gitignoreContent !== originalGitignoreContent) {
      writeFileSync(gitignorePath, gitignoreContent)
    }
  } else {
    gitignoreStatus = `.gitignore not updated: ${gitignorePath} is a symlink or not a regular file`
  }

  return `Cursor: MCP ${mcpStatus} (${mcpPath}); ` +
    `hooks ${hooksStatus} (${hooksPath}); ` +
    `rule ${ruleStatus} (${rulesPath}); ` +
    gitignoreStatus
}

// ── Claude Code ─────────────────────────────────────────────────────────────

/**
 * Claude Code is set up when it is asked for (`--claude`, or the placement
 * flags `--global` and `--project`) or found: its files in the home folder or
 * a `claude` that answers. Otherwise init writes nothing of it (#1796).
 */
function shouldSetupClaude(args: string[]): boolean {
  if (args.includes('--no-claude')) return false
  if (['--claude', '--global', '--project'].some(f => args.includes(f))) return true
  return existsSync(join(homedir(), '.claude')) || existsSync(claudeCodeUserConfigPath()) || claudeVersionOutput() !== null
}

// ── Codex ───────────────────────────────────────────────────────────────────

function shouldSetupCodex(args: string[], env: NodeJS.ProcessEnv = process.env): boolean {
  if (args.includes('--no-codex')) return false
  if (args.includes('--codex')) return true
  return existsSync(codexHome(env))
}

/**
 * Run the `codex` CLI found by resolveCodexBinary: a codex on PATH — on
 * Windows npm's `codex.cmd`, run through cmd.exe, never the extensionless sh
 * shim — else the Codex app's bundled binary. With neither, the bare name, so
 * the caller still gets its ENOENT.
 */
function runCodex(bin: CodexBinary | null, args: string[], opts: ExecFileSyncOptions): string {
  const spec = bin ? spawnResolved(bin.path, args) : { file: 'codex', args }
  return String(execFileSync(spec.file, spec.args, {
    ...opts, ...('windowsVerbatimArguments' in spec && spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  }))
}

function installCodexMcp(root: string, keepLaunch: boolean): string {
  const entry = buildMcpServerEntry()
  const bin = resolveCodexBinary()
  const used = bin ? `${bin.path}${bin.source === 'app' ? ', the Codex app\'s binary' : ''}` : 'codex'

  // Existing tables are edited in place: remove/add would lose env and policy.
  const updated = updateCodexRegistration({ root, version: CLI_VERSION, replacement: entry, keepLaunch })
  if (updated.status !== 'absent') return updated.message

  let listed = ''
  try {
    listed = runCodex(bin, ['mcp', 'list'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000,
    })
  } catch (err: unknown) {
    const code = (err as { code?: string }).code
    if (code === 'ENOENT') {
      return 'skipped — no `codex` on PATH and no Codex app binary under ' +
        `${join(codexHome(), 'packages', 'app-server-daemon', 'releases')}. Install Codex, then re-run \`plur init --codex\`, ` +
        `or add this to ${codexConfigTomlPath()} by hand:\n${codexTomlSnippet(entry)}`
    }
    // `mcp list` can fail for reasons that don't block `mcp add` (an
    // unrelated broken server entry, for one). Fall through and try to add.
  }

  if (/(^|\s)plur(\s|$)/m.test(listed)) {
    return 'already registered outside the user config; preserved — run `plur doctor --codex` to verify the user registration'
  }

  try {
    const args = ['mcp', 'add', 'plur']
    if (entry.env) for (const [k, v] of Object.entries(entry.env)) args.push('--env', `${k}=${v}`)
    args.push('--', entry.command, ...entry.args)
    runCodex(bin, args, { stdio: ['ignore', 'ignore', 'pipe'], timeout: 15_000 })
    const forwarding = updateCodexRegistration({ root, version: CLI_VERSION })
    return `registered via \`codex mcp add\` (${used})` + (forwarding.status === 'updated' ? '; token variable forwarding configured' : '')
  } catch (err: unknown) {
    const stderr = String((err as { stderr?: Buffer }).stderr ?? '').trim()
    return `FAILED (${stderr || (err as Error).message}) — add it by hand to ${codexConfigTomlPath()}:\n` +
      codexTomlSnippet(entry)
  }
}

function installCodex(cmd: string, root: string, keepLaunch: boolean, project: boolean, env: NodeJS.ProcessEnv = process.env): string {
  const hooksPath = codexHooksConfigPath(env)

  // Same refusal as the Cursor path: readCodexHooksConfig() treats
  // unparseable JSON as empty (a safe default for READING), but writing that
  // back would destroy a hand-edited-but-malformed hooks.json along with any
  // non-plur entries in it.
  let hooksStatus: string
  let hooksWritten = false
  const exists = existsSync(hooksPath)
  // Parse AND shape check: `12345`, `"text"` and `[...]` are valid JSON that
  // readCodexHooksConfig flattens to an empty config — writing that back would
  // destroy whatever the user had, while a parse-only guard waves it through.
  // Wrong shape gets the same refusal as wrong syntax.
  let usable = true
  let shape: string | null = null
  if (exists) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(hooksPath, 'utf8'))
      usable = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      // A `hooks` section the merge cannot walk is skipped the same way (#1897).
      if (usable) shape = hooksShapeProblem((parsed as Record<string, unknown>).hooks)
    } catch { usable = false }
  }
  if (exists && !usable) {
    hooksStatus = `skipped — ${hooksPath} exists but is not a JSON object; fix it by hand, then re-run \`plur init --codex\``
  } else if (shape) {
    hooksStatus = hooksShapeRefusal(hooksPath, shape, 'Codex', 'plur init --codex')
  } else {
    const existing = readCodexHooksConfig(hooksPath)
    const had = hasPlurCodexHooks(existing)
    const merged = mergeCodexHooks(existing, buildCodexHooks(cmd))
    const [before, after] = [JSON.stringify(existing), JSON.stringify(merged)]
    recordHookInstall('codex', root, before !== after, () => { if (before !== after) writeCodexHooksConfig(hooksPath, merged) })
    hooksStatus = hooksStatusFor(before, after, had)
    hooksWritten = true
  }

  const mcpStatus = installCodexMcp(root, keepLaunch)
  const agentsStatus = installAgentsMd(project, join(codexHome(env), 'AGENTS.md'))

  return [
    `Codex: hooks ${hooksStatus} (${hooksPath})`,
    `  MCP server: ${mcpStatus}`,
    `  AGENTS.md:  ${agentsStatus}`,
    ...(hooksWritten ? [CODEX_TRUST_NOTICE] : []),
  ].join('\n')
}

/**
 * Codex refuses to run a non-managed hook until it is reviewed, and in `codex exec` an untrusted hook is skipped
 * silently (no output, exit 0). Neither project trust_level nor a hand-written trusted_hash pre-trusts it, so the
 * user must do it once — which is why the Codex install report does not end on "restart Codex".
 */
const CODEX_TRUST_NOTICE =
  '  ⚠ ONE MANUAL STEP: Codex will not run these hooks until you trust them.\n' +
  '    Open Codex, run /hooks, and trust the PLUR entries. Until you do, they are\n' +
  '    skipped SILENTLY — no warning, no error, memory simply never loads.'

/**
 * The AGENTS.md section: in `userFile` by default, in the current folder only
 * with `--project` (#1501). The user file is harness-specific. Codex reads
 * ~/.codex/AGENTS.md; agy walks up from the workspace and never looks there (null), so
 * without `--project` nothing is written for it and the line says how to add it.
 */
function installAgentsMd(project: boolean, userFile: string | null): string {
  if (project) return writePlurSection(join(process.cwd(), 'AGENTS.md'), AGENTS_MD_SECTION, '# AGENTS.md', { confineTo: process.cwd() })
  if (userFile) return writePlurSection(userFile, AGENTS_MD_SECTION, '# AGENTS.md')
  return 'not written (Antigravity reads it from the project only; `plur init --project --antigravity` adds it there)'
}

// ── Antigravity CLI (agy) ───────────────────────────────────────────────────

function shouldSetupAntigravity(args: string[]): boolean {
  if (args.includes('--no-antigravity')) return false
  if (args.includes('--antigravity') || args.includes('--agy')) return true
  // Detect the CLI's own state dir, not just ~/.gemini — the Gemini CLI also
  // creates ~/.gemini, and installing agy hooks for a user who only ran the
  // gemini binary would configure a harness they don't have.
  return existsSync(join(homedir(), '.gemini', 'antigravity-cli'))
}

/**
 * Wire PLUR into Antigravity CLI: hooks + MCP server + rules, all in the
 * GLOBAL config dir (~/.gemini/config/). Global deliberately — workspace
 * `.agents/hooks.json` discovery does not load in `--print` mode, while the
 * global file loads immediately, and global matches how PLUR installs
 * everywhere else (one store, every project).
 *
 * No trust step, unlike Codex: agy runs configured hooks on first invocation,
 * so the install report can honestly end at "restart agy".
 */
function installAntigravity(cmd: string, project: boolean): string {
  const hooksPath = agyHooksConfigPath()

  // Same malformed-file refusal as the Cursor and Codex paths: reading treats
  // unparseable JSON as empty, but WRITING that back would destroy a user's
  // hand-edited-but-broken hooks.json along with every non-plur hook set in it.
  let hooksStatus: string
  const exists = existsSync(hooksPath)
  // Same parse-AND-shape refusal as the Codex leg.
  let usable = true
  if (exists) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(hooksPath, 'utf8'))
      usable = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    } catch { usable = false }
  }
  if (exists && !usable) {
    hooksStatus = `skipped — ${hooksPath} exists but is not a JSON object; fix it by hand, then re-run \`plur init --antigravity\``
  } else {
    const existing = readAgyHooksConfig(hooksPath)
    const had = hasPlurAgyHooks(existing)
    const merged = mergeAgyHooks(existing, buildAgyHookSet(cmd))
    const [before, after] = [JSON.stringify(existing), JSON.stringify(merged)]
    if (before !== after) writeAgyHooksConfig(hooksPath, merged)
    hooksStatus = had ? hooksStatusFor(before, after, had) : `installed (hook set "${AGY_HOOK_SET_NAME}")`
  }

  // MCP: agy's mcp_config.json uses the same { mcpServers: {...} } shape as
  // Claude Desktop, so the shared helpers apply unchanged. agy's docs say env
  // vars must be declared explicitly in the entry — buildMcpServerEntry's
  // shim needs none, so the default entry is sufficient.
  const mcpPath = agyMcpConfigPath()
  // Same refusal as the hooks leg above: a file that exists but does not
  // parse is the user's damaged-but-recoverable data, not an empty config.
  const { config: mcpConfig, ok: mcpParses } = readConfigForWrite(mcpPath)
  let mcpStatus: string
  if (!mcpParses) {
    mcpStatus = `skipped — ${mcpPath} exists but is not valid JSON; writing would discard your other MCP servers. Fix it by hand, then re-run \`plur init --antigravity\``
  } else if (hasPlurMcp(mcpConfig)) {
    const healed = healPlurMcpEntry(mcpConfig)
    if (healed) {
      writeConfig(mcpPath, mcpConfig)
      mcpStatus = healed
    } else {
      mcpStatus = 'already registered'
    }
  } else {
    mergePlurMcp(mcpConfig)
    writeConfig(mcpPath, mcpConfig)
    mcpStatus = 'registered'
  }

  // Rules: agy loads AGENTS.md via directory walk-up, the same file the Codex
  // leg writes with --project, so both harnesses share one instruction block.
  const agentsStatus = installAgentsMd(project, null)

  return [
    `Antigravity: hooks ${hooksStatus} (${hooksPath})`,
    `  MCP server: ${mcpStatus} (${mcpPath})`,
    `  AGENTS.md:  ${agentsStatus}`,
    '  No trust step needed — agy runs configured hooks on first invocation. Restart agy to pick this up.',
  ].join('\n')
}

// ── opencode ─────────────────────────────────────────────────────────────

function shouldSetupOpencode(args: string[]): boolean {
  // Auto-detected like --cursor/--codex/--antigravity. opencode resolves a
  // bare plugin name from npm with no error on a miss, so this relies on
  // @plur-ai/opencode being published.
  if (args.includes('--no-opencode')) return false
  if (args.includes('--opencode')) return true
  return existsSync(opencodeConfigDir())
}

/**
 * Wire PLUR into opencode by writing both layers into its config (`writeOpencodeConfig`, opencode-config.ts):
 * `plugin: ["@plur-ai/opencode"]` (automatic recall/learning) and `mcp.plur` (explicit tools), the latter pinned to
 * CLI_VERSION because an unpinned npx spec races the cache rewrite on every publish.
 */
function installOpencode(cliVersion: string, autoDetected: boolean, upgradePlugin = true): string {
  const configPath = opencodeConfigPath()
  const result = writeOpencodeConfig(configPath, cliVersion, { upgradePlugin })

  if (!result.ok) {
    // Same refusal shape as every other host leg: a config PLUR cannot safely
    // merge into — it does not parse, has duplicate keys, its top level parses
    // but is not a plain object (e.g. a top-level array — valid JSON, wrong
    // shape), or an existing `plugin`/`mcp` field is already the wrong shape to
    // extend — must never be coerced to {}/[] and written back over.
    return `Opencode: skipped — ${configPath} exists but PLUR could not safely write into it ` +
      '(invalid or ambiguous JSONC, or a ' +
      'valid JSON document whose top level, or existing `plugin`/`mcp` field, is not the ' +
      `expected shape); add the entries by hand, then re-run \`plur init --opencode\`:\n` +
      `    "plugin": ["@plur-ai/opencode"]\n` +
      `    "mcp": { "plur": { "type": "local", "command": ${JSON.stringify(opencodeMcpCommand(cliVersion))}, "enabled": true } }`
  }

  const status = result.created ? 'created' : result.changed ? 'updated' : 'already up to date'
  // The opencode config is global even on a project-scoped run, and the leg
  // runs whenever opencode's config directory exists, so say both.
  const pinNote = upgradePlugin ? '' : '; existing plugin pin kept (--keep-opencode-plugin)'
  const scope = autoDetected
    ? 'auto-detected; global, applies to every opencode project; pass --no-opencode to skip'
    : 'global, applies to every opencode project'
  return `Opencode: config ${status} (${configPath}) (${scope}${pinNote})${opencodeMcpNote(result)}`
}

/** PLUR backups kept beside a Claude Code settings file, as for ~/.claude.json. */
const SETTINGS_BACKUPS = 3

/**
 * Replace a Claude Code settings file: a temp file renamed over it (through a
 * symlink to its target), with the previous version kept beside it, so a run
 * that dies midway leaves the old file whole (#1501). `expected` is the text
 * the edit is based on: a file changed since is refused, as is a hard link.
 */
function writeSettings(path: string, settings: Settings, expected: string | null): void {
  mkdirSync(dirname(path), { recursive: true })
  if (writeWithBackup(path, JSON.stringify(settings, null, 2) + '\n', expected) !== null) pruneBackups(realpathSync(path), SETTINGS_BACKUPS)
}

/**
 * Put `hooksMap` into one Claude Code settings file and return the status init
 * prints. A file PLUR cannot merge into is refused untouched: merging into the
 * {} a broken file reads as would destroy every other setting. A file that
 * already holds these hooks is not written. `also` may change other keys.
 */
function installClaudeHooks(
  path: string, hooksMap: Record<string, HookEntry[]>, root: string, also?: (settings: Settings) => void,
): { status: string; ok: boolean } {
  const { settings: loaded, ok, raw, unreadable } = loadSettingsForWrite(path)
  if (!ok) return { status: settingsRefusal(path, unreadable), ok: false }
  const shape = hooksShapeProblem(loaded.hooks)
  if (shape) return { status: hooksShapeRefusal(path, shape, 'Claude Code', 'plur init'), ok: false }
  const hadHooks = hasPlurHooks(loaded)
  const before = JSON.stringify(loaded)
  const hooksBefore = JSON.stringify(loaded.hooks ?? {})
  const merged = mergeHooks(loaded, hooksMap)
  const hooksAfter = JSON.stringify(merged.hooks ?? {})
  also?.(merged)
  let refused: string | null = null
  try {
    recordHookInstall('claude', root, hooksBefore !== hooksAfter, () => {
      if (JSON.stringify(merged) === before) return
      try { writeSettings(path, merged, raw) } catch (err) {
        if ((err as { code?: string }).code === 'PLUR_REFUSED') refused = (err as Error).message
        throw err
      }
    })
  } catch (err) {
    if (refused === null) throw err
    return { status: `skipped — ${path} was not changed (${refused})`, ok: false }
  }
  return { status: hooksStatusFor(hooksBefore, hooksAfter, hadHooks), ok: true }
}

// ── Telemetry opt-in prompt ─────────────────────────────────────────────────
// Asks the user once during `plur init` whether to enable anonymous usage stats.
// Resolution rules (mirrors telemetry.ts — env var still overrides this):
//   - Interactive TTY + no existing config → ask the question
//   - Non-interactive (CI, pipe, --no-prompt) → write enabled:false silently
//   - Config already present → skip (never nag a returning user)

function telemetryConfigPath(): string {
  return join(homedir(), '.plur', 'telemetry.json')
}

function writeTelemetryConfig(enabled: boolean, configPath?: string): void {
  const target = configPath ?? telemetryConfigPath()
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, JSON.stringify({ enabled }, null, 2) + '\n')
}

/**
 * Prompt for telemetry opt-in during `plur init`.
 *
 * Returns 'opted-in' | 'opted-out' | 'already-configured' | 'non-interactive'.
 * Exported for testing with injectable config path.
 */
export async function promptTelemetryOptIn(opts: {
  configPath?: string
  noPrompt?: boolean
  env?: NodeJS.ProcessEnv
  input?: NodeJS.ReadableStream & { isTTY?: boolean }
  output?: NodeJS.WritableStream & { isTTY?: boolean }
} = {}): Promise<'opted-in' | 'opted-out' | 'already-configured' | 'non-interactive'> {
  const configPath = opts.configPath ?? telemetryConfigPath()
  const env = opts.env ?? process.env
  const input = opts.input ?? process.stdin
  const output = opts.output ?? process.stdout

  // Skip if config already exists — we only ask once.
  if (existsSync(configPath)) return 'already-configured'

  // Never write config when the env var is already explicit — env wins at
  // runtime, so persisting a contradictory file here would both mislead
  // (`telemetry.json` disagreeing with the active setting) and burn the
  // one-time prompt, leaving the user never asked once the var is unset.
  if (env.PLUR_TELEMETRY) return 'already-configured'

  // Non-interactive: CI, piped input, or --no-prompt flag → default off, never prompt.
  const isInteractive = Boolean(input.isTTY && output.isTTY)
  if (!isInteractive || opts.noPrompt || env.CI) {
    writeTelemetryConfig(false, configPath)
    return 'non-interactive'
  }

  return new Promise((resolve) => {
    const rl = createInterface({ input, output })
    // `rl.close()` fires the 'close' handler synchronously, so both sites race
    // to settle the same promise. Guard explicitly rather than inferring
    // settled-ness from the config file existing on disk.
    let settled = false
    const settle = (
      result: 'opted-in' | 'opted-out' | 'non-interactive',
      enabled: boolean,
    ) => {
      if (settled) return
      settled = true
      writeTelemetryConfig(enabled, configPath)
      resolve(result)
    }

    rl.question(
      '\nEnable anonymous usage statistics? (helps us improve PLUR — no code, no keys) [y/N] ',
      (answer) => {
        const normalized = answer.trim().toLowerCase()
        const yes = normalized === 'y' || normalized === 'yes'
        settle(yes ? 'opted-in' : 'opted-out', yes)
        rl.close()
      },
    )
    // Handle non-TTY / closed stdin gracefully — no answer given, so default off.
    rl.on('close', () => settle('non-interactive', false))
  })
}

// ── Identity prompt ─────────────────────────────────────────────────────────
// Asks once who memories are attributed to, with the telemetry prompt's rules (ask once, never nag, never block a
// script). Unanswered defaults to the `unidentified` marker. Never fall back to the OS account name: that would put
// a real name into shared records without a choice.

/**
 * Prompt for an identity during `plur init`.
 *
 * Returns what happened, so `init` can print a matching line. Exported for
 * testing with injected streams.
 */
export async function promptIdentity(opts: {
  current?: { identity: string; stated: boolean }
  setIdentity?: (value: string) => void
  noPrompt?: boolean
  env?: NodeJS.ProcessEnv
  input?: NodeJS.ReadableStream & { isTTY?: boolean }
  output?: NodeJS.WritableStream & { isTTY?: boolean }
} = {}): Promise<'set' | 'skipped' | 'already-set' | 'non-interactive'> {
  const env = opts.env ?? process.env
  const input = opts.input ?? process.stdin
  const output = opts.output ?? process.stdout

  // Never nag somebody who has already decided.
  if (opts.current?.stated) return 'already-set'

  const isInteractive = Boolean(input.isTTY && output.isTTY)
  if (!isInteractive || opts.noPrompt || env.CI) return 'non-interactive'

  return new Promise((resolve) => {
    const rl = createInterface({ input, output })
    let settled = false
    const settle = (result: 'set' | 'skipped' | 'non-interactive') => {
      if (settled) return
      settled = true
      resolve(result)
    }

    rl.question(
      '\nWho should your memories be attributed to?'
      + '\n  Any address: a name like local:alex, an email, or a Decentralized Identifier.'
      + '\n  Leave blank to stay unidentified — you can set it later with `plur identity`.'
      + '\n> ',
      (answer) => {
        const value = answer.trim()
        if (value) {
          try {
            opts.setIdentity?.(value)
            settle('set')
          } catch {
            // A failed write must not fail `init`. The user can retry with
            // `plur identity`, and staying unidentified is a working state.
            settle('skipped')
          }
        } else {
          settle('skipped')
        }
        rl.close()
      },
    )
    rl.on('close', () => settle('non-interactive'))
  })
}

/** Why the embedding library is not wanted here, or null. */
function embedderSkip(args: string[], flags: GlobalFlags): string | null {
  if (args.includes('--no-embedder')) return '--no-embedder'
  if (/^(?:1|true|yes|on)$/i.test((process.env.PLUR_DISABLE_EMBEDDINGS ?? '').trim())) return 'PLUR_DISABLE_EMBEDDINGS'
  return readConfig(join(plurRoot(flags), 'config.yaml')).config.embeddings?.enabled === false ? 'embeddings are off in config.yaml' : null
}

function hooksStatusFor(before: string, after: string, hadHooks: boolean): string {
  if (!hadHooks) return 'installed'
  return before === after ? 'already up to date' : 'upgraded'
}

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const noPrompt = args.includes('--no-prompt')
  const project = args.includes('--project')

  // Write project config if --domain or --scope provided. First, so a failure
  // leaves nothing half-installed, and before the settings legs: the repo
  // migration below decides on the policy this folder will have after this
  // run, so a new --scope in a repo with project-placed hooks is asked about,
  // as in a fresh repo, instead of being hidden behind an `on` entry recorded
  // from the old state.
  const projectConfigPath = installProjectConfig(args)
  const claude = shouldSetupClaude(args)
  if (project || shouldSetupCursor(args)) recordInitProject(process.cwd())

  // Install local hook shim FIRST — hook commands depend on it
  const shim = installHookBinary()
  // Fallback PINNED, never floating: an unpinned spec re-resolves on every
  // publish and races the npx cache rewrite that SIGKILLs whatever pages in a
  // native binary mid-rewrite.
  // darwin/linux: the shim path, quoted when the shell would read it otherwise.
  const npxCmd = `npx -y @plur-ai/cli@${CLI_VERSION}` // fallback if shim failed
  const cmd = shim.shimPath ? hookCommandPrefix(shim.shimPath) : npxCmd
  const win32 = platform() === 'win32'

  // On Windows no hook relies on shell quoting. Claude Code gets the exec form
  // (node + CLI js entry + subcommand, no shell); Codex, Cursor and Antigravity
  // get one unquoted forward-slash string (8.3 short path when the path has
  // whitespace; a reported per-editor fallback otherwise).
  let shortPathMemo: string | null | undefined
  const shortPath = (p: string): string | null => {
    if (shortPathMemo === undefined) shortPathMemo = resolveShortPath(p)
    return shortPathMemo
  }
  const stringHookCmd = (host: StringHookHost): string =>
    win32 && shim.shimPath ? windowsHookCommand(shim.shimPath, host, shortPath).command : cmd
  // Exec form needs Claude Code >= 2.1.139 (CLAUDE_EXEC_FORM_MIN); gate on
  // `claude --version` when it can be read — see useClaudeExecForm for the
  // unknown-version rule. The string form uses PowerShell's fallback when no
  // short name exists, as for Codex.
  const claudeString = claude && win32 && shim.shimPath ? windowsHookCommand(shim.shimPath, 'codex', shortPath) : null
  const claudeExecForm = claudeString ? useClaudeExecForm(claudeVersionOutput(), claudeString.fallback) : true
  const hookLaunch: HookLaunch = (sub, ...extra) => claudeHookSpec({
    plat: platform(),
    shellCmd: cmd,
    node: process.execPath,
    cliEntry: shim.shimPath ? resolveCliEntrypoint() : null,
    execForm: claudeExecForm,
    stringCmd: claudeString?.command,
  }, sub, ...extra)

  // Install local MCP shim (see "MCP shim" above)
  const mcpShim = installMcpBinary()

  const PLUR_HOOKS_ENFORCEMENT = buildEnforcementHooks(hookLaunch)
  const PLUR_HOOKS_INJECTION = buildInjectionHooks(hookLaunch)

  const injectionPath = findSettingsPath(flags, args)
  const enforcementPath = join(homedir(), '.claude', 'settings.json')
  // The same file under another spelling (a symlinked HOME) is one file (#1442).
  const samePath = canonicalize(injectionPath) === canonicalize(enforcementPath)

  let injectionHooksStatus = ''
  let enforcementHooksStatus = ''
  let repoMigration: string | null = null

  if (!claude) {
    // Nothing of Claude Code is written.
  } else if (samePath) {
    // Single file — combined enforcement + injection hooks. The MCP server is
    // not registered here: Claude Code does not read MCP servers from
    // settings.json (installClaudeCodeMcp writes ~/.claude.json).
    const r = installClaudeHooks(enforcementPath, mergeHookMaps(PLUR_HOOKS_ENFORCEMENT, PLUR_HOOKS_INJECTION), plurRoot(flags))
    injectionHooksStatus = r.status
    enforcementHooksStatus = r.status
    // Only once user settings carry the hooks: a repo with project-placed
    // hooks hands its PLUR hooks over, so none runs twice. Contained like the
    // other legs: a failure here (a read-only repo file) is reported, and init
    // still does the rest.
    if (r.ok) {
      try {
        repoMigration = migrateRepoHooks(flags, enforcementPath)
      } catch (err: unknown) {
        repoMigration = `FAILED (${(err as Error)?.message ?? 'unknown error'}) — PLUR's hooks are still in ` +
          `${join(process.cwd(), '.claude', 'settings.json')} as well as in user settings; fix it and re-run \`plur init\``
      }
    }
  } else {
    // Enforcement at global, injection at project (or wherever findSettingsPath chose)
    enforcementHooksStatus = installClaudeHooks(enforcementPath, PLUR_HOOKS_ENFORCEMENT, plurRoot(flags)).status
    // Claude Code does not launch an MCP server from settings.json; the entry
    // in the project file is kept because it is this repo's PLUR project marker
    // (resolveFolderPolicy / isPlurConfigured). The server Claude Code launches
    // is the ~/.claude.json one.
    injectionHooksStatus = installClaudeHooks(injectionPath, PLUR_HOOKS_INJECTION, plurRoot(flags), (settings) => {
      if (!mergePlurMcp(settings as Record<string, unknown>)) healPlurMcpEntry(settings as Record<string, unknown>)
    }).status
  }

  // Register the MCP server where Claude Code reads it. Contained: a refused
  // ~/.claude.json must not abort the rest of the install.
  let mcpStatus = ''
  let mcpOk = true
  if (claude) try {
    const r = installClaudeCodeMcp(enforcementPath)
    mcpStatus = r.status
    mcpOk = r.ok
  } catch (err: unknown) {
    mcpStatus = `FAILED (${(err as Error)?.message ?? 'unknown error'}) — Claude Code will not see PLUR's tools; fix it and re-run \`plur init\``
    mcpOk = false
  }

  // Install CLAUDE.md section
  const claudeMdStatus = claude ? installClaudeMd(project) : ''

  // Register in Claude Desktop too
  const desktopStatus = installDesktopMcp(args)

  // Each harness leg is contained: a read-only file or an
  // AGENTS.md-that-is-a-directory in ONE harness's config must not abort the
  // others or suppress the whole report (the Codex trust notice and every path
  // already written).
  const containLeg = (label: string, fn: () => string): string => {
    try {
      return fn()
    } catch (err: unknown) {
      return `${label}: FAILED (${(err as Error)?.message ?? 'unknown error'}) — other integrations were still attempted; fix and re-run plur init`
    }
  }

  const agyStatus = shouldSetupAntigravity(args)
    ? containLeg('Antigravity', () => installAntigravity(stringHookCmd('agy'), project))
    : 'skipped (no ~/.gemini/antigravity-cli found — pass --antigravity to force, --no-antigravity to silence this)'

  const codexStatus = shouldSetupCodex(args)
    ? containLeg('Codex', () => installCodex(stringHookCmd('codex'), plurRoot(flags), args.includes('--keep-codex-mcp'), project))
    : 'skipped (no ~/.codex found — pass --codex to force, --no-codex to silence this)'

  const cursorStatus = shouldSetupCursor(args)
    ? containLeg('Cursor', () => installCursor(stringHookCmd('cursor'), plurRoot(flags)))
    : 'skipped (no .cursor/ dir found — pass --cursor to force, --no-cursor to silence this)'

  const opencodeStatus = shouldSetupOpencode(args)
    ? containLeg('Opencode', () => installOpencode(CLI_VERSION, !args.includes('--opencode'), !args.includes('--keep-opencode-plugin')))
    : args.includes('--no-opencode')
      ? 'Opencode: skipped (--no-opencode)'
      : `Opencode: skipped (no ${opencodeConfigDir()} found — pass --opencode to force, --no-opencode to silence this)`

  // Contained like the harness legs: an unwritable skills dir must not abort
  // the hooks and MCP registration that are the point of `plur init`.
  const skillsStatus = claude ? containLeg('Skills', () => installSkills(injectionPath)) : ''

  const entry = buildMcpServerEntry()

  outputInfo(claude ? 'PLUR installed for Claude Code.' : 'PLUR installed.', flags)
  outputInfo('', flags)
  outputInfo(`Hook binary: ${shim.status}${shim.shimPath ? ` (${shim.shimPath})` : ''}`, flags)
  if (claudeString) {
    outputInfo(claudeExecForm
      ? 'Claude Code hooks: exec form (node + CLI entry, no shell; needs Claude Code >= 2.1.139)'
      : `Claude Code hooks: unquoted command string (${claudeString.command}) — exec form needs Claude Code >= 2.1.139`, flags)
  }
  outputInfo(`MCP binary:  ${mcpShim.status}${mcpShim.shimPath ? ` (${mcpShim.shimPath})` : ''}`, flags)
  outputInfo('', flags)
  outputInfo(samePath || !claude
    ? 'Architecture: One global engram store (~/.plur/); all hooks in user settings, gated per folder by the folder map.'
    : 'Architecture: One global engram store (~/.plur/), enforcement hooks global, injection hooks project-scoped (--project). ' +
      'The MCP server is registered at user scope (~/.claude.json), so PLUR\'s tools appear in every project.', flags)
  outputInfo('Multi-project scoping via domain/scope fields on engrams, not separate installs.', flags)
  outputInfo('', flags)
  if (!claude) {
    outputInfo(args.includes('--no-claude') ? 'Claude Code: skipped (--no-claude)'
      : 'Claude Code: skipped (not found: no `claude` program and no ~/.claude — pass --claude to force)', flags)
  } else {
    outputInfo(skillsStatus, flags)
    outputInfo('', flags)
    outputInfo(`MCP server (plur): ${mcpStatus}`, flags)
    outputInfo(`  command: ${entry.command} ${entry.args.join(' ')}`, flags)
    outputInfo('', flags)
    outputInfo(`Enforcement hooks (4, always global): ${enforcementHooksStatus}`, flags)
    outputInfo('  SessionStart      — enforce plur_session_start before any work; on resume, re-ask the folder question', flags)
    outputInfo('  SessionEnd        — auto-close memory lifecycle (captures closing episode)', flags)
    outputInfo('  PreToolUse        — session guard (blocks tools until session started)', flags)
    outputInfo('  PostToolUse       — session sentinel (marks session as started)', flags)
    outputInfo('', flags)
    outputInfo(`Injection hooks (9): ${injectionHooksStatus}`, flags)
    outputInfo('  UserPromptSubmit  — inject engrams + auto-start session', flags)
    outputInfo('  SessionStart      — re-inject engrams after context compaction', flags)
    outputInfo('  PreToolUse        — contextual injection (plan mode, skills, agents)', flags)
    outputInfo('  PreToolUse        — observation capture for pattern learning', flags)
    outputInfo('  PostToolUse       — observation results capture', flags)
    outputInfo('  SubagentStart     — inject agent-scoped engrams into subagents', flags)
    outputInfo('  Stop              — learning reflection nudge (after corrections, preferences, decisions)', flags)
    outputInfo('', flags)
    outputInfo(`Enforcement file: ${enforcementPath}`, flags)
    if (!samePath) outputInfo(`Injection file:   ${injectionPath}`, flags)
  }
  if (repoMigration) outputInfo(`This repo:        ${repoMigration}`, flags)
  outputInfo(`Claude Desktop:   ${desktopStatus}`, flags)
  outputInfo(codexStatus, flags)
  outputInfo(agyStatus, flags)
  outputInfo(cursorStatus, flags)
  outputInfo(opencodeStatus, flags)
  if (shouldSetupCursor(args)) {
    // Say it here, where a human actually reads the install output: Cursor gets
    // a reduced tool set with plur_admin indirection. This same `plur init` call
    // always sets up the Claude Code hooks above too (there's no Cursor-only
    // mode), so if this project also opens in Claude Code, both integrations are
    // active, running independently (separate sentinel directories, separate
    // config files).
    outputInfo('  Cursor gets a reduced tool set (~11 tools + plur_admin dispatch for the rest) to stay', flags)
    outputInfo('  under Cursor\'s ~40-tool-per-workspace limit — call plur_admin with { action, args } for', flags)
    outputInfo('  packs/sync/tensions/stores/timeline/etc. Run `plur doctor` any time to see current counts.', flags)
    outputInfo('  Note: the Claude Code hooks above are also active in this project — the two integrations', flags)
    outputInfo('  run independently and haven\'t been tested together.', flags)
    // .cursor/mcp.json and .cursor/hooks.json are intentionally NOT gitignored
    // (unlike the two dynamic .mdc rule files above) so committing .cursor/ lets
    // teammates and Cursor Background Agents inherit this config. But `cmd` here
    // is the LOCAL shim path (~/.plur/bin/plur-hook, ~/.plur/bin/plur-mcp) —
    // machine-specific. On a different machine, or a fresh cloud-agent VM that
    // only clones the repo, that path won't exist and PLUR silently won't start
    // there. `plur doctor` catches this after the fact (cursorWired checks the
    // command exists); this warns before it bites. The path may be quoted,
    // forward-slashed or behind PowerShell's `& `; test the path itself.
    const cursorCmd = stringHookCmd('cursor')
    const bareCmd = cursorCmd.replace(/^&\s+/, '').replace(/"/g, '')
    if (bareCmd.startsWith('/') || /^[A-Za-z]:[\\/]/.test(bareCmd)) {
      outputInfo('  Committing .cursor/mcp.json / .cursor/hooks.json? Their command is this machine\'s local', flags)
      outputInfo(`  path (${cursorCmd}) — it won't exist on a teammate's machine or a fresh Background Agent VM.`, flags)
      outputInfo('  Run `plur init --cursor` there too: install the latest version globally; tool configs record the exact version.', flags)
    }
  }
  if (claude) outputInfo(`CLAUDE.md:        ${claudeMdStatus}`, flags)
  if (projectConfigPath) {
    outputInfo(`Project config:   ${projectConfigPath}`, flags)
  }
  outputInfo('', flags)
  if (claude) outputInfo('Enforcement hooks fire from any subdirectory; they silent-pass when plur is not configured.', flags)
  if (projectConfigPath && !isDirectoryTrusted(process.cwd(), plurRoot(flags))) {
    // Until then the file is ignored, also where the folder is already on.
    outputInfo('The .plur.yaml settings are not used yet: this folder is not trusted. To use them, run', flags)
    outputInfo(`  ${trustCommand(process.cwd(), plurRoot(flags)) ?? 'plur trust, in this folder'}`, flags)
    outputInfo('', flags)
  } else if (projectConfigPath) {
    outputInfo('Project scoping configured. Engrams learned in this project will', flags)
    outputInfo('be tagged automatically. Run `plur init --domain X --scope Y` in', flags)
    outputInfo('other projects to set their defaults.', flags)
    outputInfo('', flags)
  }
  outputInfo(`Restart ${claude ? 'Claude Code' : 'your editor'} to pick up the changes, then run \`plur doctor\` to verify.`, flags)
  if (args.includes('--packs')) {
    const server = resolveMcpEntrypoint()
    outputInfo(`Packs: ${server ? await installBundledPacks(join(dirname(dirname(server)), 'packs'), plurRoot(flags)) : 'no bundled packs found'}`, flags)
  }
  const embedderStatus = await installEmbedder({ skip: embedderSkip(args, flags), say: line => outputInfo(line, flags) })
  outputInfo(`Embedding library: ${embedderStatus}`, flags)
  // Said here, so no conversation needs to say it.
  if (semanticSearchProblem()) claimSemanticSearchNotice()
  // A fresh install has no embedding model, and no recall or hook downloads
  // it. Say once how to get it; init itself does not download.
  try {
    const { semanticModelState } = await import('@plur-ai/core')
    if (await semanticModelState() === 'missing') {
      outputInfo('The embedding model is not downloaded yet: run `plur doctor` once to download it (~133 MB). Until then recall uses keyword search.', flags)
    }
  } catch { /* advisory only */ }
  if (args.includes('--codex') && (codexStatus.includes('FAILED') || codexStatus.includes('skipped —'))) process.exitCode = 1
  if (!mcpOk) {
    // The point of init did not happen; scripts must see it.
    process.exitCode = 1
    outputText(`Not finished: Claude Code will not see PLUR's tools — the MCP server was ${mcpStatus}`)
  }

  // Telemetry opt-in — ask once, never nag. Runs last so it doesn't interrupt the
  // settings-installation summary above. Non-interactive installs silently write
  // enabled:false (opt-out), which ensures they are never opted in without consent.
  const telemetryResult = await promptTelemetryOptIn({ noPrompt })
  outputInfo('', flags)
  if (telemetryResult === 'opted-in') {
    outputInfo('Telemetry: enabled (thank you — anonymous counts only, nothing leaves your machine before POST /v1/heartbeat).', flags)
    outputInfo('           Disable any time: plur telemetry off  or  set PLUR_TELEMETRY=off', flags)
  } else if (telemetryResult === 'opted-out') {
    outputInfo('Telemetry: disabled. Enable any time: plur telemetry on  or  set PLUR_TELEMETRY=on', flags)
    outputInfo('           See docs/telemetry-design.md for what is and is not collected.', flags)
  } else if (telemetryResult === 'non-interactive') {
    outputInfo('Telemetry: disabled (non-interactive install). Enable: set PLUR_TELEMETRY=on', flags)
    outputInfo('           See docs/telemetry-design.md for what is collected.', flags)
  }
  // 'already-configured' → silent, user already made a choice

  // Who memories are attributed to. Asked after telemetry so the two
  // questions do not compete, and skipped entirely for a returning user.
  try {
    const plur = createPlur(flags)
    const identityResult = await promptIdentity({
      noPrompt,
      current: plur.identity(),
      setIdentity: (value: string) => { plur.setIdentity(value) },
    })
    if (identityResult === 'set') {
      outputInfo('', flags)
      outputInfo(`Identity:  ${plur.identity().identity} — memories you write will say so.`, flags)
      outputInfo('           Change it: plur identity <value>. Override once: plur learn --asserted-by <who>.', flags)
    } else if (identityResult === 'skipped' || identityResult === 'non-interactive') {
      outputInfo('', flags)
      outputInfo('Identity:  not set — memories are recorded as "unidentified".', flags)
      outputInfo('           That is fine until a memory leaves this machine. Set one: plur identity <value>', flags)
    }
    // 'already-set' → silent, nothing to tell them
  } catch {
    // Never fail `init` over this. Staying unidentified is a working state.
  }
}

/** Test seams. */
export { mergeHooks as _mergeClaudeHooks }
export { resolveMcpEntrypoint as _resolveMcpEntrypoint }
export { isPlurHookSpec as _isPlurClaudeHookSpec }

export { buildEnforcementHooks as _buildEnforcementHooks }

export { buildEnforcementHooks, buildInjectionHooks, type HookLaunch }
