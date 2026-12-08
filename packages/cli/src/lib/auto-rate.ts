import {
  appendFileSync, readFileSync, openSync, fstatSync, readSync, closeSync, existsSync,
  renameSync, unlinkSync, readdirSync, writeSync, fsyncSync, utimesSync,
} from 'fs'
import { createHash } from 'crypto'
import { join, dirname, basename } from 'path'
import { tmpdir } from 'os'
import { spawn } from 'child_process'
import {
  rateInjectedEngrams,
  extractSelfReportedLearnings,
  findProjectConfigPath,
  readProjectConfigFromPath,
  bareEngramId,
  FEEDBACK_SOURCE_CAPABILITY,
  EMPTY_LOCK_GRACE_MS,
  lockFile,
  type RatedEngram,
} from '@plur-ai/core'
import { createPlur, type GlobalFlags } from '../plur.js'
import { safeSessionKey } from './session-key.js'
import { ensureSessionDir, sessionDirSafeToSweep, cleanupStaleSessionFiles } from './codex-hook-io.js'

/**
 * Automatic rating of injected engrams at the end of a turn, shared by every editor (`plur hook-auto-rate`).
 * 1. Inject hooks call {@link recordInjected} with ids only (never text), per (editor, session), in a vetted dir.
 * 2. The end-of-turn hook queues the reply for a detached worker (`--worker`), which rates unrated ids with core's
 *    `rateInjectedEngrams` and sends verdicts >= 0.6 as `source: 'auto'` feedback (ranking only). The hook never
 *    does store work: it would overrun the editor's budget and could leave the lock behind.
 * At most one verdict per engram per session: ids are recorded as rated BEFORE feedback (write-ahead).
 * Fast path: nothing to rate and capture off → no store opened. Env: PLUR_AUTO_RATE=0|false|off disables rating;
 * PLUR_AUTO_CAPTURE=1|true|on enables capture.
 */

export type AutoRateEditor = 'claude' | 'codex' | 'cursor' | 'agy'

const DIR = join(tmpdir(), 'plur-auto-rate')

/** Test seam — where the per-session id lists live. */
export function autoRateDir(): string {
  return DIR
}

export function autoRateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.PLUR_AUTO_RATE ?? '').trim().toLowerCase()
  return !(v === '0' || v === 'false' || v === 'off')
}

export function autoCaptureEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.PLUR_AUTO_CAPTURE ?? '').trim().toLowerCase()
  return v === '1' || v === 'true' || v === 'on'
}

/**
 * How many end-of-turn replies an injected engram is checked against before
 * it is settled without a verdict. Without a cap, an engram the reply never
 * mentions stays pending all session and every turn's hook opens the store;
 * with it, the fast path returns after this many turns.
 */
export const AUTO_RATE_MAX_TURNS = 3

/**
 * Server time for ALL the team saves of one hook run together — every
 * statement of every turn the run drains. Well inside the inline watchdog
 * (hook-auto-rate, 9 s): every save must have reached the server or fallen
 * through to the outbox before the watchdog can exit. One budget for the run,
 * not one per statement — three statements at 3 s each would already pass the
 * watchdog. Once it is spent, the remaining statements go straight to the
 * outbox (a minimal deadline aborts their request at once).
 */
export const AUTO_CAPTURE_REMOTE_TIMEOUT_MS = 4_000
/** Floor for a statement's deadline once the run's budget is spent. */
const AUTO_CAPTURE_SPENT_MS = 1

function fileFor(editor: AutoRateEditor, sessionId: string, kind: 'injected' | 'rated' | 'tries' | 'queue' | 'queue-ws' | 'worker'): string {
  return join(DIR, `${editor}-${safeSessionKey(sessionId)}.${kind}`)
}

function readIds(path: string): string[] {
  try {
    return readFileSync(path, 'utf8').split('\n').map(s => s.trim()).filter(Boolean)
  } catch {
    return []
  }
}

/**
 * One id per line, appended: each line is far below PIPE_BUF, so concurrent
 * hooks (Claude Code runs async hooks in parallel) cannot tear each other's
 * writes. Fail-open: a hook must never break because this bookkeeping could
 * not be written — the only cost is that the turn is not rated.
 */
