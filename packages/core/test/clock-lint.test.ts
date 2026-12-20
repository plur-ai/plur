/**
 * Keeps the engine on one clock.
 *
 * The engine reads the time through `this._now()` (the `now` option of
 * `new Plur()`), so a test or a replay can fix it. A direct `new Date()` or
 * `Date.now()` in the engine reads the machine's clock instead and quietly
 * escapes the option. This test fails on any such read, naming file and line,
 * unless it is on the list below with the reason it keeps real time.
 *
 * Adding a read of the time to the engine:
 *   - it stamps a memory or a history event, dates an id, or is the "now" of
 *     decay, recency or a validity window: use `this._now()` (in a helper
 *     outside the class, take the time as a parameter);
 *   - it measures a lock, a lease, a retry, a deadline, a timeout, a cache's
 *     age, a credential's expiry or a diagnostic: keep the machine's clock and
 *     add the line here with its reason.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')

const dirTs = (sub: string): string[] =>
  readdirSync(join(SRC, sub)).filter(f => f.endsWith('.ts')).sort().map(f => `${sub}/${f}`)

/** The engine class and its method/service files: every read of the time here is checked. */
const ENGINE = [
  'index.ts',
  'runtime.ts',
  'outbox-claims.ts',
  'outbox-push.ts',
  'outbox-flush.ts',
  ...dirTs('plur'),
  ...dirTs('services'),
  ...dirTs('outbox'),
  ...dirTs('injection'),
  ...dirTs('rescope'),
]

/** Helpers the engine hands its clock to. Their only direct reads are the fallback for callers with no clock. */
const HELPERS = [
  'clock.ts', 'decay.ts', 'feedback.ts', 'feedback-order.ts', 'fresh-tail.ts', 'validity.ts', 'inject.ts',
  'inject-unified.ts', 'intent/apply.ts', 'hybrid-search.ts', 'learn-async.ts', 'engrams.ts', 'engram-ids.ts',
  'history.ts', 'history-core.ts', 'history-analytics.ts', 'history-attest.ts', 'history-read.ts',
]

/** A direct read of the machine's clock: `new Date()` with no argument, or `Date.now`. */
const DIRECT = /\bnew\s+Date\s*\(\s*\)|\bDate\s*\.\s*now\b/

interface Allowed {
  file: string
  /** Text the line contains. */
  has: string
  /** How many lines of the file contain it (default 1). */
  lines?: number
  /** Why this read keeps the machine's clock. */
  why: string
}

const FALLBACK = 'fallback for a caller with no engine clock; the engine passes its own'

