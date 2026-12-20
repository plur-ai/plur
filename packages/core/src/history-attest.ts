import * as fs from 'fs'
import * as yaml from 'js-yaml'
import { join } from 'path'
import { createHash } from 'crypto'
import { sortKeysDeep } from './canonical-json.js'
import { computeRecordHashV1 } from './session-manifest.js'
import type { Engram } from './schemas/engram.js'
import { countUnchainedAfterChain } from './history-read.js'
import {
  appendHistory,
  appendHistoryStamped,
  canonicalEventBytes,
  type HistoryEvent,
} from './history-core.js'

/** Number of memory groups a checkpoint fingerprints separately. */
export const STORE_BUCKETS = 64

/** The group a memory id falls into, 0..STORE_BUCKETS-1, from a hash of the id. */
export function storeBucketOf(id: string): number {
  return createHash('sha256').update(id).digest()[0] % STORE_BUCKETS
}

/**
 * Payload of a `checkpoint` history event. Through the prev/hash chain it
 * commits to all prior history once externally anchored.
 *   chain_head   — predecessor hash, or null for genesis (duplicates `prev` so
 *                  the payload is self-contained).
 *   store_hash   — hex SHA-256 over each engram's id, status and record hash
 *                  (see attestStore); only computed on explicit checkpoints.
 *   engram_count — active (non-retired) engrams at checkpoint time.
 *   actor        — trigger ('session_end' | 'cli' | string).
 */
export interface CheckpointData {
  /**
   * SHA-256 of this checkpoint event itself — the value to anchor externally.
   *
   * Present on the value `emitCheckpoint` RETURNS; absent from the persisted
   * payload, because an event's canonical bytes exclude its own hash. Null only
   * when the append could not stamp one.
   */
  event_hash?: string | null
  chain_head: string | null
  store_hash: string
  /** Per-group fingerprints of the same records (see attestStore); absent on older checkpoints. */
  store_buckets?: string[]
  engram_count: number
  actor: string
  /** The session this checkpoint closed, when a session end wrote it. */
  session_id?: string
  /**
   * The owner's acceptance of events that carry no hash although the chain had
   * begun (an older PLUR wrote to this store): how many such events precede
   * this checkpoint. `plur verify` stops reporting exactly that many. Written
   * only on an explicit request (`plur checkpoint --accept-unchained`), never
   * by a session end.
   */
  accepts_unchained?: number
  /**
   * Ed25519 signature over the checkpoint's canonical bytes, base64-encoded.
   * Present only when the acting identity has a key configured.
   * An unsigned checkpoint is a valid L2 object — absence is "unsigned", not error.
   */
  signature?: string | null
  /**
   * Identity of the signer, when `signature` is present.
   * Allows a verifier to look up the public key in `keys.yaml`.
   */
  signer?: string | null
}

/**
 * Compute the SHA-256 hash of the engrams.yaml file at `engramsPath`.
 * Returns lowercase hex string. Throws if the file cannot be read.
 *
 * This is ONLY called when a checkpoint is explicitly requested — never on
 * the hot write path (learn/feedback/forget).
 */
export function hashEngramsFile(engramsPath: string): string {
  return attestStore(engramsPath).store_hash
}

/**
 * Hash a store AND count it from ONE read, so the count is attested by the
 * hash and no concurrent `learn()` can land between them.
 * Parse errors THROW: "0 engrams" beside a full-store hash is a false attestation.
 * @param engramsPath - absolute path to engrams.yaml.
 * @returns the canonical store hash and the active engram count, from one read.
 * @throws if the store cannot be read or parsed.
 */
export function attestStore(engramsPath: string): { store_hash: string; engram_count: number; store_buckets: string[] } {
  const raw = fs.readFileSync(engramsPath, 'utf8')

  // Hash parsed CONTENT, not bytes, so the digest is stable across line
  // endings, emitter and platform. Relies on sortKeysDeep honouring toJSON
  // (js-yaml yields Date objects). Each engram reduces to id, status and its
  // record hash (`computeRecordHashV1`), never usage counters, so ordinary
  // recall/feedback does not make `plur verify` report BROKEN.
  const parsed = yaml.load(raw)
  const engram_count = countActive(parsed, engramsPath)
  const records = storeRecords(parsed)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.record < b.record ? -1 : a.record > b.record ? 1 : 0))
  const store_hash = createHash('sha256').update(canonicalBytesOf({ kind: 'plur/store-records/v1', records })).digest('hex')
  // The same records split into STORE_BUCKETS groups by a hash of the id, each
  // fingerprinted (16 hex). Verify uses them to localise a difference: a group
  // that changed must hold a memory history names as changed since the
  // checkpoint, or the change was made behind PLUR's back.
  const groups: Array<typeof records> = Array.from({ length: STORE_BUCKETS }, () => [])
  for (const r of records) groups[storeBucketOf(r.id)].push(r)
  const store_buckets = groups.map(g => createHash('sha256').update(canonicalBytesOf(g)).digest('hex').slice(0, 16))
  return { store_hash, engram_count, store_buckets }
}

