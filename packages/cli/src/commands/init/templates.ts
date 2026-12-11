import { existsSync, mkdirSync, readFileSync } from 'fs'
import { dirname, join } from 'path'
import { homedir } from 'os'
import {
  canonicalize,
  SHIPPED_PLUR_SECTIONS,
  upsertInstructionSection,
  writeWithBackup,
} from '@plur-ai/core'

/**
 * Instruction templates (CLAUDE.md, AGENTS.md, Cursor rule) and section
 * writer for `plur init`.
 */

/**
 * Closes every PLUR instruction section `plur init` writes (CLAUDE.md,
 * AGENTS.md, the Cursor rule). When any of those texts change: first run
 * `node scripts/extract-plur-section-history.mjs` so the outgoing text joins
 * the shipped list (only shipped texts are ever replaced), then bump the
 * number. Numbered in step with the Claw system prompt.
 */
export const PLUR_INSTRUCTIONS_MARKER = '<!-- plur-instructions-v4 -->'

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

export const AGENTS_MD_SECTION = `## PLUR Memory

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

export const CURSOR_RULE_CONTENT = `---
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
 * Write the PLUR section into an instruction file (CLAUDE.md, AGENTS.md) and
 * return the status line init prints. A user-edited PLUR section is never
 * replaced; only previously shipped texts are upgraded.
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

function hasPlurSection(path: string): boolean {
  if (!existsSync(path)) return false
  const r = upsertInstructionSection(readFileSync(path, 'utf8'), {
    section: CLAUDE_MD_SECTION, heading: '## PLUR Memory', marker: PLUR_INSTRUCTIONS_MARKER, shipped: SHIPPED_PLUR_SECTIONS,
  })
  return r.status === 'already' || r.status === 'upgraded' || r.keptSections > 0
}

/**
 * The CLAUDE.md section goes to Claude Code's user file, ~/.claude/CLAUDE.md,
 * and into the current folder only with `--project` (#1501, #1796).
 */
export function installClaudeMd(project: boolean): string {
  const here = join(process.cwd(), 'CLAUDE.md')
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
 * The AGENTS.md section goes to the tool's own user file, and into the current
 * folder only with `--project`; Antigravity never writes the Codex file.
 */
export function installAgentsMd(project: boolean, userFile: string | null): string {
  if (project) return writePlurSection(join(process.cwd(), 'AGENTS.md'), AGENTS_MD_SECTION, '# AGENTS.md', { confineTo: process.cwd() })
  if (userFile) return writePlurSection(userFile, AGENTS_MD_SECTION, '# AGENTS.md')
  return 'not written (Antigravity reads it from the project only; `plur init --project --antigravity` adds it there)'
}
