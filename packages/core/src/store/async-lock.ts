/**
 * The store lock, for `withAsyncLock` here and `withLock` / `lockFile` in
 * file-lock.ts. Two layers, always taken in this order and released in reverse:
 *   1. the kernel lock on `.<file>.lockdb` (kernel-lock.ts). Among processes of
 *      this version it decides alone: a dead holder is replaced at once.
 *   2. the lock FILE `<file>.lock`, in the form a 0.24 client respects. It keeps
 *      old and new clients apart, and it is the whole lock where the kernel lock
 *      is unavailable (a warning says so once per process). Nothing runs unlocked.
 *
 * Network and synced folders: kernel locks may not reach the other machine, so
 * there the lock file decides, as in 0.24. A holder on another machine is
 * waited for while it refreshes its file, and taken over once the file has been
 * untouched for the stale threshold; two machines with the SAME hostname cannot
 * be told apart. A folder synced by copying (Dropbox, Syncthing) has no lock
 * that works between machines.
 *
 * A holder stalled past the threshold (a suspended laptop, a paused container)
 * can so lose its lock file to a 0.24 client that cannot check whether it lives.
 * It finds out before it writes: `atomicWrite` refreshes and re-reads the lock
 * file of the file it replaces, right before the rename, and throws
 * {@link LockLostError} when the file is no longer its own. This narrows the
 * window, it does not close it. What is still assumed:
 *   - no takeover lands between that check and the rename. A stall of a full
 *     threshold there is one way. Another needs no stall: a taker that judged
 *     the lock abandoned while the holder slept, and is about to move the file
 *     when the holder wakes, can act right after the holder's check;
 *   - a 0.24 writer does not stall past the threshold. It has no such check, so
 *     it writes over whatever was saved after it lost its lock;
 *   - in a sync, git itself replaces files. There the check runs before each git
 *     command, so the same holds for the length of one command.
 * All of it needs a 0.24 client, or a filesystem without working kernel locks,
 * on a store shared between machines or containers.
 *
 * Callers in one process queue FIFO (KeyedAsyncMutex) before `withAsyncLock`
 * touches either layer. Waiting sleeps, it does not spin. NOT REENTRANT: an
 * async `fn` that acquires the same path again deadlocks; a sync acquire of a
 * path this process already holds throws at once.
 */
import * as fsp from 'fs/promises'
import * as fs from 'fs'
import { hostname } from 'os'
import { createHash } from 'crypto'
import * as path from 'path'
import { KeyedAsyncMutex } from '../async-mutex.js'
import { logger } from '../logger.js'
import { KernelLock } from './kernel-lock.js'
import { PlurError } from '../errors.js'

export interface AsyncLockOptions {
  /**
   * @deprecated Superseded by {@link AsyncLockOptions.acquireTimeout}, which
   * bounds the wait in TIME rather than in attempts. When set, it still caps
   * the number of retries.
   */
  maxRetries?: number
  /** Only scales {@link AsyncLockOptions.maxRetries}; the wait itself polls. */
  baseDelay?: number
  /**
   * How long a lock file may go untouched before a waiter treats it as
   * abandoned and steals it. Default {@link DEFAULT_STALE_THRESHOLD}.
   */
  staleThreshold?: number
  /**
   * How long to keep waiting for a live holder before giving up. Default
   * {@link DEFAULT_ACQUIRE_TIMEOUT}.
   *
   * MUST exceed `staleThreshold`, or waiters abandon a holder the lock protocol
   * still considers legitimate (see {@link DEFAULT_ACQUIRE_TIMEOUT}).
   */
  acquireTimeout?: number
  /**
   * Run `fn` again, from the start, when it throws {@link LockLostError}. Only
   * for an `fn` that loads what it writes and can be repeated.
   */
  retryIfLost?: boolean
}

/** This process lost the lock it was writing under. The write was not made. */
export class LockLostError extends PlurError {
  constructor(lockPath: string) {
    super('lock_lost', `The lock ${lockPath} was taken over by another process while this one was stalled, so nothing was written.`)
    this.name = 'LockLostError'
  }
}

/**
 * How long before an untouched lock is considered abandoned. Large on purpose:
 * stealing from a process still writing (big store, cloud-synced `~/.plur`,
 * suspended laptop) corrupts the corpus. Crash recovery stays fast because a
 * dead holder's lock is stolen at once by the liveness check.
 */
export const DEFAULT_STALE_THRESHOLD = 60_000

