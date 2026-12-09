import { reattachExtensionSlots } from './extensions/slots.js'
import * as fs from 'fs'
import * as path from 'path'
import * as yaml from 'js-yaml'
import { EngramSchemaPassthrough, type Engram } from './schemas/engram.js'
import { heartbeatHeldLocks } from './store/async-lock.js'
import { logger } from './logger.js'
import { atomicWrite, _atomicWriteAcl } from './atomic-write.js'
import { recordLastWritten } from './backup.js'
import { normalizeEngramInput } from './normalize-engram.js'
import { appendHistoryBatch, readRekeyedPairs, type HistoryEvent } from './history.js'
import {
  bareEngramId, duplicateEngramIds, ENGRAM_ID_TOKEN, engramIdDatePrefix, freshDuplicateId,
  generateEngramId, legacyPackEngramId, legacyStorePrefix, matchLegacyPackId, namespaceEngramId,
  namespacePackEngrams, packEngramId, parseNamespacedId, renameEngramIdRefs, resolveDuplicateIds,
  sameEngramContent, storePrefix, type IdRename,
} from './engram-ids.js'
import {
  HELD_RECOVERY_FILE, HeldRecoveryUnreadableError, SYNC_HELD_RENAME_REASON,
  heldEngramsFor, heldRecoveryPath, mergeHeldRecords, readHeldMergeRenames,
  readHeldRecovery, writeHeldRecovery, type HeldFile,
} from './sync-held.js'
import { isTransientPackDir, loadAllPacks, loadPack, type LoadedPack } from './packs/load.js'
import { PlurError } from './errors.js'

export {
  bareEngramId, duplicateEngramIds, ENGRAM_ID_TOKEN, engramIdDatePrefix, freshDuplicateId,
  generateEngramId, legacyPackEngramId, legacyStorePrefix, matchLegacyPackId, namespaceEngramId,
  namespacePackEngrams, packEngramId, parseNamespacedId, renameEngramIdRefs, resolveDuplicateIds,
  sameEngramContent, storePrefix, type IdRename,
}
export {
  HELD_RECOVERY_FILE, HeldRecoveryUnreadableError, SYNC_HELD_RENAME_REASON,
  heldRecoveryPath, mergeHeldRecords, readHeldMergeRenames, readHeldRecovery,
  writeHeldRecovery, type HeldFile,
}
export { isTransientPackDir, loadAllPacks, loadPack, type LoadedPack }

/**
 * Error thrown when the engram file exists but cannot be read as engrams.
 *
 * Distinct from "the store is empty" ON PURPOSE — see {@link loadEngrams}.
 */
export class EngramStoreUnreadableError extends PlurError {
  constructor(readonly filePath: string, readonly cause: unknown) {
    super(
      'engram_store_unreadable',
      `[plur] refusing to read ${filePath}: ${cause}\n` +
      `The file exists but is not valid engram YAML, so PLUR cannot tell how many engrams it holds. ` +
      `It is NOT being treated as empty: the write path replaces the whole file, so a write against an ` +
      `"empty" store would destroy every engram in it.\n` +
      `Common cause: a git merge conflict in engrams.yaml after 'plur sync' — look for <<<<<<< markers. ` +
      `An interrupted 'plur sync' is undone by running 'plur sync' again; otherwise fix the file (or restore it from git history) and retry.`,
    )
    this.name = 'EngramStoreUnreadableError'
  }
}

/** Counts a parsed YAML value's nodes as if aliases were expanded, stopping once `budget` is spent. */
function withinExpansionBudget(value: unknown, budget: number): boolean {
  const stack: unknown[] = [value]
  let left = budget
  while (stack.length > 0) {
    const v = stack.pop()
    if (--left < 0) return false
    if (v === null || typeof v !== 'object') continue
    if (Array.isArray(v)) { for (let i = v.length - 1; i >= 0; i--) stack.push(v[i]) }
    else for (const k of Object.keys(v as object)) stack.push((v as Record<string, unknown>)[k])
    if (stack.length > left) return false
  }
  return true
}

/**
 * The one shape rule for an engram store document, shared with sync's `readEngramList` and backup's `validateStore`
 * (a looser reader could push a file PLUR cannot load). Returns the raw `engrams:` entries, or throws.
 */
