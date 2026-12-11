/**
 * Append-only local change journal (`<root>/changes.jsonl`, YAML primary store only) for
 * undoable bulk operations (consolidation, rescope, enrichment, pin audit).
 * Apply runs under the store write lock so changes never interleave; undo restores
 * before-snapshots atomically and refuses ({@link ChangeConflictError}) on drift or redaction.
 */
import { makeStoreDir } from './store-access.js'
import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { randomBytes } from 'crypto'
import { sortKeysDeep } from './history.js'
import type { Engram } from './schemas/engram.js'
import { PlurError, type PlurErrorCode } from './errors.js'

/** Journal file name, under the store root. */
export const CHANGE_JOURNAL_FILE = 'changes.jsonl'

/** Path of the change journal for the store rooted at `root`. */
export function changeJournalPath(root: string): string {
  return join(root, CHANGE_JOURNAL_FILE)
}

/** The one older generation kept by rotation. */
export const CHANGE_JOURNAL_ROTATED_FILE = 'changes.1.jsonl'

/** Default size past which the journal rotates (8 MiB). */
export const CHANGE_JOURNAL_DEFAULT_MAX_BYTES = 8 * 1024 * 1024

/** Rotation threshold: `PLUR_CHANGE_JOURNAL_MAX_BYTES` when a positive integer, else the default. */
export function changeJournalMaxBytes(): number {
  const n = parseInt(process.env.PLUR_CHANGE_JOURNAL_MAX_BYTES ?? '', 10)
  return Number.isFinite(n) && n > 0 ? n : CHANGE_JOURNAL_DEFAULT_MAX_BYTES
}

/** A snapshot whose content was redacted. */
export function isRedactedRow(row: unknown): boolean {
  return !!row && typeof row === 'object' && (row as { _redacted?: unknown })._redacted === true
}

/** One touched row: what it was before the change and what the change wrote. */
export interface ChangeRowSnapshot {
  id: string
  /** Position in the corpus before the change, or `null` for a row the change created. Used to put a removed row back in place. */
  index: number | null
  /** The full row before the change, or `null` when the change created it. */
  before: Engram | null
  /** The full row as stored after the change, or `null` when the change removed it. */
  after: Engram | null
}

/** A change, folded from its journal lines. */
export interface ChangeRecord {
  id: string
  kind: string
  meta: Record<string, unknown>
  /** ISO timestamp of the apply. */
  at: string
  /** `committed` once the store write landed; `begun` if the process stopped between the journal line and the store write. */
  state: 'begun' | 'committed'
  rows: ChangeRowSnapshot[]
  /** Id of the `undo` change that reverted this one, when there is one. */
  undone_by?: string
}

/** Raw journal lines. */
type JournalLine =
  | { v: 1; state: 'begun'; id: string; kind: string; meta: Record<string, unknown>; at: string; rows: ChangeRowSnapshot[] }
  | { v: 1; state: 'committed'; id: string; at: string; after?: Record<string, Engram | null> }

/** What a change's apply function sees: the locked corpus, and staging for its writes. */
export interface ChangeTx {
  /** A copy of the current row (staged writes included), or undefined. Mutating it changes nothing until `put`. */
  get(id: string): Engram | undefined
  /** Every current row (staged writes included), as copies. */
  all(): Engram[]
  /** Stage a create (unknown id) or a whole-row replace (known id). */
  put(engram: Engram): void
  /** Stage the removal of a row. Prefer retiring (`status: 'retired'`) — removal is for undoing creates. */
  remove(id: string): void
}

/** Handle from `beginChange`; `apply` runs under the store lock (do slow/network work before, never inside it). */
export interface PendingChange {
  readonly id: string
  readonly kind: string
  readonly meta: Record<string, unknown>
  apply(fn: (tx: ChangeTx) => void | Promise<void>): Promise<ChangeRecord>
}

/** Pseudo-field representing recall's `co_accessed` edges in `associations`. */
export const CO_ACCESS_FIELD = 'associations:co_accessed'

