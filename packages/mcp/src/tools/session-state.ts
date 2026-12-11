import { dirname } from 'path'
import {
  CapabilityCanary, NO_SESSION, findProjectConfigPath, readProjectConfigFromPath,
  escapedText, plurCommand, trustCommand, SCOPE_GRAMMAR, type Plur,
} from '@plur-ai/core'
import {
  FOLDER_SCOPE, SERVER_STATE,
  type FolderScopeContext, type ServerSessionState, type SessionTelemetry,
  type ToolProfile, type WriteSessionTarget,
} from './types.js'

export { trustCommand }

/** Profile from the environment. The default when nobody says otherwise. */
export function resolveToolProfile(env: NodeJS.ProcessEnv = process.env): ToolProfile {
  const v = env.PLUR_TOOL_PROFILE
  return v === 'full' ? 'full' : v === 'cursor' ? 'cursor' : 'lean'
}

export const _sessionTelemetry = new Map<string, SessionTelemetry>()

/** TTL for unclosed sessions: 8 hours. Prevents unbounded memory if session_end is never called. */
export const SESSION_TTL_MS = 8 * 60 * 60 * 1000

/**
 * Expired sessions whose telemetry an id-only sweep already dropped, but whose
 * keyed scope registration it could not clear (no Plur in hand). The next
 * plur-bearing sweep clears them; without this list that sweep, which iterates
 * `_sessionTelemetry`, would never see the id and the registration would leak
 * for the life of the process.
 */
const _pendingScopeEvictions = new Set<string>()

const _defaultServerState: ServerSessionState = {
  telemetry: _sessionTelemetry,
  pendingScopeEvictions: _pendingScopeEvictions,
  activeProfile: null,
}

const _serverStates = new Set<ServerSessionState>()

/** Create an isolated state container for one `createServer()` instance. */
export function createServerSessionState(profile: ToolProfile): ServerSessionState {
  const state: ServerSessionState = {
    telemetry: new Map<string, SessionTelemetry>(),
    pendingScopeEvictions: new Set<string>(),
    activeProfile: profile,
  }
  _serverStates.add(state)
  return state
}

/** Detach a closed server instance from the reset tracking registry. */
export function releaseServerSessionState(state: ServerSessionState): void {
  _serverStates.delete(state)
  state.telemetry.clear()
  state.pendingScopeEvictions.clear()
}

/** Resolve the per-server state attached to tool args, falling back to the default state. */
export function _stateOf(args?: object): ServerSessionState {
  if (!args) return _defaultServerState
  const carried = (args as Record<PropertyKey, unknown>)[SERVER_STATE] as ServerSessionState | undefined
  return carried && typeof carried === 'object' && carried.telemetry instanceof Map ? carried : _defaultServerState
}

/** Record the profile a server was constructed with. Called by `createServer`. */
export function setActiveToolProfile(profile: ToolProfile): void {
  _defaultServerState.activeProfile = profile
}

/** Test seam — forget the recorded profile. */
export function _resetActiveToolProfile(): void {
  _defaultServerState.activeProfile = null
}

/** The profile in force: the calling server's profile (when present), else the default/environment. */
export function activeToolProfile(argsOrState?: object | ServerSessionState): ToolProfile {
  const state = argsOrState && 'telemetry' in argsOrState && (argsOrState as ServerSessionState).telemetry instanceof Map
    ? (argsOrState as ServerSessionState)
    : _stateOf(argsOrState)
  return state.activeProfile ?? _defaultServerState.activeProfile ?? resolveToolProfile()
}

export const mcpCanary = new CapabilityCanary({ threshold: 10 })
mcpCanary.expect({
  id: 'session_start_hook',
  description: 'Automatic memory injection via hooks',
  fix: 'Run: npx @plur-ai/plur init',
})
mcpCanary.expect({
  id: 'learn_activity',
  description: 'Learning from corrections',
  fix: 'Call plur_learn when corrected. If using hooks, verify they are installed.',
})

export function _cleanExpiredSessions(plur?: Plur, state: ServerSessionState = _defaultServerState): void {
  const cutoff = Date.now() - SESSION_TTL_MS
  for (const [id, entry] of state.telemetry) {
    if (new Date(entry.started_at).getTime() < cutoff) {
      state.telemetry.delete(id)
      state.pendingScopeEvictions.add(id)
    }
  }
  // Evict expired sessions' keyed scope registrations alongside their
  // telemetry — including ones an earlier id-only sweep expired.
  if (plur) {
    for (const id of state.pendingScopeEvictions) {
      try { plur.clearSessionScope({ session: id }) } catch { /* best-effort */ }
    }
    state.pendingScopeEvictions.clear()
  }
}

