import { makeStoreDir } from './store-access.js'
import * as fs from 'fs'
import { withLock } from './file-lock.js'
import { storeFileMode } from './sync.js'
import { logger } from './logger.js'
import { dirname, join } from 'path'
import { createHash } from 'crypto'
import { sortKeysDeep } from './canonical-json.js'

export { sortKeysDeep }
export {
  countUnchainedAfterChain,
  historyQuotes,
  listHistoryMonths,
  mintedIdsWithPrefix,
  readHistory,
  readHistoryForEngram,
  readRekeyedPairs,
  withoutForgottenText,
} from './history-read.js'
export {
  STORE_BUCKETS,
  storeBucketOf,
  hashEngramsFile,
  attestStore,
  storeRecordMap,
  recordStoreSync,
  countEngramsInStore,
  emitCheckpoint,
  type CheckpointData,
  type CheckpointSigningOptions,
} from './history-attest.js'
export {
  computeQueryHash,
  countInjectionEvents,
  findLatestInjectionFor,
  generateInjectionId,
  injectionMemories,
  isInjectionId,
  isRecentDuplicateInjection,
  readCoInjections,
  readExtensionActivity,
  type CoInjectionData,
  type CoInjectionEvent,
  type CoInjectionReadResult,
  type InjectionEventCounts,
  type InjectionSource,
} from './history-analytics.js'
export { readAssociationHistory, type AssociationChange, type AssociationPoint, type AssociationSeries } from './association-history.js'

export interface HistoryEvent {
  event: 'engram_created' | 'engram_updated' | 'engram_merged' | 'feedback_received' | 'engram_retired' | 'engram_decremented' | 'engram_promoted' | 'engram_rescoped' | 'failure_reported' | 'procedure_evolved' | 'recurrence_detected' | 'contradiction_detected' | 'scope_promoted' | 'buffer_pruned' | 'weekly_review' | 'engram_route_failed' | 'removal_dismissed' | 'co_injection' | 'injection_outcome' | 'session_scope_changed' | 'dedup_near_duplicate' | 'engram_duplicate_absorbed' | 'checkpoint'
    /** A later copy of a clashing id was given a fresh id. `engram_id` is the NEW id; `data.from` the old one. */
    | 'engram_rekeyed'
    /** Engrams a recall returned to a session. `data.ids`, `data.session_id`, `data.query_hash`, `data.source`. */
    | 'recall_returned'
    /** A sync pull changed memories this machine did not write. `data.engram_ids` names them; `data.cause`. */
    | 'store_synced'
    /** compact() removed retired rows. `data.engram_ids` names them; `data.removed` gives each one's record hash as it was. */
    | 'store_compacted'
    /** purgeTensions() cleared old conflict links. `data.engram_ids` names the memories that had them; `data.links` counts the links. */
    | 'conflicts_purged'
    /** Store consolidation merged this engram into another. `data.into`, `data.change_id`, `data.plan_id`, `data.cluster_id`. */
    | 'consolidated_into'
    /** What one extension did in one operation, as counts. `data.extension_id`, `data.session_id`, and the counts of `ExtensionActivity`. */
    | 'extension_activity'
    /** A recall created or strengthened co-access links. `data.links` is an array of {@link AssociationChange}. */
    | 'associations_changed'
  /**
   * Engram this event belongs to. Session-level events
   * (`session_scope_changed`) carry no engram — they use `''`, which by
   * construction never matches a real id in `readHistoryForEngram`.
   */
  engram_id: string
  timestamp: string // ISO
  data: Record<string, unknown> // event-specific payload
  /**
   * Who or what caused this event.
   *
   * Optional, and omitted rather than guessed. Every reader MUST tolerate its
   * absence: older events have none, and a writer that does not know the actor
   * leaves it out. The shape matches `attribution` on the engram (see
   * `AttributionSchema` in `schemas/engram.ts`).
   */
  actor?: {
    asserted_by?: string
    runtime?: { name: string; version?: string }
    model?: { name: string; prompt_id?: string; prompt_version?: string; prompt_sha256?: string }
    tool?: { name: string; version?: string }
    on_behalf_of?: string
  }
  /** Why this happened, when the caller knows. */
  reason?: string
  /**
   * SHA-256 over the canonical bytes of this event (sorted keys, no whitespace,
   * ISO-8601 timestamps). Set by appendHistory(). Older events have no hash
   * field — readers must tolerate its absence.
   */
  hash?: string
  /**
   * Hash of the predecessor event in the chain, or null when this event is the
   * genesis of the chain or the predecessor could not be read (a gap — the
   * write still proceeds, never fabricates). Older events have no prev field.
   */
  prev?: string | null
  /**
   * Ed25519 signature over the canonical bytes of this event (the same bytes
   * the `hash` covers — excludes `hash`, `signature`, and `signer` themselves).
   * Present only on `checkpoint` events when the acting identity has a key
   * configured. Base64-encoded. A missing signature means "unsigned (L2)",
   * not "tampered".
   */
  signature?: string
  /**
   * Identity of the signer when `signature` is present. Top-level field,
   * excluded from canonical bytes (so it cannot differ from the signature's
   * implicit claim). Readers must tolerate its absence.
   */
  signer?: string
}