/** Non-content bookkeeping fields ignored by undo conflict checks by default so routine usage never blocks undo. */
export const UNDO_BOOKKEEPING_FIELDS: readonly string[] = Object.freeze([
  'injection_count',
  'activation',
  'usage',
  'feedback_signals',
  // Positive feedback advances it (exploring/leaning -> decided).
  'commitment',
  'write_count',
  'recurrence_count',
  'sources',
  CO_ACCESS_FIELD,
])

/** Options for `undoChange`. */
export interface UndoChangeOptions {
  /** Fields ignored in conflict checks (current values kept if changed since apply; default {@link UNDO_BOOKKEEPING_FIELDS}). */
  ignoreFields?: readonly string[]
  /** The owner confirmed an undo that changes a locked memory; see locked.ts. */
  ownerConfirmed?: boolean
}

/** Base class for change journal errors. */
export class ChangeJournalError extends PlurError {
  constructor(message: string, code: PlurErrorCode = 'change_journal') {
    super(code, message)
  }
}

/** The store or row is outside what the journal supports (non-YAML primary, secondary/remote/pack rows, remote-only folder). */
export class ChangeJournalUnsupportedError extends ChangeJournalError {
  constructor(message: string) {
    super(message, 'change_journal_unsupported')
  }
}

/** No change with this id in the journal. */
export class ChangeNotFoundError extends ChangeJournalError {
  constructor(readonly changeId: string) {
    super(`No change ${changeId} in the change journal.`, 'change_not_found')
  }
}

/** The change was already undone. */
export class ChangeAlreadyUndoneError extends ChangeJournalError {
  constructor(readonly changeId: string, readonly undoneBy: string) {
    super(`Change ${changeId} was already undone by ${undoneBy}.`, 'change_already_undone')
  }
}

/** One row that blocks an undo. */
export interface ChangeConflictRow {
  id: string
  /** What the change left: the row present (with its content) or absent. */
  expected: 'present' | 'absent'
  /** What the store holds now. */
  found: 'present' | 'absent' | 'changed'
}

/** Undo refused: a touched row no longer holds what the change wrote. Nothing was written. */
export class ChangeConflictError extends ChangeJournalError {
  constructor(readonly changeId: string, readonly rows: ChangeConflictRow[]) {
    super(
      `Refusing to undo change ${changeId}: ${rows.length} row(s) changed since it was applied — `
      + rows.map(r => `${r.id} (expected ${r.expected}, found ${r.found})`).join(', ')
      + '. Nothing was written.',
      'change_conflict',
    )
  }
}

/** Undo refused: a row the change touched was redacted from the journal (forgotten, compacted away, or holding a secret). Nothing was written. */
export class ChangeRedactedError extends ChangeJournalError {
  constructor(readonly changeId: string, readonly ids: string[]) {
    super(
      `Refusing to undo change ${changeId}: its snapshot of ${ids.join(', ')} was redacted from the change journal (the row was forgotten or removed). Nothing was written.`,
      'change_redacted',
    )
  }
}

/** A new change id: `CHG-<UTC yyyymmddThhmmss>-<random>`. */
export function newChangeId(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  return `CHG-${stamp}-${randomBytes(4).toString('hex')}`
}

/** Canonical form of a row for equality: sorted keys, `undefined` dropped, optional top-level fields left out. */
export function canonicalRow(row: Engram | null | undefined, ignoreFields: readonly string[] = []): string | null {
  if (!row) return null
  const copy: Record<string, unknown> = { ...(row as Record<string, unknown>) }
  for (const f of ignoreFields) {
    if (f === CO_ACCESS_FIELD) copy.associations = withoutCoAccess(copy.associations)
    else delete copy[f]
  }
  return JSON.stringify(sortKeysDeep(JSON.parse(JSON.stringify(copy))))
}

/** `associations` without recall's `co_accessed` edges. */
export function withoutCoAccess(assocs: unknown): unknown {
  return Array.isArray(assocs) ? assocs.filter(a => (a as { type?: string })?.type !== 'co_accessed') : assocs
}

/** `associations` with only recall's `co_accessed` edges. */
export function coAccessOnly(assocs: unknown): unknown[] {
  return Array.isArray(assocs) ? assocs.filter(a => (a as { type?: string })?.type === 'co_accessed') : []
}