/**
 * The session an untagged `plur_inject` / `plur_inject_hybrid` call belongs to.
 *
 * Derived, not stored: one process may serve concurrent sessions, so a single
 * module-level "active session" would be reassigned by overlapping
 * session_start calls and misattribute injects. Answered only when it is
 * UNAMBIGUOUS: with exactly one session open the implicit attribution is
 * correct. With none or several there is no right answer, and recording
 * nothing beats recording against the wrong session. Callers that need
 * attribution under concurrency pass `session_id` explicitly.
 */
export function _implicitSessionId(state: ServerSessionState = _defaultServerState): string | undefined {
  _cleanExpiredSessions(undefined, state)
  if (state.telemetry.size !== 1) return undefined
  return state.telemetry.keys().next().value
}

/**
 * Drop all session telemetry across the default state and any active servers.
 *
 * Exported as a test seam — and usable by an embedding consumer that recycles
 * tool definitions across tenants — so "which sessions are open" is a
 * controllable input.
 */
export function _resetSessionTelemetry(): void {
  _defaultServerState.telemetry.clear()
  _defaultServerState.pendingScopeEvictions.clear()
  for (const state of _serverStates) {
    state.telemetry.clear()
    state.pendingScopeEvictions.clear()
  }
}

/**
 * The `.plur.yaml` scope/domain this server may adopt: only from a directory trusted with `plur trust <dir>`, else a
 * cloned repo could redirect personal notes into a team scope. Trust is checked on the file's own directory from the
 * same read, and fails closed. An ignored file yields `warning` (surfaced at session_start, stderr once per file).
 */
const _warnedUntrustedConfigs = new Set<string>()

/** The scope grammar is core's (shell.ts). The domain one matches the folder question's (core folder-ask.ts): bounded, no spaces or controls. */
const UNTRUSTED_SCOPE_GRAMMAR = SCOPE_GRAMMAR
const UNTRUSTED_DOMAIN_GRAMMAR = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/

/** Untrusted text as quoted data: core's escapedText, cut at 1024 characters. */
function _escapedText(s: string): string {
  return escapedText(s, { max: 1024 })
}

/**
 * The command that turns PLUR back on for a folder-map entry, for the answer
 * the memory tools give in an `off` folder (folder-gate.ts). Same store rule
 * as {@link trustCommand}: a non-default store is named with `--path`, or the
 * change lands in a map this server never reads. Null when the entry cannot
 * be quoted safely.
 */
export function folderOnCommand(entry: string, storageRoot?: string, platform: NodeJS.Platform = process.platform): string | null {
  return plurCommand(['folders', 'set', entry, '--on'], { platform, ...(storageRoot ? { store: storageRoot } : {}) })
}

export const BLANK_SCOPE = 'scope must be a non-empty string. Leave it out to save to the default. Nothing was saved.'

export class RootsDisagreeError extends Error {
  readonly refusal: { saved: false; refused: 'roots-disagree'; choices: string[]; message: string }
  constructor(roots: Array<{ root: string; scope: string | null }>) {
    const choices = [...new Set([...roots.flatMap(r => r.scope ? [r.scope] : []), ...(roots.some(r => !r.scope) ? ['global'] : [])])]
    const message = `This window has folders that save to different places: ${roots.map(r => `${JSON.stringify(r.root)} → ${r.scope ? JSON.stringify(r.scope) : 'this laptop only'}`).join('; ')}. Pass scope to choose: ${choices.map(c => JSON.stringify(c) + (c === 'global' ? ' (this laptop only)' : '')).join(' or ')}. Nothing was saved.`
    super(message)
    this.refusal = { saved: false, refused: 'roots-disagree', choices, message }
  }
}

export function _folderContext(args: object): FolderScopeContext | null {
  const c = (args as Record<PropertyKey, unknown>)[FOLDER_SCOPE] as FolderScopeContext | undefined
  return c && typeof c === 'object' && typeof c.resolve === 'function' ? c : null
}

export const _memoryOff = (args: object): string | undefined => _folderContext(args)?.memoryOff?.why

export async function _readContextScopes(args: { scope?: unknown }): Promise<string[] | undefined> {
  if (args.scope !== undefined) return undefined
  const ctx = _folderContext(args)
  try {
    const ws = ctx?.admitted ? ctx.admitted() : await ctx?.resolve()
    return ws?.roots ? [...new Set(ws.roots.flatMap(r => r.scope ? [r.scope] : []))] : undefined
  } catch { return undefined }
}

