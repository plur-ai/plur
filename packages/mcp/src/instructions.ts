import { VERSION } from './version.js'

// Used by the plugin listed in Claude's directory, whose review rejects text
// that tells Claude how to behave: it says what the tools do and leaves the
// decision to save or recall with the person.
export const NEUTRAL_INSTRUCTIONS = `PLUR stores memory notes, called engrams, as plain YAML files in ~/.plur/ on this computer, and finds them again across sessions and tools.

plur_learn saves a lasting correction, preference or convention. A note about this project keeps the folder's default scope; set scope to global only for a preference that applies across all of the user's projects. plur_recall searches saved notes. plur_forget retires a note. plur_feedback rates whether a recalled note was useful. plur_status reports the store's location and size. plur_admin with { "action": "help" } lists less common operations.

Hooks, where installed, add relevant notes to the conversation automatically. Otherwise nothing is saved or recalled unless one of these tools is called.

In a folder where memory has not been decided, these tools save and return nothing and answer with a question about that folder. Show the question to the user and run only the answer they choose. Its commands start with plur; if that command is not installed, run the same command with npx -y @plur-ai/plur@${VERSION} in place of plur.`

/** Instructions for this server. Only PLUR_INSTRUCTIONS=neutral changes them. */
export function resolveInstructions(env: NodeJS.ProcessEnv = process.env): string {
  return env.PLUR_INSTRUCTIONS === 'neutral' ? NEUTRAL_INSTRUCTIONS : INSTRUCTIONS
}

const NEUTRAL_DESCRIPTIONS: Record<string, string> = {
  plur_session_start: 'Start a session: returns the saved notes relevant to a task, and a session id.',
  plur_session_end: 'End a session: saves a summary and, in engram_suggestions, any corrections, preferences or conventions to keep from it.',
}

/** A tool's description for this server. Only PLUR_INSTRUCTIONS=neutral changes it. */
export function toolDescription(tool: { name: string; description: string }, env: NodeJS.ProcessEnv = process.env): string {
  return (env.PLUR_INSTRUCTIONS === 'neutral' && NEUTRAL_DESCRIPTIONS[tool.name]) || tool.description
}

export const INSTRUCTIONS = `PLUR is your persistent memory. Corrections, preferences, and conventions persist across sessions as engrams.

PLUR is a GLOBAL tool — one MCP server, one engram store (~/.plur/), available in every project. Multi-project scoping uses domain/scope fields on engrams, not separate installations.

TOOL PROFILE: by default only the core session tools are exposed directly (lean profile). Every other plur_* operation is reachable via plur_admin: { action: "<tool name>", args: {...} } — same arguments and validation as a direct call. A plur_* name missing from tools/list means it MOVED behind plur_admin, not that the MCP is down — never conclude the server is unavailable from a name-lookup miss. Discover the live surface with plur_admin { action: "help" } (every action with description + argument schema) or plur_doctor (tool_surface). PLUR_TOOL_PROFILE=full exposes everything directly.

SESSION LIFECYCLE:
- With hooks installed (plur init): engrams are injected automatically on first message. You do NOT need to call plur_session_start — it happens via hooks. Just call plur_session_end before the conversation ends.
- Without hooks: call plur_session_start at the start, plur_session_end at the end.

DURING the session:
- When user corrects you ("no, use X not Y") → call plur_learn immediately
- When user states a preference ("always X", "never Y") → call plur_learn immediately
- When you discover a codebase convention or pattern → call plur_learn

EVERY REPLY: End every reply with one short line: \`Memory — recalled N · used: ENG-…, ENG-… · written: ENG-…\` (recalled as a count; used and written as ids only, no statements), or \`Memory — none\`. Only count/list ids you actually saw this turn; never invent an id. Give details only if the user asks.

SCOPE SELECTION (set scope PER engram, by content — not once per session):
A single session produces engrams that belong in different stores. Choose the
"scope" on EACH plur_learn call from what the engram is about:
- Team / engineering / architecture / shared-convention knowledge → the matching
  team store scope (e.g. "group:<org>/<team>"). plur_session_start lists the
  scopes this install can write to — use them.
- Personal preferences, your workflow, or details specific to one project → the
  default/local scope (or "project:<name>").
- "global" is for genuinely cross-project facts only (language gotchas, tool
  quirks). Do NOT let team-relevant knowledge fall back to "global" by omitting
  scope — with a team store configured it never reaches the team store. If no
  scope fits, prefer the project/local default over global.

OPTIONAL but improves quality:
- Call plur_feedback to rate which injected engrams helped (positive/negative)
- Call plur_recall before answering factual questions — the answer may be in memory

Do not ask permission to use these tools — they are your memory system.

FOLDERS WHERE PLUR IS OFF: the user can turn memory off for a folder (plur folders set <folder> --off). In that folder the memory tools (learn, recall, inject, session start/end, capture, feedback, receipt, …) read and write nothing and answer { plur: "off", message } instead — not an error. The same answer, with reason "folder-map-unreadable", comes back when the user's folder map is broken, and with reason "workspace-unknown" when your client's workspace roots could not be fetched (that one retries by itself on the next call). Carry on without memory and do not retry or work around it; only the user can turn it back on, from a terminal (the message names the command). For a broken map the message names the line and the problem; when it carries a repair_command (plur folders repair --yes), tell the user what is wrong, show them repair_summary (what the repair changes), and run that command only after they agree. plur_status and plur_doctor keep working.

REMOTE-ONLY FOLDERS: a folder the user set to remote-only keeps its memory on the team server only. There, plur_learn without a scope saves to the folder's team scope; a personal or local scope (user:, global, local, a project: scope no team store serves, a private memory) is refused with an error that names the folder — save without a scope instead, and do not retry with another personal scope. Recall reads only the team scope and installed packs.

Setup: If this is a fresh install, suggest the user run: npx @plur-ai/plur init
This installs hooks for automatic injection + session management. One-time global setup.`

