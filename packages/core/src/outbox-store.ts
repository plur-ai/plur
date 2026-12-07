/**
 * The queue of team writes, in a file of this machine: `outbox.yaml` beside
 * `engrams.yaml`. Git sync carries engrams.yaml to the user's other machines,
 * so a queue kept there was inherited, retried and warned about by all of them.
 *
 * The engine still sees one corpus. A queued write is a row carrying
 * `structured_data._outbox`, a pending deletion on a server is
 * `structured_data._retireRemote`, and only this file knows that:
 *   - a queued write lives in outbox.yaml, whole, and not in engrams.yaml;
 *   - a pending deletion lives in outbox.yaml, and the row it belongs to stays
 *     where it is.
 *
 * Two files cannot be replaced in one step, so a row that changes file is
 * written to its new place before it is removed from the old one. A crash in
 * between leaves it in both; a reader then takes the queued copy, unless the
 * other one says the delivery was cancelled.
 *
 * Queue markers found in engrams.yaml were left by an older version. Those that
 * belong to this machine are read as this machine's queue and move on the next
 * write; the rest are kept as they are, for the machine that owns them.
 */
import * as fs from 'fs'
import * as yaml from 'js-yaml'
import { basename, dirname, join } from 'path'
import { atomicWrite, _atomicWriteAcl } from './atomic-write.js'
import { readConfig } from './config.js'
import {
  assertShrinkAllowed, freshDuplicateId, getQuarantinedEntries, loadEngrams, parseEngramEntry, recordIdRenames, saveEngrams,
  type IdRename,
} from './engrams.js'
import { withLock } from './file-lock.js'
import { appendHistory, readHistoryForEngram } from './history.js'
import { logger } from './logger.js'
import type { Engram } from './schemas/engram.js'
import type { SaveOptions } from './store/primary-store.js'
import { withdrawSent, type QueuedWrite } from './outbox-write.js'
import { normalizeEndpointUrl } from './store/remote-store.js'
import { YamlPrimaryStore } from './store/yaml-primary-store.js'
import { staysHere } from './may-leave.js'

export const OUTBOX_FILE = 'outbox.yaml'

/** `structured_data` key, in memory only, of markers that belong to another machine's queue. */
export const QUEUED_ELSEWHERE_KEY = '_queuedElsewhere'

/** Keys of delivered writes kept, so an old copy that a git merge brings back is not sent again. */
const DELIVERED_MAX = 1000

/** One operation waiting for a server. `...rest` is the marker's own bookkeeping. */
interface QueueEntry {
  id: string
  op: 'push' | 'retire'
  engram?: unknown
  target?: { url?: string; scope?: string }
  key?: string
  [bookkeeping: string]: unknown
}

interface QueueFile {
  entries: QueueEntry[]
  delivered: Array<{ key: string; at: string }>
  /** Why the file could not be read. It is then left exactly as it is. */
  problem?: string
}

type Marker = Record<string, unknown> & { target_url?: string; target_scope?: string; idempotency_key?: string }
type Markers = { _outbox?: Marker; _retireRemote?: Marker; [QUEUED_ELSEWHERE_KEY]?: { _outbox?: Marker; _retireRemote?: Marker } }

export function outboxPathFor(engramsPath: string): string {
  return join(dirname(engramsPath), OUTBOX_FILE)
}

const markersOf = (row: Engram): Markers => ((row as { structured_data?: Markers }).structured_data ?? {})

/** When the memory was first saved. `created_at` is never rewritten; older rows may carry one of the others. */
function savedAt(row: Engram): string | undefined {
  const r = row as { created_at?: string; temporal?: { learned_at?: string }; sources?: Array<{ stored_at?: string }> }
  return r.created_at ?? r.temporal?.learned_at ?? r.sources?.[0]?.stored_at
}

/** `row` with the given structured_data keys replaced (undefined removes one). */
function withMarkers(row: Engram, markers: Partial<Record<keyof Markers, unknown>>): Engram {
  const sd: Record<string, unknown> = { ...(row as { structured_data?: Record<string, unknown> }).structured_data }
  for (const [k, v] of Object.entries(markers)) {
    if (v === undefined) delete sd[k]
    else sd[k] = v
  }
  const out = { ...row } as Engram & { structured_data?: unknown }
  if (Object.keys(sd).length > 0) out.structured_data = sd
  else delete out.structured_data
  return out
}

