/**
 * Putting a snapshot back (`plur restore`). It replaces the whole store, so it
 * is at least as careful as a write: the snapshot is checked, what would be
 * lost or come back is named first, the current store is kept, and what is
 * derived from the store follows it.
 */
import * as fs from 'fs'
import * as path from 'path'
import { randomUUID } from 'crypto'
import * as yaml from 'js-yaml'
import { atomicWrite } from './atomic-write.js'
import { BACKUP_DIR, listBackups, recordLastWritten, sha256, validateStoreBytes, type BackupEntry, type StoreValidity } from './backup.js'
import { readConfig } from './config.js'
import { withLock } from './file-lock.js'
import { resolveFolderPolicy } from './folders.js'
import { recordStoreSync, storeRecordMap } from './history.js'
import { logger } from './logger.js'
import { getSchemaVersion, setSchemaVersion } from './migrations/runner.js'
import { mergeQueueSnapshot, queueKeys, readQueueSnapshot, type QueueSnapshotEntry } from './outbox-store.js'
import { markProfileDirty } from './profile.js'
import { IndexedStorage } from './storage-indexed.js'
import { migrationsWouldChange } from './store-upkeep.js'
import { storeFileMode } from './store-access.js'

/** A memory that is gone from the current store and active in the snapshot. */
export interface ForgottenMemory {
  id: string
  statement: string
  /** When history says it was forgotten. */
  at?: string
}

export interface RestorePlan {
  backup: BackupEntry
  validity: StoreValidity
  /** sha256 of the backup as it is on disk right now. */
  actualSha256: string
  /** True when the sidecar hash matches the bytes. */
  integrityOk: boolean
  /** Engram ids present in the CURRENT store but absent from the backup — restoring loses these. */
  wouldLose: string[]
  /** Engram ids the history log records as created (`engram_created`) after the
   *  backup's instant, not retired since, and absent from the backup. */
  unrecoverable: string[]
  /** Forgotten since the snapshot, active in it. They stay forgotten unless the caller names them in `bringBack`. */
  forgotten: ForgottenMemory[]
  /** The team writes queued that day which nothing shows as delivered, cancelled or still queued. */
  queued: Array<{ id: string; scope?: string }>
}

type Row = Record<string, unknown> & { id?: unknown; status?: unknown; statement?: unknown }

/** Canonical engram id shape (schemas/engram.ts: `^(ENG|ABS|META)-[A-Za-z0-9-]+$`). */
const ENGRAM_ID = /^(?:ENG|ABS|META)-[A-Za-z0-9-]+$/

/** What the append-only history says about ids; it loses no lines when a store is damaged. */
interface Past {
  /** Created after the snapshot and not retired since. */
  createdSince: string[]
  /** The last word on a memory is that it was forgotten, merged away or removed. */
  forgottenAt: Map<string, string>
  /** Sent to a team server from the queue. */
  delivered: Set<string>
}

function readPast(root: string, since: string): Past {
  const created = new Set<string>()
  const past: Past = { createdSince: [], forgottenAt: new Map(), delivered: new Set() }
  const dir = path.join(root, 'history')
  const gone = (id: string, at: string) => { created.delete(id); past.forgottenAt.set(id, at) }
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => n.endsWith('.jsonl')).sort() : []) {
    let lines: string[]
    try { lines = fs.readFileSync(path.join(dir, name), 'utf8').split('\n') } catch { continue }
    for (const line of lines) {
      if (!line.trim()) continue
      let ev: { event?: string; engram_id?: unknown; timestamp?: unknown; data?: Record<string, unknown> }
      // A partial trailing line is expected in an append-only log.
      try { ev = JSON.parse(line) } catch { continue }
      if (typeof ev?.timestamp !== 'string') continue
      if (ev.event === 'store_compacted' && Array.isArray(ev.data?.engram_ids)) {
        for (const id of ev.data.engram_ids) if (typeof id === 'string') gone(id, ev.timestamp)
        continue
      }
      // Engram ids only: co_injection rows put an injection id (INJ-…) in
      // `engram_id` and session-level events put ''.
      const id = ev.engram_id
      if (typeof id !== 'string' || !ENGRAM_ID.test(id)) continue
      if (ev.event === 'engram_retired' || ev.event === 'consolidated_into') gone(id, ev.timestamp)
      else if (ev.event === 'engram_created') {
        past.forgottenAt.delete(id)
        if (ev.data?.outbox_flush === true) past.delivered.add(id)
        // CREATED only: feedback on an engram that predates the snapshot does
        // not make it "created after" it.
        else if (ev.timestamp > since) created.add(id)
      }
    }
  }
  past.createdSince = [...created]
  // The immediate push after a save leaves no event, only this map.
  try {
    for (const id of Object.keys(JSON.parse(fs.readFileSync(path.join(root, 'cache', 'outbox-id-map.json'), 'utf8')) as object)) past.delivered.add(id)
  } catch { /* no deliveries recorded */ }
  return past
}

