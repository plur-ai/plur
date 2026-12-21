/**
 * Validity-gated daily backups of the engram store — the only way to recover bytes
 * a truncation already destroyed.
 * - Gate: a snapshot is taken only when the file passes {@link validateStore};
 *   backing up a corrupt file would replace the last good copy.
 * - Taken INSIDE `_withStoreLock(paths.engrams, …)` (never a half-written file) and
 *   BEFORE `store.load()`, on the first acquisition per process per day; never at
 *   construction (read-only instances and `plur status` must not write).
 * - Cost: ~1.4 s once a day on a 39 MB store, under the lock; keep it there anyway.
 */
import { makeStoreDir, storeFileMode } from './store-access.js'
import * as fs from 'fs'
import * as path from 'path'
import { createHash, randomUUID } from 'crypto'
import * as yaml from 'js-yaml'
import { parseEngramEntry } from './engrams.js'
import { logger } from './logger.js'
import { atomicWrite } from './atomic-write.js'
import { BACKUP_DIR, readLastWritten, recordLastWritten } from './backup-marker.js'
import { withLock } from './file-lock.js'

export { BACKUP_DIR, recordLastWritten }

/**
 * Keep this many day-granularity snapshots. Snapshots are uncompressed (human-
 * diffable) full copies, costing up to `(KEEP_DAILY + KEEP_WEEKLY) x store size`;
 * if that is too much, shorten the WEEKLY tier first.
 */
const KEEP_DAILY = 7

/** Keep this many week-granularity snapshots beyond the daily window. */
const KEEP_WEEKLY = 4

/**
 * How far the corpus may shrink against the last known-good count before a
 * snapshot is refused. Mirrors the write-path shrink guard in engrams.ts.
 */
const SHRINK_TOLERANCE = 0.1

export interface StoreValidity {
  ok: boolean
  /** Machine-readable failure codes, empty when ok. */
  failures: string[]
  /** Human-readable explanation of each failure, in the same order. */
  reasons: string[]
  /** Engram records counted, or null when the file could not be parsed at all. */
  count: number | null
}

interface BackupState {
  /** YYYY-MM-DD of the last snapshot attempt that succeeded. */
  last_backup_date?: string
  /** Record count of the last snapshot that passed the gate. */
  last_good_count?: number
  /** sha256 of the last snapshot that passed the gate. */
  last_good_sha256?: string
}

function statePath(root: string): string {
  return path.join(root, BACKUP_DIR, '.state.json')
}

function readState(root: string): BackupState {
  try {
    return JSON.parse(fs.readFileSync(statePath(root), 'utf8')) as BackupState
  } catch {
    return {}
  }
}

function writeState(root: string, state: BackupState, mode?: number): void {
  const p = statePath(root)
  makeStoreDir(path.dirname(p))
  atomicWrite(p, JSON.stringify(state, null, 2) + '\n', { mode })
}

// `lastWrittenPath`, `recordLastWritten`, and `readLastWritten` live in `./backup-marker.ts`.

export function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

/**
 * Decide whether a store file is fit to be backed up (or restored from):
 *   (a) parses; (b) no schema-invalid entries (the loader would drop them);
 *   (c) count not far below `lastGoodCount` — the ONLY truncation check, skipped
 *       when there is no baseline; (d) ids non-empty;
 *   (e) non-zero size and ends with a newline, as PLUR's writer always does.
 */
export function validateStore(filePath: string, lastGoodCount?: number): StoreValidity {

  let raw: Buffer
  try {
    raw = fs.readFileSync(filePath)
  } catch (err) {
    return { ok: false, failures: ['unreadable'], reasons: [`cannot read ${filePath}: ${err}`], count: null }
  }

  // (e) — size and terminator
  return validateStoreBytes(raw, lastGoodCount)
}