export function engramStoreEntries(filePath: string, content: string, byteLength: number): unknown[] {
  if (byteLength === 0) {
    throw new EngramStoreUnreadableError(filePath, new Error('file is empty (0 bytes)'))
  }
  let raw: any
  try {
    raw = yaml.load(content)
  } catch (err) {
    throw new EngramStoreUnreadableError(filePath, err)
  }
  if (raw == null) {
    throw new EngramStoreUnreadableError(filePath, new Error('file has content but parses to nothing'))
  }
  // security audit 2026-11-06: an alias lattice would be materialized by the noRefs re-dump, so it is refused
  if (!withinExpansionBudget(raw, Math.max(10_000, content.length))) {
    throw new EngramStoreUnreadableError(
      filePath,
      new Error('the document expands beyond its own size when YAML aliases are resolved (anchor/alias lattice?) — PLUR never writes aliases'),
    )
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngramStoreUnreadableError(filePath, new Error('top-level value is not a mapping'))
  }
  if (!('engrams' in raw)) {
    throw new EngramStoreUnreadableError(
      filePath,
      new Error('mapping has no "engrams" key — the file is not an engram store, or is truncated'),
    )
  }
  // `engrams:` with a null value is NOT an empty store. PLUR only ever writes
  // `engrams: []` — initFilesystemStore included — so a null-valued key is a
  // hand-edit or, far more likely, a truncation that happened to stop right
  // after the key. Accepting it as empty normalises the corruption: the next
  // write would turn a truncated store into a valid 1-engram one, which then
  // syncs and can replace subsequent backups.
  if (raw.engrams == null) {
    throw new EngramStoreUnreadableError(
      filePath,
      new Error('"engrams" key is present but has no value — an empty store is written as `engrams: []`'),
    )
  }
  if (!Array.isArray(raw.engrams)) {
    throw new EngramStoreUnreadableError(filePath, new Error('"engrams" is present but is not a list'))
  }
  return raw.engrams as unknown[]
}

/**
 * Per-entry rule: normalise, then validate. The ONE definition of "this entry is
 * an engram", shared by the loader and the backup gate. `null` = quarantine.
 */
export function parseEngramEntry(entry: unknown): Engram | null {
  // Field-compat rules live in ONE place — normalise before parse, so
  // "absent" is still distinguishable from "Zod filled the default".
  const result = EngramSchemaPassthrough.safeParse(normalizeEngramInput(entry))
  return result.success ? (result.data as Engram) : null
}

// ---------------------------------------------------------------------------
// Per-path YAML store state (single map keyed by canonicalized path).
// ---------------------------------------------------------------------------

interface PendingRename extends IdRename { reason: string; data: Record<string, unknown> }
interface ShrinkRun { base: number; last: number }

/**
 * Process-local state tracked per canonicalized store path between a load and
 * the matching save (module-level so load/save signatures stay unchanged):
 * - `quarantined`: entries that failed schema validation on the last load,
 *   preserved verbatim on the next save.
 * - `exactDuplicates`: exact-duplicate records read once, so dropping them on
 *   write is not counted as a shrink.
 * - `pendingRenames`: in-memory duplicate-id renames waiting for the next write
 *   to record them in history (loads are reads and never append history).
 * - `heldMerged`: whether the last load folded in held sync records.
 * - `shrinkRun`: cumulative undeclared-shrink baseline for this store file.
 * - `recordedRenames`: (keyed by store root) renames already appended to history
 *   in this process so repeated writes stay cheap.
 *
 * PRECONDITION: a writer must `loadEngrams` the same path in this process before
 * it saves — `saveEngrams` does not re-parse.
 */
interface YamlStoreState {
  quarantined?: unknown[]
  exactDuplicates?: number
  pendingRenames?: PendingRename[]
  heldMerged?: boolean
  shrinkRun?: ShrinkRun
  recordedRenames?: Set<string>
}

const yamlStoreState = new Map<string, YamlStoreState>()

function resolveKey(filePath: string): string {
  try { return fs.realpathSync(filePath) } catch { return path.resolve(filePath) }
}

function ensureState(key: string): YamlStoreState {
  let st = yamlStoreState.get(key)
  if (!st) { st = {}; yamlStoreState.set(key, st) }
  return st
}

function pruneState(key: string): void {
  const st = yamlStoreState.get(key)
  if (!st) return
  if (!st.quarantined && !st.exactDuplicates && !st.pendingRenames && !st.heldMerged && !st.shrinkRun && !st.recordedRenames) {
    yamlStoreState.delete(key)
  }
}