/**
 * How long a waiter keeps trying before giving up. Must be LARGER than
 * {@link DEFAULT_STALE_THRESHOLD}, so a waiter behind a stuck holder reaches the
 * stale check instead of throwing (and losing e.g. a `plur_learn`). Must also
 * exceed the longest legitimate hold: `Plur.sync()` holds the lock across git
 * fetch/pull/push (30s timeout each, ~90s plus local staging). Anything that raises git's per-command
 * timeout must raise this too.
 */
export const DEFAULT_ACQUIRE_TIMEOUT = 180_000

/**
 * How old an EMPTY lock file must be before it is treated as abandoned. An
 * empty lock has no pid to probe; it comes from a creator that died between
 * create and token write, or from older clients / filesystems without hard
 * links that create first and write second. The grace must clear that live
 * create→write gap (measured worst case under 1s, plus a blocked event loop
 * during a large synchronous YAML parse) by a wide margin, yet recover well
 * before the stale threshold.
 */
export const EMPTY_LOCK_GRACE_MS = 10_000

/** Errors from `link()` that mean "this filesystem has no hard links". */
const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EINVAL'])

/**
 * The file operations of the lock protocol. The protocol is written once, as
 * generators that yield these calls; {@link runSync} and {@link runAsync}
 * perform them with `fs` or `fs/promises`.
 */
interface LockFs {
  writeNew(p: string, data: string): void
  link(from: string, to: string): void
  rename(from: string, to: string): void
  unlink(p: string): void
  read(p: string): string
  stat(p: string): { ino: number; mtimeMs: number }
  readdir(p: string): string[]
}
type FsCall = [keyof LockFs, string[]]
type Steps<T> = Generator<FsCall, T, any>

const syncFs: LockFs = {
  writeNew: (p, data) => fs.writeFileSync(p, data, { flag: 'wx' }),
  link: (a, b) => fs.linkSync(a, b),
  rename: (a, b) => fs.renameSync(a, b),
  unlink: p => fs.unlinkSync(p),
  read: p => fs.readFileSync(p, 'utf8').trim(),
  stat: p => fs.statSync(p),
  readdir: p => fs.readdirSync(p),
}
const asyncFs: { [K in keyof LockFs]: (...a: Parameters<LockFs[K]>) => Promise<ReturnType<LockFs[K]>> } = {
  writeNew: (p, data) => fsp.writeFile(p, data, { flag: 'wx' }),
  link: (a, b) => fsp.link(a, b),
  rename: (a, b) => fsp.rename(a, b),
  unlink: p => fsp.unlink(p),
  read: async p => (await fsp.readFile(p, 'utf8')).trim(),
  stat: p => fsp.stat(p),
  readdir: p => fsp.readdir(p),
}

function* op<K extends keyof LockFs>(name: K, ...args: Parameters<LockFs[K]>): Steps<ReturnType<LockFs[K]>> {
  return yield [name, args]
}

export function runSync<T>(steps: Steps<T>): T {
  let r = steps.next()
  while (!r.done) {
    const [name, args] = r.value
    let value: unknown
    try { value = (syncFs[name] as (...a: string[]) => unknown)(...args) } catch (err) { r = steps.throw(err); continue }
    r = steps.next(value)
  }
  return r.value
}

async function runAsync<T>(steps: Steps<T>): Promise<T> {
  let r = steps.next()
  while (!r.done) {
    const [name, args] = r.value
    let value: unknown
    try { value = await (asyncFs[name] as (...a: string[]) => Promise<unknown>)(...args) } catch (err) { r = steps.throw(err); continue }
    r = steps.next(value)
  }
  return r.value
}

/** Remove `p` if it is there. */
function* drop(p: string): Steps<void> {
  try { yield* op('unlink', p) } catch { /* already gone */ }
}

/** A private, uniquely named sibling of the lock file. */
function privateSibling(lockPath: string, kind: 'publish' | 'steal'): string {
  return `${lockPath}.${kind}.${makeToken().replace(/[^\w.-]/g, '_')}`
}

/**
 * Create `lockPath` holding `token`, or throw `EEXIST` if it exists. The token
 * is written to a private file and hard-linked into place (`link()` fails with
 * `EEXIST` like `O_EXCL`), so the lock never exists empty; a kill leaves at most
 * an inert private file. Without hard links: create-then-write, then verify the
 * path still holds our token; if an empty-lock takeover moved it during a stall
 * longer than {@link EMPTY_LOCK_GRACE_MS}, report `EEXIST` and retry.
 */
