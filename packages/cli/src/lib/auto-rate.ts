/**
 * Automatic rating of injected engrams at the end of a turn, shared by every editor (`plur hook-auto-rate`).
 * 1. Inject hooks call {@link recordInjected} with ids only (never text), per (editor, session), in a vetted dir.
 * 2. The end-of-turn hook queues the reply for a detached worker (`--worker`), which rates unrated ids with core's
 *    `rateInjectedEngrams` and sends verdicts >= 0.6 as `source: 'auto'` feedback (ranking only). The hook never
 *    does store work: it would overrun the editor's budget and could leave the lock behind.
 * At most one verdict per engram per session: ids are recorded as rated BEFORE feedback (write-ahead).
 */
import { readFileSync, existsSync, renameSync, unlinkSync, utimesSync } from 'fs'
import { dirname } from 'path'
import {
  rateInjectedEngrams,
  extractSelfReportedLearnings,
  findProjectConfigPath,
  readProjectConfigFromPath,
  bareEngramId,
  FEEDBACK_SOURCE_CAPABILITY,
  type FolderPolicy,
  type RatedEngram,
} from '@plur-ai/core'
import { createPlur, type GlobalFlags } from '../plur.js'
import { ensureSessionDir } from './hook-runtime.js'
import {
  AUTO_RATE_MAX_TURNS,
  WORKER_CEILING_MS,
  acquireWorkerLock,
  appendIds,
  autoCaptureEnabled,
  autoRateDir,
  autoRateEnabled,
  claimVerdict,
  enqueueTurn,
  fileFor,
  hasLeftoverBatches,
  listOrphanBatches,
  pendingInjected,
  recordInjected,
  releaseWorkerLock,
  spawnWorker,
  sweepAutoRateDir,
  workerLockAbandoned,
  type AutoRateEditor,
  type QueuedTurn,
} from './auto-rate-queue.js'

export {
  AUTO_RATE_MAX_TURNS,
  WORKER_CEILING_MS,
  acquireWorkerLock,
  autoCaptureEnabled,
  autoRateDir,
  autoRateEnabled,
  enqueueTurn,
  hasLeftoverBatches,
  pendingInjected,
  recordInjected,
  spawnWorker,
  workerLockAbandoned,
  type AutoRateEditor,
}
export { agyReplySinceLastUser } from './agy-hook-io.js'

/**
 * Shared server-save budget for all turns drained in one hook run, kept well
 * inside the 9 s inline watchdog so pending saves reach the server or fall
 * through to the outbox in time.
 */
export const AUTO_CAPTURE_REMOTE_TIMEOUT_MS = 4_000
/** Floor for a statement's deadline once the run's budget is spent. */
const AUTO_CAPTURE_SPENT_MS = 1

export interface AutoRateOutcome {
  /** Verdicts that were applied. */
  rated: RatedEngram[]
  /** Statements written by auto-capture (0 unless PLUR_AUTO_CAPTURE opts in). */
  captured: number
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
): Promise<AutoRateOutcome> {
  const total: AutoRateOutcome = { rated: [], captured: 0 }
  if (!ensureSessionDir(autoRateDir())) return total
  const lock = fileFor(editor, sessionId, 'worker')
  const queue = fileFor(editor, sessionId, 'queue')
  let plur: ReturnType<typeof createPlur> | null = null
  // Batches a killed worker renamed but never finished. Only ever read while
  // holding the lock, and the lock is only taken over from a dead or stale
  // owner, so no live worker is still working on them.
  const captureDeadline = Date.now() + AUTO_CAPTURE_REMOTE_TIMEOUT_MS

  for (let round = 0; round < 10 && (existsSync(queue) || listOrphanBatches(queue).length > 0); round++) {
    if (!acquireWorkerLock(lock)) break
    try {
      for (;;) {
        let batch = listOrphanBatches(queue)[0]
        if (!batch) {
          if (!existsSync(queue)) break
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
          const out = await autoRateTurn({
            editor,
            sessionId,
            reply: turn.reply,
            flags,
            cwd: turn.cwd,
            ...(turn.workspaceScope !== undefined ? { workspaceScope: turn.workspaceScope } : {}),
            plur,
            captureDeadline,
          })
          total.rated.push(...out.rated)
          total.captured += out.captured
        }
        try { unlinkSync(batch) } catch { if (existsSync(batch)) break }
      }
    } finally {
      releaseWorkerLock(lock)
    }
  }
  sweepAutoRateDir()
  return total
}