/**
 * Each memory's attested record (status + record hash) by id, or null when the
 * store cannot be read. What `recordStoreSync` compares across a sync pull.
 */
export function storeRecordMap(engramsPath: string): Map<string, string> | null {
  try {
    const parsed = yaml.load(fs.readFileSync(engramsPath, 'utf8'))
    const list = Array.isArray(parsed) ? parsed : (parsed as { engrams?: unknown[] } | null)?.engrams
    if (!Array.isArray(list)) return null
    return new Map(storeRecords(parsed).map(r => [r.id, `${r.status}:${r.record}`]))
  } catch {
    return null
  }
}

/**
 * Each engram reduced to what a checkpoint attests: id, status, record hash.
 * One definition for attestStore and storeRecordMap, so a pull is named in
 * exactly the terms verify fingerprints.
 */
function storeRecords(parsed: unknown): Array<{ id: string; status: string; record: string }> {
  const list = (Array.isArray(parsed) ? parsed : (parsed as { engrams?: unknown[] } | null)?.engrams) as Array<Record<string, unknown> | null> | undefined
  if (!Array.isArray(list)) return []
  return list
    .filter((e): e is Record<string, unknown> => e !== null && typeof e === 'object')
    .map(e => ({ id: String(e.id ?? ''), status: String(e.status ?? 'active'), record: computeRecordHashV1(e as unknown as Engram) }))
}

/**
 * Record the memories a sync pull changed, as one `store_synced` event naming
 * their ids.
 *
 * History is not synced, so memories another machine learned arrive in
 * engrams.yaml with no local event and would look like an edit made behind
 * PLUR's back. The pull is PLUR's own operation, so it is recorded like any
 * other write. Ids only — never content. Best-effort, like every history append.
 */
export function recordStoreSync(root: string, before: Map<string, string> | null, cause: string): void {
  if (before === null) return
  const after = storeRecordMap(join(root, 'engrams.yaml'))
  if (after === null) return
  const changed = new Set<string>()
  for (const [id, v] of after) if (before.get(id) !== v) changed.add(id)
  for (const id of before.keys()) if (!after.has(id)) changed.add(id)
  if (changed.size === 0) return
  appendHistory(root, {
    event: 'store_synced',
    engram_id: '',
    timestamp: new Date().toISOString(),
    data: { engram_ids: [...changed].sort(), cause },
  })
}

/**
 * Active engrams in an ALREADY-PARSED store document.
 *
 * Takes the parsed document, not a path, so it cannot re-read the file and
 * cannot disagree with the hash computed beside it.
 *
 * @param doc - the parsed engrams.yaml document.
 * @param engramsPath - only for the error message.
 * @returns the number of active (non-retired) engrams.
 * @throws if the document is not a store shape.
 */
function countActive(doc: unknown, engramsPath: string): number {
  const list = Array.isArray(doc) ? doc : (doc as { engrams?: unknown } | null)?.engrams
  if (!Array.isArray(list)) {
    throw new Error(
      `[plur] cannot checkpoint ${engramsPath}: expected a store document with an 'engrams' list, ` +
      `got ${doc === null || doc === undefined ? 'nothing' : typeof doc}. ` +
      `Refusing rather than attesting a count of 0 beside a hash of the real file.`,
    )
  }
  return list.filter(e => {
    const status = (e as { status?: unknown } | null)?.status
    return status === undefined || status === 'active'
  }).length
}

/** Canonical UTF-8 JSON bytes of any parsed value. */
function canonicalBytesOf(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(sortKeysDeep(value)), 'utf8')
}