const ALLOWED: Allowed[] = [
  // --- engine: real time on purpose ---
  { file: 'plur/discovery.ts', has: 'const now = new Date().toISOString()', why: 'server discovery cache: when the server was last asked' },
  { file: 'plur/discovery.ts', has: "'discovered_at' : 'checked_at', Date.now())", why: 'server discovery cache: whether the cached answer changed enough to rewrite' },
  { file: 'plur/discovery.ts', has: 'Date.now() - at <= DISCOVERY_MAX_AGE_MS', why: 'server discovery cache: age of the cached scope list' },
  { file: 'plur/discovery.ts', has: 'remoteTokenExpiries(now: number = Date.now())', why: 'credential expiry is judged against the real date' },
  { file: 'services/folder-policy.ts', has: 'const now = Date.now()', why: 'git-origin cache: 30 s time-to-live' },
  { file: 'plur/forget-rescope.ts', has: 'queued_at: new Date().toISOString()', why: 'outbox entry: delivery and retry bookkeeping' },
  { file: 'injection/pool.ts', has: 'Date.now() + capMs', why: 'timeout: the reranker cap' },
  { file: 'injection/format.ts', has: 'counterDeadline - Date.now()', why: 'deadline: time left for the injection counter' },
  { file: 'plur/learn-dedup.ts', has: 'Date.now() < this._llmDisabledUntil', why: 'circuit breaker for the duplicate-check model' },
  { file: 'plur/learn-dedup.ts', has: 'const now = Date.now()', lines: 2, why: 'circuit breaker for the duplicate-check model: failure window' },
  { file: 'outbox-push.ts', has: 'retiredAt: new Date().toISOString(),', why: 'outbox entry: when a remote retire was queued' },
  { file: 'plur/maintenance.ts', has: 'at: new Date().toISOString(),', why: 'diagnostic: when a background index pass failed' },
  { file: 'outbox-claims.ts', has: 'Date.now() - fs.statSync(file).mtimeMs < OUTBOX_CLAIM_LEASE_MS', why: 'lease: push claim age against a file mtime' },
  { file: 'outbox-claims.ts', has: 'isOutboxClaimHeld(held ?? {}, Date.now())', why: 'lease: is the push claim still held' },
  { file: 'outbox-claims.ts', has: 'const at = Date.now()', why: 'lease: when the push claim was taken' },
  { file: 'plur/outbox.ts', has: 'at: Date.now() }', why: 'outbox id map: when the server accepted the write' },
  { file: 'outbox/retire-pass.ts', has: 'plur._outboxClaimUntil(row.id, Date.now())', why: 'lease: is a request still on the wire' },
  { file: 'outbox/inspect.ts', has: 'const now = Date.now()', why: 'lease and retry: which queued writes are due' },
  { file: 'outbox/types.ts', has: 'now: new Date(),', why: 'outbox flush: retry timers, entry age and last attempt' },
  { file: 'outbox/select.ts', has: 'state.now = new Date()', why: 'outbox flush: retry timers, entry age and last attempt (the read after the store load)' },
  { file: 'outbox/select.ts', has: 'isHostInCooldown(storeEntry.url!, Date.now()', why: 'retry timer: host cooldown' },
  { file: 'outbox/select.ts', has: '(cooldown.until ?? 0) - Date.now()', why: 'retry timer: seconds of cooldown left' },
  { file: 'outbox/push-pass.ts', has: 'at: Date.now() }', why: 'outbox id map: when the server accepted the write' },
  { file: 'outbox/push-pass.ts', has: 'recordWriteOutcome(storeEntry.url!, true, Date.now()', why: 'remote health record' },
  { file: 'outbox/push-pass.ts', has: 'recordWriteOutcome(storeEntry.url!, false, Date.now()', lines: 2, why: 'remote health record' },
  { file: 'outbox/merge-back.ts', has: 'const retiredAt = new Date().toISOString()', why: 'outbox entry: when a remote retire was queued' },
  { file: 'plur/recall-local.ts', has: 'const remaining = deadlineAt - Date.now()', lines: 2, why: 'deadline: time left for recall bookkeeping' },
  { file: 'plur/recall-local.ts', has: 'abandoned || Date.now() >= deadlineAt', why: 'deadline: the reply has gone out' },
  { file: 'plur/recall-local.ts', has: 'Date.now() >= opts.deadlineAt', why: 'deadline: the reply has gone out' },
  { file: 'plur/recall-local.ts', has: 'settleBy(locked, Date.now() + opts.lockWaitMs)', why: 'timeout: bounded wait for the store lock' },
  { file: 'plur/remote-results.ts', has: 'const observed_at = Date.now()', why: 'remote health record: when the server answered' },
  { file: 'plur/remote-results.ts', has: 'return Date.now() + resolveRecallDeadlineMs', why: 'deadline: the recall deadline' },
  { file: 'plur/remote-results.ts', has: 'opts?.now ?? Date.now()', why: 'remote health record: cooldown check' },
  { file: 'plur/remote-results.ts', has: 'recordWriteOutcome(url, true, Date.now()', why: 'remote health record' },
  { file: 'plur/store-io.ts', has: "fs.writeFileSync(sentinel, new Date().toISOString() + '\\n'", why: 'one-time migration marker: when it really ran' },
  { file: 'plur/store-io.ts', has: 'const age = Date.now() - cache.ts', why: 'remote row cache: time-to-live' },
  { file: 'plur/store-io.ts', has: 'const deadline = Date.now() + REMOTE_GUARD_BUDGET_MS', why: 'deadline: id-collision probe budget' },
  { file: 'plur/store-io.ts', has: 'const left = deadline - Date.now()', why: 'deadline: id-collision probe budget' },

  // --- helpers: the fallback when no clock is passed ---
  { file: 'clock.ts', has: 'export const systemClock: Clock = () => new Date()', why: 'the machine clock itself: what the engine reads when no `now` is given' },
  { file: 'decay.ts', has: 'const current = now || new Date()', lines: 2, why: FALLBACK },
  { file: 'feedback.ts', has: 'today: string = new Date().toISOString().slice(0, 10),', why: FALLBACK },
  { file: 'fresh-tail.ts', has: 'const today = now ?? new Date()', why: FALLBACK },
  { file: 'validity.ts', has: 'if (!now) return Date.now()', why: 'evaluationInstant with no value, or an empty one, is the present moment' },
  { file: 'inject.ts', has: 'nowMs: number = Date.now()', why: FALLBACK },
  { file: 'inject.ts', has: 'const now = config?.now ?? new Date()', why: FALLBACK },
  { file: 'inject-unified.ts', has: 'config.now ? config.now.getTime() : Date.now()', why: FALLBACK },
  { file: 'intent/apply.ts', has: 'now ? now.getTime() : Date.now()', why: FALLBACK },
  { file: 'learn-async.ts', has: '(deps.now?.() ?? new Date()).toISOString()', lines: 2, why: FALLBACK },
  { file: 'engrams.ts', has: 'const timestamp = new Date().toISOString()', why: 'id-rename event written by the store loader and by sync, which run without an engine instance' },
  { file: 'engram-ids.ts', has: 'engramIdDatePrefix(now: Date = new Date())', why: FALLBACK },
  { file: 'engram-ids.ts', has: 'alsoAllocated: Iterable<string> = [], now: Date = new Date()', why: FALLBACK },
  { file: 'history-core.ts', has: 'const current = new Date().toISOString().slice(0, 7)', why: 'chain guard: no month file later than the real month is started, whatever an event is stamped' },
  { file: 'history-core.ts', has: 'Date.now() - st0.mtimeMs < 2000', why: 'torn-write check against a file mtime' },
  { file: 'history-core.ts', has: 'return `EVT-${Date.now()}-', why: 'event id: unique by wall clock, process salt and counter' },
  { file: 'history-attest.ts', has: 'timestamp: new Date().toISOString(),', why: 'store_synced event written by sync, which runs without an engine instance' },
  { file: 'history-attest.ts', has: 'const ts = timestamp ?? new Date().toISOString()', why: 'checkpoint written by the session-end callers; they pass a timestamp when they have one' },
  { file: 'history-analytics.ts', has: 'return `INJ-${Date.now()}-', why: 'injection id: unique by wall clock, process salt and counter' },
  { file: 'history-analytics.ts', has: 'now: number = Date.now(),', why: FALLBACK },
  { file: 'history-analytics.ts', has: 'now: Date = new Date(),', why: FALLBACK },
]

