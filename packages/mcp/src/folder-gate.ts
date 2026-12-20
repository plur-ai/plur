import {
  folderOffEntries, folderMapProblem, folderAsk, hostFolderAsk, folderNonceOutstanding, folderNotNowGiven, endFolderNonceSession,
  sweepFolderNonces, coversHomeOrRoot, workspaceScopeDecision, FOLDER_NONCE_TTL_MS, type WorkspaceScopeDecision, type FolderMapProblem, type Plur, type FolderAsk, type FolderAskAnswer,
  type FolderAskHost, escapedText, isDisplaySafeText,
} from '@plur-ai/core'
import { folderMapAdvice } from './folder-map-advice.js'
import { fileURLToPath } from 'url'
import { randomBytes } from 'crypto'
import { execFileSync } from 'child_process'
import { readFileSync, realpathSync, statSync } from 'fs'
import { dirname, isAbsolute, resolve, sep } from 'path'
import { folderOnCommand } from './tools/session-state.js'
import { REGISTERED_ADMIN_UNGATED_TOOLS, REGISTERED_FOLDER_GATED_TOOLS } from './tools/admin.js'

/**
 * MCP tools gated by the folder map (`plur: off` returns a non-error off answer and touches no store/outbox/remote).
 * Every tool is in either this set or `ADMIN_UNGATED_TOOLS` (never both); the gate never writes `folders.yaml`.
 */
export const FOLDER_GATED_TOOLS: ReadonlySet<string> = REGISTERED_FOLDER_GATED_TOOLS

/** Tools that remain available when memory is off or undecided (read local state only, no engram text). */
export const ADMIN_UNGATED_TOOLS: ReadonlySet<string> = REGISTERED_ADMIN_UNGATED_TOOLS

/** Why memory does nothing here. `decided`: it was turned off, or the folder map is broken. */
export interface MemoryOff { why: string; decided: boolean }

/** The non-error answer a gated tool gives in an `off` folder (or under a broken map). */
export interface FolderOffAnswer {
  success: true
  plur: 'off'
  /** Folder path (escaped via `escapedText` if it contains line-break, bidi, or zero-width chars). */
  folder?: string
  reason?: 'folder-map-unreadable' | 'workspace-unknown' | 'not-now' | 'folder-cannot-be-asked' | 'folder-ask-failed'
  file?: string
  /** For a broken map: where the problem is (1-based). */
  line?: number
  column?: number
  /** Whether `plur folders repair` can fix it. */
  fixable?: boolean
  /** The exact command to run, only after the user agrees (when fixable). */
  repair_command?: string
  /** What that command changes (lines and keys, no values): show it to the user first. */
  repair_summary?: string
  message: string
}

/** The `folder` field of an off answer: the path, or its escaped form when it would not display as what it is. */
function folderField(folder: string): string {
  return isDisplaySafeText(folder) ? folder : escapedText(folder)
}

function log(line: string): void {
  try { process.stderr.write(`[plur] ${line}\n`) } catch { /* never fail a tool over a log line */ }
}

/** Build a non-error `plur: 'off'` response with shared defaults. */
function offAnswer(message: string, fields?: Omit<FolderOffAnswer, 'success' | 'plur' | 'message'>): FolderOffAnswer {
  return { success: true, plur: 'off', ...fields, message }
}

function unreadable(problem: FolderMapProblem, root: string): FolderOffAnswer {
  const advice = folderMapAdvice(problem, root)
  return offAnswer(
    `PLUR memory is paused: the folder map ${escapedText(problem.file)} ${problem.problem}. ` +
    `Until it is fixed, PLUR cannot tell whether memory is allowed in this folder, so nothing was read from or ` +
    `written to memory. This is not an error — carry on without memory. ${advice.text}`,
    {
      reason: 'folder-map-unreadable',
      file: problem.file,
      ...(problem.line !== undefined ? { line: problem.line } : {}),
      ...(problem.column !== undefined ? { column: problem.column } : {}),
      fixable: problem.fixable,
      ...(advice.command ? { repair_command: advice.command } : {}),
      ...(advice.summary ? { repair_summary: advice.summary } : {}),
    },
  )
}