function appendIds(path: string, ids: string[]): boolean {
  if (ids.length === 0) return true
  if (!ensureSessionDir(DIR)) return false
  try {
    appendFileSync(path, ids.join('\n') + '\n', { mode: 0o600 })
    return true
  } catch {
    // Fail-open for the hook — but the caller learns the record did not land.
    // The write-ahead "rated" record decides whether the verdict may be
    // applied at all.
    return false
  }
}

/**
 * Take the one verdict `id` may get in this session, in one step: an exclusive
 * create decides between two workers, and the record the next turn reads is on
 * disk before the verdict is applied. False: taken already, or not recorded.
 */
function claimVerdict(ratedFile: string, id: string): boolean {
  if (!ensureSessionDir(DIR)) return false
  try {
    closeSync(openSync(`${ratedFile}.${createHash('sha256').update(id).digest('hex').slice(0, 20)}`, 'wx', 0o600))
    const fd = openSync(ratedFile, 'a', 0o600)
    try { writeSync(fd, `${id}\n`); fsyncSync(fd) } finally { closeSync(fd) }
    return true
  } catch {
    return false
  }
}

/** Record the ids an inject hook just delivered for this editor session. */
export function recordInjected(editor: AutoRateEditor, sessionId: unknown, ids: unknown): void {
  try {
    if (!autoRateEnabled()) return
    if (typeof sessionId !== 'string' || !sessionId) return
    if (!Array.isArray(ids)) return
    const clean = ids.filter((id): id is string => typeof id === 'string' && id.length > 0 && !/\s/.test(id))
    appendIds(fileFor(editor, sessionId, 'injected'), clean)
  } catch { /* fail-open */ }
}

/**
 * Ids injected in this session that have neither had an automatic verdict
 * nor been checked against {@link AUTO_RATE_MAX_TURNS} replies already.
 */
export function pendingInjected(editor: AutoRateEditor, sessionId: string): string[] {
  const rated = new Set(readIds(fileFor(editor, sessionId, 'rated')))
  const tries = new Map<string, number>()
  for (const id of readIds(fileFor(editor, sessionId, 'tries'))) tries.set(id, (tries.get(id) ?? 0) + 1)
  return [...new Set(readIds(fileFor(editor, sessionId, 'injected')))]
    .filter(id => !rated.has(id) && (tries.get(id) ?? 0) < AUTO_RATE_MAX_TURNS)
}

export interface AutoRateOutcome {
  /** Verdicts that were applied. */
  rated: RatedEngram[]
  /** Statements written by auto-capture (0 unless PLUR_AUTO_CAPTURE opts in). */
  captured: number
}

interface QueuedTurn {
  reply: string
  cwd?: string
  /**
   * The scope already decided for the whole workspace (Cursor): a string, or
   * null for no scope. Absent (other editors, and lines queued by an older
   * version): decided from `cwd` alone.
   */
  workspaceScope?: string | null
}

/**
 * Hook side: queue this turn for the background worker. Returns false (and
 * writes nothing) when there is nothing to do — nothing pending, capture off.
 * Cheap: a couple of small file reads and one append.
 */
export function enqueueTurn(opts: { editor: AutoRateEditor; sessionId: string; reply: string; cwd?: string; workspaceScope?: string | null }): boolean {
  try {
    const reply = typeof opts.reply === 'string' ? opts.reply : ''
    if (!reply.trim() || !opts.sessionId) return false
    const pending = autoRateEnabled() ? pendingInjected(opts.editor, opts.sessionId) : []
    if (pending.length === 0 && !autoCaptureEnabled()) return false
    if (!ensureSessionDir(DIR)) return false
    const line = JSON.stringify({
      reply,
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.workspaceScope !== undefined ? { workspaceScope: opts.workspaceScope } : {}),
    } satisfies QueuedTurn) + '\n'
    // A line carrying workspaceScope goes to its own file: an older worker
    // still running after an upgrade reads only `.queue` and its
    // `.queue.<pid>` batches, ignores the field, and would re-decide the scope
    // from one folder, which can widen it.
    const kind = opts.workspaceScope !== undefined ? 'queue-ws' : 'queue'
    appendFileSync(fileFor(opts.editor, opts.sessionId, kind), line, { mode: 0o600 })
    return true
  } catch {
    return false
  }
}

