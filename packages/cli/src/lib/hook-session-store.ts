import { existsSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { tmpdir } from 'os'
import { safeSessionKey, sweepSessionFiles } from '@plur-ai/core'
import { ensureSessionDir, sessionDirTrusted, ticketCounter } from './hook-runtime.js'

/**
 * Per-harness hook session state directory under $TMPDIR (0700, vetted for
 * symlinks/ownership/mode, with fail-open sentinel, atomic ticket counters,
 * and 7-day stale file sweeping).
 */
export interface HookSessionStore {
  /** Absolute path of this harness's session state directory. */
  dir(): string
  /** Create and vet the directory; false when refused. */
  ensureDir(): boolean
  /** Path to a session's start sentinel file. */
  sentinelPath(sessionId: string): string
  /** Path to a named per-session state or counter file. */
  counterPath(sessionId: string, name: string): string
  /** Read-side vetted check: true only if the directory is trusted and the sentinel exists. */
  isStarted(sessionId: string): boolean
  /** Mark a session started (0600) in a vetted directory and optionally sweep stale files. */
  markStarted(sessionId: string, opts?: { sweep?: boolean; value?: string; extraNames?: string[] }): void
  /**
   * Append-based distinct ticket counter (fail-open: returns MAX_SAFE_INTEGER
   * when the directory is untrusted or unwritable).
   * When `createDir` is false, vets `dirname(path)` without creating it.
   */
  increment(path: string, opts?: { createDir?: boolean }): number
  /** Sweep stale session files in this store (or an explicit dir override for tests). */
  sweep(now?: number, targetDir?: string): void
}

export function createHookSessionStore(subdirName: string): HookSessionStore {
  const sessionDirPath = join(tmpdir(), subdirName)

  const dir = (): string => sessionDirPath
  const ensureDir = (): boolean => ensureSessionDir(sessionDirPath)
  const sentinelPath = (sessionId: string): string => join(sessionDirPath, `${safeSessionKey(sessionId)}.marker`)
  const counterPath = (sessionId: string, name: string): string => join(sessionDirPath, `${safeSessionKey(sessionId)}.${name}`)
  const sweep = (now: number = Date.now(), targetDir: string = sessionDirPath): void => {
    sweepSessionFiles(targetDir, now)
  }

  const isStarted = (sessionId: string): boolean => (
    sessionDirTrusted(sessionDirPath) && existsSync(sentinelPath(sessionId))
  )

  const markStarted = (
    sessionId: string,
    opts: { sweep?: boolean; value?: string; extraNames?: string[] } = {},
  ): void => {
    if (!ensureDir()) return // fail open — an unmarkable session costs one extra nudge
    const value = opts.value ?? new Date().toISOString()
    try {
      writeFileSync(sentinelPath(sessionId), value, { mode: 0o600 })
      if (opts.extraNames) {
        for (const name of opts.extraNames) {
          writeFileSync(counterPath(sessionId, name), value, { mode: 0o600 })
        }
      }
    } catch { /* fail open */ }
    if (opts.sweep !== false) sweep()
  }

  const increment = (path: string, opts: { createDir?: boolean } = {}): number => {
    const ok = opts.createDir === false ? sessionDirTrusted(dirname(path)) : ensureDir()
    if (!ok) return Number.MAX_SAFE_INTEGER
    try {
      return ticketCounter(path)
    } catch {
      // A counter that cannot be persisted cannot bound anything: returning 1
      // would never exceed MAX_BLOCKS_BEFORE_FALLBACK, and guards would deny
      // every tool call. Report it as already exceeded so callers fail open.
      return Number.MAX_SAFE_INTEGER
    }
  }

  return { dir, ensureDir, sentinelPath, counterPath, isStarted, markStarted, increment, sweep }
}