// `sortKeysDeep` is defined in `./canonical-json.ts` and re-exported above.

/**
 * Canonical bytes for a history event: UTF-8 JSON, keys sorted recursively by
 * UTF-16 code unit (JS default sort), no insignificant whitespace.
 * `hash` is excluded (it is computed from these bytes); `prev` is included as
 * part of the chain linkage. Timestamps must be ISO-8601 strings, never floats;
 * hashes are lowercase hex SHA-256.
 */
export function canonicalEventBytes(event: HistoryEvent): Buffer {
  // `hash` is excluded because it is computed FROM these bytes (circular).
  // `signature` and `signer` are excluded for the same reason: both `hash`
  // and `signature` cover the identical payload, and `signer` is metadata
  // about the signing — excluding it keeps the signed bytes stable regardless
  // of which identity signs. A third-party verifier recomputes hash and checks
  // the signature from the same canonical form without special-casing any field.
  const { hash: _hash, signature: _sig, signer: _snr, ...rest } = event
  void _hash
  void _sig
  void _snr
  const sorted = sortKeysDeep(rest)
  return Buffer.from(JSON.stringify(sorted), 'utf8')
}

/**
 * Compute the SHA-256 hash of a history event's canonical bytes.
 * Returns lowercase hex string (64 chars).
 *
 * Callers must pass the event WITHOUT the hash field set, or use this before
 * setting event.hash (canonical bytes always exclude `hash` — see above).
 */
export function computeEventHash(event: HistoryEvent): string {
  return createHash('sha256').update(canonicalEventBytes(event)).digest('hex')
}

/**
 * Sidecar in the history directory holding the 64-char hex hash of the last
 * chained event: a 65-byte read that works across processes. It is advisory —
 * the JSONL is authoritative, and an absent, invalid or suspect sidecar falls
 * back to tail-seeking. A stale sidecar after a crash yields a documented gap.
 */
const CHAIN_HEAD_FILE = '.chain-head'

/** Hex-only, exactly 64 characters. */
const HEX64 = /^[0-9a-f]{64}$/

/**
 * In-process cache of the last chain-head hash per historyDir: tier 1 of
 * findPredecessorHash (memory, then sidecar, then JSONL tail-seek).
 * Covers only this process's writes; the sidecar covers other processes.
 * Call clearChainHeadMemCache(historyDir) when the store is reloaded from disk.
 */
interface ChainHeadRecord {
  /** Chain head hash as of the observation below. */
  hash: string
  /** Month file the hash was read from / written to. */
  file: string
  /** Byte size of that file at the moment the hash was recorded. */
  size: number
  /** Inode of that file, so a wiped-and-recreated store is not mistaken for it. */
  ino: number
}

const _chainHeadMem = new Map<string, ChainHeadRecord>()

/**
 * Is a recorded observation still true of the file on disk? The cache and
 * sidecar are trusted only while the file has the same size and inode:
 * another process's append changes the size, a crash before the sidecar write
 * leaves it describing a shorter file, and a recreated store gets a new inode.
 * Fails CLOSED: any doubt falls through to the authoritative tail-seek.
 */
