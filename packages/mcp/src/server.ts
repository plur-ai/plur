import { LLM_CMD_ENV, makeCommandLlm } from '@plur-ai/gateway/harness'
import { Server, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { Plur, PLUR_PACKAGE, UPDATE_COMMAND, checkForUpdate, disagreeingRoots, formatUpdateCheckFailure, VERSION_CHECK_SUCCESS_TTL_MS, allowBackgroundModelLoad, mergeWithheld, sanitizeClientRuntime, type FolderPolicy, type RemedyHost } from '@plur-ai/core'
import { FOLDER_SCOPE, type FolderScopeContext, getToolDefinitions, removedToolAnswer, mcpCanary, validateToolArgs, CURSOR_CORE_TOOL_NAMES, type ToolProfile, resolveToolProfile, setActiveToolProfile } from './tools.js'
import { payloadDropLogPath, recordPayloadDrop } from './drop-log.js'
import { FOLDER_GATED_TOOLS, createFolderGate, createWorkspaceDirs, folderOffAnswer, workspaceUnknownAnswer, workspaceWriteScope, workspaceKey } from './folder-gate.js'
import { registerFlushOnExit } from './telemetry.js'
import { setBackgroundDiscovery, startBackgroundDiscovery } from './background-discovery.js'
import { VERSION } from './version.js'

// ── Enterprise login helpers ──────────────────────────────────────────────────

export function serverPidPath(baseDir?: string): string {
  return join(baseDir ?? join(homedir(), '.plur'), 'server.pid')
}

export interface EnterpriseToken {
  url: string
  token: string
  username?: string
}

export function readEnterpriseToken(baseDir?: string): EnterpriseToken | undefined {
  const configPath = join(baseDir ?? join(homedir(), '.plur'), 'config.json')
  if (!existsSync(configPath)) return undefined
  try {
    const cfg = JSON.parse(readFileSync(configPath, 'utf8'))
    const ent = cfg?.enterprise
    if (!ent || typeof ent.url !== 'string' || typeof ent.token !== 'string') return undefined
    return { url: ent.url, token: ent.token, username: ent.username }
  } catch {
    return undefined
  }
}

let _pendingReload = false

export function isPendingReload(): boolean {
  return _pendingReload
}

export function clearPendingReload(): void {
  _pendingReload = false
}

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
- **plur_inject_hybrid** — select engrams for a task (BM25 + embeddings, recommended)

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

**Note:** Multi-store is currently config-only. Recall and inject search the primary store. Cross-store search coming in a future release.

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

/** Per server: resolves once no tools/call is running (or after the timeout, when one is given). */
const _whenIdle = new WeakMap<object, (timeoutMs?: number) => Promise<void>>()
/** Per server: ends its folder question (deletes the session's nonces). */
const _endFolderQuestion = new WeakMap<object, () => void>()

/**
 * Close a session: end its folder question at once (its nonces are deleted;
 * no request can issue new ones once the session is closing), then close
 * `server` once the tool calls already running have answered. With `timeoutMs`, wait at most that long; without it, wait
 * as long as they run, so a call that is still writing is never cut off from
 * its answer.
 */
export async function closeWhenIdle(server: Server, timeoutMs?: number): Promise<void> {
  try { _endFolderQuestion.get(server)?.() } catch { /* best-effort */ }
  // A request read in the same chunk as the end of stdin is dispatched on a
  // later tick: let it start before checking whether anything is running.
  await new Promise<void>(r => setTimeout(r, 10))
  await (_whenIdle.get(server)?.(timeoutMs) ?? Promise.resolve())
  await server.close().catch(() => { /* already closed */ })
}

// One periodic version re-check per process, however many servers are created
// (tests create one per case — stacking an interval per server would leak).
let versionRecheckTimer: ReturnType<typeof setInterval> | undefined

export async function createServer(plur?: Plur, options?: {
  profile?: ToolProfile; folder?: string; discovery?: boolean
  /** Asked before every tool call: a line to answer the call with instead (the Claude Desktop sign-in that is not complete yet), or null to run it. */
  toolGate?: () => Promise<string | null>
  /** Where the user acts on next steps (`claude-desktop` from `plur-mcp desktop`); worded for it (#1977). */
  host?: RemedyHost
}): Promise<Server> {
  // The model extensions may ask, as in the CLI: the command the user named.
  const llmCommand = process.env[LLM_CMD_ENV]?.trim()
  const instance = plur ?? new Plur({ configExtensions: true, autoMigrate: true, ...(llmCommand ? { extensionLlm: makeCommandLlm(llmCommand) } : {}), ...(options?.host ? { remedyHost: options.host } : {}) })
  // Overhaul D2: every write through the MCP server is an agent's, so the
  // pinning policy (`pinning.agents`) applies to it. An embedder that set an
  // actor on the instance it passes keeps its choice.
  if (instance.defaultActor === undefined) instance.setDefaultActor('agent')
  const profile = options?.profile ?? 'lean'
  // The folder this server serves (the editor starts it there): its folder-map
  // decision is re-read before every tool call, so a `remote-only` folder
  // binds the instance — writes go only to the
  // team scope, recall reads only it and installed packs — and a change to
  // folders.yaml applies from the next call.
  const folder = options?.folder ?? process.cwd()
  // A company server's scopes are discovered in the background: the
  // editor's startup window must never wait on /me. Started, not awaited;
  // tools use the cached scopes until it settles. `discovery: false` turns it
  // off for this instance (plur_session_start then starts none either).
  setBackgroundDiscovery(instance, options?.discovery !== false)
  // Bound first: a repository a server does not list sends it nothing, /me
  // included. The editor's roots are not known yet, so this is the start folder.
  try { instance.bindFolderPolicy(folder, instance.resolveFolderPolicy(folder, { readOnly: true })) } catch { /* the first call binds or refuses */ }
  startBackgroundDiscovery(instance)
  // Record what we actually exposed, so plur_doctor reports THIS surface
  // rather than re-deriving one from the environment — which is not the
  // authority here, since the profile arrives as an option.
  setActiveToolProfile(profile)
  const tools = getToolDefinitions(profile)

  // Non-blocking version check — fire and forget at startup, then re-checked
  // periodically so a long-lived server learns about releases published
  // after it started. The timer is unref'd so it never keeps the process alive.
  // This start check is the one network attempt PLUR makes with no
  // internet. When it cannot connect the process is offline, and the timer,
  // refresh-on-read and plur_status check_updates make no further request
  // (version-check.ts).
  const announceUpdate = (r: { updateAvailable: boolean; current: string; latest: string | null }) => {
    if (r.updateAvailable) {
      console.error(`[plur] Update available: ${r.current} → ${r.latest}. Run: ${UPDATE_COMMAND} (tool configs record the exact version)`)
    }
  }
  // The registry could not be reached: say which one and why, advertise nothing.
  // The answer is kept in the store so a restart within its TTL asks npm nothing,
  // but only where memory is on: in an off or undecided folder startup must not
  // touch the PLUR home, so the cache file is neither read nor written there.
  const onCheck = (r: Parameters<typeof announceUpdate>[0] & Parameters<typeof formatUpdateCheckFailure>[0]) => {
    announceUpdate(r)
    const failure = formatUpdateCheckFailure(r)
    if (failure) console.error(`[plur] ${failure}`)
  }
  let memoryOnHere = false
  try { memoryOnHere = instance.resolveFolderPolicy(folder, { readOnly: true }).mode === 'on' } catch { /* treat as not on */ }
  const checkOptions = { cacheFile: memoryOnHere ? join(instance.storageRoot, 'cache', 'update-check.json') : undefined }
  checkForUpdate(PLUR_PACKAGE, VERSION, onCheck, checkOptions)
  if (!versionRecheckTimer) {
    versionRecheckTimer = setInterval(() => {
      checkForUpdate(PLUR_PACKAGE, VERSION, onCheck, checkOptions)
    }, VERSION_CHECK_SUCCESS_TTL_MS)
    versionRecheckTimer.unref?.()
  }

  const server = new Server(
    { name: 'plur-mcp', title: 'PLUR', version: VERSION },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
        logging: {},
      },
      instructions: resolveInstructions(),
    },
  )

  // --- Requests in flight, so a closing session can answer them first ---
  // Closing the transport under a running tools/call would drop its response
  // while the write behind it still happened.
  let inFlight = 0
  let idleWaiters: Array<() => void> = []
  const trackInFlight = async <T>(fn: () => Promise<T>): Promise<T> => {
    inFlight++
    try {
      return await fn()
    } finally {
      inFlight--
      if (inFlight === 0) {
        // Let the protocol write the response before anyone closes.
        setImmediate(() => { if (inFlight === 0) { const w = idleWaiters; idleWaiters = []; w.forEach(f => f()) } })
      }
    }
  }
  _whenIdle.set(server, (timeoutMs?: number) => new Promise<void>(resolve => {
    if (inFlight === 0) return resolve()
    const timer = timeoutMs === undefined ? undefined : setTimeout(resolve, timeoutMs)
    timer?.unref?.()
    idleWaiters.push(() => { if (timer) clearTimeout(timer); resolve() })
  }))

  // --- The editor's workspace, for the folder map (folder-gate.ts) ---
  // One helper (createWorkspaceDirs): one roots cache, one list_changed
  // handler, fail closed on a roots failure. Its folder is the one this
  // server serves (`folder`, default cwd).
  const workspace = createWorkspaceDirs(server, { cwd: () => folder })
  // The folder map's off / ask for this MCP session. The session's
  // unanswered folder-question nonces die with the connection.
  const folderGate = createFolderGate(instance)
  _endFolderQuestion.set(server, () => folderGate.end())
  const priorOnClose = server.onclose
  server.onclose = () => {
    folderGate.end()
    priorOnClose?.()
  }

  // PLUR_LOG_CLIENT_INFO=1: log one line to stderr on initialize so a human
  // can record which capabilities each editor actually sends.
  const priorOnInitialized = server.oninitialized
  server.oninitialized = () => {
    priorOnInitialized?.()
    if (process.env.PLUR_LOG_CLIENT_INFO !== '1') return
    const caps = server.getClientCapabilities()
    // Cleaned and capped like the stored runtime, so escapes and an unbounded
    // name do not reach the terminal.
    const info = sanitizeClientRuntime(server.getClientVersion())
    const name = (info?.name ?? 'unknown').replace(/\s+/g, '-')
    const version = (info?.version ?? 'unknown').replace(/\s+/g, '-')
    const rootsCap = (caps?.roots ?? null) as { listChanged?: boolean } | null
    const hasRoots = rootsCap !== null
    const listChanged = rootsCap?.listChanged === true
    process.stderr.write(
      `[plur] client ${name} ${version} roots=${hasRoots ? 'yes' : 'no'} listChanged=${listChanged ? 'yes' : 'no'}\n`,
    )
  }

  // Bind the instance to the workspace's folder decision (remote-only), or
  // block it (off, unknown workspace, unreadable map), for this call.
  // Precedence: off > remote-only > on.
  let boundStatusPolicy: { dir: string; policy: FolderPolicy } | undefined
  const bindWorkspace = (dirs: string[], defaultDirs: string[] = dirs): void => {
    boundStatusPolicy = undefined
    const resolved: Array<{ dir: string; policy: FolderPolicy }> = []
    for (const dir of dirs) {
      try {
        resolved.push({ dir, policy: instance.resolveFolderPolicy(dir) })
      } catch (err) {
        instance.bindFolderUnresolved(dir, (err as Error)?.message ?? String(err))
        return
      }
    }
    const pick = resolved.find(r => r.policy.reason === 'malformed-map' || r.policy.reason === 'resolver-error')
      ?? resolved.find(r => r.policy.mode === 'remote-only')
      ?? resolved.find(r => defaultDirs.includes(r.dir))
      ?? resolved[resolved.length - 1]
    // Restrictive decisions still cover both roots and startup cwd. Origin
    // defaults belong to the editor roots, not the server process directory.
    const defaultPolicies = resolved.filter(r => defaultDirs.includes(r.dir)).map(r => r.policy)
    const defaults = defaultPolicies.map(p => p.git)
    const key = (git: FolderPolicy['git']) => git?.kind === 'scope' ? `scope:${git.scope}`
      : git?.kind === 'local' || git?.kind === 'unknown' ? 'local' : 'absent'
    const git = defaults.every(d => key(d) === key(defaults[0])) ? defaults[0]
      : defaults.some(Boolean) ? disagreeingRoots(defaults) : undefined
    // Explicit map scopes need the same agreement as Git defaults. A mixed
    // workspace has no session default; the first root is not authoritative.
    const scope = defaultPolicies.every(p => p.scope === defaultPolicies[0]?.scope) ? defaultPolicies[0]?.scope : undefined
    boundStatusPolicy = { dir: pick.dir, policy: { ...pick.policy, git,
      scope: pick.policy.mode === 'remote-only' ? pick.policy.scope : scope } }
    instance.bindFolderPolicy(pick.dir, { ...pick.policy, git, withheld: mergeWithheld(defaultPolicies.map(p => p.withheld)) })
  }

  // Tool calls run one at a time: the folder gate and the binding live on the
  // one shared Plur instance, so a concurrent call must not change them under
  // a running one. The gate runs inside the same serialized step.
  let callTail: Promise<void> = Promise.resolve()
  const acquireCall = async (): Promise<() => void> => {
    let release!: () => void
    const next = new Promise<void>(r => { release = r })
    const prev = callTail
    callTail = prev.then(() => next)
    await prev
    return release
  }

  // --- Tools ---

  server.setRequestHandler('tools/list', async () => ({
    tools: tools.map(t => ({
      name: t.name,
      description: toolDescription(t),
      inputSchema: t.inputSchema,
      ...(t.annotations && { annotations: t.annotations }),
    })),
  }))

  server.setRequestHandler('tools/call', (request) => trackInFlight(async () => {
   // One call at a time (see acquireCall); released on every return path.
   const release = await acquireCall()
   try {
    const tool = tools.find(t => t.name === request.params.name)
    if (!tool) {
      // Under a gated profile, a REAL tool that is merely hidden must return
      // an ACTIONABLE error, not a dead-end "Unknown tool" — agents following
      // docs, engrams or templates call hidden tools by name and need a
      // machine-readable recovery path in the error itself.
      const hidden = getToolDefinitions('full').find(t => t.name === request.params.name)
      if (hidden) {
        return {
          content: [{ type: 'text', text: JSON.stringify({
            error: `Tool "${request.params.name}" exists but is not directly callable under the current tool profile.`,
            success: false,
            hint: `Call it via plur_admin: { action: "${request.params.name}", args: { ... } } — same arguments, same validation, same result. To expose all tools directly, set PLUR_TOOL_PROFILE=full.`,
          }) }],
          isError: true,
        }
      }
      const removed = removedToolAnswer(request.params.name)
      if (removed) {
        return { content: [{ type: 'text', text: JSON.stringify(removed) }], isError: true }
      }
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: `Unknown tool: ${request.params.name}`, success: false }) }],
        isError: true,
      }
    }
    // A sign-in that is not complete (plur-mcp desktop, #1979): the call
    // touches nothing and answers the gate's one line (the approve link).
    if (options?.toolGate) {
      const line = await options.toolGate()
      if (line !== null) return { content: [{ type: 'text', text: line }], isError: true }
    }
    // The folder map (folder-gate.ts): a memory tool, called directly or
    // through plur_admin, touches no store in an `off` folder and says so, and
    // in an undecided (`ask`) folder answers with the folder question.
    // Before the canary tick: a refused call is not a turn of memory use.
    const gated = tool.name === 'plur_admin'
      ? (request.params.arguments as Record<string, unknown> | undefined)?.action
      : tool.name
    // The workspace the gate admitted this call in: a read's default
    // scope comes from it, so a read costs no second roots request and is
    // answered in the workspace it was admitted in.
    let admittedWs: Awaited<ReturnType<typeof workspace.workspace>> = null
    if (typeof gated === 'string' && FOLDER_GATED_TOOLS.has(gated)) {
      const ws = await workspace.workspace()
      const decision = ws === null ? workspaceUnknownAnswer() : folderGate.check(ws)
      if (decision.plur !== 'on') return { content: [{ type: 'text', text: JSON.stringify(decision, null, 2) }] }
      admittedWs = ws
      // The instance follows the admitted workspace's folder decision
      // (remote-only): bound on every call, in this serialized step.
      bindWorkspace([...new Set([...ws!.roots, ws!.cwd])], ws!.roots.length ? ws!.roots : [ws!.cwd])
    } else {
      // Not a gated tool: bound to the workspace too, unless memory is off
      // there or the workspace is unknown, where it runs unbound (no engram
      // text in its answers).
      const dirs = await workspace.dirs()
      const off = dirs === null ? workspaceUnknownAnswer() : folderOffAnswer(instance, dirs)
      if (off) instance.bindFolderPolicy(folder, { mode: 'ask', remoteAllowed: false, source: 'default' })
      else bindWorkspace(dirs!)
    }
    // One tick per tool call = one "turn" for capability health.
    // plur_session_start resets the canary, giving a per-session window:
    // `threshold` turns without an expected signal flags the capability.
    mcpCanary.tick()
    try {
      // Capture whether the frame carried `arguments` at all BEFORE the
      // `?? {}` default erases the distinction. "Key absent" vs "arrived as {}"
      // is a wire-level fact only this boundary can observe, and the first
      // thing a client bug report needs.
      const rawArguments = request.params.arguments
      let args = rawArguments ?? {}
      const validated = validateToolArgs(tool, args)
      if (!validated.ok) {
        const drop = validated.errorPayload.drop
        if (drop) {
          // Forensic record of the dropped frame — bounded, field NAMES
          // only, never values. Written only at this top-level wire boundary:
          // plur_admin's inner `args` travel INSIDE a delivered payload, so an
          // inner-validation failure there is not a wire drop.
          recordPayloadDrop(instance.storageRoot, {
            ts: new Date().toISOString(),
            tool: request.params.name,
            arguments_wire: drop === 'whole_payload'
              ? (rawArguments === undefined ? 'absent' : 'empty_object')
              : 'partial',
            params_keys: Object.keys((request.params ?? {}) as Record<string, unknown>),
            received_fields: validated.errorPayload.received_fields,
            missing_fields: validated.errorPayload.missing_fields,
            missing_array_params: validated.missingArrayParams,
            request_id: (request as { id?: string | number }).id,
            server_version: VERSION,
          })
          // Guarded sync AND async: a logging failure must never replace the
          // diagnostic error response with a generic one via the outer catch.
          try {
            void Promise.resolve(server.sendLoggingMessage({
              level: 'warning',
              data: `Payload drop on ${request.params.name}: arguments ` +
                `${rawArguments === undefined ? 'key absent from frame' : `arrived with fields [${validated.errorPayload.received_fields.join(', ')}]`}. ` +
                `Recorded in ${payloadDropLogPath(instance.storageRoot)}.`,
            })).catch(() => { /* logging must not break the error response */ })
          } catch { /* ditto for synchronous throws */ }
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(validated.errorPayload) }],
          isError: true,
        }
      }
      args = validated.data
      // The workspace's default write scope, resolved when a tool asks for it — at the moment a write is
      // admitted — from the CURRENT roots, by the one resolver. Under a
      // Symbol key no client can set.
      const scopeContext = (ws: NonNullable<typeof admittedWs>) => {
        const decision = workspaceWriteScope(instance, ws)
        return { scope: decision.kind === 'agreed' ? decision.scope : null, key: workspaceKey(ws),
          ...(decision.kind === 'disagree' ? { roots: decision.roots } : {}) }
      }
      const folderContext: FolderScopeContext = {
        serverStatus: async (explicitScope) => {
          const admitted = boundStatusPolicy
          if (!admitted) return []
          return instance.serverSessionLines(admitted.dir, explicitScope && admitted.policy.mode !== 'remote-only'
            ? { ...admitted.policy, scope: explicitScope, git: undefined } : admitted.policy)
        },
        resolve: async () => {
          const ws = await workspace.workspace()
          // The scope and binding must describe the same workspace. A newer
          // local/unknown answer must never fall back to an earlier Git scope.
          if (ws === null) {
            boundStatusPolicy = undefined
            instance.bindFolderUnresolved(folder, 'the current workspace could not be read')
            return null
          }
          if (folderGate.check(ws).plur !== 'on') {
            boundStatusPolicy = undefined
            instance.bindFolderUnresolved(folder, 'memory is not enabled in the current workspace')
            return null
          }
          bindWorkspace([...new Set([...ws.roots, ws.cwd])], ws.roots.length ? ws.roots : [ws.cwd])
          return scopeContext(ws)
        },
        ...(admittedWs !== null
          ? { admitted: () => scopeContext(admittedWs!) }
          : {}),
      }
      args = { ...args, [FOLDER_SCOPE]: folderContext }
      // The SDK retains initialize.clientInfo on this connection. Scope it to
      // this request so nested writes (batch, admin, session_end) inherit it,
      // even when multiple servers share one Plur instance. Static on purpose
      // (#1470): an instance method would capture the folder binding here,
      // before the handler refreshes the workspace roots above.
      const result = await Plur.withRuntime(instance, server.getClientVersion(), () => tool.handler(args, instance))

      // Generic _isError propagation: a tool handler — currently only
      // plur_admin's, when the ACTION it dispatched to fails its own
      // inner validateToolArgs check — can flag its return value with a
      // private `_isError: true` marker to get the same protocol-level
      // `isError: true` a top-level validation failure gets above. Strip the
      // marker before it reaches the wire; it's a signal to this handler,
      // not a field clients should see.
      let payload: unknown = result
      let resultIsError = false
      if (result && typeof result === 'object' && (result as Record<string, unknown>)._isError === true) {
        resultIsError = true
        const { _isError, ...rest } = result as Record<string, unknown>
        payload = rest
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        ...(resultIsError ? { isError: true } : {}),
      }
    } catch (err: any) {
      // First line only: a store that does not parse throws a YAML error whose
      // later lines are a code frame of the file (engram statements), and an
      // admin tool still answers in a folder where PLUR is off.
      const message = String(err?.message ?? err).split('\n', 1)[0]
      server.sendLoggingMessage({ level: 'error', data: `Tool ${request.params.name} failed: ${message}` })
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: message, success: false }) }],
        isError: true,
      }
    }
   } finally {
     release()
   }
  }))

  // --- Resources ---

  server.setRequestHandler('resources/list', async () => ({
    resources: [
      {
        uri: 'plur://guide',
        name: 'PLUR Agent Guide',
        description: 'Complete reference for all PLUR tools, when to use them, scoping, and storage',
        mimeType: 'text/markdown',
      },
      {
        uri: 'plur://status',
        name: 'PLUR Status',
        description: 'Live system health — engram count, episode count, pack count, storage path',
        mimeType: 'application/json',
      },
    ],
  }))

  server.setRequestHandler('resources/read', async (request) => {
    const uri = request.params.uri

    if (uri === 'plur://guide') {
      // GUIDE_RESOURCE names ~30 tools as if every one is directly
      // callable. Under the `cursor` profile most of them only exist behind
      // plur_admin's dispatch, and init.ts's Cursor rule file points agents
      // at this guide, so append the redirect for that profile.
      // Built FROM CURSOR_CORE_TOOL_NAMES, not a second hardcoded copy that
      // would drift when the core set changes.
      const cursorNote = (options?.profile === 'cursor' || options?.profile === 'lean' || options?.profile == null)
        ? '\n\n## Lean tool profile (default)\n\nMost tools above are NOT directly callable in this session — only ' +
          `${[...CURSOR_CORE_TOOL_NAMES].join(', ')} are top-level tools here. ` +
          'Everything else in this guide is reachable through **plur_admin**: call it with ' +
          '`{ action: "<tool name above>", args: {...} }`. ' +
          // Count computed, not hardcoded — a literal goes stale the moment a
          // tool is added or removed.
          `Set \`PLUR_TOOL_PROFILE=full\` to expose all ${getToolDefinitions('full').length} tools directly.`
        : ''
      return {
        contents: [{
          uri: 'plur://guide',
          mimeType: 'text/markdown',
          text: GUIDE_RESOURCE + cursorNote,
        }],
      }
    }

    if (uri === 'plur://status') {
      const status = await instance.status()
      return {
        contents: [{
          uri: 'plur://status',
          mimeType: 'application/json',
          text: JSON.stringify({
            engram_count: status.engram_count,
            episode_count: status.episode_count,
            pack_count: status.pack_count,
            storage_root: status.storage_root,
            version: VERSION,
          }, null, 2),
        }],
      }
    }

    throw new ProtocolError(ProtocolErrorCode.InvalidRequest, `Unknown resource: ${uri}`)
  })

  // --- Prompts ---

  server.setRequestHandler('prompts/list', async () => ({
    prompts: [
      {
        name: 'plur-getting-started',
        description: 'Step-by-step guide to set up and start using PLUR memory',
      },
      {
        name: 'plur-session-start',
        description: 'Load relevant context for a task — call at the start of each session',
        arguments: [
          { name: 'task', description: 'Brief description of the task or goal', required: true },
          { name: 'scope', description: 'Project scope (e.g. project:my-app)', required: false },
        ],
      },
    ],
  }))

  server.setRequestHandler('prompts/get', async (request) => {
    const name = request.params.name

    if (name === 'plur-getting-started') {
      const status = await instance.status()
      return {
        description: 'Get started with PLUR memory',
        messages: [{
          role: 'user',
          content: {
            type: 'text',
            text: `I just set up PLUR. Here's my current status:

- Engrams stored: ${status.engram_count}
- Episodes recorded: ${status.episode_count}
- Packs installed: ${status.pack_count}
- Storage: ${status.storage_root}

${status.engram_count === 0
  ? `I have no memories yet. Help me get started by:
1. Teaching me a coding preference or convention (I'll use plur_learn)
2. Then recalling it to verify it works (I'll use plur_recall)
3. Rating the recall quality (I'll use plur_feedback)`
  : `I have ${status.engram_count} engrams stored. Try asking me something related to your project — I'll check my memory first.`}`,
          },
        }],
      }
    }

    if (name === 'plur-session-start') {
      const task = request.params.arguments?.task ?? 'general work'
      const scope = request.params.arguments?.scope
      return {
        description: 'Load relevant context for this session',
        messages: [{
          role: 'user',
          content: {
            type: 'text',
            text: `Starting a new session. Task: ${task}${scope ? ` (scope: ${scope})` : ''}

Please:
1. Call plur_recall with query "${task}"${scope ? ` and scope "${scope}"` : ''} to load relevant memories
2. Review the recalled engrams and apply any relevant conventions or preferences
3. If any recalled engrams are helpful, call plur_feedback with "positive"
4. If any are irrelevant, call plur_feedback with "negative"`,
          },
        }],
      }
    }

    throw new ProtocolError(ProtocolErrorCode.InvalidRequest, `Unknown prompt: ${name}`)
  })

  return server
}

export async function runStdio(options?: { toolGate?: () => Promise<string | null>; host?: RemedyHost }): Promise<void> {
  // A long-lived memory server must not die from a background fault (Claude Code never
  // restarts a dead MCP server, so the session would silently run memoryless).
  //   - unhandledRejection: survive and log (rate-limited; stderr goes to disk).
  //   - uncaughtException: log loudly, then EXIT. Resuming is unsafe, and a live wedged
  //     process holding the store lock is never stolen from by stale-lock recovery.
  // Registered here, not in createServer, so in-process test servers don't swallow
  // the test runner's own failures.
  const LOG_WINDOW_MS = 60_000
  const LOG_MAX_PER_WINDOW = 20
  let logWindowStart = 0
  let logCount = 0
  let suppressed = 0
  const logFault = (kind: string, err: unknown): void => {
    const now = Date.now()
    if (now - logWindowStart > LOG_WINDOW_MS) {
      if (suppressed > 0) {
        process.stderr.write(`[plur:mcp] (${suppressed} further fault log lines suppressed in the last minute)\n`)
      }
      logWindowStart = now
      logCount = 0
      suppressed = 0
    }
    if (logCount >= LOG_MAX_PER_WINDOW) {
      suppressed++
      return
    }
    logCount++
    const detail = err instanceof Error ? (err.stack ?? err.message) : String(err)
    process.stderr.write(`[plur:mcp] ${kind}: ${detail}\n`)
  }
  process.on('unhandledRejection', (err) => logFault('unhandled rejection — server stays up', err))
  process.on('uncaughtException', (err) => {
    logFault('UNCAUGHT EXCEPTION — exiting so lock recovery and the harness can see the failure', err)
    // Give stderr a tick to flush, then die visibly. Claude Code reports the
    // disconnect; a reconnect gets a clean process.
    setTimeout(() => process.exit(1), 100)
  })

  // Test seams for the nets above: induce a background fault N ms after
  // startup, so a spawned-process test can prove each half of the policy —
  // a rejection is SURVIVED (server still answers), an exception EXITS
  // (code 1, visible to the harness). Inert unless the env vars are set.
  const induceMs = Number(process.env.PLUR_TEST_INDUCE_UNHANDLED_REJECTION_MS ?? '')
  if (Number.isFinite(induceMs) && induceMs > 0) {
    setTimeout(() => { void Promise.reject(new Error('induced test rejection')) }, induceMs)
  }
  const induceThrowMs = Number(process.env.PLUR_TEST_INDUCE_UNCAUGHT_EXCEPTION_MS ?? '')
  if (Number.isFinite(induceThrowMs) && induceThrowMs > 0) {
    setTimeout(() => { throw new Error('induced test exception') }, induceThrowMs)
  }

  // Shared with describeToolSurface so the surface plur_doctor reports
  // is resolved from the same rule the server exposes tools with — two copies
  // of this ternary is how doctor comes to describe a profile nobody is running.
  const profile: ToolProfile = resolveToolProfile()
  const server = await createServer(undefined, { profile, toolGate: options?.toolGate, host: options?.host })
  // A long-lived process: when a recall finds the embedding model missing, it
  // may load (and download) it in the background, once.
  // Short-lived CLI and hook processes never do.
  allowBackgroundModelLoad(true)
  // Opt-in, content-free telemetry: ship any pending daily counter snapshot on
  // process exit (best-effort). Self-gates on telemetry opt-in — an opted-out
  // install registers the handler but flushes nothing. Registered in runStdio,
  // not createServer, so the per-test servers in the suite don't each attach a
  // beforeExit handler.
  registerFlushOnExit({})

  // Write PID file so `plur login` can send SIGUSR1 for hot-reload.
  try {
    writeFileSync(serverPidPath(), String(process.pid))
  } catch { /* non-fatal — server still runs without hot-reload */ }

  // On POSIX: set _pendingReload so the next tool call can pick up new enterprise config.
  if (process.platform !== 'win32') {
    process.on('SIGUSR1', () => { _pendingReload = true })
  }

  const transport = new StdioServerTransport()
  await server.connect(transport)

  // The SDK's stdio transport never reports that stdin ended, so close the
  // server ourselves: on stdin end and on SIGTERM / SIGINT. Closing fires
  // onclose, which deletes this session's folder-question nonces at once.
  // The tool calls already running answer first: on stdin end, however long they take, and the process then exits by
  // itself once its output is written; a signal waits at most 2 s for them,
  // then exits (the handler replaces
  // Node's default exit). On Windows a SIGTERM from another process cannot be
  // caught; a server killed that way leaves its nonces to the 24 h sweep.
  let closing: Promise<void> | null = null
  const closeSession = (timeoutMs?: number): Promise<void> => {
    if (!closing) closing = closeWhenIdle(server, timeoutMs)
    return closing
  }
  // No cap after stdin ends: no new request can arrive, the
  // nonces are already gone, and a call still running (a store lock, a slow
  // remote) keeps the process alive anyway, so waiting costs nothing and its
  // answer is never dropped.
  process.stdin.once('end', () => { void closeSession() })
  process.stdin.once('close', () => { void closeSession() })
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      const code = signal === 'SIGTERM' ? 143 : 130
      const timer = setTimeout(() => process.exit(code), 3000)
      timer.unref?.()
      void closeSession(2000).finally(() => {
        // Let a response still in stdout's buffer reach the client.
        if (process.stdout.writableLength > 0) process.stdout.once('drain', () => process.exit(code))
        else process.exit(code)
      })
    })
  }
}