/** Preserve post-change updates to ignored bookkeeping fields while restoring `before`. */
export function carryIgnoredFields(
  restored: Record<string, unknown>,
  now: Record<string, unknown>,
  after: Record<string, unknown> | undefined,
  ignoreFields: readonly string[],
): void {
  const canon = (v: unknown) => JSON.stringify(sortKeysDeep(JSON.parse(JSON.stringify(v ?? null))))
  for (const f of ignoreFields) {
    if (f === CO_ACCESS_FIELD) {
      const cur = coAccessOnly(now.associations)
      if (canon(cur) === canon(coAccessOnly(after?.associations))) continue
      const kept = withoutCoAccess(restored.associations)
      restored.associations = [...(Array.isArray(kept) ? kept : []), ...cur]
      continue
    }
    if (canon(now[f]) === canon(after?.[f])) continue
    if (f in now) restored[f] = now[f]
    else delete restored[f]
  }
}

/** Rows whose current state differs from what the change wrote. */
export function findUndoConflicts(
  record: ChangeRecord,
  current: ReadonlyMap<string, Engram>,
  ignoreFields: readonly string[] = [],
): ChangeConflictRow[] {
  const conflicts: ChangeConflictRow[] = []
  for (const row of record.rows) {
    const now = current.get(row.id) ?? null
    if (row.after === null) {
      if (now) conflicts.push({ id: row.id, expected: 'absent', found: 'present' })
    } else if (!now) {
      conflicts.push({ id: row.id, expected: 'present', found: 'absent' })
    } else if (canonicalRow(now, ignoreFields) !== canonicalRow(row.after, ignoreFields)) {
      conflicts.push({ id: row.id, expected: 'present', found: 'changed' })
    }
  }
  return conflicts
}

function appendLine(root: string, line: JournalLine): void {
  const path = changeJournalPath(root)
  const dir = dirname(path)
  if (!existsSync(dir)) makeStoreDir(dir)
  appendFileSync(path, JSON.stringify(line) + '\n', { encoding: 'utf8', mode: 0o600 })
  // Durable before the store write that depends on it.
  const fd = openSync(path, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

/** Append the `begun` line of a change. Call under the store lock, before the store write. */
export function journalBegin(root: string, change: { id: string; kind: string; meta: Record<string, unknown>; at: string; rows: ChangeRowSnapshot[] }): void {
  rotateIfLarge(root)
  appendLine(root, { v: 1, state: 'begun', ...change })
}

/**
 * Rotate before a new change begins, never between a change's two lines: a
 * journal over the size limit becomes the one older generation, replacing
 * the previous one (whose changes can then no longer be undone).
 */
function rotateIfLarge(root: string): void {
  const path = changeJournalPath(root)
  try {
    if (statSync(path).size <= changeJournalMaxBytes()) return
    renameSync(path, join(root, CHANGE_JOURNAL_ROTATED_FILE))
  } catch { /* no journal yet, or a rename race: append to what is there */ }
}

/** Meta keys that hold statement text by design; dropped from any line that names a redacted row. */
const STATEMENT_META_KEYS: readonly string[] = Object.freeze(['merged_statement', 'statement', 'statements'])

/** Text fields of a row snapshot that a meta value or another snapshot may quote. */
function snapshotTexts(row: unknown): string[] {
  if (!row || typeof row !== 'object' || isRedactedRow(row)) return []
  const r = row as { statement?: unknown; rationale?: unknown; structured_data?: { body?: unknown } }
  return [r.statement, r.rationale, r.structured_data?.body].filter((t): t is string => typeof t === 'string' && t.trim().length >= 8)
}

/** Strip statement text from a begun line's meta (known keys + any string quoting redacted text). */
function redactMeta(meta: Record<string, unknown>, texts: readonly string[], namesRedacted: boolean): number {
  let count = 0
  if (namesRedacted) {
    for (const key of STATEMENT_META_KEYS) {
      if (key in meta) { delete meta[key]; count++ }
    }
  }
  const quotes = (v: string) => texts.some(t => v.includes(t))
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') return quotes(node) ? undefined : node
    if (Array.isArray(node)) {
      const out: unknown[] = []
      for (const v of node) { const w = walk(v); if (w === undefined) count++; else out.push(w) }
      return out
    }
    if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        const w = walk(v)
        if (w === undefined) { delete (node as Record<string, unknown>)[k]; count++ } else (node as Record<string, unknown>)[k] = w
      }
    }
    return node
  }
  if (texts.length > 0) walk(meta)
  if (count > 0) meta._redacted = true
  return count
}