/**
 * Hook side: did a killed worker leave a turn batch behind for this session?
 * If so the hook starts a worker even when it queued nothing itself, so the
 * leftovers are finished (write-ahead makes that safe) and cleaned up.
 */
export function hasLeftoverBatches(editor: AutoRateEditor, sessionId: string): boolean {
  try {
    const prefixes = (['queue', 'queue-ws'] as const).map(k => `${basename(fileFor(editor, sessionId, k))}.`)
    // A pending `.queue-ws` counts too: an older worker that held the lock
    // when it was queued never reads it.
    if (existsSync(fileFor(editor, sessionId, 'queue-ws'))) return true
    return readdirSync(DIR).some(f => prefixes.some(p => f.startsWith(p)))
  } catch {
    return false
  }
}

/**
 * Hook side: start the background worker for this session, detached, so the
 * hook can exit at once. Returns false if it could not be started.
 */
export function spawnWorker(editor: AutoRateEditor, sessionId: string, flags: GlobalFlags): boolean {
  try {
    const entry = process.argv[1]
    if (!entry) return false
    const child = spawn(process.execPath, [
      ...process.execArgv, entry, 'hook-auto-rate', '--worker', editor, sessionId,
      ...(flags.path ? ['--path', flags.path] : []),
    ], { detached: true, stdio: 'ignore', windowsHide: true, env: process.env })
    child.on('error', () => { /* fail-open: the queue stays for the next turn */ })
    child.unref()
    return true
  } catch {
    return false
  }
}

/**
 * How long a worker may run: only an immortal-process guard, far above any
 * real run. When it fires, the exit waits (bounded) until no store write is in
 * flight (exitWhenStoreIdle).
 */
export const WORKER_CEILING_MS = parseInt(process.env.PLUR_AUTO_RATE_WORKER_CEILING_MS ?? '', 10) || 15 * 60_000
/** A worker lock untouched this long, or owned by a dead pid, is abandoned. A worker touches it each turn. */
const WORKER_STALE_MS = Math.max(15 * 60_000, WORKER_CEILING_MS)
/** How long a worker waits for another worker's lock while a `.queue-ws` turn is pending (below the 15 min worker ceiling). */
const LOCK_WAIT_MS = 14 * 60 * 1000

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM' }
}

/** This process's worker-lock token: pid first, so a reader can check liveness. */
// The `:qws` suffix marks a worker that drains `.queue-ws`; a worker of an
// older version writes no such suffix. The leading pid is what every
// version parses to tell a live owner from a dead one.
const QWS_MARKER = ':qws'
const WORKER_TOKEN = `${process.pid}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 10)}${QWS_MARKER}`

/** True when the lock at `path` is held by a live worker of an older version (one that never reads `.queue-ws`). */
function heldByOlderWorker(path: string): boolean {
  try {
    const observed = readFileSync(path, 'utf8')
    return !observed.endsWith(QWS_MARKER) && pidAlive(parseInt(observed, 10))
  } catch {
    return false
  }
}

/**
 * Is a worker lock with these contents and mtime abandoned? Its owner's pid is
 * dead, or it is older than the worker ceiling. An empty lock (an older worker
 * that died between create and write) gets core's short grace period.
 */
export function workerLockAbandoned(holder: string, mtimeMs: number, now = Date.now()): boolean {
  const age = now - mtimeMs
  if (holder === '') return age > EMPTY_LOCK_GRACE_MS
  return !pidAlive(parseInt(holder, 10)) || age > WORKER_STALE_MS
}

/** Releases of the worker locks this process holds, by lock path. */
const workerLocks = new Map<string, () => void>()

/**
 * Exported for tests. Acquire this session's worker lock: core's kernel lock,
 * so a worker that died is replaced at once, plus the lock file older workers
 * read (their token format, judged by {@link workerLockAbandoned}). A live
 * worker is never displaced.
 */
export function acquireWorkerLock(path: string): boolean {
  // A short wait: taking over a dead worker's file needs a second attempt.
  const release = lockFile(path, { waitMs: 50, token: WORKER_TOKEN, abandoned: workerLockAbandoned })
  if (release) workerLocks.set(path, release)
  return release !== null
}

function releaseWorkerLock(path: string): void {
  workerLocks.get(path)?.()
  workerLocks.delete(path)
}