function rowsOf(bytes: Buffer | null): Row[] | null {
  if (bytes === null) return null
  try {
    const doc = yaml.load(bytes.toString('utf8')) as { engrams?: unknown } | null
    return Array.isArray(doc?.engrams) ? doc.engrams.filter((e: unknown): e is Row => e !== null && typeof e === 'object') : null
  } catch { return null }
}

const idsOf = (rows: Row[] | null): string[] => (rows ?? []).map(r => r.id).filter((id): id is string => typeof id === 'string')
const outboxMark = (r: Row) => (r.structured_data as { _outbox?: { idempotency_key?: string } } | undefined)?._outbox

interface Snapshot {
  plan: RestorePlan
  bytes: Buffer
  past: Past
  snapshotRows: Row[]
  current: Map<string, Row>
  queue: QueueSnapshotEntry[]
  /** Rows an older version kept queued in engrams.yaml, delivered since. */
  settled: Set<string>
}

function readRestoreSnapshot(root: string, storePath: string, stamp?: string): Snapshot {
  const all = listBackups(root)
  if (all.length === 0) throw new Error(`[plur] no backups found in ${path.join(root, BACKUP_DIR)}`)
  const backup = stamp ? all.find(b => b.stamp === stamp) : all[0]
  if (!backup) throw new Error(`[plur] no backup for ${stamp}. Available: ${all.map(b => b.stamp).join(', ')}`)

  const bytes = fs.readFileSync(backup.path)
  const actualSha256 = sha256(bytes)
  const snapshotRows = rowsOf(bytes) ?? []
  const backupIds = new Set(idsOf(snapshotRows))
  let live: Buffer | null = null
  try { live = fs.readFileSync(storePath) } catch { /* missing or unreadable: history answers below */ }
  const liveRows = rowsOf(live)
  const current = new Map((liveRows ?? []).flatMap(r => typeof r.id === 'string' ? [[r.id, r] as const] : []))
  // Compare against the snapshot's INSTANT where known. Falling back to the
  // end of its day (sidecar without `taken_at`) under-reports rather than
  // inventing losses.
  const past = readPast(root, backup.takenAt ?? `${backup.stamp}T23:59:59.999Z`)

  const now = queueKeys(storePath)
  const isSettled = (id: string, key: string | undefined): boolean =>
    (key !== undefined && now.delivered.has(key)) || past.delivered.has(id)
  const settled = new Set(snapshotRows.filter(r => outboxMark(r) && isSettled(String(r.id), outboxMark(r)!.idempotency_key)).map(r => String(r.id)))

  const forgotten: ForgottenMemory[] = []
  for (const r of snapshotRows) {
    if (typeof r.id !== 'string' || r.status === 'retired' || settled.has(r.id)) continue
    const is = current.get(r.id)
    const at = past.forgottenAt.get(r.id)
    // The current row decides; where there is none, history does.
    if (is ? is.status === 'retired' : at !== undefined) {
      forgotten.push({ id: r.id, statement: String(r.statement ?? ''), ...(at !== undefined ? { at } : {}) })
    }
  }

  const queue = readQueueSnapshot(path.join(root, BACKUP_DIR, `outbox-${backup.stamp}.yaml`)).filter(e =>
    !now.queued.has(`${e.op}:${e.id}`) && !isSettled(e.id, e.key)
    // Forgotten, or kept on this machine since: the delivery was called off.
    && !past.forgottenAt.has(e.id) && (e.op === 'retire' || !current.has(e.id)))

  return {
    bytes, past, snapshotRows, current, queue, settled,
    plan: {
      backup,
      // No lastGoodCount here on purpose: the question is whether the BACKUP is
      // internally sound, not whether it matches today's (possibly ruined) corpus.
      validity: validateStoreBytes(bytes),
      actualSha256,
      integrityOk: backup.sha256 === undefined ? false : backup.sha256 === actualSha256,
      wouldLose: [...current.keys()].filter(id => !backupIds.has(id)),
      unrecoverable: past.createdSince.filter(id => !backupIds.has(id)),
      forgotten,
      queued: queue.map(e => ({ id: e.id, ...(e.target?.scope ? { scope: e.target.scope } : {}) })),
    },
  }
}