export function readTrustedProjectConfig(
  trust: { isDirectoryTrusted(dir: string): boolean; readonly storageRoot?: string },
): { scope?: string; domain?: string; warning?: string } {
  const configPath = findProjectConfigPath()
  const raw = readProjectConfigFromPath(configPath)
  if (!raw.scope && !raw.domain) return {}
  const configDir = configPath ? dirname(configPath) : null
  let trusted = false
  try {
    trusted = configDir !== null && trust.isDirectoryTrusted(configDir)
  } catch {
    trusted = false
  }
  if (trusted) return { scope: raw.scope, domain: raw.domain }
  // The file is untrusted, so its values and its path are data from the
  // repository: grammar-checked, quoted and escaped, never copied as free
  // text into the model's context.
  const declared = [
    raw.scope ? (UNTRUSTED_SCOPE_GRAMMAR.test(raw.scope) ? `scope ${_escapedText(raw.scope)}` : 'an invalid scope') : null,
    raw.domain ? (UNTRUSTED_DOMAIN_GRAMMAR.test(raw.domain) ? `domain ${_escapedText(raw.domain)}` : 'an invalid domain') : null,
  ].filter(Boolean).join(' / ')
  const cmd = trustCommand(configDir, trust.storageRoot)
  const warning =
    `${configPath ? _escapedText(configPath) : '.plur.yaml'} declares ${declared}, but ` +
    `${configDir ? _escapedText(configDir) : 'its directory'} is not a trusted ` +
    `directory — ignoring it and using the local default scope instead. If this project is yours, ` +
    (cmd !== null ? `run: ${cmd}` : 'run `plur trust` for that directory from a terminal.')
  if (configPath && !_warnedUntrustedConfigs.has(configPath)) {
    _warnedUntrustedConfigs.add(configPath)
    try { process.stderr.write(`[plur] ${warning}\n`) } catch { /* never fail a tool over a log line */ }
  }
  return { warning }
}

/** Resolve the session for an injection: explicit argument first, then implicit. */
export function _resolveInjectionSession(args: { session_id?: unknown }): string | undefined {
  const explicit = args.session_id
  if (typeof explicit === 'string' && explicit.length > 0) return explicit
  return _implicitSessionId(_stateOf(args))
}

/** plur_session_scope's note when no session is open. */
export const NO_SESSION_SLOT_WARNING =
  'No session is open, so this is the process-default slot. An id-less plur_learn / plur_inject / plur_recall uses ' +
  'NO session default unless exactly one session is open, so this slot governs neither writes nor the recall ' +
  'dialing context. Call plur_session_start (then plur_session_scope with its session_id) to scope a session.'

/**
 * The session an INJECT passes to core: explicit `session_id`, else the lone open session, else core's
 * `NO_SESSION` — never `undefined`, which would fall back to the last-started session's default (possibly a team
 * scope) and leak an id-less inject into another session's scope. Expired sessions are swept first, so an id past
 * its TTL is no session. Without a FolderScopeContext an id this process never registered is no session, the rule
 * `_writeSession` applies to writes.
 */
export function _resolveWriteSession(args: { session_id?: unknown }, plur: Plur): string {
  const state = _stateOf(args)
  _cleanExpiredSessions(plur, state)
  const chosen = _resolveInjectionSession(args)
  if (chosen === undefined) return NO_SESSION
  if (!_folderContext(args) && !_knownSession(chosen, plur, false, state)) return NO_SESSION
  return chosen
}

/**
 * True when `id` names a session this process knows. Through the server
 * (`viaServer`) only a session started here counts. Outside the server, a
 * session registered in core counts too.
 */
export function _knownSession(
  id: string,
  plur: Plur,
  viaServer: boolean,
  state: ServerSessionState = _defaultServerState,
): boolean {
  if (state.telemetry.has(id)) return true
  if (viaServer) return false
  try { return plur.trackedSessionScopes().includes(id) } catch { return false }
}

/**
 * The session + optional workspace default scope a WRITE passes to core; every
 * default for an unscoped write comes through here.
 * - A scope set by plur_session_scope op:"set" is kept.
 * - A plur_session_start default holds only while the workspace roots are unchanged; otherwise this write uses the
 *   workspace's answer (the default itself is not changed).
 * - No session (none, several unnamed, or unknown id — never the process slot): returns `NO_SESSION` plus
 *   `defaultScope` for the scope every root agrees on (or none) without writing synthetic entries into
 *   `SessionScopeRegistry`.
 */