function* publishLockFile(lockPath: string, token: string): Steps<void> {
  const priv = privateSibling(lockPath, 'publish')
  yield* op('writeNew', priv, token)
  try {
    yield* op('link', priv, lockPath)
    return
  } catch (err: any) {
    if (!LINK_UNSUPPORTED.has(err?.code)) throw err
  } finally {
    yield* drop(priv)
  }
  yield* op('writeNew', lockPath, token)
  let now = ''
  try { now = yield* op('read', lockPath) } catch { /* gone */ }
  if (now !== token) throw Object.assign(new Error(`EEXIST: lock taken over during acquire, '${lockPath}'`), { code: 'EEXIST' })
}

/** {@link publishLockFile}, synchronously. @deprecated Since 0.25.0, nothing in PLUR uses it; removed in 0.26. */
export function publishLockFileSync(lockPath: string, token: string): void {
  runSync(publishLockFile(lockPath, token))
}

/**
 * Has a lock whose holder we CANNOT probe been untouched long enough to steal?
 *
 * Only for liveness `undefined`: a holder confirmed alive is never stolen from,
 * a confirmed-dead one is stolen at once. An EMPTY lock is abandoned
 * after {@link EMPTY_LOCK_GRACE_MS}; anything carrying a token keeps the full
 * stale threshold.
 */
export function abandonedByAge(holder: string, ageMs: number, staleThreshold: number): boolean {
  if (holder === '') return ageMs > Math.min(EMPTY_LOCK_GRACE_MS, staleThreshold)
  return ageMs > staleThreshold
}

/**
 * In-process lock queue, keyed by resolved path.
 *
 * Module-level on purpose: it has to be shared by every caller in the process
 * that locks the same file, whichever class or instance they belong to. Entries
 * are evicted once idle, so this does not grow with the number of paths ever
 * locked — only with paths under contention right now.
 */
const processLocks = new KeyedAsyncMutex()

/** Paths with in-process lock contention right now. Test/diagnostic seam. */
export function activeLockCount(): number {
  return processLocks.size
}

/** Sleep for the given number of milliseconds. */
function sleep(ms: number): Promise<void> {
  return new Promise(res => setTimeout(res, ms))
}

/** Monotonic counter making each token unique within a process. */
let tokenCounter = 0

/**
 * Contents written into the lock file: who holds it, and which acquisition.
 *
 * The nonce is what makes release safe: a holder removes the lock only if the
 * file still carries its own token, so after a steal the original holder's
 * `finally` cannot delete the new holder's lock and let a third process in.
 *
 * The hostname is what makes the liveness check safe: a pid is only meaningful
 * on the machine that owns it, and `~/.plur` on a synced or networked volume can
 * hold a lock written by a different host.
 */
export function makeToken(): string {
  return `${hostname()}:${process.pid}:${Date.now()}:${tokenCounter++}`
}

/**
 * Is the process that wrote this token still alive?
 *
 * `undefined` means "cannot tell" — a token from another host, or an
 * unparseable one — and callers must treat that as "assume alive". Guessing
 * "dead" would steal a lock from a live writer, which is the corpus-corruption
 * outcome the whole mechanism exists to prevent.
 */
export function holderIsAlive(token: string): boolean | undefined {
  const parts = token.split(':')
  if (parts.length < 2) return undefined
  const [host, pidRaw] = parts
  if (host !== hostname()) return undefined
  const pid = Number(pidRaw)
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  try {
    // Signal 0 performs the permission and existence checks without delivering
    // a signal: it throws ESRCH when no such process exists.
    process.kill(pid, 0)
    return true
  } catch (err: any) {
    // EPERM means it exists but belongs to another user — alive, not ours.
    if (err?.code === 'EPERM') return true
    return false
  }
}

/**
 * Heartbeat. A contender that cannot probe the holder's liveness (other host,
 * legacy bare-pid token) steals by age after `staleThreshold`, which a
 * legitimate hold like `Plur.sync()` can outlast. So a holder re-touches its
 * own lock (token-checked `utimes`) every `staleThreshold / 3`: from a timer,
 * and from {@link heartbeatHeldLocks} at synchronous touch points (before every
 * blocking git command, store load and file replacement). Both lock implementations register
 * here; the heartbeat stops on release and on throw.
 */
const heldLocks = new Map<string, { lockPath: string; lastTouch: number; interval: number }>()

/** Locks this process is heartbeating right now. Test/diagnostic seam. */
export function activeHeartbeats(): number {
  return heldLocks.size
}