/** What one {@link redactChangeJournalDetailed} pass removed. */
export interface ChangeJournalRedaction {
  /** Row snapshots (`before`, `after`, committed `after`) replaced by stubs. */
  snapshots: number
  /** Meta fields carrying statement text removed from lines that name a redacted row. */
  meta_fields: number
  /** Unparseable (torn) lines dropped. */
  torn_lines: number
}

/** Options of {@link redactChangeJournalDetailed}. */
export interface ChangeJournalRedactOptions {
  /** True for rows still held in the store (never pulled into redaction as derived content). */
  held?: (id: string) => boolean
}

/** Redact snapshots, quoting meta, and torn lines for `ids` across both journal generations under lock. */
export function redactChangeJournal(root: string, ids: Iterable<string>, options: ChangeJournalRedactOptions = {}): number {
  const r = redactChangeJournalDetailed(root, ids, options)
  return r.snapshots + r.meta_fields + r.torn_lines
}

/** Detailed variant of {@link redactChangeJournal}; also closes over unheld derived/quoting rows across both generations. */
export function redactChangeJournalDetailed(root: string, ids: Iterable<string>, options: ChangeJournalRedactOptions = {}): ChangeJournalRedaction {
  const wanted = new Set(ids)
  const total: ChangeJournalRedaction = { snapshots: 0, meta_fields: 0, torn_lines: 0 }
  if (wanted.size === 0) return total
  const held = options.held ?? (() => false)
  const stub = (id: string) => ({ id, _redacted: true }) as unknown as Engram

  // Read both generations once: the derived set is closed over all of them
  // before anything is rewritten.
  const files = [CHANGE_JOURNAL_ROTATED_FILE, CHANGE_JOURNAL_FILE]
    .map(file => join(root, file))
    .filter(path => existsSync(path))
    .map(path => {
      const raws = readFileSync(path, 'utf8').split('\n')
      const parsed = raws.map((raw): JournalLine | null | undefined => {
        if (!raw.trim()) return undefined
        try { return JSON.parse(raw) as JournalLine } catch { return null }
      })
      return { path, raws, parsed }
    })
  const lines = files.flatMap(f => f.parsed).filter((l): l is JournalLine => !!l && typeof l === 'object')
  const begun = lines.filter((l): l is Extract<JournalLine, { state: 'begun' }> => l.state === 'begun' && Array.isArray(l.rows))
  const committed = lines.filter((l): l is Extract<JournalLine, { state: 'committed' }> => l.state === 'committed' && !!l.after && typeof l.after === 'object')

  const texts = new Set<string>()
  const textsOf = (id: string) => {
    for (const l of begun) for (const row of l.rows) if (row.id === id) for (const t of [...snapshotTexts(row.before), ...snapshotTexts(row.after)]) texts.add(t)
    for (const l of committed) if (id in l.after!) for (const t of snapshotTexts(l.after![id])) texts.add(t)
  }
  for (const id of wanted) textsOf(id)
  const quotes = (row: unknown) => snapshotTexts(row).some(v => [...texts].some(t => v.includes(t)))
  const add = (id: string) => { wanted.add(id); textsOf(id) }
  for (let grew = true; grew;) {
    grew = false
    for (const l of begun) {
      const names = l.rows.some(r => wanted.has(r.id))
      for (const row of l.rows) {
        if (wanted.has(row.id) || held(row.id)) continue
        if ((names && row.before === null) || quotes(row.before) || quotes(row.after)) { add(row.id); grew = true }
      }
    }
    for (const l of committed) {
      for (const id of Object.keys(l.after!)) {
        if (!wanted.has(id) && !held(id) && quotes(l.after![id])) { add(id); grew = true }
      }
    }
  }
  const allTexts = [...texts]
  for (const { path, raws, parsed } of files) {
    const found: ChangeJournalRedaction = { snapshots: 0, meta_fields: 0, torn_lines: 0 }
    const DROP = Symbol('drop')
    const out = raws.map((raw, i): string | typeof DROP => {
      const line = parsed[i]
      if (line === undefined) return raw
      if (line === null) {
        // Cut off by a crash: it may quote a redacted row without naming it, and no reader uses it.
        found.torn_lines++
        return DROP
      }
      if (line?.state === 'begun' && Array.isArray(line.rows)) {
        let names = false
        for (const row of line.rows) {
          if (!wanted.has(row.id)) continue
          names = true
          if (row.before !== null && !isRedactedRow(row.before)) { row.before = stub(row.id); found.snapshots++ }
          if (row.after !== null && !isRedactedRow(row.after)) { row.after = stub(row.id); found.snapshots++ }
        }
        if (line.meta && typeof line.meta === 'object') found.meta_fields += redactMeta(line.meta, allTexts, names)
      } else if (line?.state === 'committed' && line.after) {
        for (const id of Object.keys(line.after)) {
          if (wanted.has(id) && line.after[id] !== null && !isRedactedRow(line.after[id])) { line.after[id] = stub(id); found.snapshots++ }
        }
      } else {
        return raw
      }
      return JSON.stringify(line)
    })
    if (found.snapshots + found.meta_fields + found.torn_lines === 0) continue
    const tmp = `${path}.${process.pid}.tmp`
    try {
      writeFileSync(tmp, out.filter((l): l is string => l !== DROP).join('\n'), { encoding: 'utf8', mode: 0o600 })
      const fd = openSync(tmp, 'r')
      try { fsyncSync(fd) } finally { closeSync(fd) }
      renameSync(tmp, path)
    } finally {
      try { if (existsSync(tmp)) unlinkSync(tmp) } catch { /* best effort: the next pass reuses the name */ }
    }
    total.snapshots += found.snapshots
    total.meta_fields += found.meta_fields
    total.torn_lines += found.torn_lines
  }
  return total
}