/**
 * Record id renames in `<root>/history` as `engram_rekeyed` events, once each.
 *
 * Idempotent across writes and processes: a rename already in the log (same
 * `from` → `to`) is not written again, and because {@link freshDuplicateId} is
 * deterministic a re-read of an unchanged file produces the same renames.
 *
 * ONE history pass for all of `renames`: a per-rename history read costs
 * renames × the whole log. Write paths only: see {@link loadEngrams} and
 * {@link saveEngrams}.
 */
export function recordIdRenames(root: string, renames: readonly IdRename[], reason: string, data: Record<string, unknown> = {}): void {
  const rootKey = resolveKey(root)
  const recorded = ensureState(rootKey).recordedRenames ?? (ensureState(rootKey).recordedRenames = new Set<string>())
  const pairOf = (r: IdRename) => `${r.from}\0${r.to}`
  const todo = renames.filter(r => !recorded.has(pairOf(r)))
  if (todo.length === 0) return
  let already = new Set<string>()
  try {
    already = readRekeyedPairs(root)
  } catch { /* unreadable history: write the events; a repeat is harmless, a gap is not */ }
  const events: HistoryEvent[] = []
  const timestamp = new Date().toISOString()
  for (const r of todo) {
    const pair = pairOf(r)
    if (!already.has(pair)) {
      events.push({ event: 'engram_rekeyed', engram_id: r.to, timestamp, data: { from: r.from, to: r.to, ...data }, reason })
      already.add(pair)
    }
    recorded.add(pair)
  }
  if (events.length > 0) appendHistoryBatch(root, events)
}

/**
 * The PLUR root a store file's history belongs to, or null. A store file is
 * `<root>/engrams.yaml`; a directory that is not a PLUR root (a pack, a bare
 * `stores[].path`) gets no history directory created in it.
 */
function historyRootFor(filePath: string): string | null {
  const dir = path.dirname(path.resolve(filePath))
  if (fs.existsSync(path.join(dir, 'history')) || fs.existsSync(path.join(dir, 'config.yaml'))) return dir
  return null
}

/**
 * Parse store bytes into valid and quarantined entries, or throw.
 *
 * The single definition of "is this a readable engram store". Anything that
 * reads a store file goes through here so that copies of the rules cannot
 * drift apart.
 *
 * `byteLength` is passed separately because the caller may have read the file
 * with either the sync or async API, and the zero-length check must be made on
 * the bytes actually read rather than a second stat that could race.
 */
export function parseEngramFile(
  filePath: string,
  content: string,
  byteLength: number,
): { valid: Engram[]; quarantined: unknown[]; renames: IdRename[]; exactDuplicates: number } {
  return parseEngramEntries(filePath, engramStoreEntries(filePath, content, byteLength))
}

/** {@link parseEngramFile} for entries already read by {@link engramStoreEntries}. */
function parseEngramEntries(
  filePath: string,
  entries: unknown[],
): { valid: Engram[]; quarantined: unknown[]; renames: IdRename[]; exactDuplicates: number } {
  const parsedValid: Engram[] = []
  const quarantined: unknown[] = []
  for (const entry of entries) {
    const parsed = parseEngramEntry(entry)
    if (parsed) parsedValid.push(parsed)
    // Quarantine the ORIGINAL entry, not the normalised one: quarantined
    // entries are written back verbatim, and a rejected engram must not be
    // silently rewritten on its way to being preserved.
    else quarantined.push(entry)
  }
  if (quarantined.length > 0) {
    logger.warning(
      `Quarantined ${quarantined.length} invalid engram(s) in ${filePath} — ` +
      `they are excluded from recall but PRESERVED in the file. Run 'plur doctor' to inspect them.`,
    )
  }
  // A clashing id keeps both copies, the later one renamed.
  const quarantinedIds = quarantined.map(q => (q as { id?: unknown } | null)?.id).filter((x): x is string => typeof x === 'string')
  const { engrams: valid, renames, exactDuplicates } = resolveDuplicateIds(parsedValid, quarantinedIds)
  if (renames.length > 0 || exactDuplicates > 0) {
    logger.warning(
      `[plur] ${filePath}: ` +
      (renames.length > 0
        ? `${renames.length} engram(s) shared an id with an earlier, different engram and were given fresh ids ` +
          `(${renames.slice(0, 3).map(r => `${r.from} -> ${r.to}`).join(', ')}${renames.length > 3 ? ', …' : ''}). `
        : '') +
      (exactDuplicates > 0 ? `${exactDuplicates} exact duplicate record(s) are read once. ` : '') +
      `The file changes on the next write.`,
    )
  }
  return { valid, quarantined, renames, exactDuplicates }
}