/**
 * Count the active engrams in a store.
 *
 * Thin wrapper over {@link attestStore}. Prefer `attestStore` when you also
 * need the hash: calling this AND `hashEngramsFile` reads the file twice and
 * reopens the window where the two disagree.
 *
 * @param engramsPath - absolute path to engrams.yaml.
 * @returns the number of active engrams.
 * @throws if the store cannot be read or parsed.
 *
 * @deprecated Since 0.25.0, nothing in PLUR uses it; removed in 0.26.
 */
export function countEngramsInStore(engramsPath: string): number {
  return attestStore(engramsPath).engram_count
}

/**
 * Signing options for `emitCheckpoint`.
 *
 * When provided, the checkpoint event gains a `signature` field (Ed25519
 * over its canonical bytes) and a `signer` field naming the identity.
 * An unsigned checkpoint is a valid L2 object — callers omit this when no
 * key is configured.
 */
export interface CheckpointSigningOptions {
  /** The actor identity whose key should sign — typically `provenance.identity`. */
  identity: string
  /**
   * Function that returns an Ed25519 signature (base64) for the given bytes,
   * or null when the key is unavailable. Injected rather than resolved here to
   * keep history attestation free of a `node:crypto` signing dependency and
   * testable in isolation.
   */
  sign: (data: Buffer) => string | null
}

/**
 * Emit a chained `checkpoint` event (engram_id '') with chain_head, store_hash
 * and engram_count (see attestStore).
 * @param root        — plur store root (e.g. ~/.plur)
 * @param engramsPath — absolute path to engrams.yaml
 * @param actor       — who triggered the checkpoint ('session_end' | 'cli' | custom)
 * @param timestamp   — ISO-8601 timestamp; defaults to now
 * @param signing     — optional; absent means unsigned (valid L2, not L3-capable)
 * @returns the written CheckpointData
 */
export function emitCheckpoint(
  root: string,
  engramsPath: string,
  actor: string,
  timestamp?: string,
  signing?: CheckpointSigningOptions,
  sessionId?: string,
  accept?: { acceptUnchained?: boolean },
): CheckpointData {
  const ts = timestamp ?? new Date().toISOString()

  const event: HistoryEvent = {
    event: 'checkpoint',
    engram_id: '', // store-level event; no single engram
    timestamp: ts,
    data: {} as Record<string, unknown>, // filled under the lock, below
  }

  // chain_head must match the predecessor under the lock; signing is best-effort,
  // so a checkpoint is still written unsigned when the key cannot be read.
  const written = appendHistoryStamped(root, event, prev => {
    // Attest INSIDE the chain lock from ONE read, binding store_hash to both
    // engram_count and chain_head (a replay to chain_head must reproduce this
    // digest). Holding the lock across a store parse is fine: checkpoints are
    // rare. A throw aborts the checkpoint (see onPrevFailure).
    const { store_hash, engram_count, store_buckets } = attestStore(engramsPath)
    const data: CheckpointData = { chain_head: prev, store_hash, store_buckets, engram_count, actor, ...(sessionId ? { session_id: sessionId } : {}) }
    // Counted here, under the chain lock, so the number is the log this
    // checkpoint chains onto.
    if (accept?.acceptUnchained) data.accepts_unchained = countUnchainedAfterChain(root)
    event.data = data as unknown as Record<string, unknown>

    // Sign the checkpoint if a key is available. The signature is
    // computed over the canonical bytes of the event as it stands at this
    // point: data and prev are set; hash, signature, and signer are absent
    // (all three are excluded from canonical bytes by canonicalEventBytes).
    // An unsigned checkpoint is a valid L2 object; signing failure is best-effort.
    if (signing !== undefined) {
      try {
        const sig = signing.sign(canonicalEventBytes(event))
        if (sig !== null) {
          event.signature = sig
          event.signer = signing.identity
        }
      } catch {
        // best-effort: unsigned checkpoint is still valid L2
      }
    }
  })

  // The checkpoint's OWN hash is returned but not persisted — an event cannot
  // contain its own hash (canonical bytes exclude the field). It is the value
  // a caller anchors externally.
  return {
    ...(event.data as unknown as CheckpointData),
    // A line that never reached the file has no hash to anchor, so the one
    // computed in memory is not returned.
    event_hash: written ? event.hash ?? null : null,
    signature: event.signature,
    signer: event.signer,
  }
}