/**
 * Work out what restoring a given snapshot would actually do, without doing
 * it: what is lost, what was forgotten since and is in it, and which queued
 * team writes it could bring back.
 */
export function planRestore(root: string, storePath: string, stamp?: string): RestorePlan {
  return readRestoreSnapshot(root, storePath, stamp).plan
}

/** Why the store is not restored from `cwd`, or null. A folder map that cannot be read does not block a recovery. */
export function restoreFolderRefusal(root: string, cwd: string = process.cwd()): 'off' | 'remote-only' | null {
  try {
    const { mode, source } = resolveFolderPolicy(cwd, { root, readOnly: true })
    return source === 'map' && (mode === 'off' || mode === 'remote-only') ? mode : null
  } catch {
    return null
  }
}

export interface RestoreOptions {
  stamp?: string
  /** Restore although the snapshot does not verify. `plur restore --force` asks the owner at a terminal first. */
  force?: boolean
  /** Ids of {@link RestorePlan.forgotten} to bring back. The others stay forgotten. */
  bringBack?: readonly string[]
  /** Also put back the queued team writes in {@link RestorePlan.queued}. */
  queue?: boolean
  /** The folder the restore is asked from; default: the process's. */
  cwd?: string
}

export interface RestoreResult extends RestorePlan {
  restored: true
  /** Where the pre-restore store was moved, so a mistaken restore is itself reversible. */
  supersededPath: string
  /** Team writes put back in the queue. */
  requeued: number
}

/** The bytes to write: the snapshot's own, or, where a memory must stay forgotten or was delivered, the snapshot without it. */
function restoredBytes(s: Snapshot, bringBack: ReadonlySet<string>): Buffer {
  const stay = new Set(s.plan.forgotten.map(f => f.id).filter(id => !bringBack.has(id)))
  if (stay.size === 0 && s.settled.size === 0) return s.bytes
  const doc = yaml.load(s.bytes.toString('utf8')) as { engrams: Row[] }
  doc.engrams = doc.engrams.flatMap(r => {
    const id = r && typeof r.id === 'string' ? r.id : undefined
    if (id === undefined) return [r]
    if (s.settled.has(id)) return []
    if (!stay.has(id)) return [r]
    const is = s.current.get(id)
    // Its current, forgotten row. Removed from a readable store: it stays
    // removed. Store unreadable: kept as forgotten.
    return is ? [is] : s.current.size > 0 ? [] : [{ ...r, status: 'retired' }]
  })
  return Buffer.from(yaml.dump(doc, { lineWidth: 120, noRefs: true, quotingType: '"' }))
}

function verifyProjectedSnapshot(projSnap: string, force: boolean | undefined): Buffer | null {
  if (!fs.existsSync(projSnap)) return null
  const bytes = fs.readFileSync(projSnap)
  if (force) return bytes
  const validity = validateStoreBytes(bytes)
  const sidecarPath = `${projSnap}.sha256`
  const hasSidecar = fs.existsSync(sidecarPath)
  const shaOk = hasSidecar && fs.readFileSync(sidecarPath, 'utf8').split(/\s+/)[0] === sha256(bytes)
  if (!validity.ok || !shaOk) {
    const shaReason = hasSidecar
      ? 'sha256 does not match the sidecar'
      : 'no sha256 sidecar — cannot verify the backup is intact'
    const why = [...validity.reasons, ...(shaOk ? [] : [shaReason])].join('; ')
    throw new Error(`[plur] refusing to restore ${projSnap}: ${why}. Pass force to override if you have inspected the file yourself.`)
  }
  return bytes
}