/**
 * Error thrown when a sibling record file (episodes, tensions) is unreadable.
 *
 * Same doctrine as {@link EngramStoreUnreadableError}, for the artifacts that
 * are a bare YAML array rather than an `engrams:` mapping.
 */
export class RecordStoreUnreadableError extends PlurError {
  constructor(readonly filePath: string, readonly cause: unknown) {
    super(
      'record_store_unreadable',
      `[plur] refusing to read ${filePath}: ${cause}\n` +
      `The file exists but is not a valid record list, so PLUR cannot tell how many records it holds. ` +
      `It is NOT being treated as empty: these files are rewritten whole, so a write against an ` +
      `"empty" store would destroy every record in it.\n` +
      `Fix the file (or restore it) and retry.`,
    )
    this.name = 'RecordStoreUnreadableError'
  }
}

/**
 * Read a bare-array record file (episodes.yaml, tensions.yaml), or throw.
 * Missing file is `[]`; an existing file that does not parse or has the wrong shape throws, since writers rewrite
 * the whole array. Invalid entries are QUARANTINED and returned to the caller to be written back, never dropped.
 */
export function parseRecordArrayFile<T>(
  filePath: string,
  validate: (entry: unknown) => T | null,
): { valid: T[]; quarantined: unknown[] } {
  if (!fs.existsSync(filePath)) return { valid: [], quarantined: [] }
  const stat = fs.statSync(filePath)
  if (stat.isDirectory()) return { valid: [], quarantined: [] }
  if (stat.size === 0) throw new RecordStoreUnreadableError(filePath, new Error('file is empty (0 bytes)'))
  let raw: unknown
  try {
    raw = yaml.load(fs.readFileSync(filePath, 'utf8'))
  } catch (err) {
    throw new RecordStoreUnreadableError(filePath, err)
  }
  // An empty list serialises as `[]`, so `null` here means the bytes said
  // nothing — a truncation, not an empty store.
  if (raw == null) throw new RecordStoreUnreadableError(filePath, new Error('file has content but parses to nothing'))
  if (!Array.isArray(raw)) throw new RecordStoreUnreadableError(filePath, new Error('top-level value is not a list'))
  const valid: T[] = []
  const quarantined: unknown[] = []
  for (const entry of raw) {
    const ok = validate(entry)
    if (ok !== null) valid.push(ok)
    else quarantined.push(entry)
  }
  if (quarantined.length > 0) {
    logger.warning(
      `Quarantined ${quarantined.length} invalid record(s) in ${filePath} — ` +
      `excluded from queries but PRESERVED in the file.`,
    )
  }
  return { valid, quarantined }
}

/**
 * Read engrams from a YAML store. A missing file is `[]`. An existing file that does not parse, is zero-length or
 * has no `engrams` key THROWS {@link EngramStoreUnreadableError} — every write saves the whole file, and PLUR cannot
 * tell an empty corpus from a destroyed one. Invalid entries are QUARANTINED and written back by {@link saveEngrams}.
 * A caller that wants "unreadable means empty" must catch the error and say so at the call site.
 */
export function loadEngrams(filePath: string): Engram[] {
  // Parsing a large store blocks the timer that keeps a held lock fresh.
  heartbeatHeldLocks()
  if (!fs.existsSync(filePath)) return []
  // A directory is a misconfiguration (`stores[].path` must name an
  // engrams.yaml, since it is handed straight to this function) — but NOT a
  // data-loss risk, which is what the throw below exists for. `saveEngrams`
  // cannot write to a directory either, so there is no path where a directory
  // read as "empty" leads to an overwrite. The throw is reserved for the case
  // that actually destroys data.
  const stat = fs.statSync(filePath)
  if (stat.isDirectory()) return []
  const content = fs.readFileSync(filePath, 'utf8')
  let entries = engramStoreEntries(filePath, content, stat.size)
  // While a sync has scope:local records set aside
  // (or after one was killed before putting them back), they are in the
  // recovery file, not in engrams.yaml. They are part of the store: every
  // reader sees them, and the next write of this file persists them.
  const key = resolveKey(filePath)
  const held = heldEngramsFor(filePath)
  let heldRenames: IdRename[] = []
  const st = ensureState(key)
  delete st.heldMerged
  if (held) {
    entries = reattachExtensionSlots(entries, held.slots, held.renames) as typeof entries
    const merged = mergeHeldRecords(entries, held.held)
    if (merged.held.length > 0) entries = [...entries, ...merged.held]
    heldRenames = merged.renames
    st.heldMerged = true
  }
  const { valid, quarantined, renames, exactDuplicates } = parseEngramEntries(filePath, entries)
  if (quarantined.length > 0) st.quarantined = quarantined
  else delete st.quarantined
  if (exactDuplicates > 0) st.exactDuplicates = exactDuplicates
  else delete st.exactDuplicates
  // Recorded by the next write, not here: a load is a read.
  const pending: PendingRename[] = [
    ...heldRenames.map(r => ({ ...r, reason: SYNC_HELD_RENAME_REASON, data: { store: filePath, cause: 'sync-recovery' } })),
    ...renames.map(r => ({ ...r, reason: 'duplicate id: a later, different copy was given a fresh id', data: { store: filePath } })),
  ]
  if (pending.length > 0) st.pendingRenames = pending
  else delete st.pendingRenames
  pruneState(key)
  return valid
}