export function validateStoreBytes(raw: Buffer, lastGoodCount?: number): StoreValidity {
  const failures: string[] = []
  const reasons: string[] = []
  if (raw.length === 0) {
    return { ok: false, failures: ['empty'], reasons: ['file is 0 bytes'], count: null }
  }
  if (!raw.toString('utf8').endsWith('\n')) {
    failures.push('truncated')
    reasons.push('file does not end with a newline — PLUR\'s writer always emits one, so this looks cut short')
  }

  // (a) — parses, and is the shape of a store
  let doc: any
  try {
    doc = yaml.load(raw.toString('utf8'))
  } catch (err) {
    return { ok: false, failures: ['unparseable'], reasons: [`YAML parse failed: ${err}`], count: null }
  }
  if (doc == null || typeof doc !== 'object' || Array.isArray(doc) || !Array.isArray(doc.engrams)) {
    return {
      ok: false,
      failures: ['not-a-store'],
      reasons: ['parsed, but is not a mapping with an `engrams` list'],
      count: null,
    }
  }

  const entries: unknown[] = doc.engrams
  const count = entries.length

  // (b) — every entry typechecks, using the loader's per-entry rule: the gate
  // must not judge entries by a different rule from the one that loads them.
  let invalid = 0
  let missingIds = 0
  for (const entry of entries) {
    if (parseEngramEntry(entry) === null) invalid++
    const id = (entry as any)?.id
    if (typeof id !== 'string' || id.length === 0) missingIds++
  }
  // (d) — ids non-empty. A REPEATED id is not a failure: the loader resolves it
  // without loss (a later, different copy is read under a fresh id, an exact
  // copy once), so a snapshot of such a file restores to the same engrams.
  if (invalid > 0) {
    failures.push('invalid-entries')
    reasons.push(`${invalid} entry/entries fail schema validation`)
  }
  if (missingIds > 0) {
    failures.push('missing-ids')
    reasons.push(`${missingIds} entry/entries have no id`)
  }

  // (c) — not materially smaller than the last known-good corpus
  if (typeof lastGoodCount === 'number' && lastGoodCount > 0) {
    const floor = lastGoodCount * (1 - SHRINK_TOLERANCE)
    if (count < floor) {
      failures.push('shrunk')
      reasons.push(
        `holds ${count} engram(s) but the baseline (what PLUR last wrote, else the last good snapshot) is ${lastGoodCount} — ` +
        `a drop this large is how a truncation looks`,
      )
    }
  }

  return { ok: failures.length === 0, failures, reasons, count }
}

function todayStamp(now: Date): string {
  return now.toISOString().slice(0, 10)
}

function snapshotPath(root: string, stamp: string): string {
  return path.join(root, BACKUP_DIR, `engrams-${stamp}.yaml`)
}

/** Tracks which roots this process has already snapshotted, so the check is one stat per day, not per write. */
const doneThisProcess = new Set<string>()

export interface BackupOutcome {
  taken: boolean
  /** Why no snapshot was taken. Absent when `taken` is true. */
  skipped?: 'already-today' | 'no-store' | 'invalid'
  path?: string
  validity?: StoreValidity
}

/**
 * Take today's snapshot if one is due and the store is fit to copy.
 *
 * MUST be called from inside the store lock, before the store is loaded — see
 * the module docstring. Never throws: a backup failure must not take down the
 * write that triggered it, since the write itself is still safe. Failures are
 * logged, and a store that fails the gate is reported loudly because it means
 * the user's safety net is not being refreshed.
 */