/** Return an `off` answer when the folder map cannot be read or any folder resolves to `off` (re-read on every call), else null. */
export function folderOffAnswer(plur: Plur, dirs: string[], options?: { readOnly?: boolean }): FolderOffAnswer | null {
  const root = plur.storageRoot
  let problem: FolderMapProblem | null
  try {
    problem = folderMapProblem(root)
  } catch (err) {
    problem = { file: `${root}/folders.yaml`, problem: `could not be checked (${(err as Error)?.message ?? err})`, fixable: false }
  }
  if (problem) {
    log(`folder map ${problem.file} ${problem.problem}; memory tools do nothing until it is fixed.`)
    return unreadable(problem, root)
  }
  for (const dir of dirs) {
    let mode: string
    try {
      mode = plur.resolveFolderPolicy(dir, options).mode
    } catch (err) {
      const why = `could not be applied to ${escapedText(dir)} (${(err as Error)?.message ?? err})`
      log(`folder map: ${why}; memory tools do nothing.`)
      return unreadable({ file: `${root}/folders.yaml`, problem: why, fixable: false }, root)
    }
    if (mode !== 'off') continue
    let entries: string[] = []
    try { entries = folderOffEntries(dir, { root }).map(e => e.path) } catch { /* name the folder itself */ }
    if (entries.length === 0) entries = [dir]
    const cmds = entries.map(e => folderOnCommand(e, root))
    const how = cmds.every(c => c !== null)
      ? cmds.join(entries.length > 1 ? ' and ' : '')
      : `plur folders set <folder> --on for ${entries.length > 1 ? 'each of ' : ''}${entries.map(e => escapedText(e)).join(', ')} (see plur folders list)`
    const through = entries.length === 1 && entries[0] === dir
      ? ''
      : ` through ${entries.length > 1 ? 'the entries' : 'the entry'} ${entries.map(e => escapedText(e)).join(', ')}`
    return offAnswer(
      `PLUR is off for this folder (${escapedText(dir)}): your folder map turns memory off here${through}, ` +
      `so nothing was read from or written to memory. This is not an error — carry on without memory. ` +
      `Only the user can turn it back on, from a terminal: ${how}`,
      { folder: folderField(dir) },
    )
  }
  return null
}

/** What {@link createWorkspaceDirs} needs from an MCP server. */
export interface RootsServer {
  getClientCapabilities(): { roots?: unknown } | undefined
  listRoots(params?: undefined, options?: { timeout?: number }): Promise<{ roots: Array<{ uri: string }> }>
  setNotificationHandler(method: 'notifications/roots/list_changed', handler: () => void): void
}

/**
 * Resolve MCP `roots/list` plus cwd; fails closed (returns null, never falls back to cwd) if roots cannot be
 * fetched or resolved to local folders. Caches only with `roots.listChanged` and never caches failures.
 */