/**
 * Worker side: drain this session's queue, one turn at a time. Only one
 * worker runs per session; a second one exits at once and leaves its turn
 * to the running worker, which re-checks the queue before it leaves.
 */
export async function runWorker(
  editor: AutoRateEditor,
  sessionId: string,
  flags: GlobalFlags,
  opts: { waitForLockMs?: number } = {},
): Promise<AutoRateOutcome> {
  const total: AutoRateOutcome = { rated: [], captured: 0 }
  if (!ensureSessionDir(DIR)) return total
  const lock = fileFor(editor, sessionId, 'worker')
  // Both queue files: `.queue` (other editors, and lines from older
  // versions) and `.queue-ws` (lines carrying workspaceScope, see enqueueTurn).
  const queues = [fileFor(editor, sessionId, 'queue'), fileFor(editor, sessionId, 'queue-ws')]
  let plur: ReturnType<typeof createPlur> | null = null
  // Batches a killed worker renamed but never finished. Only ever read while
  // holding the lock, and the lock is only taken over from a dead or stale
  // owner, so no live worker is still working on them.
  // ONE server budget for every turn this run drains: the inline fallback
  // drains all queued turns under one 9 s watchdog.
  const captureDeadline = Date.now() + AUTO_CAPTURE_REMOTE_TIMEOUT_MS
  const orphans = (): string[] => {
    try {
      const prefixes = queues.map(q => `${basename(q)}.`)
      return readdirSync(DIR).filter(f => prefixes.some(p => f.startsWith(p))).map(f => join(DIR, f))
    } catch { return [] }
  }
  const pendingQueue = (): string | undefined => queues.find(q => existsSync(q))
  // Across an upgrade the lock may belong to an older worker, which drains
  // `.queue` but never `.queue-ws`. Only then, and only while a `.queue-ws`
  // turn is pending, wait for the lock (bounded) instead of leaving: if that
  // was the session's last turn, no later hook would start a worker for it. A
  // current worker holding the lock drains `.queue-ws` itself, so this one
  // leaves at once: in normal use every Cursor turn queues there, and waiters
  // would pile up.
  const waitUntil = Date.now() + (opts.waitForLockMs ?? LOCK_WAIT_MS)
  const acquire = async (): Promise<boolean> => {
    for (;;) {
      if (acquireWorkerLock(lock)) return true
      if (!existsSync(queues[1]) || !heldByOlderWorker(lock) || Date.now() >= waitUntil) return false
      await new Promise(r => setTimeout(r, 250))
    }
  }
  for (let round = 0; round < 10 && (pendingQueue() !== undefined || orphans().length > 0); round++) {
    if (!(await acquire())) break
    try {
      for (;;) {
        let batch = orphans()[0]
        if (!batch) {
          const queue = pendingQueue()
          if (!queue) break
          batch = `${queue}.${process.pid}`
          try { renameSync(queue, batch) } catch { break }
        }
        let lines: string[] = []
        try { lines = readFileSync(batch, 'utf8').split('\n').filter(Boolean) } catch { /* empty */ }
        for (const line of lines) {
          let turn: QueuedTurn
          try { turn = JSON.parse(line) as QueuedTurn } catch { continue }
          plur ??= createPlur(flags)
          try { utimesSync(lock, new Date(), new Date()) } catch { /* only an older worker reads its age */ }
          const out = await autoRateTurn({ editor, sessionId, reply: turn.reply, flags, cwd: turn.cwd, ...(turn.workspaceScope !== undefined ? { workspaceScope: turn.workspaceScope } : {}), plur, captureDeadline })
          total.rated.push(...out.rated)
          total.captured += out.captured
        }
        try { unlinkSync(batch) } catch { if (existsSync(batch)) break }
      }
    } finally {
      releaseWorkerLock(lock)
    }
    // A hook may have queued a turn between the last drain and the unlock;
    // it saw the lock held and did not start a worker. Take it too.
  }
  sweep()
  return total
}

/**
 * Rate this session's injected engrams against one reply, and — only when
 * opted in — capture the reply's self-reported learnings. Never throws.
 * The worker calls this; it is exported for tests.
 */