function readLiveProjectedRows(projLive: string): { rows: Row[]; byId: Map<string, Row> } {
  const rows = fs.existsSync(projLive) ? (rowsOf(fs.readFileSync(projLive)) ?? []) : []
  const byId = new Map<string, Row>()
  for (const r of rows) {
    if (typeof r?.id === 'string') byId.set(r.id, r)
  }
  return { rows, byId }
}

function filterRestoredProjectedBytes(
  projBytes: Buffer,
  projLive: string,
  past: Past,
  bringBack: ReadonlySet<string>,
): Buffer {
  const doc = yaml.load(projBytes.toString('utf8')) as { engrams?: Row[] }
  if (!doc || !Array.isArray(doc.engrams)) return projBytes
  const { rows: liveRows, byId: liveById } = readLiveProjectedRows(projLive)
  const snapIds = new Set<string>()
  let changed = false
  doc.engrams = doc.engrams.map(r => {
    const id = typeof r?.id === 'string' ? r.id : undefined
    if (!id) return r
    snapIds.add(id)
    if (bringBack.has(id) || r.status === 'retired') return r
    const cur = liveById.get(id)
    const retiredLive = cur?.status === 'retired'
    if (!retiredLive && !past.forgottenAt.has(id)) return r
    changed = true
    return retiredLive ? cur : { ...r, status: 'retired' }
  })
  // Preserve live projected rows added after this snapshot (e.g. post-backup pack
  // installs, --scope narrowings, and tombstones) so raw disk fallback never
  // resurrects forgets or silently widens --scope back to global.
  for (const liveRow of liveRows) {
    const id = typeof liveRow?.id === 'string' ? liveRow.id : undefined
    if (id && !snapIds.has(id)) {
      doc.engrams.push(liveRow)
      changed = true
    }
  }
  return changed ? Buffer.from(yaml.dump(doc, { lineWidth: 120, noRefs: true, quotingType: '"' })) : projBytes
}

function restoreProjectedPacks(
  root: string,
  storePath: string,
  stamp: string,
  projBytes: Buffer,
  supersededSuffix: string,
  bringBack: ReadonlySet<string>,
): void {
  const projLive = path.join(path.dirname(storePath), 'packs', 'projected-engrams.yaml')
  fs.mkdirSync(path.dirname(projLive), { recursive: true, mode: 0o700 })
  const since = listBackups(root).find(b => b.stamp === stamp)?.takenAt ?? `${stamp}T23:59:59.999Z`
  const past = readPast(root, since)
  withLock(projLive, () => {
    const mode = storeFileMode(storePath)
    if (fs.existsSync(projLive)) {
      atomicWrite(`${projLive}.superseded-${supersededSuffix}`, fs.readFileSync(projLive), { mode })
    }
    const out = filterRestoredProjectedBytes(projBytes, projLive, past, bringBack)
    atomicWrite(projLive, out, { mode })
  })
}

/**
 * Restore a snapshot over the live store.
 *
 * Refuses from a folder where memory is off or remote-only, and unless the
 * backup verifies, unless `force` is set. The current store is never deleted —
 * it is copied aside first, because a restore performed on a wrong assumption
 * must not be the end of the line.
 */