/** Touch `lockPath` iff it still carries `token`. Never throws. */
function touchIfOurs(lockPath: string, token: string): boolean {
  try {
    if (fs.readFileSync(lockPath, 'utf8').trim() !== token) return false
    const now = new Date()
    fs.utimesSync(lockPath, now, now)
    return true
  } catch {
    return false // released, stolen or unreadable — nothing of ours to refresh
  }
}

/**
 * Re-touch every lock this process holds whose last touch is at least a
 * heartbeat interval old. Synchronous and cheap; call it from long synchronous
 * work done under a lock (sync.ts does, before each git command).
 */
export function heartbeatHeldLocks(): void {
  const now = Date.now()
  for (const [token, h] of heldLocks) {
    if (now - h.lastTouch < h.interval) continue
    if (touchIfOurs(h.lockPath, token)) h.lastTouch = now
  }
}

/** Refresh a held lock, or throw if its file is gone or another's. A file that cannot be read is no evidence. */
function assertOurs(token: string, h: { lockPath: string; lastTouch: number }): void {
  let now: string
  try {
    now = fs.readFileSync(h.lockPath, 'utf8').trim()
  } catch (err: any) {
    if (err?.code !== 'ENOENT') return
    now = ''
  }
  if (now !== token) throw new LockLostError(h.lockPath)
  if (touchIfOurs(h.lockPath, token)) h.lastTouch = Date.now()
}

/** Called right before `filePath` is replaced: if this process holds its lock, the lock must still be its own. */
export function assertLockHeld(filePath: string): void {
  if (heldLocks.size === 0) return
  const lockPath = path.resolve(filePath) + '.lock'
  for (const [token, h] of heldLocks) if (path.resolve(h.lockPath) === lockPath) assertOurs(token, h)
}

/** {@link assertLockHeld} for every lock this process holds: before a command that replaces files itself. */
export function assertLocksHeld(): void {
  for (const [token, h] of heldLocks) assertOurs(token, h)
}

/**
 * Start heartbeating a lock just acquired with `token`. Returns the stop
 * function, which the holder MUST call (in a `finally`) before releasing.
 */
export function startHeartbeat(lockPath: string, token: string, staleThreshold: number): () => void {
  const interval = Math.max(1, Math.floor(staleThreshold / 3))
  warnIfThresholdTooShort(staleThreshold, interval)
  heldLocks.set(token, { lockPath, lastTouch: Date.now(), interval })
  const timer = setInterval(() => {
    const h = heldLocks.get(token)
    if (h && touchIfOurs(lockPath, token)) h.lastTouch = Date.now()
  }, interval)
  // Never keep a process alive for a heartbeat.
  timer.unref?.()
  return () => {
    clearInterval(timer)
    heldLocks.delete(token)
  }
}

/**
 * Longest single blocking step a holder may take between two heartbeat touch
 * points: one git command under `Plur.sync` (sync.ts `git()` uses this as its
 * `execFileSync` timeout — the single source for both).
 */
export const GIT_COMMAND_TIMEOUT_MS = 30_000

const warnedThresholds = new Set<number>()

/**
 * The heartbeat keeps a lock's age below `interval + longest blocking step`
 * (spec/formal/PlurSpec/Persistence.lean `sync_age_bound`). With a custom
 * `staleThreshold` at or below that bound — `T/3 + 30 s ≥ T`, i.e. T ≤ ~45 s —
 * a holder blocked in one git command can be judged abandoned (when its liveness
 * cannot be probed) and stolen from mid-hold. Said once per threshold value, not
 * refused: short thresholds are legitimate for locks that never run git.
 */
function warnIfThresholdTooShort(staleThreshold: number, interval: number): void {
  if (staleThreshold === DEFAULT_STALE_THRESHOLD || warnedThresholds.has(staleThreshold)) return
  if (interval + GIT_COMMAND_TIMEOUT_MS < staleThreshold) return
  warnedThresholds.add(staleThreshold)
  logger.warning(
    `[plur] lock staleThreshold ${staleThreshold} ms is too short for the heartbeat guarantee: a holder ` +
    `blocked in one git command (up to ${GIT_COMMAND_TIMEOUT_MS} ms) goes ${interval + GIT_COMMAND_TIMEOUT_MS} ms ` +
    `between touches, so a holder whose liveness cannot be probed (another host) may be stolen from mid-sync. ` +
    `Use more than ${Math.ceil((GIT_COMMAND_TIMEOUT_MS * 3) / 2)} ms for any lock held across git.`,
  )
}