export async function autoRateTurn(opts: {
  editor: AutoRateEditor
  sessionId: string
  reply: string
  flags: GlobalFlags
  /** Project root for `.plur.yaml` scope/domain on captured learnings. */
  cwd?: string
  /**
   * The scope the hook already decided for the whole workspace (null: none).
   * When given, a capture never uses any other scope: the folder's own scope
   * is kept only when it is this one.
   */
  workspaceScope?: string | null
  /** Reuse an open store (the worker handles several turns with one). */
  plur?: ReturnType<typeof createPlur>
  /** When the run's capture budget ends (epoch ms); shared by every turn a worker drains. */
  captureDeadline?: number
}): Promise<AutoRateOutcome> {
  const outcome: AutoRateOutcome = { rated: [], captured: 0 }
  try {
    const reply = typeof opts.reply === 'string' ? opts.reply : ''
    if (!reply.trim() || !opts.sessionId) return outcome

    const pending = autoRateEnabled() ? pendingInjected(opts.editor, opts.sessionId) : []
    const capture = autoCaptureEnabled()
    if (pending.length === 0 && !capture) return outcome // nothing injected, nothing to do

    const plur = opts.plur ?? createPlur(opts.flags)
    // Bound to the turn's folder BEFORE any lookup or rating: in a remote-only
    // folder core then reads and rates only that folder's team rows, whatever
    // folder this worker runs in.
    const dir = opts.cwd ?? process.cwd()
    const policy = plur.bindFolder(dir)

    if (pending.length > 0) {
      // Remote ids are fetched by id (the remote cache is empty in a fresh
      // process), and only from servers that advertise feedback.source —
      // a server that would not receive the verdict is never asked.
      const engrams = await plur.getByIds(pending, { remoteCapability: FEEDBACK_SOURCE_CAPABILITY, include_replaced: true })
      // One record can be injected under two ids — its own and a store-
      // namespaced alias (ENG-XYZ-…) when the same file is also mounted as a
      // secondary store. Rate each record once: same bare id and statement
      // means same engram, and rating both would count one reply twice.
      const seen = new Set<string>()
      const unique = engrams.filter(e => {
        const k = `${bareEngramId(e.id)}\u0000${e.statement}`
        if (seen.has(k)) return false
        seen.add(k)
        return true
      })
      const verdicts = rateInjectedEngrams(
        unique.map(e => ({ id: e.id, statement: e.statement })),
        reply,
      )
      const ratedFile = fileFor(opts.editor, opts.sessionId, 'rated')
      // Aliases skipped above, and ids that no longer exist anywhere, will
      // never be rated on their own; stop loading them.
      const kept = new Set(unique.map(e => e.id))
      appendIds(ratedFile, pending.filter(id => !kept.has(id)))
      // This reply counts as one of the turns each remaining engram gets.
      const withVerdict = new Set(verdicts.map(v => v.id))
      appendIds(fileFor(opts.editor, opts.sessionId, 'tries'), [...kept].filter(id => !withVerdict.has(id)))
      for (const v of verdicts) {
        // Write-ahead: recorded as rated BEFORE the feedback is applied, so a
        // kill between the two can lose this one signal but can never apply it
        // twice. And only if the record landed: a verdict whose record failed is
        // skipped, because nothing would stop the next turn from applying it again.
        if (!claimVerdict(ratedFile, v.id)) {
          process.stderr.write(`[plur] auto-rate: ${v.id} skipped (rated already, or it could not be recorded)\n`)
          continue
        }
        try {
          await plur.feedback(v.id, v.signal, undefined, { source: 'auto' })
          outcome.rated.push(v)
        } catch (err) {
          process.stderr.write(`[plur] auto-rate: ${v.id} not rated (${(err as Error)?.message ?? 'unknown'})\n`)
        }
      }
    }

    // `auto_learn: false` in config.yaml is the store-wide kill switch for
    // automatic writes (the opencode plugin honours it the same way).
    if (capture && (plur as unknown as { config?: { auto_learn?: boolean } }).config?.auto_learn !== false) {
      const statements = extractSelfReportedLearnings({ role: 'assistant', content: reply })
      if (statements.length > 0) {
        // Where captured text may go. This is an unattended write of the agent's
        // own reply text, so a repository must not choose its destination. A scope
        // is used only when the user set it: a folder-map entry's scope (`plur
        // folders`), or a `.plur.yaml` scope/domain in a trusted folder (`plur
        // trust`). Otherwise — and whenever no scope applies — the statement goes
        // to the local store via `learn()`, which never routes, so it can never be
        // auto-routed into a shared scope either. A folder the map turns off gets
        // nothing. Bound above (before the ratings): in a remote-only folder core
        // sends every captured statement to the folder's team scope and refuses
        // anything that would stay on this machine.
        const configPath = findProjectConfigPath(dir)
        const hint = configPath ? readProjectConfigFromPath(configPath) : {}
        const trusted = configPath !== null && plur.isDirectoryTrusted(dirname(configPath))
        const mapScope = policy.scope && policy.scope !== hint.scope ? policy.scope : undefined
        const own: { scope?: string; domain?: string } = policy.mode === 'off'
          ? {}
          : trusted
            ? { ...(policy.scope ? { scope: policy.scope } : {}), ...(hint.domain ? { domain: hint.domain } : {}) }
            : (mapScope ? { scope: mapScope } : {})
        // The workspace decision narrows, never widens: roots that disagree
        // (or one with no scope) mean no scope, whatever this one folder says.
        const project = opts.workspaceScope === undefined || own.scope === (opts.workspaceScope ?? undefined) ? own : {}
        if (policy.mode === 'off') statements.length = 0
        const base = {
          type: 'behavioral' as const,
          source: `${opts.editor}:auto-capture`,
          rationale: 'self-reported by the agent in its reply (auto-capture)',
          tags: ['auto-capture'],
          claim_class: 'inferred' as const,
        }
        const budgetEnd = opts.captureDeadline ?? Date.now() + AUTO_CAPTURE_REMOTE_TIMEOUT_MS
        for (const statement of statements) {
          try {
            if (project.scope) {
              // Bounded below the inline watchdog: the POST runs outside the store
              // lock, so to the watchdog the store looks idle mid-request, and an exit
              // there would lose the statement. Past this deadline it is saved here and
              // queued in the outbox.
              await plur.learnRouted(
                statement,
                { ...base, scope: project.scope, ...(project.domain ? { domain: project.domain } : {}) },
                { remoteTimeoutMs: Math.max(AUTO_CAPTURE_SPENT_MS, budgetEnd - Date.now()) },
              )
            } else {
              await plur.learn(statement, base)
            }
            outcome.captured++
          } catch (err) {
            process.stderr.write(`[plur] auto-capture: not stored (${(err as Error)?.message ?? 'unknown'})\n`)
          }
        }
      }
    }
  } catch (err) {
    process.stderr.write(`[plur] auto-rate failed: ${(err as Error)?.message ?? 'unknown'}\n`)
  }
  return outcome
}