function observationHolds(rec: ChainHeadRecord, file: string): boolean {
  if (rec.file !== file) return false
  try {
    const st = fs.statSync(file)
    return st.size === rec.size && st.ino === rec.ino
  } catch {
    return false
  }
}

/**
 * Clear the in-process chain-head cache for a specific history directory, or
 * all directories when called with no argument. Call this whenever the store
 * is reloaded from disk (e.g. after a sync or an explicit reload) so the next
 * findPredecessorHash falls through to the sidecar file rather than returning
 * a potentially stale in-memory value.
 */
export function clearChainHeadMemCache(historyDir?: string): void {
  if (historyDir === undefined) {
    _chainHeadMem.clear()
  } else {
    _chainHeadMem.delete(historyDir)
  }
}

/**
 * Read the sidecar chain-head file. Returns the 64-char hex hash or null when
 * the file is absent, empty, or contains an invalid value.
 */
export function readChainHead(historyDir: string, currentMonthFile?: string): string | null {
  try {
    const content = fs.readFileSync(join(historyDir, CHAIN_HEAD_FILE), 'utf8').trim()

    // Plain-hash sidecar (older format). Trusted only when the caller does not
    // care which file it describes — it carries no way to check itself, so a
    // validating caller must reject it.
    if (HEX64.test(content)) return currentMonthFile === undefined ? content : null

    const rec = JSON.parse(content) as Partial<ChainHeadRecord>
    if (typeof rec.hash !== 'string' || !HEX64.test(rec.hash)) return null
    if (typeof rec.file !== 'string' || typeof rec.size !== 'number' || typeof rec.ino !== 'number') return null
    if (currentMonthFile === undefined) return rec.hash
    return observationHolds(rec as ChainHeadRecord, currentMonthFile) ? rec.hash : null
  } catch {
    return null // ENOENT, malformed, or any I/O error — fall back to tail-seek
  }
}

/**
 * Drop every cached chain-head observation for `historyDir`.
 *
 * Used when we cannot bound what we just observed — an unlocked write, or a
 * stat that failed. Both tiers go, including the on-disk sidecar: leaving a
 * stale sidecar behind would let ANOTHER process trust an observation this one
 * already knows is unreliable.
 *
 * @param historyDir - the history directory whose caches to drop.
 */
function invalidateChainHead(historyDir: string): void {
  _chainHeadMem.delete(historyDir)
  try { fs.unlinkSync(join(historyDir, CHAIN_HEAD_FILE)) } catch { /* already gone */ }
}

/**
 * Write the sidecar chain-head file. Best-effort: a write failure must not
 * propagate to the caller or fail the history append. The sidecar is advisory;
 * the JSONL is authoritative.
 */
function writeChainHead(historyDir: string, rec: ChainHeadRecord): void {
  const target = join(historyDir, CHAIN_HEAD_FILE)
  const tmp = `${target}.${process.pid}.tmp`
  try {
    // Temp-file-and-rename so a reader can never observe a half-written
    // sidecar. Deliberately NOT fsynced: the sidecar is advisory and
    // self-validating — one lost or left behind by a crash fails its own
    // size/inode check and the lookup falls through to the authoritative
    // tail-seek, so an fsync per append would cost the hot path for nothing.
    fs.writeFileSync(tmp, JSON.stringify(rec) + '\n', { encoding: 'utf8', mode: storeFileMode(join(dirname(historyDir), 'engrams.yaml')) ?? 0o666 })
    fs.renameSync(tmp, target)
  } catch {
    // best-effort — sidecar is advisory; JSONL is authoritative
    try { fs.unlinkSync(tmp) } catch { /* nothing to clean up */ }
  }
}

// tailSeekLastHash: the predecessor-hash read for chain linkage. Reads the last
// TAIL_WINDOW bytes and scans back for a newline; if the window lies inside the
// final line it doubles, up to TAIL_MAX_WINDOW, so a large event never reads as
// a gap over an intact log. Missing, unreadable or hashless input returns null
// (a documented gap, never an error); appendHistory writes the gap marker.
/** Initial tail read. Covers the overwhelming majority of event lines. */
const TAIL_WINDOW = 8192
/**
 * Ceiling on the doubling retry.
 *
 * A bound is still required -- without one, a corrupt file with no newline at
 * all would be read entirely into memory on the hot write path. At the ceiling
 * the function gives up and returns null, which is the documented gap: honest,
 * visible, and preferable to an OOM during a write.
 */