export async function _writeSession(
  args: { scope?: unknown; session_id?: unknown },
  plur: Plur,
  base?: string | undefined,
  read = false,
  explicitDestinations = false,
): Promise<WriteSessionTarget> {
  if (!read && typeof args.scope === 'string' && args.scope.trim() === '') throw new Error(BLANK_SCOPE)
  const state = _stateOf(args)
  // An explicit id past its TTL resolves to nothing: expire it, and clear its
  // registration, before resolving.
  _cleanExpiredSessions(plur, state)
  const explicit = typeof args.session_id === 'string' && args.session_id.length > 0 ? args.session_id : undefined
  const chosen = base !== undefined ? base : (explicit ?? _implicitSessionId(state))
  const ctx = _folderContext(args)
  // Without the server, an id core holds no registration for is no session:
  // core would answer it with the process slot the last-started session set.
  if (!ctx) return { session: chosen !== undefined && _knownSession(chosen, plur, false, state) ? chosen : NO_SESSION }
  // An id this process never registered has no default.
  const session = chosen !== undefined && _knownSession(chosen, plur, true, state) ? chosen : NO_SESSION
  let ws: Awaited<ReturnType<FolderScopeContext['resolve']>> = null
  try { ws = read && ctx.admitted ? ctx.admitted() : await ctx.resolve() } catch { ws = null }
  const record = session !== NO_SESSION ? state.telemetry.get(session) : undefined
  // A default the caller chose for this session is a destination too, while it holds.
  const chose = record !== undefined && (record.scope_adjusted === true
    || (record.default_scope_source === 'caller' && ws !== null && record.workspace_key === ws.key && record.workspace_scope === ws.scope))
  if (!read && args.scope === undefined && !explicitDestinations && !chose && ws?.roots) throw new RootsDisagreeError(ws.roots)
  if (session !== NO_SESSION) {
    const own = plur.getSessionScope({ session })
    if (record?.scope_adjusted) return { session }
    // A start default holds while the workspace is the one the session
    // started in: the same roots AND the same answer from the resolver, so an
    // edit of the folder map or a .plur.yaml drops it too.
    if (record && own != null && ws !== null && record.workspace_key === ws.key && record.workspace_scope === ws.scope) return { session }
  }
  const scope = ws?.scope ?? null
  return scope === null ? { session: NO_SESSION } : { session: NO_SESSION, defaultScope: scope }
}

/**
 * The session + optional workspace default scope whose default sets the remote
 * dialing context of an unscoped READ (the read-side twin of `_writeSession`).
 * Uses the workspace the folder gate admitted the call in (no second roots
 * request).
 */
export function _readSession(args: { scope?: unknown; session_id?: unknown }, plur: Plur): Promise<WriteSessionTarget> {
  return _writeSession(args, plur, undefined, true)
}

/**
 * Resolve the session a `plur_session_scope` operation targets.
 *
 * Same derivation contract as `_implicitSessionId`: explicit `session_id`
 * always wins; with exactly one session open the implicit answer is
 * unambiguous; with none the process-default slot is the target (the
 * pre-session_start / hookless deployment). With SEVERAL open and no
 * explicit id there is no right answer — `ambiguous` is surfaced so writes
 * (set/clear) can refuse instead of silently landing in the process slot,
 * where one session's scope change would decide another session's writes.
 */
export function _resolveScopeSession(args: { session_id?: unknown }): { session?: string; ambiguous: boolean; open: number } {
  const state = _stateOf(args)
  const explicit = args.session_id
  if (typeof explicit === 'string' && explicit.length > 0) {
    return { session: explicit, ambiguous: false, open: state.telemetry.size }
  }
  _cleanExpiredSessions(undefined, state)
  const open = state.telemetry.size
  if (open === 1) return { session: state.telemetry.keys().next().value, ambiguous: false, open }
  return { session: undefined, ambiguous: open > 1, open }
}

/** Record pack counts from an InjectionResult into the active session's telemetry. */
export function _recordInjectionTelemetry(
  session_id: string | undefined,
  injected_packs: Record<string, number> | undefined,
  state: ServerSessionState = _defaultServerState,
): void {
  if (!session_id) return
  const entry = state.telemetry.get(session_id)
  if (!entry) return

  // The CALL is counted whether or not it injected anything. Core only builds
  // `injected_packs` when at least one engram was injected, so returning early
  // on its absence would undercount exactly when retrieval does badly (no
  // match, or a BM25 fallback while the embedder loads), biasing the metric
  // toward sessions that went well.
  entry.injection_calls++

  if (!injected_packs) return
  for (const [pack, count] of Object.entries(injected_packs)) {
    entry.pack_counts[pack] = (entry.pack_counts[pack] ?? 0) + count
  }
}
