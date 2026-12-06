/**
 * An append-only log of timestamped records, kept in streams. A stream is a
 * list of folder names; the caller is responsible for their shape.
 */
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, unlinkSync, writeSync } from 'fs'
import { join, resolve } from 'path'
import { createHash } from 'crypto'
import { atomicWrite } from './atomic-write.js'
import { logger } from './logger.js'
import { withAsyncLock } from './store/async-lock.js'

export interface LogRecord {
  timestamp: string
  data: unknown
}

export type NewRecord = LogRecord | ((last: LogRecord | undefined) => LogRecord)

export interface AppendLog {
  /** Add a record; a function is given the newest one, and no one else writes to the stream meanwhile. */
  append(stream: readonly string[], record: NewRecord): Promise<void>
  /** A text that differs whenever the stream changed. */
  stamp(stream: readonly string[]): Promise<string>
  /** The folder names directly under these, sorted. */
  folders(under: readonly string[]): Promise<string[]>
  /** Every record of the stream, oldest first. */
  read(stream: readonly string[]): Promise<LogRecord[]>
  /**
   * Read the whole stream while no one else writes to it. When `fn` returns a
   * list, that list replaces the stream's records.
   */
  update(stream: readonly string[], fn: (records: LogRecord[]) => LogRecord[] | void | Promise<LogRecord[] | void>): Promise<void>
}

/** The longest record, as JSON. */
export const LOG_RECORD_MAX_BYTES = 1024 * 1024

function encode(record: LogRecord): string {
  const data = JSON.stringify(record.data)
  if (data === undefined) throw new Error('[plur] a record must have a JSON form')
  if (Number.isNaN(Date.parse(record.timestamp))) throw new Error(`[plur] a record needs a timestamp, got ${JSON.stringify(record.timestamp)}`)
  const line = `{"timestamp":${JSON.stringify(new Date(record.timestamp).toISOString())},"data":${data}}`
  if (Buffer.byteLength(line) > LOG_RECORD_MAX_BYTES) throw new Error(`[plur] a record may be at most ${LOG_RECORD_MAX_BYTES} bytes of JSON`)
  return line
}

const decode = (line: string): LogRecord => JSON.parse(line) as LogRecord

/** Streams held in memory, for tests and for hosts that keep nothing on disk. */
export class MemoryAppendLog implements AppendLog {
  private readonly streams = new Map<string, string[]>()
  private queue: Promise<unknown> = Promise.resolve()

  private locked<T>(fn: () => T | Promise<T>): Promise<T> {
    const run = this.queue.then(fn)
    this.queue = run.catch(() => {})
    return run
  }

  append(stream: readonly string[], record: NewRecord): Promise<void> {
    return this.locked(() => {
      const key = JSON.stringify(stream)
      const lines = this.streams.get(key) ?? []
      const last = lines.at(-1)
      this.streams.set(key, [...lines, encode(typeof record === 'function' ? record(last === undefined ? undefined : decode(last)) : record)])
    })
  }

  async stamp(stream: readonly string[]): Promise<string> {
    return createHash('sha256').update(JSON.stringify(this.streams.get(JSON.stringify(stream)) ?? [])).digest('hex')
  }

  async folders(under: readonly string[]): Promise<string[]> {
    const streams = [...this.streams.keys()].map(k => JSON.parse(k) as string[])
    return [...new Set(streams.filter(s => s.length > under.length && under.every((name, i) => s[i] === name)).map(s => s[under.length]))].sort()
  }

  async read(stream: readonly string[]): Promise<LogRecord[]> {
    return (this.streams.get(JSON.stringify(stream)) ?? []).map(decode)
  }

  update(stream: readonly string[], fn: Parameters<AppendLog['update']>[1]): Promise<void> {
    return this.locked(async () => {
      const next = await fn(await this.read(stream))
      if (next) this.streams.set(JSON.stringify(stream), next.map(encode))
    })
  }
}

const MONTH_FILE = /^\d{4}-\d{2}\.jsonl$/
const NOFOLLOW = constants.O_NOFOLLOW ?? 0
const LOCK = { acquireTimeout: 10_000 }

/**
 * Streams as folders of monthly files, `<base>/<stream>/YYYY-MM.jsonl`, one
 * JSON object per line. Folders are created 0700 and files 0600. `base` and
 * everything below it is refused when it is a symbolic link, for reading and
 * for writing.
 */