export function maybeDailyBackup(root: string, storePath: string, now = new Date()): BackupOutcome {
  const key = `${root}\0${todayStamp(now)}`
  if (doneThisProcess.has(key)) return { taken: false, skipped: 'already-today' }
  try {
    if (!fs.existsSync(storePath)) {
      return { taken: false, skipped: 'no-store' }
    }
    // security audit 2026-11-06: snapshots, sidecars and state follow the live store's mode
    const fileMode = storeFileMode(storePath)
    const state = readState(root)
    const stamp = todayStamp(now)
    if (state.last_backup_date === stamp) {
      doneThisProcess.add(key)
      return { taken: false, skipped: 'already-today' }
    }

    const existing = listBackups(root)
    // A same-day snapshot outlives its state hint: if the hint is
    // lost, the snapshot on disk still answers "done today", and it is never
    // overwritten. Settle that BEFORE validating the live store, which is the
    // expensive part — and remember the answer, in this process and in the
    // hint, so a lost hint does not re-run this path on every write all day.
    const sameDay = existing.find(b => b.stamp === stamp)
    let setAside: BackupEntry | undefined
    if (sameDay) {
      const intact = sameDay.sha256 !== undefined && sameDay.sha256 === sha256(fs.readFileSync(sameDay.path))
      if (intact) {
        doneThisProcess.add(key)
        writeState(root, {
          ...state,
          last_backup_date: stamp,
          last_good_count: sameDay.count ?? state.last_good_count,
          last_good_sha256: sameDay.sha256,
        }, fileMode)
        return { taken: false, skipped: 'already-today', path: sameDay.path }
      }
      // Unverifiable: its bytes do not match its sidecar, or it has none. Keep
      // it as evidence under a name no listing, rotation or restore will pick
      // up, and fall through to take a fresh, verifiable snapshot — otherwise
      // the day ends with no usable backup and never heals.
      const aside = `${sameDay.path}.unverified-${randomUUID()}`
      fs.renameSync(sameDay.path, aside)
      try { fs.renameSync(`${sameDay.path}.sha256`, `${aside}.sha256`) } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
      setAside = sameDay
      logger.warning(`[plur:backup] today's snapshot did not match its checksum; moved it to ${aside} and taking a fresh one`)
    }
    // A corrupt or missing .state.json must not mean "no baseline", or the
    // shrink gate stops applying and a good snapshot can be replaced by a
    // truncated one. Fall back to the strongest existing snapshot's own count,
    // which is in its sidecar and does not depend on the state file.
    const strongest = existing.filter(b => b !== setAside).reduce<number | undefined>(
      (max, b) => (typeof b.count === 'number' && (max === undefined || b.count > max) ? b.count : max),
      undefined,
    )
    // LAST-WRITTEN first. The gate exists to catch a file that shrank WITHOUT
    // PLUR writing it (a truncation). Against the last good snapshot alone, a
    // legitimate >10% forget would look like one and the baseline could never
    // move. `saveEngrams` records the count it wrote, so a shrink PLUR made
    // itself re-baselines, while a file smaller than what PLUR last wrote is
    // still refused. No record yet: fall back to the snapshot baseline.
    const baseline = readLastWritten(storePath) ?? state.last_good_count ?? strongest
    // The bytes validated are the bytes snapshotted (byte-exact backup).
    const bytes = fs.readFileSync(storePath)
    const validity = validateStoreBytes(bytes, baseline)
    if (!validity.ok) {
      // Deliberately NOT marked done: if the user repairs the store later
      // today, the next write should snapshot the repaired copy.
      logger.warning(
        `[plur:backup] refusing to snapshot ${storePath} — ${validity.reasons.join('; ')}. ` +
        `Your last good backup is unchanged. Run 'plur doctor' to inspect.`,
      )
      return { taken: false, skipped: 'invalid', validity }
    }

    const dest = snapshotPath(root, stamp)
    makeStoreDir(path.dirname(dest))
    writeFileDurable(dest, bytes, fileMode)
    // Sidecar is what makes a restore verifiable rather than hopeful.
    //
    // `taken_at` is the full instant, not just the date: snapshots are daily,
    // so everything learned during the REST of that day is newer than the
    // snapshot. Comparing at day granularity would silently classify a whole
    // day's engrams as "already in the backup", which is exactly the false
    // reassurance a restore must not give.
    writeFileDurable(
      `${dest}.sha256`,
      Buffer.from(
        `${sha256(bytes)}  ${path.basename(dest)}\n${validity.count} engrams\ntaken_at ${now.toISOString()}\n`,
        'utf8',
      ),
      fileMode,
    )

    doneThisProcess.add(key)
    writeState(root, {
      last_backup_date: stamp,
      last_good_count: validity.count ?? undefined,
      last_good_sha256: sha256(bytes),
    }, fileMode)
    snapshotQueue(root, storePath, stamp)
    snapshotProjectedPacks(root, storePath, stamp, fileMode)
    rotate(root, now)
    rotateQueue(root)
    rotateProjectedPacks(root)
    return { taken: true, path: dest, validity }
  } catch (err) {
    logger.warning(`[plur:backup] snapshot failed (the write itself was unaffected): ${err}`)
    return { taken: false, skipped: 'invalid' }
  }
}

/** Queue snapshots, kept for as long as the store snapshot of the same day. */
const QUEUE_SNAPSHOT = /^outbox-(\d{4}-\d{2}-\d{2})\.yaml$/
/** Projected pack snapshots, kept alongside the store snapshot of the same day. */
const PROJECTED_PACKS_SNAPSHOT = /^projected-engrams-(\d{4}-\d{2}-\d{2})\.yaml(?:\.sha256)?$/

/**
 * Copy projected pack engrams (`packs/projected-engrams.yaml`) beside the daily
 * store snapshot under its store lock, validating its bytes and writing a `.sha256` sidecar.
 */
function snapshotProjectedPacks(root: string, storePath: string, stamp: string, mode: number | undefined): void {
  const proj = path.join(path.dirname(storePath), 'packs', 'projected-engrams.yaml')
  if (path.resolve(proj) === path.resolve(storePath) || !fs.existsSync(proj)) return
  withLock(proj, () => {
    if (!fs.existsSync(proj)) return
    const bytes = fs.readFileSync(proj)
    const validity = validateStoreBytes(bytes)
    if (!validity.ok) {
      logger.warning(`[plur:backup] skipping projected-engrams snapshot (${validity.reasons.join('; ')})`)
      return
    }
    const dest = path.join(root, BACKUP_DIR, `projected-engrams-${stamp}.yaml`)
    writeFileDurable(dest, bytes, mode)
    writeFileDurable(`${dest}.sha256`, Buffer.from(`${sha256(bytes)}  ${path.basename(dest)}\n${validity.count} engrams\n`, 'utf8'), mode)
  })
}