const TAIL_MAX_WINDOW = 1024 * 1024

/**
 * The hash of the last CHAINED event in `text`, scanning backwards.
 * Skips hashless events (from an older PLUR on the same store), matching
 * `verifyChain`. A line that will not parse stops the scan: under the lock a
 * torn tail is already dropped (dropTornTail), so it is corruption.
 * @returns the hash; null when a line will not parse; undefined when the text
 *          holds no chained event at all.
 */
function lastChainedHash(text: string): string | null | undefined {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (line.length === 0) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return null // malformed JSON — treat as unreadable
    }
    const hash = (parsed as { hash?: unknown } | null)?.hash
    if (typeof hash === 'string' && hash.length === 64) return hash
  }
  return undefined
}

export function tailSeekLastHash(filePath: string): string | null {
  try {
    let stat: fs.Stats
    try {
      stat = fs.statSync(filePath)
    } catch {
      return null // file does not exist
    }
    if (stat.size === 0) return null

    // Grow the window until it contains a line boundary, or until it covers the
    // whole file, or until the ceiling. Without this, an event longer than the
    // window is unreadable and silently becomes a chain gap.
    let text = ''
    for (let window = TAIL_WINDOW; ; window *= 2) {
      const readSize = Math.min(stat.size, window)
      const offset = stat.size - readSize
      const buf = Buffer.allocUnsafe(readSize)
      const fd = fs.openSync(filePath, 'r')
      try {
        fs.readSync(fd, buf, 0, readSize, offset)
      } finally {
        fs.closeSync(fd)
      }
      text = buf.toString('utf8')
      // Whole file read: the scan below already tolerates a leading partial
      // line being absent and a trailing terminator being present.
      if (readSize >= stat.size) break
      // Otherwise the window starts mid-file, so its first line is a fragment.
      // Look for the START of the FINAL record, which means ignoring the file's
      // trailing terminator first: a JSONL file ends in a newline, so the naive
      // "does the window contain a newline" test is satisfied by that byte
      // alone and slicing from it yields an empty string.
      //
      // Keep every COMPLETE line in the window (drop only the leading
      // fragment), so the scan below can step back over events that carry no
      // hash; grow the window when none of them does.
      const body = text.replace(/\n+$/, '')
      const firstBoundary = body.indexOf('\n')
      if (firstBoundary !== -1) {
        const found = lastChainedHash(body.slice(firstBoundary + 1))
        if (found !== undefined) return found
      }
      if (window >= TAIL_MAX_WINDOW) return null // documented gap, never an OOM
    }
    return lastChainedHash(text) ?? null
  } catch {
    return null
  }
}

/**
 * Hash of the most recent chained event, current month file first, then
 * earlier months. Lookup order: in-process cache (_chainHeadMem), the
 * `.chain-head` sidecar, then the JSONL tail-seek.
 * Returns null when there is no chained predecessor (genesis, gap, or
 * unreadable files).
 */