/** Would a waiter be entitled to take over a lock with this holder and mtime? */
function isAbandoned(holder: string, mtimeMs: number, staleThreshold: number): boolean {
  const alive = holderIsAlive(holder)
  if (alive === false) return true
  // Age is consulted ONLY when liveness is unknown (another host, the bare pid
  // of an old client, an empty file): taking the lock from a slow live writer
  // corrupts what it is writing, while waiting for a wedged one fails loudly.
  return alive === undefined && abandonedByAge(holder, Date.now() - mtimeMs, staleThreshold)
}

type Abandoned = (holder: string, mtimeMs: number) => boolean

/**
 * Take an abandoned lock file away, under the steal guard 0.24 clients use.
 * Returns false when another process is taking it away.
 *
 * The kernel lock keeps processes of this version apart, but not a 0.24 client:
 * without the guard it could remove the same file, let a third process publish,
 * and have this one remove THAT lock. The guard goes with the lock file itself.
 * Under it, only the same token AND inode is claimed (empty locks have equal
 * contents), and only if STILL abandoned: a holder that refreshed its lock
 * meanwhile is never stolen from.
 */
function* takeOver(lockPath: string, abandoned: Abandoned): Steps<boolean> {
  const seen = yield* inspectLock(lockPath)
  if (!seen || !abandoned(seen.holder, seen.mtimeMs)) return true // re-evaluate
  const guardToken = makeToken()
  const slot = yield* acquireStealSlot(lockPath, seen.holder, guardToken)
  if (!slot) return false
  try {
    const cur = yield* inspectLock(lockPath)
    if (!cur || cur.holder !== seen.holder || cur.ino !== seen.ino) return true
    if (!abandoned(cur.holder, cur.mtimeMs)) return true
    yield* stealLock(lockPath, cur.holder, cur.ino)
    return true
  } finally {
    yield* releaseIfOurs(slot, guardToken)
  }
}

/**
 * {@link takeOver} with the caller's own abandonment rule, synchronously.
 * Returns true when the caller should try to acquire again.
 */
export function takeOverLockSync(lockPath: string, abandoned: Abandoned): boolean {
  return runSync(takeOver(lockPath, abandoned))
}

/** A steal guard untouched this long, whose writer cannot be probed, is abandoned. */
const GUARD_STALE_MS = 10_000

/**
 * Path of guard slot `k` for stealing the lock instance whose token is `expected`.
 *
 * Keyed by the judged token, so a slot abandoned by a crashed stealer is never
 * removed while that token is at `lockPath`: until then nobody but a slot's own
 * writer unlinks it (a read-then-unlink of someone else's file is the race being
 * closed). Once the path holds another lock, its holder clears them
 * ({@link LockAttempt}).
 */
export function stealGuardPath(lockPath: string, expected: string, k: number): string {
  const key = createHash('sha256').update(expected).digest('hex').slice(0, 16)
  return `${lockPath}.guard-${key}-${k}`
}

/**
 * State of a guard slot: `dead` iff its writer's process is gone (or, when
 * liveness cannot be probed, it has been untouched for {@link GUARD_STALE_MS}).
 * A slot just created but not yet written reads as '' — unknown liveness, fresh
 * — and so counts as live.
 */
function* stealSlotState(slot: string): Steps<'dead' | 'live' | 'gone'> {
  try {
    const { mtimeMs } = yield* op('stat', slot)
    const alive = holderIsAlive(yield* op('read', slot))
    return alive === false || (alive === undefined && Date.now() - mtimeMs > GUARD_STALE_MS) ? 'dead' : 'live'
  } catch {
    return 'gone'
  }
}

/**
 * Take the steal guard for `expected`: the lowest free slot above a run of
 * abandoned ones, exclusively created, then VERIFIED — every lower slot must
 * still exist and still be abandoned. A live slot (or one that vanished: its
 * writer finished) means another process is stealing; returns null. There is no
 * last slot: 0.24 gives up at the eighth, so above it only this version walks.
 * Proof of mutual exclusion, crashes included, for any number of slots:
 * spec/formal/PlurSpec/R2Persist.lean `ladder_mutex`.
 */
function* acquireStealSlot(lockPath: string, expected: string, token: string): Steps<string | null> {
  for (let k = 0; ; k++) {
    const slot = stealGuardPath(lockPath, expected, k)
    try {
      yield* op('writeNew', slot, token)
    } catch (err: any) {
      if (err?.code === 'EEXIST' && (yield* stealSlotState(slot)) === 'dead') continue
      return null
    }
    for (let i = 0; i < k; i++) {
      if ((yield* stealSlotState(stealGuardPath(lockPath, expected, i))) !== 'dead') {
        yield* releaseIfOurs(slot, token)
        return null
      }
    }
    return slot
  }
}