export function restoreBackup(root: string, storePath: string, opts: RestoreOptions = {}): RestoreResult {
  const refusal = restoreFolderRefusal(root, opts.cwd)
  if (refusal) {
    throw new Error(`[plur] refusing to restore the store from ${opts.cwd ?? process.cwd()}: memory is ${refusal} in this folder. Run it from another folder. Nothing was changed.`)
  }
  // Under the store lock (a concurrent commit would land in NEITHER file) and atomic
  // (a partial corpus is refused). `withLock` shares the `<path>.lock` protocol with
  // `withAsyncLock`, so a CLI restore waits for an MCP server. Planning and refusal
  // checks run inside the lock too, against the exact corpus being replaced.
  let plan!: RestorePlan
  let requeued = 0
  const supersededSuffix = `${Date.now()}-${randomUUID()}`
  const superseded = `${storePath}.superseded-${supersededSuffix}`
  withLock(storePath, () => {
    const snapshot = readRestoreSnapshot(root, storePath, opts.stamp)
    plan = snapshot.plan
    if (!opts.force) {
      const problems: string[] = []
      if (!plan.validity.ok) problems.push(...plan.validity.reasons)
      if (!plan.integrityOk) {
        problems.push(
          plan.backup.sha256 === undefined
            ? 'no sha256 sidecar — cannot verify the backup is intact'
            : 'sha256 does not match the sidecar — the backup itself is damaged',
        )
      }
      if (problems.length > 0) {
        throw new Error(
          `[plur] refusing to restore ${plan.backup.path}: ${problems.join('; ')}.\n` +
          `Restoring is a whole-corpus overwrite; doing it from a backup that does not verify would ` +
          `replace a damaged store with a differently damaged one.\n` +
          `Pass force to override if you have inspected the file yourself.`,
        )
      }
    }
    const projSnap = path.join(root, BACKUP_DIR, `projected-engrams-${plan.backup.stamp}.yaml`)
    const projBytes = verifyProjectedSnapshot(projSnap, opts.force)
    const bringBack = new Set(opts.bringBack ?? [])
    const bytes = restoredBytes(snapshot, bringBack)
    const records = fs.existsSync(path.join(root, 'history')) ? storeRecordMap(storePath) ?? new Map<string, string>() : null
    if (fs.existsSync(storePath)) {
      // Same mode as the store it copies: it holds the whole corpus,
      // including scope:local engrams.
      atomicWrite(superseded, fs.readFileSync(storePath), { mode: storeFileMode(storePath) })
    }
    // The queue first: interrupted here, a write is queued twice nowhere, and
    // the store is still the old one.
    if (opts.queue) requeued = mergeQueueSnapshot(storePath, snapshot.queue)
    // tmp + fsync + rename, rather than truncating the live file in place.
    atomicWrite(storePath, bytes)
    if (projBytes) {
      restoreProjectedPacks(root, storePath, plan.backup.stamp, projBytes, supersededSuffix, bringBack)
    }
    // A restore is a PLUR write: record its count so the backup gate does not
    // read the (often smaller) restored corpus as a truncation.
    const count = rowsOf(bytes)?.length ?? plan.validity.count
    if (typeof count === 'number') recordLastWritten(storePath, count)
    recordStoreSync(root, records, 'restore')
    settleDerived(root, storePath)
  })

  if (plan.wouldLose.length > 0) {
    logger.warning(
      `[plur:restore] ${plan.wouldLose.length} engram(s) present before the restore are not in this ` +
      `backup: ${plan.wouldLose.slice(0, 10).join(', ')}${plan.wouldLose.length > 10 ? ', …' : ''}. ` +
      `The pre-restore store was kept at ${superseded}.`,
    )
  }
  if (plan.unrecoverable.length > 0) {
    logger.warning(
      `[plur:restore] history records ${plan.unrecoverable.length} engram(s) created after this ` +
      `backup that it does not contain: ${plan.unrecoverable.slice(0, 10).join(', ')}` +
      `${plan.unrecoverable.length > 10 ? ', …' : ''}.`,
    )
  }
  return { ...plan, restored: true, supersededPath: superseded, requeued }
}

/** What is computed from the store follows it. The PGLite index syncs when it is next opened, the meaning cache by content. */
function settleDerived(root: string, storePath: string): void {
  const config = path.join(root, 'config.yaml')
  const db = path.join(root, 'engrams.db')
  const step = (what: string, run: () => void) => {
    try { run() } catch (err) { logger.warning(`[plur:restore] the store is restored, but ${what}: ${(err as Error).message}`) }
  }
  step('the search index was not rebuilt (run `plur sync --full`)', () => {
    if (!fs.existsSync(db)) return
    const index = new IndexedStorage(storePath, db, readConfig(config).config.stores)
    try { index.syncFromYaml() } finally { index.close() }
  })
  step('the cached profile was not marked out of date', () => markProfileDirty(root))
  // A snapshot from before an upgrade: the migrations are due again.
  step('its schema version was not checked (run `plur migrate status`)', () => {
    if (getSchemaVersion(config) > 0 && migrationsWouldChange(storePath, 0)) setSchemaVersion(config, 0)
  })
}

