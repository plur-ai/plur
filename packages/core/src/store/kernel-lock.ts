/**
 * A lock the operating system holds: an exclusive transaction on an empty
 * SQLite file (`.<file>.lockdb`), through Node's built-in `node:sqlite`. SQLite
 * takes `fcntl` locks on POSIX and `LockFileEx` on Windows, so taking it is one
 * atomic step and the system drops it when the holder dies, however it dies.
 *
 * What it does not cover:
 * - A network or FUSE filesystem may refuse these locks, or accept them without
 *   telling the other machine. A refusal is reported as `unavailable`; the
 *   second case cannot be seen from here. So the callers (async-lock.ts) take
 *   the lock FILE as well, always, and between machines that file decides.
 * - POSIX drops a process's lock on a file when the process closes ANY
 *   descriptor of it. Do not open, read or copy a `.lockdb` with `fs`; `stat`
 *   and `unlink` are fine.
 */
import { statSync } from 'fs'
import type { DatabaseSync } from 'node:sqlite'

type Sqlite = typeof import('node:sqlite')
let sqlite: Sqlite | null | undefined

/**
 * `node:sqlite`, or null on a runtime without it (Node below 22.13, Bun). Not an
 * `import`: that would fail the whole module there, and bundlers strip the
 * `node:` prefix this module needs. Node 22 and early 24 print an
 * ExperimentalWarning while it loads; that one warning is dropped.
 */
function loadSqlite(): Sqlite | null {
  if (sqlite !== undefined) return sqlite
  const emit = process.emitWarning
  process.emitWarning = function (this: unknown, ...args: unknown[]) {
    if (/SQLite is an experimental feature/.test(String(args[0]))) return
    return (emit as (...a: unknown[]) => void).apply(process, args)
  } as typeof process.emitWarning
  try {
    sqlite = (process.getBuiltinModule?.('node:sqlite') as Sqlite | undefined) ?? null
  } catch {
    sqlite = null
  } finally {
    process.emitWarning = emit
  }
  return sqlite
}

function inodeOf(path: string): number | undefined {
  try { return statSync(path).ino } catch { return undefined }
}

const SQLITE_BUSY = 5
const SQLITE_LOCKED = 6

export class KernelLock {
  /** Inode of the lock database while held: names WHICH lock this is. */
  ino: number | undefined
  /** Why the last attempt answered `unavailable`. */
  reason = ''
  private db: DatabaseSync | null = null

  constructor(private readonly path: string) {}

  /** One attempt, without waiting. After `busy` the database stays open for the next one; `release` closes it. */
  tryLock(): 'held' | 'busy' | 'unavailable' {
    const lib = loadSqlite()
    if (!lib) {
      this.reason = 'this runtime has no node:sqlite (Node 22.13 or newer has it)'
      return 'unavailable'
    }
    try {
      if (!this.db) {
        // Created first, so its inode is known before the open that counts.
        if (inodeOf(this.path) === undefined) new lib.DatabaseSync(this.path).close()
        this.ino = inodeOf(this.path)
        this.db = new lib.DatabaseSync(this.path)
      }
      // MEMORY: no journal file. The last statement is the proof of exclusion:
      // on a file this user may only read, SQLite silently turns BEGIN EXCLUSIVE
      // into a shared lock, and only a write says so. Nothing is ever committed,
      // so the file stays empty.
      this.db.exec('PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE; PRAGMA user_version=1')
    } catch (err: any) {
      const code = (err?.errcode ?? 0) & 0xff
      if (code === SQLITE_BUSY || code === SQLITE_LOCKED) return 'busy'
      this.release()
      this.reason = String(err?.message ?? err)
      return 'unavailable'
    }
    // The file was deleted or replaced between the open and the lock: this locks
    // a file nobody else will look at. Open the current one on the next attempt.
    if (this.ino === undefined || inodeOf(this.path) !== this.ino) {
      this.release()
      return 'busy'
    }
    return 'held'
  }

  release(): void {
    const db = this.db
    this.db = null
    this.ino = undefined
    try { db?.close() } catch { /* already closed */ }
  }
}