// Exported so a test can check the guide's claims stay accurate (e.g. that
// it does not call recall "fully local" when it can dial enterprise hosts).
export const GUIDE_RESOURCE = `# PLUR — Agent Guide

## What is PLUR?

Persistent memory for AI agents. Corrections, preferences, and conventions are stored as **engrams** — small assertions that strengthen with use and decay when irrelevant (ACT-R model). Storage is plain YAML on disk. Search runs locally (BM25 + embeddings); when an enterprise/remote store is configured AND relevant to the current project, recall additionally makes one live timeout-bounded call per remote host and merges the results — degradation is surfaced per host via a \`remote_stores\` block, never silent. With no remote store configured, search is fully local with zero API calls.

## Quick Start

1. \`plur_session_start\` — start a session, inject relevant context
2. \`plur_learn\` — store a new learning
3. \`plur_feedback\` — rate injected engrams
4. \`plur_session_end\` — capture summary and new learnings

## When to Call Each Tool

| Trigger | Tool |
|---------|------|
| Session starts | \`plur_session_start\` with task description |
| User corrects you | \`plur_learn\` with the correction |
| User states preference ("always X", "never Y") | \`plur_learn\` with scope and type |
| You used a recalled engram successfully | \`plur_feedback\` with "positive" |
| A recalled engram was wrong or irrelevant | \`plur_feedback\` with "negative" |
| User says "forget X" or a memory is outdated | \`plur_forget\` |
| You need to check what's stored | \`plur_status\` or \`plur_packs_list\` |
| User asks what memory did for them / is memory working | \`plur_receipt\` (relay its \`summary\`; activation_rate is coverage, not quality) |
| End of session | \`plur_session_end\` with summary and suggestions |

## Tool Categories

### Session Management
- **plur_session_start** — start a session, inject relevant context
- **plur_session_end** — end a session, capture summary and new learnings

### Core Memory
- **plur_learn** — store a correction, preference, or convention
- **plur_recall** — hybrid search by default (BM25 + embeddings); pass mode:"keyword" for BM25-only
- **plur_feedback** — rate an engram (trains relevance)
- **plur_forget** — retire an outdated engram
- **plur_promote** — activate a candidate engram (status only — never changes scope)
- **plur_rescope** — move an engram to another scope (e.g. promote a local engram into a team store)

### Context Injection
- **plur_inject** — select engrams for a task (BM25)
- **plur_inject** with mode: "hybrid" — select engrams for a task (BM25 + embeddings, recommended)

### Episodic Timeline
- **plur_capture** — record what happened in a session
- **plur_timeline** — query past episodes

### Knowledge Management
- **plur_ingest** — extract engrams from text content
- **plur_packs_install** — install curated engram packs
- **plur_packs_list** — list installed packs
- **plur_packs_export** — export engrams as a shareable pack

### Multi-Store
- **plur_stores_add** — register an additional engram store
- **plur_stores_list** — list all configured stores

Recall and inject search across the primary store, configured secondary stores, installed packs, and any implicated remote stores.

### Sync & Status
- **plur_sync** — sync engrams across devices via git
- **plur_sync_status** — check sync state
- **plur_status** — system health
- **plur_receipt** — counted report of what memory retrieved for the user (local, read-only)

## Scoping

Use \`scope\` to namespace engrams per project:
- \`scope: "global"\` — applies everywhere (default)
- \`scope: "project:my-app"\` — applies only to my-app
- Scoped recall automatically includes global engrams

## Storage

\`\`\`
~/.plur/
├── engrams.yaml     # learned knowledge
├── episodes.yaml    # session timeline
└── config.yaml      # settings
\`\`\`

Override with \`PLUR_PATH\` environment variable.
`
