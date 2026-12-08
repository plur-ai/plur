import {
    DEFAULT_STALE_THRESHOLD,
    LockAttempt,
    retryBudget,
    runSync,
    startHeartbeat,
    type LockAttemptOptions
} from './store/async-lock.js'


export interface LockOptions {
  /** With `baseDelay`: wait as long as this many doubling retries would (the options' old meaning). */
  maxRetries?: number
  baseDelay?: number
  staleThreshold?: number
}

/**
 * How long `withLock` waits by default. Above the 10 s after which an empty lock
 * of an older client counts as abandoned, so such a file delays a writer
 * instead of failing it (#1454).
 */
const DEFAULT_SYNC_WAIT_MS = 15_000

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Step until held; false when the wait is over, or cannot end because this process is the holder. */
function acquireSync(lock: LockAttempt, waitMs: number, minAttempts: number): boolean {
  for (;;) {
    if (lock.heldByThisProcess) return false
    const got = runSync(lock.step())
    if (got === 'held') return true
    if (lock.elapsed >= waitMs && lock.attempts >= minAttempts) return false
    const ms = lock.delay(got)
    if (ms > 0) sleepSync(ms)
  }
}

/**
 * Synchronous exclusive lock on `filePath`: the same two layers as
 * `withAsyncLock` (store/async-lock.ts), for short synchronous holds (tensions,
 * config, episodes). The wait sleeps but blocks the event loop, so it is bounded
 * by 15 s; callers that must wait out a slow holder belong on `withAsyncLock`.
 * `fn` never runs without the lock. Nesting on another path is fine; on the same
 * path it throws at once.
 */
export function withLock<T>(
  filePath: string,
  fn: () => T,
  options?: LockOptions,
): T {
  const staleThreshold = options?.staleThreshold ?? DEFAULT_STALE_THRESHOLD
  const maxRetries = options?.maxRetries
  const waitMs = maxRetries === undefined ? DEFAULT_SYNC_WAIT_MS : retryBudget(maxRetries, options?.baseDelay ?? 100)
  const lock = new LockAttempt(filePath + '.lock', { staleThreshold })
  let stopHeartbeat = (): void => {}
  try {
    if (!acquireSync(lock, waitMs, (maxRetries ?? 0) + 1)) {
      throw new Error(lock.heldByThisProcess
        ? `Failed to acquire lock on ${filePath}: this process already holds it`
        : `Failed to acquire lock on ${filePath} after ${lock.attempts} attempt(s) / ${Math.round(lock.elapsed)} ms` +
          `${lock.holder ? ` (held by ${lock.holder})` : ''}`)
    }
    // Heartbeat while held. `fn` is synchronous, so the timer only
    // fires if it yields; the synchronous touch points (before every git command,
    // store load and file replacement) cover long blocking work.
    stopHeartbeat = startHeartbeat(lock.lockPath, lock.token, staleThreshold)
    return fn()
  } finally {
    stopHeartbeat()
    lock.release()
  }
}

/**
 * Take the lock file at `lockPath` (the full path, not the file it protects)
 * within `waitMs` (default: one attempt). Returns its release, or null when it
 * stayed busy or cannot be taken at all; it never throws. The hold may outlive
 * the call: the system frees it when the process ends.
 */
export function lockFile(lockPath: string, opts: LockAttemptOptions & { waitMs?: number } = {}): (() => void) | null {
  const lock = new LockAttempt(lockPath, opts)
  let held = false
  try {
    held = acquireSync(lock, opts.waitMs ?? 0, 1)
  } catch { /* no folder, no permission: not lockable */ }
  if (held) return () => lock.release()
  lock.release()
  return null
}