/**
 * After a write of `filePath` lands: record the renames its last load made and
 * this write put on disk, and — if that load folded in held records from an
 * interrupted sync — drop them from the recovery file, since the file now holds
 * them. Runs under the store lock (every writer loads under it before saving),
 * which a running sync also holds, so no live sync is mid-restore here.
 */
function settleAfterWrite(filePath: string, written: readonly Engram[]): void {
  const key = resolveKey(filePath)
  const st = yamlStoreState.get(key)
  if (!st) return
  const pending = st.pendingRenames
  delete st.pendingRenames
  if (pending && pending.length > 0) {
    const root = historyRootFor(filePath)
    if (root) {
      const ids = new Set(written.map(e => e.id))
      const byReason = new Map<string, PendingRename[]>()
      for (const r of pending) {
        if (!ids.has(r.to)) continue // this write dropped it: nothing was renamed on disk
        byReason.set(r.reason, [...(byReason.get(r.reason) ?? []), r])
      }
      for (const [reason, rs] of byReason) recordIdRenames(root, rs, reason, rs[0].data)
    }
  }
  if (st.heldMerged) {
    delete st.heldMerged
    const root = path.dirname(path.resolve(filePath))
    try {
      const files = readHeldRecovery(root)
      if (files) writeHeldRecovery(root, files.filter(f => f.file !== 'engrams.yaml'))
    } catch (err) {
      logger.warning(`${(err as Error).message}`)
    }
  }
  pruneState(key)
}

/**
 * Quarantined (schema-invalid) entries currently known for a store file.
 *
 * Exposed for `plur doctor` and for tests; callers must treat the contents as
 * opaque — that is the whole point of quarantine.
 */
export function getQuarantinedEntries(filePath: string): unknown[] {
  return yamlStoreState.get(resolveKey(filePath))?.quarantined ?? []
}

/** The quarantined entries of a store file, each with its id and the first field that is wrong. Load first. */
export function describeQuarantined(filePath: string): Array<{ id?: string; reason: string }> {
  return getQuarantinedEntries(filePath).map(entry => {
    const id = (entry as { id?: unknown } | null)?.id
    const issue = EngramSchemaPassthrough.safeParse(normalizeEngramInput(entry)).error?.issues[0]
    return { ...(typeof id === 'string' ? { id } : {}), reason: `${issue?.path.join('.') || 'record'}: ${issue?.message ?? 'not valid'}`.slice(0, 200) }
  })
}

/** Thrown by {@link saveEngrams} when a write would shrink the store past the guard. */
export class EngramStoreShrinkError extends PlurError {
  constructor(readonly filePath: string, readonly before: number, readonly after: number, readonly baseline: number = before) {
    super(
      'engram_store_shrink',
      `[plur] refusing to write ${filePath}: it holds ${before} engram(s) and this write would leave ${after}.\n` +
      (baseline > before
        ? `Undeclared writes already took it from ${baseline} to ${before}; the 10% tolerance is ` +
          `cumulative since the last write that added to it, and this one would exceed it.\n`
        : '') +
      `A write path replaces the whole file, so an unexpected shrink is how a corpus gets destroyed — ` +
      `most often because the file was read as empty or partially unreadable first.\n` +
      `Operations that legitimately remove engrams (compact, forget, outbox flush, pack uninstall) ` +
      `declare it by passing { allowShrink: true }. This one did not.\n` +
      `If the shrink is genuine, re-run the deliberate operation; otherwise restore the file before retrying.`,
    )
    this.name = 'EngramStoreShrinkError'
  }
}