export function findPredecessorHash(historyDir: string, currentMonthFile: string): string | null {
  // Tier 1: in-process memory, validated. The cached hash is accepted only
  // while the month file still has the length and inode it had when the hash
  // was recorded — one statSync, no read, no parse. Without the check, another
  // process's appends would be invisible and two long-lived writers (e.g. an
  // MCP server and a CLI on the same store) would fork the chain.
  const rec = _chainHeadMem.get(historyDir)
  if (rec !== undefined && observationHolds(rec, currentMonthFile)) return rec.hash

  // Tier 2: sidecar file — cross-process fast path, validated the same way.
  // Passing currentMonthFile is what makes it reject a sidecar left stale by a
  // crash between the JSONL fsync and the sidecar write.
  const sidecarHash = readChainHead(historyDir, currentMonthFile)
  if (sidecarHash !== null) return sidecarHash

  // Slow path (sidecar absent or invalid, e.g. cold start or after a crash):
  // fall back to JSONL tail-seek.

  // If the current month file has content, the predecessor (if any) is within
  // it. A null return means the last event has no hash (gap) or the file is
  // empty/unreadable. Prior months are not consulted in that case.
  try {
    const stat = fs.statSync(currentMonthFile)
    if (stat.size > 0) {
      // File exists with content — predecessor lives here (or it's a gap)
      return tailSeekLastHash(currentMonthFile)
    }
    // File exists but empty — treat as absent
  } catch {
    // File does not exist — this is the first event of a new month.
    // Look at the most recent prior month for cross-month continuity.
  }

  // Current month file absent or empty: walk backwards through prior months
  // for cross-month chain continuity.
  try {
    if (!fs.existsSync(historyDir)) return null
    const months = fs.readdirSync(historyDir)
      .filter(f => f.endsWith('.jsonl'))
      .map(f => f.replace('.jsonl', ''))
      .sort()
      .reverse() // newest first

    for (const month of months) {
      const filePath = join(historyDir, `${month}.jsonl`)
      // Skip the current month file — already checked above
      if (filePath === currentMonthFile) continue
      const hash = tailSeekLastHash(filePath)
      if (hash !== null) return hash
      // If the last event in the most recent prior month has no hash, stop —
      // no chained predecessor exists before this gap.
      break
    }
  } catch {
    // best-effort
  }
  return null
}

/**
 * Append a history event to {root}/history/YYYY-MM.jsonl, setting `prev` (the
 * predecessor hash, across months) and `hash` over the canonical bytes.
 * - Read-tail, hash and append run under a short cross-process lock on the
 *   history dir; lock order is store lock then this one, never the reverse
 *   (nothing here calls back into store code). Callers need not hold the store lock.
 * - Lock failure or unreadable predecessor writes `prev: null` (a declared gap,
 *   never a fabricated hash); the write must still land. Legacy events stay as-is.
 * @returns `true` when written. Never throws, so callers that must stay
 *          consistent with the log (e.g. `injection_count`) check the result.
 */
export function appendHistory(root: string, event: HistoryEvent): boolean {
  return appendHistoryStamped(root, event)
}

/**
 * `appendHistory` with an `onPrev` hook run inside the critical section once the
 * predecessor is known, before serialising. Checkpoints use it so `chain_head`
 * is exactly the `prev` this append chains onto.
 * `onPrev` holds the chain lock and may read the store; keep it minimal, since
 * every history append waits behind it.
 */
