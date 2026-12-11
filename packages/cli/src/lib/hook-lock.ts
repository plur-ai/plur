import {
  openSync,
  statSync,
  renameSync,
  unlinkSync,
  linkSync,
  writeSync,
  fstatSync,
  closeSync,
  readFileSync,
} from 'fs'
import { randomBytes } from 'crypto'

/**
 * Per-session O_EXCL inject lock (`takeInjectLock` / `releaseInjectLock`) with
 * atomic stale-lock takeover (inode + mtime verified) and ownership-checked
 * release so concurrent hooks never load the embedder simultaneously or remove
 * another live holder's lock.
 */

export const HOOK_CEILING_DEFAULT_MS = 15_000
export const HOOK_CEILING_MS =
  parseInt(process.env.PLUR_HOOK_CEILING_MS ?? '', 10) || HOOK_CEILING_DEFAULT_MS

// Separate from HOOK_CEILING_MS so tests can control lock staleness without
// shrinking the watchdog timeout.
export const LOCK_STALE_MS =
  process.env.PLUR_LOCK_STALE_MS !== undefined
    ? parseInt(process.env.PLUR_LOCK_STALE_MS, 10)
    : HOOK_CEILING_MS

/**
 * What a hook holds after taking the inject lock: the file's inode and the
 * token written into it. `releaseInjectLock` deletes the lock only when the
 * file at `path` still has both.
 */
export interface InjectLockHold {
  path: string
  ino: number
  token: string
}

/** A lock file younger than `staleMs`: its run is live. */
export function freshLockAt(path: string | null, staleMs: number = LOCK_STALE_MS): boolean {
  if (!path) return false
  try {
    return Date.now() - statSync(path).mtimeMs < staleMs
  } catch {
    return false
  }
}

/**
 * Take the per-session inject lock with O_EXCL (`wx`), so concurrent hooks never load the
 * embedder at once. A lock older than LOCK_STALE_MS is taken over (one retry).
 *   'acquired'    — ours; the caller MUST release it in a finally (`releaseInjectLock(hold)`)
 *   'busy'        — a live run holds it; bail
 *   'unavailable' — cannot lock at all; proceed unlocked (fail open)
 */
export function takeInjectLock(
  path: string | null,
  opts: {
    staleMs?: number
    now?: () => number
    /** Test seam: runs between the staleness check and the takeover. */
    _beforeTakeover?: () => void
    /** Test seam: runs after the takeover moved the lock aside, before the put-back. */
    _afterMoveAside?: () => void
  } = {},
): { status: 'acquired' | 'busy' | 'unavailable'; hold?: InjectLockHold } {
  const staleMs = opts.staleMs ?? LOCK_STALE_MS
  const now = opts.now ?? Date.now
  if (!path) return { status: 'unavailable' }
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd: number
    try {
      fd = openSync(path, 'wx', 0o600)
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') return { status: 'unavailable' }
      try {
        const seen = statSync(path)
        if (now() - seen.mtimeMs < staleMs) return { status: 'busy' }
        opts._beforeTakeover?.()
        // Stale: move whatever is at `path` aside atomically, then verify inode AND mtime
        // before unlinking so a fresh lock that arrived in between is never deleted.
        const aside = `${path}.stale-${process.pid}-${randomBytes(4).toString('hex')}`
        renameSync(path, aside)
        opts._afterMoveAside?.()
        const moved = statSync(aside)
        if (moved.ino === seen.ino && moved.mtimeMs === seen.mtimeMs) {
          unlinkSync(aside)
        } else {
          try { linkSync(aside, path) } catch { /* a newer holder exists */ }
          unlinkSync(aside)
          return { status: 'busy' }
        }
      } catch { /* vanished between open and stat — retry */ }
      continue
    }
    const token = `${process.pid}-${randomBytes(8).toString('hex')}`
    let written = token
    try { writeSync(fd, token) } catch { written = '' /* inode still identifies it */ }
    let ino = -1
    try { ino = fstatSync(fd).ino } catch { /* ino -1: release leaves it to go stale */ }
    try { closeSync(fd) } catch { /* ignore */ }
    return { status: 'acquired', hold: { path, ino, token: written } }
  }
  return { status: 'busy' }
}

/** `takeInjectLock` without the hold — the status only. */
export function acquireInjectLock(
  path: string | null,
  staleMs: number = LOCK_STALE_MS,
  now: () => number = Date.now,
  _beforeTakeover?: () => void,
): 'acquired' | 'busy' | 'unavailable' {
  return takeInjectLock(path, { staleMs, now, _beforeTakeover }).status
}

/**
 * Release an inject lock this hook took, only if it is still this hook's
 * lock (matching inode and token).
 */
export function releaseInjectLock(hold: InjectLockHold | undefined): void {
  if (!hold) return
  try {
    if (statSync(hold.path).ino !== hold.ino) return
    if (readFileSync(hold.path, 'utf8') !== hold.token) return
    unlinkSync(hold.path)
  } catch { /* already gone */ }
}