/** Lines of `file` that read the machine's clock directly, comments left out. */
function directReads(file: string): Array<{ line: number; text: string }> {
  const out: Array<{ line: number; text: string }> = []
  let inBlock = false
  readFileSync(join(SRC, file), 'utf8').split('\n').forEach((raw, i) => {
    let text = raw
    if (inBlock) {
      const end = text.indexOf('*/')
      if (end === -1) return
      text = text.slice(end + 2)
      inBlock = false
    }
    text = text.replace(/\/\*.*?\*\//g, '')
    const open = text.indexOf('/*')
    if (open !== -1) { text = text.slice(0, open); inBlock = true }
    // A line comment, but not the `//` of a URL inside a string.
    text = text.replace(/(^|[^:'"`])\/\/.*$/, '$1')
    if (DIRECT.test(text)) out.push({ line: i + 1, text: raw.trim() })
  })
  return out
}

describe('the engine reads the time through its clock', () => {
  const reads = new Map([...ENGINE, ...HELPERS].map(f => [f, directReads(f)] as const))

  it('the engine files exist and are scanned', () => {
    expect(ENGINE).toContain('index.ts')
    expect(ENGINE).toContain('plur/learn.ts')
    expect(ENGINE.length).toBeGreaterThan(15)
  })

  it('no direct new Date() / Date.now() outside the allow-list', () => {
    const stray: string[] = []
    for (const [file, found] of reads) {
      for (const r of found) {
        if (!ALLOWED.some(a => a.file === file && r.text.includes(a.has))) {
          stray.push(`packages/core/src/${file}:${r.line}: ${r.text}`)
        }
      }
    }
    expect(stray, [
      'These lines read the machine clock directly. Use this._now() (or take the time as a parameter),',
      'or add the line to ALLOWED in clock-lint.test.ts with the reason it keeps real time:',
      ...stray,
    ].join('\n')).toEqual([])
  })

  it('every allow-list entry still matches the number of lines it names, and has a reason', () => {
    const wrong: string[] = []
    for (const a of ALLOWED) {
      const hits = (reads.get(a.file) ?? []).filter(r => r.text.includes(a.has)).length
      if (hits !== (a.lines ?? 1)) wrong.push(`${a.file}: "${a.has}" matches ${hits} line(s), the entry says ${a.lines ?? 1}`)
      if (a.why.trim().length < 8) wrong.push(`${a.file}: "${a.has}" has no reason`)
    }
    expect(wrong, wrong.join('\n')).toEqual([])
  })

  it('catches a direct read when one is added (the scanner is not blind)', () => {
    expect(DIRECT.test('const at = new Date().toISOString()')).toBe(true)
    expect(DIRECT.test('const at = new Date( )')).toBe(true)
    expect(DIRECT.test('if (Date.now() > deadline) return')).toBe(true)
    expect(DIRECT.test('settle(Date.now)')).toBe(true)
    expect(DIRECT.test('const at = this._now().toISOString()')).toBe(false)
    expect(DIRECT.test('const d = new Date(value)')).toBe(false)
    expect(DIRECT.test('const ms = Date.parse(value)')).toBe(false)
  })
})