interface LockInspection { holder: string; mtimeMs: number; ino: number }

function* inspectLock(p: string): Steps<LockInspection | null> {
  try {
    const { ino } = yield* op('stat', p)
    const holder = yield* op('read', p)
    // Re-stat: if the file was replaced between the two calls, the contents
    // and the identity would describe different files. Treat as "look again".
    const again = yield* op('stat', p)
    return again.ino === ino ? { holder, mtimeMs: again.mtimeMs, ino } : null
  } catch {
    return null // gone — nothing to take over
  }
}

/**
 * Remove a lock believed abandoned, by CLAIMING it first with `rename` (only one
 * process can rename a path; the loser gets ENOENT), so a contender only ever
 * deletes a file it has already moved away from `lockPath`. Losing the claim is
 * not a failure: the caller looks again. The claim file is not left behind.
 */
function* stealLock(lockPath: string, expected: string, expectedIno: number): Steps<void> {
  const claim = privateSibling(lockPath, 'steal')
  try {
    yield* op('rename', lockPath, claim)
  } catch {
    return // the holder released it — re-evaluate
  }
  try {
    const current = yield* op('read', claim)
    const { ino } = yield* op('stat', claim)
    if (current === expected && ino === expectedIno) return // the one we judged
    // A live holder's. Put it back: `link` restores the SAME file in one step
    // and does not overwrite; if someone took the free path, theirs wins.
    try {
      yield* op('link', claim, lockPath)
    } catch (err: any) {
      if (LINK_UNSUPPORTED.has(err?.code)) yield* op('writeNew', lockPath, current)
    }
  } catch {
    /* unreadable, or the path was taken meanwhile */
  } finally {
    yield* drop(claim)
  }
}

/** Remove `p` iff it still carries our token. */
function* releaseIfOurs(p: string, token: string): Steps<void> {
  try {
    if ((yield* op('read', p)) === token) yield* op('unlink', p)
  } catch {
    /* already gone */
  }
}

/** Lock files this process holds, or is taking with the kernel lock in hand. */
const heldHere = new Set<string>()

/** Folders whose filesystem answers "busy" to every kernel lock. */
const kernelLockUnusable = new Set<string>()
/** "Busy" for this long without any lock file is checked with {@link kernelLocksWork}. */
const KERNEL_QUIET_MS = 100

/** Can a brand-new lock database, which nobody else knows, be locked in `dir`? */
function kernelLocksWork(dir: string): boolean {
  const probe = path.join(dir, `.${makeToken().replace(/[^\w.-]/g, '_')}.lockdb`)
  const lock = new KernelLock(probe)
  try {
    return lock.tryLock() === 'held'
  } finally {
    lock.release()
    try { fs.unlinkSync(probe) } catch { /* was not created */ }
  }
}
let warnedUnavailable = false

export interface LockAttemptOptions {
  staleThreshold?: number
  /** Own lock-file contents, for a file other code parses. Needs `abandoned`. */
  token?: string
  /** Own rule for an abandoned lock file. */
  abandoned?: Abandoned
}

/**
 * One acquisition of `lockPath`: call {@link step} until it answers `held`,
 * then {@link release}. Giving up also means calling `release`.
 */
export class LockAttempt {
  token = ''
  /** Who we last saw holding it — named in the give-up error. */
  holder = ''
  /** Attempts made so far. */
  attempts = 0
  private streak = 0
  private readonly started = Date.now()
  private readonly kernel: KernelLock
  private readonly dir: string
  private readonly key: string
  private layer: 'none' | 'kernel' | 'file-only' = 'none'
  private unavailable = ''
  private quietSince: number | undefined
  private probed = false
  private published = false
  private ours = false

  constructor(readonly lockPath: string, private readonly opts: LockAttemptOptions = {}) {
    this.key = path.resolve(lockPath)
    this.dir = path.dirname(this.key)
    // `.engrams.yaml.lockdb` for `engrams.yaml.lock`: hidden, since it stays on disk.
    this.kernel = new KernelLock(path.join(this.dir, `.${path.basename(this.key)}db`))
  }

  get elapsed(): number { return Date.now() - this.started }

  /** A sync wait for this would wait for the thread it blocks. */
  get heldByThisProcess(): boolean { return !this.ours && heldHere.has(this.key) }