export function createWorkspaceDirs(
  server: RootsServer,
  opts: { timeoutMs?: number; cwd?: () => string } = {},
): { dirs(): Promise<string[] | null>; workspace(): Promise<Workspace | null> } {
  const timeout = opts.timeoutMs ?? 2000
  const cwd = opts.cwd ?? (() => process.cwd())
  let cached: { gen: number; dirs: string[] } | null = null
  let gen = 0
  let pending: { gen: number; promise: Promise<string[] | null> } | null = null
  server.setNotificationHandler('notifications/roots/list_changed', () => {
    gen++
    cached = null
    pending = null
  })
  const request = (g: number): Promise<string[] | null> =>
    server.listRoots(undefined, { timeout }).then(
      ({ roots }) => {
        // Any root that cannot resolve to a local folder fails closed with nothing cached.
        const dirs: string[] = []
        for (const r of roots) {
          let dir: string | null = null
          try {
            if (typeof r.uri === 'string' && /^file:\/\//i.test(r.uri)) dir = fileURLToPath(r.uri.replace(/^file:/i, 'file:'))
          } catch { dir = null }
          if (dir === null) {
            log(`a workspace root the server cannot resolve to a local folder (${escapedText(String(r.uri), { max: 200 })}); memory tools do nothing for this call.`)
            return null
          }
          dirs.push(dir)
        }
        // Cache only when the client promises to say when its roots change;
        // without listChanged, ask on every call.
        if (g === gen && listChanged()) cached = { gen: g, dirs }
        return dirs
      },
      (err: unknown) => {
        log(`roots/list failed (${(err as Error)?.message ?? err}); memory tools do nothing for this call, the next call asks the client again.`)
        return null
      },
    ).finally(() => { if (pending?.gen === g) pending = null })
  const listChanged = (): boolean => {
    const roots = server.getClientCapabilities()?.roots as { listChanged?: boolean } | undefined
    return roots?.listChanged === true
  }
  const clientRoots = async (): Promise<string[] | null> => {
    if (!server.getClientCapabilities()?.roots) return []
    for (let attempt = 0; attempt < 3; attempt++) {
      if (cached && cached.gen === gen) return cached.dirs
      const g = gen
      // Share in-flight request only with `listChanged`; otherwise a call must not join a pre-switch request.
      let promise: Promise<string[] | null>
      if (listChanged()) {
        if (!pending || pending.gen !== g) pending = { gen: g, promise: request(g) }
        promise = pending.promise
      } else {
        promise = request(g)
      }
      const dirs = await promise
      if (dirs === null) return null
      if (g === gen) return dirs
      // The roots changed while we waited: that answer is stale, ask again.
    }
    return null
  }
  return {
    async dirs() {
      const roots = await clientRoots()
      return roots === null ? null : [...new Set([...roots, cwd()])]
    },
    async workspace() {
      const roots = await clientRoots()
      return roots === null ? null : { roots: [...new Set(roots)], cwd: cwd() }
    },
  }
}

/** The editor's workspace as the folder gate needs it: the client's roots, and the server's own cwd. */
export interface Workspace { roots: string[]; cwd: string }

/** The answer a gated tool gives when the editor's workspace folders could not be fetched. */
export function workspaceUnknownAnswer(): FolderOffAnswer {
  return offAnswer(
    `PLUR couldn't get the editor's workspace folders (the MCP roots request failed, timed out, or named a ` +
    `folder that is not on this machine), so it cannot tell whether memory is allowed here: memory is off for ` +
    `this call, and nothing was read from or written to memory. This is not an error. The next call will ask ` +
    `again; if the editor's roots keep failing, memory stays off until they work.`,
    { reason: 'workspace-unknown' },
  )
}

/** The non-error answer a gated tool gives in an undecided folder: the folder question. */
export interface FolderAskPayload {
  success: true
  plur: 'ask'
  folder: string
  /** The whole question, as the editor hooks word it, with every command. */
  question: string
  /** Each offered answer and the command that records it (one nonce each). */
  answers: FolderAskAnswer[]
}

/** Every workspace folder is `on`: the tool runs, with the folder map's scope when there is one. */
export interface FolderOn { plur: 'on'; scope?: string }

/** `ps` etime (`[[dd-]hh:]mm:ss`) in seconds, or null. */
export function parseEtime(etime: string): number | null {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(etime.trim())
  if (!m) return null
  return (Number(m[1] ?? 0) * 86400) + (Number(m[2] ?? 0) * 3600) + Number(m[3]) * 60 + Number(m[4])
}

/**
 * Parse `/proc/<pid>/stat` for `ppid` and epoch `startedAt` (ms).
 * Splits after the last `)` because process names can contain spaces or parentheses.
 */
export function parseProcStat(stat: string, bootTimeMs: number, clkTck = 100): { ppid: number; startedAt: number } | null {
  const close = stat.lastIndexOf(')')
  if (close < 0) return null
  const fields = stat.slice(close + 1).trim().split(/\s+/)
  // Field 3 (state) is fields[0]; field 4 (ppid) is fields[1]; field 22 (starttime ticks) is fields[19].
  if (fields.length <= 19) return null
  const ppid = Number(fields[1])
  const startTicks = Number(fields[19])
  if (!Number.isInteger(ppid) || ppid < 0 || !Number.isFinite(startTicks) || startTicks < 0) return null
  return { ppid, startedAt: bootTimeMs + Math.round((startTicks / clkTck) * 1000) }
}

function readLinuxBootTimeMs(): number | null {
  try {
    const stat = readFileSync('/proc/stat', 'utf8')
    const m = /^btime\s+(\d+)\b/m.exec(stat)
    return m ? Number(m[1]) * 1000 : null
  } catch {
    return null
  }
}

function readProcProcess(pid: number, bootTimeMs: number): { ppid: number; startedAt: number } | null {
  try {
    return parseProcStat(readFileSync(`/proc/${pid}/stat`, 'utf8'), bootTimeMs)
  } catch {
    return null
  }
}

function readPsProcess(pid: number, now: number): { ppid: number; startedAt: number } | null {
  try {
    const line = execFileSync('ps', ['-o', 'ppid=,etime=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    const m = /^(\d+)\s+(\S+)$/.exec(line)
    if (!m) return null
    const secs = parseEtime(m[2])
    if (secs === null) return null
    return { ppid: Number(m[1]), startedAt: now - secs * 1000 }
  } catch {
    return null
  }
}

const MAX_ANCESTOR_DEPTH = 8

/**
 * Ancestor processes (nearest first, up to 8 levels) with start times so a host's folder question can be reused.
 * Walks only the ancestor chain (Linux `/proc/<pid>/stat`, macOS/BSD targeted `ps -p <pid>`) with a cycle guard.
 * Returns `[]` when unavailable; without a start time a process is never matched (prevents PID reuse).
 */
export function ancestorHosts(now: number = Date.now()): FolderAskHost[] {
  if (process.platform === 'win32') return []
  const bootTimeMs = process.platform === 'linux' ? readLinuxBootTimeMs() : null
  const out: FolderAskHost[] = []
  const seen = new Set<number>([process.pid])
  let pid = process.ppid
  while (pid > 1 && out.length < MAX_ANCESTOR_DEPTH && !seen.has(pid)) {
    seen.add(pid)
    const info = bootTimeMs !== null ? readProcProcess(pid, bootTimeMs) : readPsProcess(pid, now)
    if (!info) break
    out.push({ pid, startedAt: info.startedAt })
    pid = info.ppid
  }
  return out
}

/** Default write scope when every workspace root (else cwd) resolves `on` to the same scope; otherwise null. */
export function workspaceWriteScope(plur: Plur, ws: Workspace): WorkspaceScopeDecision {
  return workspaceScopeDecision(ws.roots.length > 0 ? ws.roots : [ws.cwd], dir => plur.resolveFolderPolicy(dir))
}

function realDir(p: string): string {
  try { return realpathSync.native(p) } catch { return resolve(p) }
}

function isWithinRoot(target: string, root: string): boolean {
  if (target === root) return true
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  return target.startsWith(prefix)
}

export type SubfolderScopeResult =
  | { ok: true; scope: string | null; key: string; dir: string }
  | { ok: false; error: string }

function resolveCandidateDir(roots: string[], trimmed: string): { ok: true; realTarget: string } | { ok: false; error: string } {
  if (!isAbsolute(trimmed) && roots.length > 1) {
    return { ok: false, error: 'Relative folder hint is ambiguous when multiple workspace roots are open; pass an absolute path.' }
  }
  const candidate = isAbsolute(trimmed) ? trimmed : resolve(roots[0]!, trimmed)
  try {
    const realTarget = realpathSync.native(candidate)
    if (!statSync(realTarget).isDirectory()) return { ok: false, error: `folder "${trimmed}" is not a directory.` }
    return { ok: true, realTarget }
  } catch {
    return { ok: false, error: `folder "${trimmed}" does not exist or cannot be accessed.` }
  }
}

/**
 * Resolve an explicit `folder` hint inside an admitted workspace (#1980).
 * Refuses any path outside the workspace roots (including symlinks and `..`)
 * and applies the exact same folder-map and git-origin trust rules as a root.
 */
export function resolveWorkspaceSubfolder(plur: Plur, ws: Workspace, folder: string): SubfolderScopeResult {
  const trimmed = folder.trim()
  if (!trimmed || trimmed.includes('\0')) return { ok: false, error: 'folder must be a valid path inside the workspace.' }
  const roots = ws.roots.length > 0 ? ws.roots : [ws.cwd]
  const resolved = resolveCandidateDir(roots, trimmed)
  if (!resolved.ok) return resolved
  if (!roots.map(realDir).some(r => isWithinRoot(resolved.realTarget, r))) {
    return { ok: false, error: `folder "${trimmed}" is outside the open workspace roots.` }
  }
  const off = folderOffAnswer(plur, [resolved.realTarget])
  if (off !== null) return { ok: false, error: off.message }
  const subWs: Workspace = { cwd: resolved.realTarget, roots: [resolved.realTarget] }
  const decision = workspaceWriteScope(plur, subWs)
  return { ok: true, scope: decision.kind === 'agreed' ? decision.scope : null, key: workspaceKey(subWs), dir: resolved.realTarget }
}

/** The workspace's identity for a session default: its roots, or its start folder. */
export function workspaceKey(ws: Workspace): string {
  const inputs = ws.roots.length > 0 ? ws.roots : [ws.cwd]
  const real = inputs.map(i => { try { return realpathSync.native(i) } catch { return resolve(i) } })
  return JSON.stringify([ws.roots.length > 0 ? 'roots' : 'cwd', ...[...new Set(real)].sort()])
}

/** True for the home folder, a filesystem root or a folder above home. */
function isHomeOrAbove(dir: string): boolean {
  try { return coversHomeOrRoot(dir) } catch { return true }
}

/** True for a filesystem root (`/`, `C:\\`): not a project folder, never asked about. */
function isFilesystemRoot(dir: string): boolean {
  const r = resolve(dir)
  return dirname(r) === r
}

/** The folders of a workspace that need a decision before memory works; see createFolderGate's check(). */
function askableFolders(workspace: Workspace): string[] {
  const usableRoots = workspace.roots.filter(r => !isHomeOrAbove(r))
  return (usableRoots.length > 0 ? usableRoots : isHomeOrAbove(workspace.cwd) ? [] : [workspace.cwd]).filter(d => !isFilesystemRoot(d))
}

/**
 * Per-MCP-session folder gate (`off` > `ask` > `on`). Never writes `folders.yaml`; binds folder-question
 * nonces to this session (foreign/unbound nonces are refused), and never asks about home or filesystem roots.
 */
export function createFolderGate(plur: Plur, opts: { sessionId?: string; hosts?: () => FolderAskHost[] } = {}): {
  sessionId: string
  /**
   * The off answer, the folder question, or — every folder decided `on` — the
   * folder map's write scope for the workspace, only when every folder has
   * the same one, for plur_session_start's default and
   * the unscoped writes.
   */
  check(workspace: Workspace): FolderOffAnswer | FolderAskPayload | FolderOn
  /** Why memory does nothing in this workspace, or null where it works. `cwd` alone: the editor's folders could not be read. Asks no question, writes nothing. */
  whyOff(workspace: Workspace | { cwd: string }): MemoryOff | null
  end(): void
} {
  const sessionId = opts.sessionId ?? `mcp-${randomBytes(8).toString('hex')}`
  // Nonce files left by sessions that never closed (a server killed
  // outright) are removed once their nonces have expired.
  try { sweepFolderNonces(plur.storageRoot) } catch { /* best-effort */ }
  /** The question built for a workspace folder, by that folder, while it is undecided. */
  const asked = new Map<string, { ask: FolderAsk; issuedAt: number; reason?: string }>()
  const notNow = new Set<string>()
  /** Set by end(): a closing session issues no new question (no nonce outlives it). */
  let ended = false
  // Re-issue a minute before core would call the nonces expired.
  const reissueAfter = Math.max(0, FOLDER_NONCE_TTL_MS - 60_000)
  // The processes that may have asked already, looked up once, when
  // first needed.
  let hosts: FolderAskHost[] | null = null
  const hostList = (): FolderAskHost[] => {
    if (hosts === null) {
      try { hosts = (opts.hosts ?? ancestorHosts)() } catch { hosts = [] }
    }
    return hosts
  }
  /** The host's question this session is showing, by folder, with this session's "not now" nonce. */
  const hosted = new Map<string, FolderAsk>()

  const notNowAnswer = (folder: string): FolderOffAnswer => offAnswer(
    `PLUR memory is off in this folder (${escapedText(folder)}) for the rest of this session: the user answered ` +
    `"not now" to the folder question, so nothing was read from or written to memory. This is not an error — carry ` +
    `on without memory, and do not ask again. The folder is still undecided; a new session will ask.`,
    { reason: 'not-now', folder: folderField(folder) },
  )

  const recordNotNow = (dir: string, folder: string): FolderOffAnswer => {
    log(`folder ${escapedText(folder)}: the user answered "not now"; memory tools do nothing for the rest of this session.`)
    notNow.add(dir)
    asked.delete(dir)
    hosted.delete(dir)
    return notNowAnswer(folder)
  }

  const outstanding = (nonce: string): boolean => {
    try { return folderNonceOutstanding(plur.storageRoot, sessionId, nonce) } catch { return false }
  }

  /** Read-only check used by side-effect-free `whyOff()`. */
  const hasNotNow = (dir: string): boolean => {
    if (notNow.has(dir)) return true
    const entry = asked.get(dir)
    if (entry?.ask.notNowNonce !== undefined && folderNotNowGiven(plur.storageRoot, sessionId, entry.ask.notNowNonce)) return true
    const shown = hosted.get(dir)
    return shown?.notNowNonce !== undefined && shown.hostSession !== undefined &&
      folderNotNowGiven(plur.storageRoot, shown.hostSession, shown.notNowNonce)
  }

  /** Check whether the user answered "not now" for `dir`; marks memory off and never asks again this session. */
  const notNowGiven = (dir: string): FolderOffAnswer | null => {
    const entry = asked.get(dir)
    if (entry?.ask.notNowNonce === undefined) return null
    if (!folderNotNowGiven(plur.storageRoot, sessionId, entry.ask.notNowNonce)) return null
    return recordNotNow(dir, entry.ask.folder)
  }

  const askFor = (dir: string, policy: ReturnType<Plur['resolveFolderPolicy']>): FolderOffAnswer | FolderAskPayload => {
    const given = notNowGiven(dir)
    if (given) return given
    let entry = asked.get(dir)
    if (entry && ((!entry.ask.notice && Date.now() - entry.issuedAt > reissueAfter) || entry.reason !== policy.reason)) {
      asked.delete(dir)
      entry = undefined
    }
    if (entry && entry.ask.nonces.some(n => !outstanding(n))) {
      asked.delete(dir)
      entry = undefined
    }
    // Reuse a host process's active folder question (e.g. opencode plugin) instead of issuing a second nonce set.
    if (!entry && !ended) {
      const shown = hosted.get(dir)
      if (shown) {
        if (shown.notNowNonce !== undefined && shown.hostSession !== undefined &&
          folderNotNowGiven(plur.storageRoot, shown.hostSession, shown.notNowNonce)) {
          return recordNotNow(dir, shown.folder)
        }
        let still: FolderAsk | null = null
        try { still = hostFolderAsk({ dir, policy, root: plur.storageRoot, hosts: hostList(), plur }) } catch { /* treated as gone */ }
        if (still && still.nonces.every(n => shown.nonces.includes(n))) {
          return { success: true, plur: 'ask', folder: shown.folder, question: shown.text, answers: shown.answers }
        }
        hosted.delete(dir)
      } else {
        let found: FolderAsk | null = null
        try {
          const list = hostList()
          if (list.length > 0) found = hostFolderAsk({ dir, policy, root: plur.storageRoot, hosts: list, offerNotNow: true, plur })
        } catch (err) {
          log(`folder question of the host process could not be read (${(err as Error)?.message ?? err}).`)
        }
        if (found && !found.notice) {
          hosted.set(dir, found)
          return { success: true, plur: 'ask', folder: found.folder, question: found.text, answers: found.answers }
        }
      }
    }
    if (!entry && ended) {
      return offAnswer(
        `PLUR has no decision for this folder (${escapedText(dir)}) and this session is closing, so it did not ` +
        `ask; nothing was read from or written to memory. This is not an error. A new session will ask.`,
        { reason: 'folder-ask-failed', folder: folderField(dir) },
      )
    }
    if (!entry) {
      let ask: FolderAsk | null = null
      try {
        ask = folderAsk({ dir, policy, sessionId, root: plur.storageRoot, plur, claim: () => true, bindSession: true, mcp: true })
      } catch (err) {
        log(`folder question for ${escapedText(dir)} could not be built (${(err as Error)?.message ?? err}).`)
      }
      if (!ask) {
        return offAnswer(
          `PLUR has no decision for this folder (${escapedText(dir)}) and could not prepare the question that asks ` +
          `the user, so nothing was read from or written to memory. This is not an error — carry on without memory. ` +
          `The next call tries again; the user can also decide from a terminal: plur folders set <folder> --on | --off.`,
          { reason: 'folder-ask-failed', folder: folderField(dir) },
        )
      }
      entry = { ask, issuedAt: Date.now(), ...(policy.reason ? { reason: policy.reason } : {}) }
      asked.set(dir, entry)
    }
    if (entry.ask.notice) {
      // A folder the question cannot name safely in a command: no command,
      // no nonce. Memory stays off here until the user sets it by hand.
      return offAnswer(entry.ask.text, { reason: 'folder-cannot-be-asked', folder: folderField(entry.ask.folder) })
    }
    return { success: true, plur: 'ask', folder: entry.ask.folder, question: entry.ask.text, answers: entry.ask.answers }
  }

  return {
    sessionId,
    check(workspace) {
      // Check `off` on every folder including cwd (checking more folders only ever turns memory off).
      const off = folderOffAnswer(plur, [...new Set([...workspace.roots, workspace.cwd])])
      if (off) return off
      const askable = askableFolders(workspace)
      const on: Array<{ dir: string; scope?: string }> = []
      for (const dir of askable) {
        let policy: ReturnType<Plur['resolveFolderPolicy']>
        try {
          policy = plur.resolveFolderPolicy(dir)
        } catch (err) {
          const why = `could not be applied to ${escapedText(dir)} (${(err as Error)?.message ?? err})`
          log(`folder map: ${why}; memory tools do nothing.`)
          return unreadable({ file: `${plur.storageRoot}/folders.yaml`, problem: why, fixable: false }, plur.storageRoot)
        }
        if (policy.mode === 'ask') {
          if (notNow.has(dir)) return notNowAnswer(asked.get(dir)?.ask.folder ?? dir)
          return askFor(dir, policy)
        }
        // A "not now" given this session still holds even if an untrusted `.plur.yaml` appears later.
        if (policy.reason === 'untrusted-plur-yaml') {
          if (notNow.has(dir)) return notNowAnswer(dir)
          const given = notNowGiven(dir)
          if (given) return given
        }
        if (policy.mode !== 'on' && policy.mode !== 'remote-only') {
          return folderOffAnswer(plur, [dir]) ?? offAnswer(
            `PLUR is off for this folder (${escapedText(dir)}): your folder map turns memory off here, so nothing ` +
            `was read from or written to memory. This is not an error — carry on without memory.`,
            { folder: folderField(dir) },
          )
        }
        on.push({ dir, ...(policy.scope ? { scope: policy.scope } : {}) })
      }
      const scopeDecision = workspaceWriteScope(plur, workspace)
      const scope = scopeDecision.kind === 'agreed' ? scopeDecision.scope : undefined
      // Answered scopes reach writes via the workspace resolver; the process-wide scope slot is never set.
      for (const { dir } of on) {
        hosted.delete(dir)
        if (!asked.has(dir)) continue
        asked.delete(dir)
        notNow.delete(dir)
      }
      return { plur: 'on', ...(scope ? { scope } : {}) }
    },
    whyOff(workspace) {
      const unreadableMap = { why: 'the folder map cannot be read', decided: true }
      const turnedOff = { why: 'memory is off in this folder', decided: true }
      const known = 'roots' in workspace ? workspace : null
      const off = folderOffAnswer(plur, [...new Set([...known?.roots ?? [], workspace.cwd])], { readOnly: true })
      if (off) return off.reason === 'folder-map-unreadable' ? unreadableMap : turnedOff
      if (!known) return { why: "the editor's workspace folders could not be read", decided: false }
      for (const dir of askableFolders(known)) {
        try {
          const { mode, reason } = plur.resolveFolderPolicy(dir, { readOnly: true })
          if (mode === 'off' || ((mode === 'ask' || reason === 'untrusted-plur-yaml') && hasNotNow(dir))) return turnedOff
          if (mode === 'ask') return { why: 'there is no decision about memory in this folder yet', decided: false }
        } catch { return unreadableMap }
      }
      return null
    },
    end() {
      ended = true
      asked.clear()
      hosted.clear()
      try { endFolderNonceSession(plur.storageRoot, sessionId) } catch { /* best-effort */ }
    },
  }
}