/** Append a `committed` line with optional normalized `after` snapshots. */
export function journalCommit(root: string, id: string, after?: Record<string, Engram | null>, at: string = new Date().toISOString()): void {
  appendLine(root, { v: 1, state: 'committed', id, at, ...(after && Object.keys(after).length > 0 ? { after } : {}) })
}

/** Fold rotated and active journal lines into chronological `ChangeRecord`s, skipping torn/malformed lines. */
export function readChangeJournal(root: string): ChangeRecord[] {
  const texts: string[] = []
  for (const file of [CHANGE_JOURNAL_ROTATED_FILE, CHANGE_JOURNAL_FILE]) {
    const path = join(root, file)
    if (existsSync(path)) texts.push(readFileSync(path, 'utf8'))
  }
  if (texts.length === 0) return []
  const byId = new Map<string, ChangeRecord>()
  for (const raw of texts.join('\n').split('\n')) {
    if (!raw.trim()) continue
    let line: JournalLine
    try { line = JSON.parse(raw) } catch { continue }
    if (!line || typeof line !== 'object' || typeof line.id !== 'string') continue
    if (line.state === 'begun') {
      byId.set(line.id, { id: line.id, kind: line.kind, meta: line.meta ?? {}, at: line.at, state: 'begun', rows: line.rows ?? [] })
    } else if (line.state === 'committed') {
      const rec = byId.get(line.id)
      if (!rec) continue
      rec.state = 'committed'
      if (line.after) for (const row of rec.rows) if (row.id in line.after) row.after = line.after[row.id]
    }
  }
  const records = [...byId.values()]
  // Chronological: an undo marks its target, and undoing an undo (a redo)
  // clears the mark on the change that undo had reverted.
  for (const rec of records) {
    const target = rec.kind === 'undo' && rec.state === 'committed' && typeof rec.meta.undoes === 'string' ? byId.get(rec.meta.undoes) : undefined
    if (!target) continue
    target.undone_by = rec.id
    if (target.kind === 'undo' && typeof target.meta.undoes === 'string') {
      const reverted = byId.get(target.meta.undoes)
      if (reverted) delete reverted.undone_by
    }
  }
  return records
}