  /**
   * How long to sleep before the next step. Short and random, so that waiters
   * in several processes do not keep meeting. None right after a change was
   * seen, except every fifth time: a lock path that can be neither read nor
   * taken (a directory, a dangling link) looks like endless change.
   */
  delay(result: 'again' | 'busy'): number {
    this.streak = result === 'again' ? this.streak + 1 : 0
    if (this.streak % 5 !== 0) return 0
    return Math.min(50, 2 ** Math.min(this.attempts, 6)) * (0.5 + Math.random())
  }

  /** One try at both layers, without waiting. `again`: something changed, look again now. */
  *step(): Steps<'held' | 'again' | 'busy'> {
    this.attempts++
    if (this.layer === 'none' && !this.takeKernelLock()) return 'busy'
    const { lockPath } = this
    if (!this.published) {
      this.token ||= this.opts.token ?? makeToken() + (this.layer === 'kernel' ? `:k1:${this.kernel.ino}` : '')
      try {
        yield* publishLockFile(lockPath, this.token)
      } catch (err: any) {
        if (err?.code !== 'EEXIST') throw err
        const seen = yield* inspectLock(lockPath)
        if (!seen) return 'again' // released meanwhile
        // Our OWN token: on the no-hard-link path a takeover claimed our file
        // mid-acquire and put it back. Waiting would wait for ourselves.
        if (seen.holder !== this.token) {
          this.holder = seen.holder
          if (!this.abandoned(seen.holder, seen.mtimeMs)) return 'busy'
          return (yield* takeOver(lockPath, this.abandoned)) ? 'again' : 'busy'
        }
      }
      this.published = true
      this.engage()
    }
    // A 0.24 client that judged an EARLIER lock here may still be about to move
    // whatever is at the path aside. It is inside its guard while it can, so the
    // hold starts only when no live guard is left and the file is still ours.
    const prefix = path.basename(lockPath) + '.guard-'
    let guards: string[] = []
    try { guards = (yield* op('readdir', this.dir)).filter(f => f.startsWith(prefix)) } catch { /* unreadable folder */ }
    for (const g of guards) {
      if ((yield* stealSlotState(path.join(this.dir, g))) === 'live') return 'busy'
    }
    let now = ''
    try { now = yield* op('read', lockPath) } catch { /* moved away */ }
    if (now !== this.token) {
      this.published = false
      return 'again'
    }
    // The locks these guards were for are gone for good: nothing needs them.
    for (const g of guards) yield* drop(path.join(this.dir, g))
    if (this.unavailable && !warnedUnavailable) {
      warnedUnavailable = true
      logger.warning(
        `[plur] no kernel lock for ${lockPath}: ${this.unavailable}. Using the lock file alone, as PLUR 0.24 did: ` +
        `writers still take turns, but a crashed writer on another machine is noticed only after a minute.`,
      )
    }
    return 'held'
  }

  /** Synchronous in both lock flavours, so no other code of this process runs between the two layers. */
  release(): void {
    if (this.published) runSync(releaseIfOurs(this.lockPath, this.token))
    this.published = false
    this.kernel.release()
    this.layer = 'none'
    if (this.ours) heldHere.delete(this.key)
    this.ours = false
  }

  private engage(): void {
    if (heldHere.has(this.key)) return
    heldHere.add(this.key)
    this.ours = true
  }

  /** True when the lock file may be tried: the kernel lock is ours, or there is none to be had here. */
  private takeKernelLock(): boolean {
    let got = kernelLockUnusable.has(this.dir) ? 'unavailable' : this.kernel.tryLock()
    if (got === 'busy') {
      // Some network mounts answer "busy" to every lock request. A real holder
      // publishes a lock file at once; with none in sight, ask about a database
      // nobody can hold. If that works, the holder is real and is waited for.
      if (this.probed || fs.existsSync(this.lockPath)) this.quietSince = undefined
      else this.quietSince ??= Date.now()
      if (this.quietSince === undefined || Date.now() - this.quietSince < KERNEL_QUIET_MS) return false
      this.probed = true
      if (kernelLocksWork(this.dir)) return false
      this.kernel.release()
      this.kernel.reason = 'the filesystem reports every lock as busy'
      kernelLockUnusable.add(this.dir)
      got = 'unavailable'
    }
    if (got === 'held') {
      this.layer = 'kernel'
      this.engage()
    } else {
      this.layer = 'file-only'
      this.unavailable = this.kernel.reason || 'the filesystem reports every lock as busy'
    }
    return true
  }