/** Owner-only file mode for a store file that holds queued remote-only saves. */
const OWNER_ONLY_MODE = 0o600

/** Options for {@link saveEngrams}. */
export interface SaveEngramsOptions {
  /**
   * This write is expected to remove engrams — skip the shrink guard.
   *
   * Set it on the deliberate removers (compact, forget, retire, outbox
   * merge-back, pack uninstall/sanitize) and nowhere else. Setting it "to make
   * the error go away" defeats the guard.
   */
  allowShrink?: boolean
  /**
   * Write the file owner-only (0600) on macOS and Linux: an existing file is
   * tightened before the write, a new one is created 0600. Set while bound to
   * a remote-only folder, where the file holds queued team saves (#1977).
   */
  ownerOnly?: boolean
}

/**
 * How much of the corpus undeclared writes may remove before it is treated as
 * corruption. Small deletions still happen legitimately through paths that
 * forget to declare themselves; a >10% drop is not a rounding error.
 *
 * CUMULATIVE (proved by `PlurSpec.R2Persist.Shrink.base_bounds`): the 10% is
 * measured from the baseline — the count at PLUR's last write to the file
 * that added to it, or that declared `allowShrink` — so a series of
 * small tolerated writes cannot add up to a large loss.
 */
const SHRINK_TOLERANCE = 0.1

/** Ending of the file that carries a run of undeclared shrinks from one process to the next. */
export const SHRINK_MARK_SUFFIX = '.shrink'

/** Take over the run another process left, when the file still holds a count that run wrote or was about to replace. */
function adoptStoredRun(key: string, counted: number): void {
  let mark: { base?: unknown; last?: unknown; was?: unknown }
  try { mark = JSON.parse(fs.readFileSync(key + SHRINK_MARK_SUFFIX, 'utf8')) ?? {} } catch (err) {
    // No mark: another process ended the run. An unreadable one: what this process knows stands.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      const st = yamlStoreState.get(key)
      if (st) { delete st.shrinkRun; pruneState(key) }
    }
    return
  }
  if (typeof mark.base !== 'number' || !Number.isSafeInteger(mark.base)) return
  if (mark.last === counted || mark.was === counted) ensureState(key).shrinkRun = { base: mark.base, last: counted }
}

/** Write the mark of a run in progress. Written before the store file, so a process killed in between loses no step. */
function storeRun(key: string, run: ShrinkRun): void {
  const was = yamlStoreState.get(key)?.shrinkRun?.last
  try {
    atomicWrite(key + SHRINK_MARK_SUFFIX, JSON.stringify({ ...run, ...(was === undefined ? {} : { was }) }) + '\n', { mode: OWNER_ONLY_MODE })
  } catch (err) {
    logger.warning(`[plur] ${key}: the shrink guard could not save its mark (${(err as Error).message}); other processes judge the next removal without it.`)
  }
}

/**
 * Write the whole corpus to a store file.
 *
 * ## Why there is a guard here as well as in the loader
 *
 * The loader cannot catch every case: entries can parse and merely fail to
 * typecheck, or the store can be a save-only backend. And many `_writeEngrams`
 * call sites never touch the incremental write seam at all. So the invariant lives at the choke point every writer already funnels
 * through: if the file on disk holds materially more engrams than the array
 * about to replace it, refuse unless the caller said it meant to.
 */
