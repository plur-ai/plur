import {
  appendFileSync, readFileSync, openSync, closeSync, existsSync,
  readdirSync, writeSync, fsyncSync,
} from 'fs'
import { createHash } from 'crypto'
import { join, basename } from 'path'
import { tmpdir } from 'os'
import { spawn } from 'child_process'
import { EMPTY_LOCK_GRACE_MS, lockFile, safeSessionKey } from '@plur-ai/core'
import type { GlobalFlags } from '../plur.js'
import { ensureSessionDir, sessionDirSafeToSweep, pidAlive } from './hook-runtime.js'
import { cleanupStaleSessionFiles } from './codex-hook-io.js'

/**
 * Per-session auto-rate queue, id bookkeeping, and worker-lock primitives.
 * Shared between the fast-path end-of-turn hook (`enqueueTurn`, `spawnWorker`)
 * and the detached background worker (`runWorker`).
 */

export type AutoRateEditor = 'claude' | 'codex' | 'cursor' | 'agy' | 'vibe'

export interface QueuedTurn {
  reply: string
  cwd?: string
  /**
   * The scope already decided for the whole workspace (Cursor): a string, or
   * null for no scope. Absent (other editors, and lines queued by an older
   * version): decided from `cwd` alone.
   */
  workspaceScope?: string | null
}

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
 * How long a worker may run: only an immortal-process guard, far above any
 * real run. When it fires, the exit waits (bounded) until no store write is in
 * flight (exitWhenStoreIdle).
 */
export const WORKER_CEILING_MS = parseInt(process.env.PLUR_AUTO_RATE_WORKER_CEILING_MS ?? '', 10) || 15 * 60_000
/** A worker lock untouched this long, or owned by a dead pid, is abandoned. A worker touches it each turn. */
const WORKER_STALE_MS = Math.max(15 * 60_000, WORKER_CEILING_MS)

/** This process's worker-lock token: pid first, so a reader can check liveness. */
const WORKER_TOKEN = `${process.pid}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 10)}`

export function fileFor(editor: AutoRateEditor, sessionId: string, kind: 'injected' | 'rated' | 'tries' | 'queue' | 'worker'): string {
  return join(DIR, `${editor}-${safeSessionKey(sessionId)}.${kind}`)
}

export function readIds(path: string): string[] {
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
export function appendIds(path: string, ids: string[]): boolean {
  if (ids.length === 0) return true
  if (!ensureSessionDir(DIR)) return false
  try {
    appendFileSync(path, ids.join('\n') + '\n', { mode: 0o600 })
    return true
  } catch {
    return false
  }
}

/**
 * Take the one verdict `id` may get in this session, in one step: an exclusive
 * create decides between two workers, and the record the next turn reads is on
 * disk before the verdict is applied. False: taken already, or not recorded.
 */
export function claimVerdict(ratedFile: string, id: string): boolean {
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
    appendFileSync(fileFor(opts.editor, opts.sessionId, 'queue'), line, { mode: 0o600 })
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
    const prefix = `${basename(fileFor(editor, sessionId, 'queue'))}.`
    return readdirSync(DIR).some(f => f.startsWith(prefix))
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

export function releaseWorkerLock(path: string): void {
  workerLocks.get(path)?.()
  workerLocks.delete(path)
}

export function listOrphanBatches(queuePath: string): string[] {
  try {
    const prefix = `${basename(queuePath)}.`
    return readdirSync(DIR).filter(f => f.startsWith(prefix)).map(f => join(DIR, f))
  } catch {
    return []
  }
}

let swept = false
export function sweepAutoRateDir(): void {
  if (swept) return
  swept = true
  if (sessionDirSafeToSweep(DIR)) cleanupStaleSessionFiles(Date.now(), DIR)
}