  private readonly abandoned = (holder: string, mtimeMs: number): boolean => {
    // `k1`: written by a process that held the kernel lock on the database with
    // that inode. On this host and that same database, we hold it now, so the
    // writer does not: abandoned by definition, no pid or age to judge.
    const k1 = /:k1:(\d+)$/.exec(holder)
    if (k1 && this.layer === 'kernel' && Number(k1[1]) === this.kernel.ino && holder.split(':')[0] === hostname()) return true
    return this.opts.abandoned
      ? this.opts.abandoned(holder, mtimeMs)
      : isAbandoned(holder, mtimeMs, this.opts.staleThreshold ?? DEFAULT_STALE_THRESHOLD)
  }
}

/** The total wait of `maxRetries` retries with exponential backoff, which is what those options used to mean. */
export function retryBudget(maxRetries: number, baseDelay: number, cap = Infinity): number {
  let total = 0
  for (let i = 0; i < maxRetries && total < DEFAULT_ACQUIRE_TIMEOUT; i++) total += Math.min(baseDelay * 2 ** i, cap)
  return total
}

/** Take both layers, run `fn`, release. */
async function withFileLock<T>(
  filePath: string,
  fn: () => Promise<T>,
  options?: AsyncLockOptions,
): Promise<T> {
  const staleThreshold = options?.staleThreshold ?? DEFAULT_STALE_THRESHOLD
  const acquireTimeout = options?.acquireTimeout ?? Math.max(
    DEFAULT_ACQUIRE_TIMEOUT,
    // A caller that raises staleThreshold must not thereby make waiters give up
    // before a stale lock can be stolen.
    Math.ceil(staleThreshold * 1.5),
  )
  const maxRetries = options?.maxRetries
  const retryMs = maxRetries === undefined ? Infinity : retryBudget(maxRetries, options?.baseDelay ?? 100, 5_000)
  const lock = new LockAttempt(filePath + '.lock', { staleThreshold })
  let stopHeartbeat = (): void => {}
  try {
    for (;;) {
      const got = await runAsync(lock.step())
      if (got === 'held') break
      const { elapsed, attempts } = lock
      if (elapsed >= acquireTimeout || (elapsed >= retryMs && attempts > maxRetries!)) {
        throw new Error(
          `Failed to acquire lock on ${filePath} after ${attempts} attempt(s) / ${Math.round(elapsed / 1000)}s` +
          `${lock.holder ? ` (held by ${lock.holder})` : ''}.\n` +
          `A live holder is waited for, never stolen from — stealing a lock from a process that is ` +
          `still writing corrupts the store. If the holder is genuinely stuck, stop it and remove ` +
          `${lock.lockPath}.`,
        )
      }
      const ms = lock.delay(got)
      if (ms > 0) await sleep(Math.min(ms, Math.max(1, acquireTimeout - elapsed)))
    }
    // Heartbeat while held; stopped before release, on return or throw.
    stopHeartbeat = startHeartbeat(lock.lockPath, lock.token, staleThreshold)
    return await fn()
  } finally {
    stopHeartbeat()
    lock.release()
  }
}

/**
 * Async exclusive lock on `filePath`.
 *
 * Queues in-process first (FIFO, no polling), then takes the kernel lock and the
 * lock file so other processes are excluded too. Not reentrant — see the module header.
 */
export async function withAsyncLock<T>(
  filePath: string,
  fn: () => Promise<T>,
  options?: AsyncLockOptions,
): Promise<T> {
  // Counted from the first synchronous line, before any await: the count must
  // already be non-zero by the time an O_EXCL create could be in flight.
  pendingOps++
  try {
    // Resolve so `./a/engrams.yaml` and `/abs/a/engrams.yaml` share one queue.
    // The file lock gets that for free — the kernel resolves the path for
    // O_EXCL — but the in-process key is a plain string and has to do it itself.
    return await processLocks.run(path.resolve(filePath), async () => {
      for (let left = options?.retryIfLost ? 3 : 0; ; left--) {
        try {
          return await withFileLock(filePath, fn, options)
        } catch (err) {
          if (!(err instanceof LockLostError) || left === 0) throw err
          logger.warning(`[plur] ${err.message} Trying again.`)
        }
      }
    })
  } finally {
    pendingOps--
  }
}

/** Lock operations in this process: queued, acquiring, held or releasing. */
let pendingOps = 0

/**
 * How many {@link withAsyncLock} operations this process has in progress
 * (queued, acquiring, holding or releasing). For a process about to force-exit:
 * the lock file cannot answer this, since a create issued before exit can land
 * after it as an empty lock nobody releases. Zero here, checked in the same
 * synchronous step as the exit, means no such operation is in flight.
 */
export function pendingStoreLockOps(): number {
  return pendingOps
}