export function appendHistoryStamped(
  root: string,
  event: HistoryEvent,
  onPrev?: (prev: string | null) => void,
): boolean {
  const historyDir = join(root, 'history')
  // security audit 2026-11-06: history files are never wider than engrams.yaml
  const fileMode = storeFileMode(join(root, 'engrams.yaml'))
  // A failure here shows, with a warning, when the line is written below.
  try { makeStoreDir(historyDir) } catch { /* see above */ }

  const date = event.timestamp.slice(0, 7) // YYYY-MM
  // Recomputed under the lock (targetMonthFile): an event stamped before a
  // month boundary that another writer already crossed joins the newest file.
  let filePath = join(historyDir, `${date}.jsonl`)

  // Read-tail -> compute -> WRITE must all run under the lock (`withLock`, the
  // synchronous twin of the store lock), or two writers chain from the same
  // predecessor and the log forks.
  // An `onPrev` failure is not a lock failure: it is rethrown rather than
  // falling back to an unlocked append with an incomplete payload.
  let onPrevFailure: unknown
  let written = false
  const stampAndWrite = (): void => {
    filePath = targetMonthFile(historyDir, date)
    dropTornTail(historyDir, filePath)
    const predecessorHash = findPredecessorHash(historyDir, filePath)
    event.prev = predecessorHash // null when gap or genesis
    // Payload built from the predecessor this append will actually use, before
    // the hash covers it (checkpoints).
    try {
      onPrev?.(predecessorHash)
    } catch (err) {
      onPrevFailure = err
      throw err
    }
    event.hash = computeEventHash(event) // canonical bytes exclude the hash field
    written = writeEventLine(JSON.stringify(event) + '\n', true)
  }
  // fsync the append: `plur restore` uses this log to name unrecoverable
  // engrams. The append is best-effort (never fail the caller's mutation), but
  // failures are warned, not swallowed.
  /**
   * Append one JSONL line and record the chain head it establishes.
   * Only a writer holding the chain lock (`chained`) may update the caches: an
   * unlocked writer's stat can include a concurrent append and pass validation
   * while naming the wrong tail. The unlocked path instead drops the memory
   * entry and removes the sidecar, forcing the next lookup to tail-seek.
   */
  function writeEventLine(line: string, chained: boolean): boolean {
  try {
    const fd = fs.openSync(filePath, 'a', fileMode ?? 0o666)
    try {
      fs.writeSync(fd, line)
      try { fs.fsyncSync(fd) } catch { /* append landed; durability is best-effort */ }
    } finally {
      fs.closeSync(fd)
    }
    // Record what we just observed: the hash and the exact file state it
    // describes, in both the in-process cache and the on-disk sidecar. Both
    // tiers are validated against this on the next lookup, so neither can
    // outlive the state it was true of.
    if (!chained) {
      // Wrote without the lock. Anything we observe now may already include
      // another writer's append, so there is no observation worth keeping.
      invalidateChainHead(historyDir)
    } else {
      try {
        const st = fs.statSync(filePath)
        const rec: ChainHeadRecord = { hash: event.hash!, file: filePath, size: st.size, ino: st.ino }
        _chainHeadMem.set(historyDir, rec)
        writeChainHead(historyDir, rec)
      } catch {
        // Could not stat what we just wrote — drop the cache rather than record
        // an observation we cannot bound. The next lookup tail-seeks, which is
        // slower and always right.
        invalidateChainHead(historyDir)
      }
    }
    return true
  } catch (err) {
    if (!warnedHistoryPaths.has(filePath)) {
      warnedHistoryPaths.add(filePath)
      logger.warning(
        `[plur] history could not be written to ${filePath}: ${(err as Error).message}. ` +
        `The operation itself succeeded. While this persists, \`plur restore\` cannot name ` +
        `unrecoverable engrams and engram-id allocation loses its cross-compaction guarantee.`,
      )
    }
    return false
  }
  }

  try {
    // This critical section is microseconds (tail-read, hash, append), so the
    // default 100 ms first backoff would make waiters starve and fall through
    // to the gap path. Start at 2 ms and still back off exponentially.
    withLock(join(historyDir, 'chain'), stampAndWrite, { maxRetries: 12, baseDelay: 2 })
  } catch (err) {
    // Distinguish the two ways the block above can fail. If `onPrev` threw, the
    // caller could not build its payload — a checkpoint that cannot attest its
    // store — and writing the event anyway is worse than not writing it.
    if (onPrevFailure !== undefined) throw onPrevFailure
    void err
    // Could not take the lock. Do NOT chain from a tail we could not read
    // under exclusion — that is exactly how a fork is written. Declare a gap
    // instead: visible to `plur verify`, never mistaken for tampering. The
    // write itself must still land: history NAMES the engrams a restore cannot
    // recover, so dropping the record would make restore under-report.
    event.prev = null
    try {
      onPrev?.(null)
    } catch (onPrevErr) {
      // Same rule on the gap path: a payload that cannot be built means no
      // event, not an event with an empty one.
      throw onPrevErr
    }
    event.hash = computeEventHash(event)
    filePath = targetMonthFile(historyDir, date)
    // Without the lock a torn tail is not ours to truncate (another writer may
    // be mid-append), so start on a fresh line instead of gluing onto it.
    written = writeEventLine((endsMidLine(filePath) ? '\n' : '') + JSON.stringify(event) + '\n', false)
  }
  return written
}

/**
 * The month file an event stamped in `ownMonth` is appended to: its own, or
 * the newest month file that already has events when that one is later.
 *
 * Timestamps are taken before the chain lock, so a writer can stamp the last
 * second of a month and get the lock after another writer started the next
 * month's file. Appending to the older file would chain onto a predecessor the
 * new month's first event already claimed, and verify would report a fork.
 * Joining the newest file keeps the log one chain in file order; the event
 * keeps its own timestamp.
 */