export function saveEngrams(filePath: string, engrams: Engram[], opts: SaveEngramsOptions = {}): void {
  const outgoing = [...engrams]
  // Put quarantined entries back. They were withheld from the caller precisely
  // so it could not act on them, which also means it cannot be expected to
  // carry them — that is this function's job.
  const quarantined = getQuarantinedEntries(filePath)
  const quarantineRenames: IdRename[] = []
  if (quarantined.length > 0) {
    const taken = new Set<string>(outgoing.map(e => e.id))
    for (const entry of quarantined) {
      const id = (entry as any)?.id
      if (typeof id === 'string') taken.add(id)
    }
    const valid = new Set(outgoing.map(e => e.id))
    for (const entry of quarantined) {
      const id = (entry as any)?.id
      // A quarantined entry whose id a valid engram also carries may be a
      // different engram (a same-day id clash). Keep both, rename one: keep it
      // verbatim except for a fresh id by the same rule as the loader, so both
      // stay addressable; recorded in history.
      if (typeof id === 'string' && valid.has(id)) {
        const to = freshDuplicateId(id, entry, taken)
        taken.add(to)
        quarantineRenames.push({ from: id, to })
        outgoing.push({ ...(entry as object), id: to } as Engram)
        continue
      }
      outgoing.push(entry as Engram)
    }
  }
  const content = yaml.dump({ engrams: outgoing }, { lineWidth: 120, noRefs: true, quotingType: '"' })
  // The count check is UNCONDITIONAL. Do not gate it on a byte-size
  // pre-check: engram records vary widely in size, so a write can drop >10%
  // of records while shrinking the file by <5%.
  //
  // It stays cheap because `countEngramsOnDisk` scans for record-start lines
  // instead of parsing (falling back to the parse only when the structure is
  // not recognisable) — this runs on every recall() via `_reactivateResults`.
  let run: ShrinkRun = opts.allowShrink
    ? { base: outgoing.length, last: outgoing.length }
    : judgeShrink(filePath, outgoing.length)
  const runKey = resolveKey(filePath)
  // A rewrite with the same number of records (every recall makes one) does
  // not end a run: a removal, a recall and another removal add up.
  const inProgress = yamlStoreState.get(runKey)?.shrinkRun
  if (!opts.allowShrink && inProgress?.last === run.last && inProgress.base > run.base) run = inProgress
  if (run.base > run.last) storeRun(runKey, run)
  const ownerOnly = opts.ownerOnly === true && _atomicWriteAcl.platform !== 'win32'
  if (ownerOnly && fs.existsSync(filePath)) {
    // atomicWrite keeps an existing file's mode, so tighten it first.
    try { fs.chmodSync(filePath, OWNER_ONLY_MODE) } catch { /* the write still lands; the mode stays as it was */ }
  }
  atomicWrite(filePath, content, ownerOnly ? { mode: OWNER_ONLY_MODE } : {})
  // Only after the write landed: a refused or failed write leaves the run as it was.
  const st = ensureState(runKey)
  st.shrinkRun = run
  if (run.base <= run.last) fs.rmSync(runKey + SHRINK_MARK_SUFFIX, { force: true })
  delete st.exactDuplicates
  settleAfterWrite(filePath, outgoing)
  if (quarantineRenames.length > 0) {
    // The file now holds the renamed entries; the next load quarantines them
    // under their new ids.
    const nextQuarantine = outgoing.slice(outgoing.length - quarantined.length)
    if (nextQuarantine.length > 0) ensureState(runKey).quarantined = nextQuarantine
    else { delete ensureState(runKey).quarantined; pruneState(runKey) }
    const root = historyRootFor(filePath)
    if (root) {
      recordIdRenames(root, quarantineRenames,
        'duplicate id: a schema-invalid (quarantined) entry shared a valid engram\'s id and was given a fresh id so both are kept',
        { store: filePath, quarantined: true })
    }
    logger.warning(
      `[plur] ${filePath}: ${quarantineRenames.length} quarantined entr(y/ies) shared an id with a valid engram and ` +
      `were kept under fresh ids (${quarantineRenames.slice(0, 3).map(r => `${r.from} -> ${r.to}`).join(', ')}).`,
    )
  }
  // Record what PLUR itself wrote: the daily backup's shrink gate compares the file against this count, so a
  // deliberate removal re-baselines it while a file that shrank without PLUR
  // writing it is still refused. After the write, so it records what landed.
  recordLastWritten(filePath, outgoing.length)
}

/**
 * Refuse a whole-corpus write that drops more than {@link SHRINK_TOLERANCE} of
 * the records on disk.
 *
 * A SHARED FUNCTION rather than a step inside one writer: `saveEngrams` is the
 * ONLY whole-corpus YAML writer in core, and any future writer must call this
 * before touching the file.
 */
export function assertShrinkAllowed(filePath: string, outgoingCount: number): void {
  judgeShrink(filePath, outgoingCount)
}

/**
 * The guard: throws, or returns the run state to record once the write lands (mirrors `ratchetBase` in
 * `PlurSpec.R2Persist.Shrink`). No file or `out >= disk` -> allowed, new run at `out`. A shrink is allowed iff
 * `out >= 90%` of the baseline (the run's if the file is still what this process wrote, else disk). The baseline
 * is never below the file's count, so this is never looser than a per-write rule (theorem `new_implies_old`).
 */