async function applyAutoRatings(
  plur: ReturnType<typeof createPlur>,
  editor: AutoRateEditor,
  sessionId: string,
  pending: string[],
  reply: string,
): Promise<RatedEngram[]> {
  // Remote ids are fetched by id, and only from servers that advertise
  // feedback.source — a server that would not receive the verdict is never asked.
  const engrams = await plur.getByIds(pending, { remoteCapability: FEEDBACK_SOURCE_CAPABILITY, include_replaced: true })
  // One record can be injected under two ids (bare + store-namespaced alias). Rate each once.
  const seen = new Set<string>()
  const unique = engrams.filter(e => {
    const k = `${bareEngramId(e.id)}\u0000${e.statement}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
  const verdicts = rateInjectedEngrams(unique.map(e => ({ id: e.id, statement: e.statement })), reply)
  const ratedFile = fileFor(editor, sessionId, 'rated')
  // Aliases skipped above, and ids that no longer exist anywhere, will
  // never be rated on their own; stop loading them.
  const kept = new Set(unique.map(e => e.id))
  appendIds(ratedFile, pending.filter(id => !kept.has(id)))
  const withVerdict = new Set(verdicts.map(v => v.id))
  appendIds(fileFor(editor, sessionId, 'tries'), [...kept].filter(id => !withVerdict.has(id)))

  const rated: RatedEngram[] = []
  for (const v of verdicts) {
    // Write-ahead: record as rated before sending feedback.
    if (!claimVerdict(ratedFile, v.id)) {
      process.stderr.write(`[plur] auto-rate: ${v.id} skipped (rated already, or it could not be recorded)\n`)
      continue
    }
    try {
      await plur.feedback(v.id, v.signal, undefined, { source: 'auto' })
      rated.push(v)
    } catch (err) {
      process.stderr.write(`[plur] auto-rate: ${v.id} not rated (${(err as Error)?.message ?? 'unknown'})\n`)
    }
  }
  return rated
}

async function captureAutoLearnings(
  plur: ReturnType<typeof createPlur>,
  opts: { editor: AutoRateEditor; workspaceScope?: string | null; captureDeadline?: number },
  dir: string,
  policy: FolderPolicy,
  reply: string,
): Promise<number> {
  if ((plur as unknown as { config?: { auto_learn?: boolean } }).config?.auto_learn === false) return 0
  const statements = extractSelfReportedLearnings({ role: 'assistant', content: reply })
  if (statements.length === 0 || policy.mode === 'off') return 0

  // Unattended write of reply text: a repository must not choose its destination.
  // A scope is used only when the user set it (folder map or trusted .plur.yaml);
  // otherwise it stays local, and an off folder captures nothing.
  const configPath = findProjectConfigPath(dir)
  const hint = configPath ? readProjectConfigFromPath(configPath) : {}
  const trusted = configPath !== null && plur.isDirectoryTrusted(dirname(configPath))
  const mapScope = policy.scope && policy.scope !== hint.scope ? policy.scope : undefined
  const own: { scope?: string; domain?: string } = trusted
    ? { ...(policy.scope ? { scope: policy.scope } : {}), ...(hint.domain ? { domain: hint.domain } : {}) }
    : (mapScope ? { scope: mapScope } : {})
  // The workspace decision narrows, never widens.
  const project = opts.workspaceScope === undefined || own.scope === (opts.workspaceScope ?? undefined) ? own : {}
  const base = {
    type: 'behavioral' as const,
    source: `${opts.editor}:auto-capture`,
    rationale: 'self-reported by the agent in its reply (auto-capture)',
    tags: ['auto-capture'],
    claim_class: 'inferred' as const,
  }
  const budgetEnd = opts.captureDeadline ?? Date.now() + AUTO_CAPTURE_REMOTE_TIMEOUT_MS
  let captured = 0
  for (const statement of statements) {
    try {
      if (project.scope) {
        await plur.learnRouted(
          statement,
          { ...base, scope: project.scope, ...(project.domain ? { domain: project.domain } : {}) },
          { remoteTimeoutMs: Math.max(AUTO_CAPTURE_SPENT_MS, budgetEnd - Date.now()) },
        )
      } else {
        await plur.learn(statement, base)
      }
      captured++
    } catch (err) {
      process.stderr.write(`[plur] auto-capture: not stored (${(err as Error)?.message ?? 'unknown'})\n`)
    }
  }
  return captured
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
    if (pending.length === 0 && !capture) return outcome

    const plur = opts.plur ?? createPlur(opts.flags)
    // Bound to the turn's folder BEFORE any lookup or rating.
    const dir = opts.cwd ?? process.cwd()
    const policy = plur.bindFolder(dir)

    if (pending.length > 0) {
      outcome.rated = await applyAutoRatings(plur, opts.editor, opts.sessionId, pending, reply)
    }
    if (capture) {
      outcome.captured = await captureAutoLearnings(plur, opts, dir, policy, reply)
    }
  } catch (err) {
    process.stderr.write(`[plur] auto-rate failed: ${(err as Error)?.message ?? 'unknown'}\n`)
  }
  return outcome
}