function entryFor(op: QueueEntry['op'], row: Engram, marker: Marker): QueueEntry {
  const { target_url, target_scope, idempotency_key, ...rest } = marker
  return {
    ...rest,
    id: row.id, op,
    target: { url: target_url, scope: target_scope },
    ...(idempotency_key !== undefined ? { key: idempotency_key } : {}),
    engram: withMarkers(row, { _outbox: undefined, _retireRemote: undefined }),
  }
}

function markerFor(entry: QueueEntry): Marker {
  const { id: _id, op: _op, engram: _engram, target, key, ...rest } = entry
  return { target_url: target?.url, target_scope: target?.scope, ...rest, ...(key !== undefined ? { idempotency_key: key } : {}) }
}

/** Identity of a file's current bytes; any write changes it. */
export function fileStamp(path: string): string {
  try {
    const st = fs.statSync(path, { bigint: true })
    return `${st.ino}:${st.size}:${st.mtimeNs}`
  } catch {
    return 'absent'
  }
}

function readQueue(path: string): QueueFile {
  let text: string
  try {
    text = fs.readFileSync(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { entries: [], delivered: [] }
    return { entries: [], delivered: [], problem: (err as Error).message }
  }
  try {
    const doc = yaml.load(text) as { version?: unknown; entries?: unknown; delivered?: unknown } | null
    if (!doc || typeof doc !== 'object' || !Array.isArray(doc.entries)) throw new Error('it is not a queue file')
    if (doc.version !== 1) throw new Error(`it has format version ${String(doc.version)}, which this version of PLUR does not know`)
    return { entries: doc.entries as QueueEntry[], delivered: Array.isArray(doc.delivered) ? doc.delivered as QueueFile['delivered'] : [] }
  } catch (err) {
    return { entries: [], delivered: [], problem: (err as Error).message }
  }
}

function writeQueue(path: string, queue: QueueFile, engramsPath: string): void {
  // atomicWrite keeps an existing file's mode: tighten one somebody opened up.
  if (_atomicWriteAcl.platform !== 'win32' && fs.existsSync(path)) {
    try { fs.chmodSync(path, 0o600) } catch { /* the write still lands; the mode stays as it was */ }
  }
  atomicWrite(path, yaml.dump(
    { version: 1, entries: queue.entries, ...(queue.delivered.length > 0 ? { delivered: queue.delivered } : {}) },
    { lineWidth: 120, noRefs: true, quotingType: '"' },
  ), { mode: 0o600, lockedBy: engramsPath })
}

/**
 * Is this memory waiting in the queue for its server? With an unreadable queue
 * file any memory may be, so each counts as waiting.
 */
export function waitingRows(engramsPath: string): (row: unknown) => boolean {
  const queue = readQueue(outboxPathFor(engramsPath))
  if (queue.problem) return () => true
  const waiting = new Map(queue.entries.filter(e => e?.op === 'push').map(e => [e.id, e] as const))
  return row => {
    const entry = waiting.get((row as Engram).id)
    return entry?.engram != null && sameMemory(row as Engram, entry.engram as Engram, entry.key)
  }
}

/** Why this machine's queue file cannot be read, or undefined. While set, its writes are neither listed nor sent, and the file is not touched. */
export function outboxFileProblem(engramsPath: string): string | undefined {
  return readQueue(outboxPathFor(engramsPath)).problem
}

/** Does git sync share this root with other machines? A linked `.git` file counts as shared. */
function sharedThroughGit(root: string): boolean {
  const git = join(root, '.git')
  if (!fs.existsSync(git)) return false
  try { return /^\s*\[remote /m.test(fs.readFileSync(join(git, 'config'), 'utf8')) } catch { return true }
}

const createdHere = new Map<string, boolean>()

/** This machine's own history (which git sync does not carry) says it saved this row. */
function savedOnThisMachine(root: string, row: Engram, marker: Marker): boolean {
  const saved = savedAt(row)
  const key = `${root}\u0000${row.id}\u0000${saved ?? ''}`
  let known = createdHere.get(key)
  if (known === undefined) {
    try {
      known = readHistoryForEngram(root, row.id)
        .some(e => e.event === 'engram_created' && (e.timestamp === saved || e.timestamp === marker.queued_at))
    } catch { known = false }
    createdHere.set(key, known)
  }
  return known
}

/**
 * Whose queue does a marker left in engrams.yaml belong to? An older version
 * did not record the machine. It is this one's when nothing else shares the
 * file, when this machine saved the row, or when it has a store with the same
 * server and scope. Two machines that both qualify both send it, under one
 * idempotency key.
 */
function belongsHere(root: string, row: Engram, marker: Marker, stores: () => ReadonlyArray<{ url?: string; scope?: string; readonly?: boolean }>): boolean {
  if (!sharedThroughGit(root)) return true
  if (typeof marker.target_url === 'string') {
    const url = normalizeEndpointUrl(marker.target_url)
    if (stores().some(s => !!s.url && !s.readonly && s.scope === marker.target_scope && normalizeEndpointUrl(s.url) === url)) return true
  }
  return savedOnThisMachine(root, row, marker)
}

/** The same saved memory under one id, not two machines' memories that took the same id. */
function sameMemory(inStore: Engram, queued: Engram, key: string | undefined): boolean {
  if (key !== undefined && markersOf(inStore)._outbox?.idempotency_key === key) return true
  if (savedAt(inStore) !== savedAt(queued)) return false
  return savedAt(queued) !== undefined || inStore.statement === queued.statement
}

/**
 * The copy in engrams.yaml says the delivery is off: forgotten, moved to
 * another scope, marked private or given named readers. An interrupted cancel, or one made on
 * another machine, is honoured rather than sent.
 */
function cancelsDelivery(inStore: Engram, queued: Engram): boolean {
  return inStore.status === 'retired' || inStore.scope !== queued.scope || (staysHere(inStore) !== null && staysHere(queued) === null)
}

/**
 * The queued rows among the stored ones, each before the first row saved after
 * it: where they were while both lived in one file. Duplicate and recurrence
 * checks take the first match, so the order decides which memory is credited.
 */
function inSavedOrder(stored: Engram[], waiting: Engram[]): Engram[] {
  if (waiting.length === 0) return stored
  const out: Engram[] = []
  let left = waiting
  for (const row of stored) {
    const at = savedAt(row)
    if (at !== undefined && left.length > 0) {
      const earlier = left.filter(q => (savedAt(q) ?? at) < at)
      if (earlier.length > 0) { out.push(...earlier); left = left.filter(q => !earlier.includes(q)) }
    }
    out.push(row)
  }
  return [...out, ...left]
}

interface Composed {
  rows: Engram[]
  queue: QueueFile
  /** Ids read from engrams.yaml. */
  storeIds: Set<string>
  /** Rows of engrams.yaml the next write leaves out although no caller removed them. */
  superseded: string[]
  /** Queue entries shown to the caller, as `op:id`. */
  shown: Set<string>
  /** Queued rows read under a fresh id, because engrams.yaml has another memory with theirs. */
  renames: IdRename[]
  /** engrams.yaml holds markers that belong in this machine's queue. */
  legacy: boolean
}

/** Unreadable queue files already reported by this process. */
const warned = new Set<string>()

function compose(engramsPath: string): Composed {
  const root = dirname(engramsPath)
  const queuePath = outboxPathFor(engramsPath)
  // A row moves between the files while readers look. Read again when the
  // queue changed meanwhile, or a row on its way to engrams.yaml is missed.
  let stored: Engram[], queue: QueueFile
  for (let attempt = 0; ; attempt++) {
    const before = fileStamp(queuePath)
    stored = loadEngrams(engramsPath)
    queue = readQueue(queuePath)
    if (before === fileStamp(queuePath) || attempt === 4) break
  }
  if (queue.problem && !warned.has(`${queuePath}\u0000${queue.problem}`)) {
    warned.add(`${queuePath}\u0000${queue.problem}`)
    logger.warning(`[plur:outbox] ${queuePath} cannot be read: ${queue.problem}. Its queued team writes are not listed or sent, and the file is left as it is.`)
  }
  const out: Composed = {
    rows: [], queue, storeIds: new Set(stored.map(e => e.id)), superseded: [], shown: new Set(), renames: [], legacy: false,
  }
  let configured: ReturnType<Parameters<typeof belongsHere>[3]> | undefined
  const stores = () => configured ??= readStores(root)

  const queued = new Map<string, { entry: QueueEntry; row: Engram }>()
  for (const entry of queue.entries) {
    const row = entry?.op === 'push' && typeof entry.id === 'string' ? parseEngramEntry(entry.engram) : null
    if (row) queued.set(entry.id, { entry, row })
  }
  const deliveredKeys = new Set(queue.delivered.map(d => d.key))
  const taken = new Set([...out.storeIds, ...queued.keys()])
  for (const row of stored) {
    const { _outbox, _retireRemote } = markersOf(row)
    const twin = queued.get(row.id)
    if (twin) {
      if (!sameMemory(row, twin.row, twin.entry.key)) {
        const to = freshDuplicateId(row.id, twin.row, taken)
        taken.add(to)
        out.renames.push({ from: row.id, to })
      } else if (cancelsDelivery(row, twin.row)) {
        queued.delete(row.id)
        out.shown.add(`push:${row.id}`)
        out.legacy = true
      } else {
        out.superseded.push(row.id)
        out.legacy = true
        continue
      }
    }
    const push = row.status !== 'retired' ? _outbox : undefined
    if (!push && !_retireRemote) { out.rows.push(row); continue }
    if (push?.idempotency_key !== undefined && deliveredKeys.has(push.idempotency_key)) { out.superseded.push(row.id); out.legacy = true; continue }
    const elsewhere: Record<string, unknown> = {}
    for (const [name, marker] of [['_outbox', push], ['_retireRemote', _retireRemote]] as const) {
      if (!marker) continue
      if (belongsHere(root, row, marker, stores)) out.legacy = true
      else elsewhere[name] = marker
    }
    out.rows.push(Object.keys(elsewhere).length === 0 ? row : withMarkers(row, {
      ...('_outbox' in elsewhere ? { _outbox: undefined } : {}),
      ...('_retireRemote' in elsewhere ? { _retireRemote: undefined } : {}),
      [QUEUED_ELSEWHERE_KEY]: elsewhere,
    }))
  }

  const renamed = new Map(out.renames.map(r => [r.from, r.to]))
  const waiting: Engram[] = []
  for (const { entry, row } of queued.values()) {
    waiting.push(withMarkers({ ...row, id: renamed.get(entry.id) ?? entry.id }, { _outbox: markerFor(entry) }))
    out.shown.add(`push:${entry.id}`)
  }
  out.rows = inSavedOrder(out.rows, waiting)
  const retires = queue.entries.filter(e => e?.op === 'retire' && typeof e.id === 'string')
  if (retires.length > 0) {
    const at = new Map(out.rows.map((r, i) => [r.id, i]))
    for (const entry of retires) {
      // With its queued write, if it has one; else with the row in engrams.yaml.
      const i = at.get(renamed.get(entry.id) ?? entry.id)
      if (i !== undefined) out.rows[i] = withMarkers(out.rows[i], { _retireRemote: markerFor(entry) })
      else {
        // Its row was removed on another machine. The copy on the server is
        // still to be deleted, so the row is kept here as a retired one.
        const row = parseEngramEntry(entry.engram)
        if (!row) continue
        out.rows.push(withMarkers({ ...row, status: 'retired' } as Engram, { _retireRemote: markerFor(entry) }))
      }
      out.shown.add(`retire:${entry.id}`)
    }
  }
  return out
}

function readStores(root: string): ReadonlyArray<{ url?: string; scope?: string; readonly?: boolean }> {
  try { return readConfig(join(root, 'config.yaml')).config.stores ?? [] } catch { return [] }
}

/**
 * Rewrite the memories waiting in this machine's queue, then run `commit`,
 * all under the queue lock. The queue is backed up first, and put back when
 * `commit` throws. Keys, targets and bookkeeping stay as they are, so
 * nothing is sent twice. A queue that cannot be read is left alone.
 */
export function rewriteQueuedRows(engramsPath: string, backupSuffix: string, rewrite: (rows: Engram[]) => Engram[], commit: () => void): void {
  const path = outboxPathFor(engramsPath)
  if (!fs.existsSync(path)) return commit()
  withLock(path, () => {
    const queue = readQueue(path)
    const entries = queue.entries.map(entry => {
      const row = parseEngramEntry(entry?.engram)
      return row ? { ...entry, engram: rewrite([entry.engram as Engram])[0] ?? entry.engram } : entry
    })
    if (queue.problem || JSON.stringify(entries) === JSON.stringify(queue.entries)) return commit()
    const before = fs.readFileSync(path)
    if (!fs.existsSync(path + backupSuffix)) atomicWrite(path + backupSuffix, before, { mode: 0o600 })
    writeQueue(path, { ...queue, entries }, engramsPath)
    try {
      commit()
    } catch (err) {
      atomicWrite(path, before, { mode: 0o600 })
      throw err
    }
  })
}

/** A waiting operation as a queue snapshot holds it. */
export type QueueSnapshotEntry = QueueEntry

/** The entries of a queue file kept with a backup; none when there is no readable one. */
export function readQueueSnapshot(path: string): QueueSnapshotEntry[] {
  return readQueue(path).entries.filter(e => (e?.op === 'push' || e?.op === 'retire') && typeof e.id === 'string' && parseEngramEntry(e.engram) !== null)
}

/** What this machine's queue knows: the operations waiting (`op:id`), and the keys it has delivered. */
export function queueKeys(engramsPath: string): { queued: Set<string>; delivered: Set<string> } {
  const { entries, delivered } = readQueue(outboxPathFor(engramsPath))
  return { queued: new Set(entries.map(e => `${e?.op}:${e?.id}`)), delivered: new Set(delivered.map(d => d.key)) }
}

/**
 * Add the given operations to this machine's queue, with the idempotency keys
 * they had. What the queue holds now stays. A queue file that cannot be read
 * is moved aside, not overwritten. Returns how many were added.
 */
export function mergeQueueSnapshot(engramsPath: string, entries: readonly QueueSnapshotEntry[]): number {
  if (entries.length === 0) return 0
  const path = outboxPathFor(engramsPath)
  return withLock(path, () => {
    const queue = readQueue(path)
    if (queue.problem) fs.renameSync(path, `${path}.unreadable-${Date.now()}`)
    const waiting = new Set(queue.entries.map(e => `${e?.op}:${e?.id}`))
    const added = entries.filter(e => !waiting.has(`${e.op}:${e.id}`))
    if (added.length > 0) writeQueue(path, { entries: [...queue.entries, ...added], delivered: queue.delivered }, engramsPath)
    return added.length
  })
}

/** This machine's corpus: the rows of engrams.yaml and its queued team writes. For the derived indexes. */
export function loadPrimaryRows(engramsPath: string): Engram[] {
  return compose(engramsPath).rows
}

/** The default primary store: engrams.yaml, with this machine's queue in outbox.yaml. */
export class QueuedYamlStore extends YamlPrimaryStore {
  private read: { stamp: string; rows: Engram[] } | null = null
  private last: Composed | null = null

  /** Identity of both files' current contents: any write to either changes it. */
  contentStamp(): string {
    return `${fileStamp(this.location)}|${fileStamp(outboxPathFor(this.location))}`
  }

  override async load(): Promise<Engram[]> {
    this.last = compose(this.location)
    return this.last.rows
  }

  override async loadCached(): Promise<Engram[]> {
    // config.yaml too: it decides whose queue an older marker belongs to.
    const stamp = `${this.contentStamp()}|${fileStamp(join(dirname(this.location), 'config.yaml'))}`
    if (this.read?.stamp !== stamp) this.read = { stamp, rows: compose(this.location).rows }
    return this.read.rows
  }

  override invalidate(): void {
    this.read = null
  }

  override estimateCount(): number {
    return this.read ? this.read.rows.length : super.estimateCount()
  }

  /** The last load found queue markers in engrams.yaml that belong in this machine's queue file. */
  get hasLegacyQueue(): boolean {
    return this.last?.legacy === true
  }

  /**
   * Replace the corpus. Callers hold the store lock and have loaded under it.
   * A row that is present says what becomes of its queue entry. A queued write
   * that is missing is dropped only when the caller declared a removal and had
   * been shown the entry.
   */
  override async save(engrams: Engram[], opts?: SaveOptions): Promise<void> {
    const queuePath = outboxPathFor(this.location)
    this.read = null
    const stored: Engram[] = []
    const wanted = new Map<string, QueueEntry>()
    const present = new Set<string>()
    for (const row of engrams) {
      const { _outbox, _retireRemote, [QUEUED_ELSEWHERE_KEY]: elsewhere } = markersOf(row)
      present.add(row.id)
      const push = row.status !== 'retired' ? _outbox : undefined
      if (push) wanted.set(`push:${row.id}`, entryFor('push', row, push))
      if (_retireRemote) wanted.set(`retire:${row.id}`, entryFor('retire', row, _retireRemote))
      if (push) continue
      stored.push(_retireRemote || elsewhere
        ? withMarkers(row, { _retireRemote: undefined, [QUEUED_ELSEWHERE_KEY]: undefined, ...elsewhere }) : row)
    }

    if (wanted.size === 0 && !fs.existsSync(queuePath)) {
      saveEngrams(this.location, stored, opts)
      return
    }
    withLock(queuePath, () => {
      const disk = readQueue(queuePath)
      if (disk.problem) {
        // Nothing queued in hand: the store itself can still be written.
        if (wanted.size === 0) return saveEngrams(this.location, stored, opts)
        throw new Error(`[plur:outbox] ${queuePath} cannot be read (${disk.problem}), so this team write cannot be queued. ` +
          `Nothing was written. Repair the file, or move it away to start an empty queue.`)
      }
      const renamed = new Map((this.last?.renames ?? []).map(r => [r.from, r.to]))
      // A queued write that leaves for any other reason than delivery, or turns
      // into one for another place, may have been sent: what a server may hold
      // of it is removed there.
      for (const entry of disk.entries) {
        const id = renamed.get(entry?.id) ?? entry?.id
        if (entry?.op !== 'push' || !this.last?.shown.has(`push:${entry.id}`) || !present.has(id)) continue
        const now = wanted.get(`push:${id}`)
        const before = markerFor(entry) as unknown as QueuedWrite
        if (now && (now.key === before.idempotency_key || now.target?.scope === before.target_scope)) continue
        const row = engrams.find(e => e.id === id)!
        const sd: Record<string, unknown> = { _retireRemote: markersOf(row)._retireRemote }
        if (withdrawSent(sd, before, new Date().toISOString())) wanted.set(`retire:${id}`, entryFor('retire', row, sd._retireRemote as Marker))
      }
      const next: QueueEntry[] = []
      const leaving: QueueEntry[] = []
      const delivered = [...disk.delivered]
      for (const entry of disk.entries) {
        const fileKey = `${entry?.op}:${entry?.id}`
        const id = renamed.get(entry?.id) ?? entry?.id
        const replacement = wanted.get(`${entry?.op}:${id}`)
        if (replacement) { next.push(replacement); wanted.delete(`${entry.op}:${id}`); continue }
        if (!this.last?.shown.has(fileKey)) { next.push(entry); continue }
        if (present.has(id)) { if (entry.op === 'push') leaving.push(entry); continue }
        if (!opts?.allowShrink) { next.push(entry); continue }
        if (entry.op === 'push' && entry.key) delivered.push({ key: entry.key, at: new Date().toISOString() })
      }
      const arriving = [...wanted.values()]
      next.push(...arriving)
      const moved = arriving.filter(e => e.op === 'push' && this.last?.storeIds.has(e.id)).map(e => e.id)
      const target: QueueFile = { entries: next, delivered: delivered.slice(-DELIVERED_MAX) }
      const changed = JSON.stringify(target) !== JSON.stringify({ entries: disk.entries, delivered: disk.delivered })

      // First the queue, still holding what is about to leave it; then the store; then the queue without it.
      if (changed) writeQueue(queuePath, leaving.length > 0 ? { ...target, entries: [...next, ...leaving] } : target, this.location)
      const left = [...moved, ...(this.last?.superseded ?? [])]
      if (left.length > 0 && !opts?.allowShrink) {
        // These rows are in the queue, or were delivered from it: not a loss.
        assertShrinkAllowed(this.location, stored.length + getQuarantinedEntries(this.location).length + left.length)
        saveEngrams(this.location, stored, { ...opts, allowShrink: true })
      } else {
        saveEngrams(this.location, stored, opts)
      }
      if (leaving.length > 0) writeQueue(queuePath, target, this.location)

      const root = dirname(this.location)
      if (basename(this.location) === 'engrams.yaml' && fs.existsSync(join(root, 'history'))) {
        if (this.last?.renames.length) {
          recordIdRenames(root, this.last.renames, 'duplicate id: a queued team write shared an id with another memory and was given a fresh id', { store: queuePath })
        }
        // engrams.yaml lost these rows without a forget: say so, or a later
        // integrity check reads it as an edit made outside PLUR.
        if (left.length > 0) {
          appendHistory(root, {
            event: 'store_synced', engram_id: '', timestamp: new Date().toISOString(),
            data: { engram_ids: left.sort(), cause: 'moved to this machine\'s outbox' },
          })
        }
      }
      // A second save under the same lock starts from what is on disk now.
      this.last = {
        rows: [], queue: target, storeIds: new Set(stored.map(e => e.id)), superseded: [], renames: [], legacy: false,
        shown: new Set([...(this.last?.shown ?? []), ...next.filter(e => present.has(e.id)).map(e => `${e.op}:${e.id}`)]),
      }
    })
  }
}