/** Remove projected-pack snapshots whose store snapshot is gone. */
function rotateProjectedPacks(root: string): void {
  const kept = new Set(listBackups(root).map(b => b.stamp))
  for (const name of fs.readdirSync(path.join(root, BACKUP_DIR))) {
    const m = PROJECTED_PACKS_SNAPSHOT.exec(name)
    if (m && !kept.has(m[1])) fs.rmSync(path.join(root, BACKUP_DIR, name), { force: true })
  }
}

/**
 * Copy this machine's queued team writes beside the store's snapshot. They are
 * not in engrams.yaml or in git, so this is their only second copy.
 */
function snapshotQueue(root: string, storePath: string, stamp: string): void {
  const queue = path.join(path.dirname(storePath), 'outbox.yaml')
  if (!fs.existsSync(queue)) return
  writeFileDurable(path.join(root, BACKUP_DIR, `outbox-${stamp}.yaml`), fs.readFileSync(queue), 0o600)
}

/** Remove queue snapshots whose store snapshot is gone. */
function rotateQueue(root: string): void {
  const kept = new Set(listBackups(root).map(b => b.stamp))
  for (const name of fs.readdirSync(path.join(root, BACKUP_DIR))) {
    const m = QUEUE_SNAPSHOT.exec(name)
    if (m && !kept.has(m[1])) fs.rmSync(path.join(root, BACKUP_DIR, name), { force: true })
  }
}

/**
 * Atomic, durable publication: temp file, fsync, rename, directory fsync.
 * `mode` is the live store's own mode (storeFileMode).
 */
function writeFileDurable(dest: string, bytes: Buffer, mode: number | undefined): void {
  atomicWrite(dest, bytes, { mode })
}

export interface BackupEntry {
  path: string
  stamp: string
  size: number
  sha256?: string
  count?: number
  /** Full ISO instant the snapshot was taken — see the sidecar note in maybeDailyBackup. */
  takenAt?: string
}

/** Every snapshot on disk, newest first. */
export function listBackups(root: string): BackupEntry[] {
  const dir = path.join(root, BACKUP_DIR)
  if (!fs.existsSync(dir)) return []
  const out: BackupEntry[] = []
  for (const name of fs.readdirSync(dir)) {
    const m = name.match(/^engrams-(\d{4}-\d{2}-\d{2})\.yaml$/)
    if (!m) continue
    const full = path.join(dir, name)
    const entry: BackupEntry = { path: full, stamp: m[1], size: fs.statSync(full).size }
    try {
      const sidecar = fs.readFileSync(`${full}.sha256`, 'utf8')
      entry.sha256 = sidecar.split(/\s+/)[0]
      const cm = sidecar.match(/(\d+) engrams/)
      if (cm) entry.count = parseInt(cm[1], 10)
      const tm = sidecar.match(/taken_at (\S+)/)
      if (tm) entry.takenAt = tm[1]
    } catch { /* sidecar missing — listing still works, restore will object */ }
    out.push(entry)
  }
  return out.sort((a, b) => (a.stamp < b.stamp ? 1 : -1))
}

/**
 * Prune snapshots: keep the newest {@link KEEP_DAILY} days, then one per ISO
 * week for {@link KEEP_WEEKLY} further weeks, then delete.
 */
function rotate(root: string, now: Date): void {
  const all = listBackups(root)
  if (all.length <= KEEP_DAILY) return
  const keep = new Set<string>()
  for (const b of all.slice(0, KEEP_DAILY)) keep.add(b.path)

  const weeksSeen = new Set<string>()
  for (const b of all.slice(KEEP_DAILY)) {
    const week = isoWeek(new Date(`${b.stamp}T00:00:00Z`))
    if (weeksSeen.has(week)) continue
    weeksSeen.add(week)
    if (weeksSeen.size <= KEEP_WEEKLY) keep.add(b.path)
  }

  for (const b of all) {
    if (keep.has(b.path)) continue
    try {
      fs.unlinkSync(b.path)
      fs.unlinkSync(`${b.path}.sha256`)
    } catch { /* already gone, or no sidecar */ }
  }
  void now
}

function isoWeek(d: Date): string {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
  const day = t.getUTCDay() || 7
  t.setUTCDate(t.getUTCDate() + 4 - day)
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1))
  const week = Math.ceil(((t.getTime() - yearStart.getTime()) / 86400000 + 1) / 7)
  return `${t.getUTCFullYear()}-W${week}`
}

/** Test seam — forget which roots this process has snapshotted. */
export function _resetBackupProcessState(): void {
  doneThisProcess.clear()
}