export class FileAppendLog implements AppendLog {
  private readonly base: string
  constructor(base: string) { this.base = resolve(base) }

  /** The stream's folder with each part checked, or null when it does not exist and `create` is off. */
  private folder(stream: readonly string[], create: boolean): string | null {
    let at = this.base
    for (const part of [null, ...stream]) {
      if (part !== null) at = join(at, part)
      if (create) {
        try { mkdirSync(at, { recursive: part === null, mode: 0o700 }) } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
        }
      }
      const stat = lstatSync(at, { throwIfNoEntry: false })
      if (!stat) return null
      if (!stat.isDirectory()) throw new Error(`[plur] refusing to use ${at}: it is not a plain folder`)
    }
    return at
  }

  async stamp(stream: readonly string[]): Promise<string> {
    const dir = this.folder(stream, false)
    if (dir === null) return ''
    // A rewritten month is a new file, so its inode differs even at the same size and time.
    return readdirSync(dir).filter(f => MONTH_FILE.test(f)).sort().map(f => {
      const s = lstatSync(join(dir, f), { bigint: true, throwIfNoEntry: false })
      return s ? `${f}:${s.ino}:${s.size}:${s.mtimeNs}` : f
    }).join(' ')
  }

  async append(stream: readonly string[], given: NewRecord): Promise<void> {
    // Encoded first: a bad record leaves no folder behind.
    const ready = typeof given === 'function' ? null : encode(given)
    const dir = this.folder(stream, true)!
    await withAsyncLock(join(dir, 'records'), async () => {
      const record = typeof given === 'function' ? given(this.readFolder(dir).at(-1)) : given
      const line = ready ?? encode(record)
      const fd = openSync(join(dir, `${new Date(record.timestamp).toISOString().slice(0, 7)}.jsonl`),
        constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | NOFOLLOW, 0o600)
      try {
        // A line cut short by a crash is closed off, so it spoils only itself.
        const { size } = fstatSync(fd)
        const last = Buffer.alloc(1)
        const torn = size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a
        writeSync(fd, `${torn ? '\n' : ''}${line}\n`)
      } finally {
        closeSync(fd)
      }
    }, LOCK)
  }

  async folders(under: readonly string[]): Promise<string[]> {
    const dir = this.folder(under, false)
    return dir === null ? [] : readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort()
  }

  private readFolder(dir: string): LogRecord[] {
    const out: LogRecord[] = []
    for (const file of readdirSync(dir).filter(f => MONTH_FILE.test(f)).sort()) {
      const fd = openSync(join(dir, file), constants.O_RDONLY | NOFOLLOW)
      let text: string
      try { text = readFileSync(fd, 'utf8') } finally { closeSync(fd) }
      let unreadable = 0
      for (const line of text.split('\n')) {
        if (!line) continue
        try { out.push(decode(line)) } catch { unreadable++ }
      }
      if (unreadable) logger.warning(`[plur] ${join(dir, file)}: ${unreadable} unreadable line(s) skipped`)
    }
    return out
  }

  async read(stream: readonly string[]): Promise<LogRecord[]> {
    const dir = this.folder(stream, false)
    return dir === null ? [] : this.readFolder(dir)
  }

  /**
   * A replacement is written month by month, then the months it no longer has
   * are removed: a crash in between leaves old and new months side by side.
   */
  async update(stream: readonly string[], fn: Parameters<AppendLog['update']>[1]): Promise<void> {
    const dir = this.folder(stream, true)!
    await withAsyncLock(join(dir, 'records'), async () => {
      const next = await fn(this.readFolder(dir))
      if (!next) return
      const months = new Map<string, string>()
      for (const record of next) {
        const line = encode(record)
        const file = `${new Date(record.timestamp).toISOString().slice(0, 7)}.jsonl`
        months.set(file, `${months.get(file) ?? ''}${line}\n`)
      }
      for (const [file, text] of months) atomicWrite(join(dir, file), text, { mode: 0o600 })
      for (const file of readdirSync(dir)) if (MONTH_FILE.test(file) && !months.has(file)) unlinkSync(join(dir, file))
    }, LOCK)
  }
}