let swept = false
function sweep(): void {
  if (swept) return
  swept = true
  if (sessionDirSafeToSweep(DIR)) cleanupStaleSessionFiles(Date.now(), DIR)
}

/**
 * Antigravity's Stop payload carries no reply text, so read it from the
 * transcript the payload points at: every MODEL `PLANNER_RESPONSE` step with
 * text content after the last USER_INPUT step, joined. Format observed on
 * agy 1.1.22; like `lastUserInput`, any read or parse failure is "no reply",
 * never an error. Reads at most the trailing 4MB.
 */
export function agyReplySinceLastUser(transcriptPath: string): string {
  const CAP = 4 * 1024 * 1024
  let raw = ''
  try {
    if (!transcriptPath || !existsSync(transcriptPath)) return ''
    const fd = openSync(transcriptPath, 'r')
    try {
      const size = fstatSync(fd).size
      const len = Math.min(size, CAP)
      const buf = Buffer.alloc(len)
      const n = readSync(fd, buf, 0, len, size - len)
      raw = buf.subarray(0, n).toString('utf8')
    } finally {
      closeSync(fd)
    }
  } catch {
    return ''
  }
  let parts: string[] = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      const d = JSON.parse(line) as { type?: string; source?: string; content?: unknown }
      if (d.type === 'USER_INPUT') { parts = []; continue }
      if (d.source === 'MODEL' && d.type === 'PLANNER_RESPONSE' && typeof d.content === 'string' && d.content.trim()) {
        parts.push(d.content)
      }
    } catch { /* torn line — skip */ }
  }
  return parts.join('\n')
}