function judgeShrink(filePath: string, outgoingCount: number): ShrinkRun {
  const key = resolveKey(filePath)
  const counted = countEngramsOnDisk(filePath)
  if (counted === null) return { base: outgoingCount, last: outgoingCount }
  adoptStoredRun(key, counted)
  // Exact duplicates the loader read once are not engrams this write removes.
  const st = yamlStoreState.get(key)
  const disk = Math.max(0, counted - (st?.exactDuplicates ?? 0))
  if (outgoingCount >= disk) return { base: outgoingCount, last: outgoingCount }
  const prior = st?.shrinkRun
  const base = prior && prior.last === counted ? Math.max(prior.base, disk) : disk
  if (outgoingCount < base * (1 - SHRINK_TOLERANCE)) {
    throw new EngramStoreShrinkError(filePath, disk, outgoingCount, base)
  }
  return { base, last: outgoingCount }
}

/**
 * Count engram records on disk, or `null` when there is nothing to compare against (no file, or a directory).
 * An EXISTING file it cannot count THROWS {@link EngramStoreUnreadableError}: `null` would let a write replace a
 * corrupt or unreadable store. Callers that declared `allowShrink` never reach this.
 */
function countEngramsOnDisk(filePath: string): number | null {
  let text: string
  try {
    if (!fs.existsSync(filePath)) return null
    if (fs.statSync(filePath).isDirectory()) return null
    text = fs.readFileSync(filePath, 'utf8')
  } catch (err: any) {
    if (err?.code === 'ENOENT') return null // removed since the existence check
    throw new EngramStoreUnreadableError(filePath, err)
  }
  const scanned = countRecordStarts(text)
  // The scan recognised the document's shape — trust it. It is exact for any
  // block-sequence `engrams:` list, which is what `yaml.dump` emits and what
  // every store file in the wild is.
  if (scanned !== null) return scanned
  // Unrecognised shape (flow sequence `engrams: [...]`, anchors, an exotic
  // hand edit): the loader's own rule decides — it counts, or it throws. This
  // number can REFUSE a write, so it is never allowed to be an approximation.
  return engramStoreEntries(filePath, text, Buffer.byteLength(text)).length
}

/**
 * Exact number of records in an `engrams:` block sequence by scanning record-start lines, without a YAML parse
 * (this runs on every guarded write, and every `recall()` writes).
 * Exactness matters more than speed: return `null` (caller parses) for any shape not fully understood. Requires a
 * top-level block `engrams:` key; items are `- ` lines at the sequence indent; `- ` inside nested lists or
 * multi-line scalars is skipped.
 */
function countRecordStarts(text: string): number | null {
  const lines = text.split('\n')
  let i = 0
  // Find the top-level `engrams:` key (column 0, nothing but the key on it).
  while (i < lines.length && !/^engrams:\s*$/.test(lines[i])) {
    // A flow sequence (`engrams: [...]`) or an anchor is not a shape this
    // understands — hand it to the parser.
    if (/^engrams:\s*\S/.test(lines[i])) return null
    i++
  }
  if (i >= lines.length) return null // no block `engrams:` key at all
  i++

  let itemIndent: number | null = null
  let count = 0
  let blockScalarIndent: number | null = null

  for (; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim() === '') continue

    const indent = line.length - line.trimStart().length

    // Inside a block scalar (`|`/`>`): every line more-indented than its key
    // belongs to the value, and may contain anything at all — including a
    // leading `- `. Skip until the indentation says it ended.
    if (blockScalarIndent !== null) {
      if (indent > blockScalarIndent) continue
      blockScalarIndent = null
    }

    // Dedent to column 0 ends the sequence (a sibling top-level key).
    if (indent === 0) break

    if (itemIndent === null) {
      if (!/^\s*-\s/.test(line)) return null // first entry is not a sequence item
      itemIndent = indent
    }

    if (indent === itemIndent && /^\s*-\s/.test(line)) {
      count++
    } else if (indent < itemIndent) {
      break // dedented out of the sequence
    }

    // Note a block-scalar header so its body cannot be miscounted.
    if (/:\s*[|>][-+0-9]*\s*$/.test(line)) blockScalarIndent = indent
  }

  return itemIndent === null ? null : count
}

/** Initialize an empty filesystem store file (creates parent dirs via atomicWrite).
 * Use this from index.ts instead of calling saveEngrams directly — keeps
 * the source-of-truth abstraction intact. */
export function initFilesystemStore(filePath: string): void {
  saveEngrams(filePath, [])
}