function targetMonthFile(historyDir: string, ownMonth: string): string {
  // Only months after this one and no later than the current month count: a
  // file stamped in the future (a skewed clock, a caller's timestamp) must not
  // capture every later append. That is normally zero or one stat — no
  // directory listing on the hot path.
  const current = new Date().toISOString().slice(0, 7)
  // An event stamped after the current month is written to the current month
  // file (its timestamp unchanged), so no month file beyond today ever starts
  // a second chain that findPredecessorHash would then walk to.
  if (ownMonth > current) return join(historyDir, `${current}.jsonl`)
  let newest = ownMonth
  for (let m = nextMonth(ownMonth); m <= current; m = nextMonth(m)) {
    try { if (fs.statSync(join(historyDir, `${m}.jsonl`)).size > 0) newest = m } catch { /* no file for that month */ }
  }
  return join(historyDir, `${newest}.jsonl`)
}

function nextMonth(ym: string): string {
  const [y, m] = ym.split('-').map(Number)
  if (!Number.isFinite(y) || !Number.isFinite(m)) return '9999-99'
  return m >= 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
}

/** True when the file exists, is non-empty, and its last byte is not a newline. */
function endsMidLine(filePath: string): boolean {
  try {
    const st = fs.statSync(filePath)
    if (st.size === 0) return false
    const fd = fs.openSync(filePath, 'r')
    try {
      const b = Buffer.alloc(1)
      fs.readSync(fd, b, 0, 1, st.size - 1)
      return b[0] !== 0x0a
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return false
  }
}

/**
 * Drop an incomplete final line, under the chain lock.
 *
 * A writer killed mid-append leaves a fragment with no newline; appending
 * after it would glue the next event onto the fragment, losing it and making
 * `plur verify` refuse the file. Every chaining writer holds this lock, so a
 * fragment seen here is a dead write, not one in flight. Best-effort: a failure
 * leaves the file as it was, and the append below still starts on its own line.
 */
function dropTornTail(historyDir: string, filePath: string): void {
  if (!endsMidLine(filePath)) return
  // A writer without the lock (the gap path, or an older process still
  // running) may be mid-append right now. Watch the size briefly; a fragment
  // that is still growing is not dead and is left alone — the kernel finishes
  // that write before ours lands.
  try {
    const st0 = fs.statSync(filePath)
    // A fragment untouched for 2 s is a dead write. A fresher one is watched
    // for a few ms (sleeping, not spinning).
    if (Date.now() - st0.mtimeMs < 2000) {
      const nap = new Int32Array(new SharedArrayBuffer(4))
      for (let i = 0; i < 5; i++) {
        Atomics.wait(nap, 0, 0, 5)
        if (fs.statSync(filePath).size !== st0.size) return
      }
    }
  } catch { return }
  if (!endsMidLine(filePath)) return
  try {
    const st = fs.statSync(filePath)
    const window = Math.min(st.size, TAIL_MAX_WINDOW)
    const buf = Buffer.alloc(window)
    const fd = fs.openSync(filePath, 'r+')
    try {
      fs.readSync(fd, buf, 0, window, st.size - window)
      const nl = buf.lastIndexOf(0x0a)
      if (nl === -1 && window < st.size) return // fragment longer than the ceiling: leave it
      const keep = nl === -1 ? 0 : st.size - window + nl + 1
      fs.ftruncateSync(fd, keep)
      logger.warning(`[plur] history: dropped an incomplete final line (${st.size - keep} bytes) in ${filePath} left by an interrupted write.`)
    } finally {
      fs.closeSync(fd)
    }
    invalidateChainHead(historyDir)
  } catch { /* leave the file as it was */ }
}

/**
 * Append several events with one write and one fsync per month file — the same
 * contract as {@link appendHistory} (best-effort, never throws), for callers
 * that record many events at once.
 */
export function appendHistoryBatch(root: string, events: readonly HistoryEvent[]): boolean {
  if (events.length === 0) return true
  const historyDir = join(root, 'history')
  const fileMode = storeFileMode(join(root, 'engrams.yaml'))
  // The batch writes exactly the chain links the same events appended one by
  // one would. It is written in runs of consecutive events for one month file:
  // within a run each event links to the one before it; the first event of
  // each run links to what `findPredecessorHash` reads from disk after the
  // earlier runs are written — the same read a single append makes, so a batch
  // that crosses months, returns to a month, or moves into an empty month links
  // as single appends do. One write and one fsync per run, under the chain lock.
  const runs: HistoryEvent[][] = []
  for (const ev of events) {
    const last = runs.at(-1)
    if (last && last[0].timestamp.slice(0, 7) === ev.timestamp.slice(0, 7)) last.push(ev)
    else runs.push([ev])
  }
  const writeRun = (run: HistoryEvent[], firstPrev: string | null, filePath: string): boolean => {
    let prev = firstPrev
    const lines: string[] = []
    for (const ev of run) {
      ev.prev = prev
      ev.hash = computeEventHash(ev)
      prev = ev.hash
      lines.push(JSON.stringify(ev) + '\n')
    }
    let ok = true
    try {
      const fd = fs.openSync(filePath, 'a', fileMode ?? 0o666)
      try {
        fs.writeSync(fd, (endsMidLine(filePath) ? '\n' : '') + lines.join(''))
        try { fs.fsyncSync(fd) } catch { /* append landed; durability is best-effort */ }
      } finally {
        fs.closeSync(fd)
      }
    } catch (err) {
      ok = false
      if (!warnedHistoryPaths.has(filePath)) {
        warnedHistoryPaths.add(filePath)
        logger.warning(`[plur] history could not be written to ${filePath}: ${(err as Error).message}. The operation itself succeeded.`)
      }
    }
    // The head cache is not updated from here; dropping it sends the next read
    // (the next run's, or the next append's) to the authoritative tail-seek.
    invalidateChainHead(historyDir)
    return ok
  }
  try {
    if (!fs.existsSync(historyDir)) makeStoreDir(historyDir)
  } catch (err) {
    logger.warning(`[plur] history directory ${historyDir} could not be created: ${(err as Error).message}. The operation itself succeeded.`)
    return false
  }
  let result = true
  let done = 0
  try {
    withLock(join(historyDir, 'chain'), () => {
      for (const run of runs) {
        const file = targetMonthFile(historyDir, run[0].timestamp.slice(0, 7))
        dropTornTail(historyDir, file)
        if (!writeRun(run, findPredecessorHash(historyDir, file), file)) result = false
        done++
      }
    }, { maxRetries: 12, baseDelay: 2 })
  } catch {
    // Same rule as appendHistory: without the lock, declare a gap rather than
    // chain from a tail read without exclusion — once per run, where a single
    // append would have read a tail. Runs already written under the lock are
    // not written again.
    for (const run of runs.slice(done)) if (!writeRun(run, null, targetMonthFile(historyDir, run[0].timestamp.slice(0, 7)))) result = false
  }
  return result
}

/** Warn once per path — this is on the hot write path; a broken log must not
 *  also become a log flood. */
const warnedHistoryPaths = new Set<string>()

// Per-process 2-char salt (PID mod 1296, base36) prevents cross-process
// same-millisecond collisions when the MCP server and a hook-spawned CLI
// process both call generateInjectionId()/generateEventId() concurrently.
// Suffix format: <2-char salt><4-char counter> = 6 chars [a-z0-9]{6}.
// Counter overflows to 5 chars past 36^4 (1,679,616 events/process) — not
// reachable in practice; suffix becomes 7 chars, IDs remain unique.
const _PROC_SALT = (process.pid % 1296).toString(36).padStart(2, '0')
let _evtSeq = 0

/**
 * Generate a globally-unique event ID for history entries.
 * Cross-process uniqueness via PID salt; intra-process via monotonic counter.
 * Format: EVT-<ts>-<2-char-pid-salt><4-char-counter>
 */
export function generateEventId(): string {
  return `EVT-${Date.now()}-${_PROC_SALT}${(_evtSeq++).toString(36).padStart(4, '0')}`
}
