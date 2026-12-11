/**
 * History log chain verification (`prev`/`hash` linkage, checkpoints, optional Ed25519 signatures).
 * Reports every break, fork, and unprotected legacy range (never a bare boolean).
 */
import * as fs from 'node:fs'
import { join } from 'node:path'
import { lookupPublicKey, verifySignature } from './actor-keys.js'
import {
  attestStore,
  canonicalEventBytes,
  computeEventHash,
  hashEngramsFile,
  listHistoryMonths,
  STORE_BUCKETS,
  storeBucketOf,
  type HistoryEvent,
} from './history.js'

export type BreakReason =
  | 'hash_mismatch'            // the event does not hash to its recorded hash
  | 'prev_mismatch'            // prev does not equal the predecessor's hash
  | 'dangling_prev'            // prev names a hash no event in the log carries
  | 'checkpoint_head_missing'  // a checkpoint pins a head the chain no longer contains
  | 'store_hash_mismatch'      // the newest checkpoint attests a store that is not the one on disk
  | 'declared_gap'             // prev is null mid-chain: a writer could not take the lock
  | 'signature_invalid'        // a checkpoint's signature does not verify against the registered key
  | 'unchained_after_chain'    // events carry no hash although the chain had begun: an older PLUR, or an edit

/** Result of signature verification for one checkpoint. */
export type SignatureVerdict =
  | 'valid'           // signature checks out against the registered public key
  | 'invalid'         // signature does not verify (wrong key, tampered bytes)
  | 'unknown_signer'  // signer identity not in the store's keys.yaml
  | 'unsigned'        // checkpoint has no signature field (valid L2, not L3)

export interface SignatureResult {
  /** 0-based index of the checkpoint event in the full scanned sequence. */
  index:    number
  month:    string
  event_id: string
  verdict:  SignatureVerdict
  signer:   string | null
}

export interface ChainBreak {
  month:    string
  index:    number
  event_id: string
  reason:   BreakReason
  expected: string | null
  actual:   string | null
}

export interface ChainFork {
  /** The predecessor these events claim, or null when they claim genesis. */
  prev: string | null
  claimed_by: Array<{ month: string; index: number; event_id: string; hash: string }>
}

/** Records removed on purpose, as the history tells it. Not a break: the record itself is gone, the removal is not hidden. */
export interface RecordedRemoval {
  /** `compacted`: forgotten memories deleted from the store. `conflicts`: conflict links cleared. */
  kind: 'compacted' | 'conflicts'
  engram_ids: string[]
  at: string
  /** The identity the event names, or null. */
  by: string | null
  reason: string | null
  month: string
  index: number
}

export interface ChainVerifyResult {
  ok:                 boolean
  chain_head:         string | null
  total_events:       number
  verified_events:    number
  /** Unchained events without hash/prev (legacy before first chained event; break after unless accepted by a checkpoint). */
  unprotected_legacy: { from: number; to: number; count: number } | null
  breaks:             ChainBreak[]
  /** Every recorded removal, oldest first. */
  removals:           RecordedRemoval[]
  forks:              ChainFork[]
  checkpoints_checked: number
  /** Incomplete final line in the newest month file (in-flight write; reported rather than refused). */
  torn_tail: { month: string; line: number } | null
  /** Per-checkpoint signature verdicts when `verifySignatures: true`, else null. */
  signatures: SignatureResult[] | null
  /** Store differs from newest checkpoint, explained by later history events (ordinary use, never a break). */
  store_changed_since_checkpoint?: { month: string; index: number; events_since: number } | null
}

export type ChainVerifyOutcome =
  | { status: 'verified'; result: ChainVerifyResult }
  | { status: 'broken';   result: ChainVerifyResult }
  | { status: 'cannot_verify'; reason: string; month?: string; line?: number }

interface Scanned { month: string; index: number; event: HistoryEvent }

const ID_FIELDS = ['engram_ids', 'ids', 'supersedes', 'merged', 'sources', 'from', 'to', 'target', 'target_id',
  'merged_into', 'superseded_by', 'replaced_by', 'old_id', 'new_id', 'absorbed', 'rescoped_to', 'promoted_from']
const WHOLE_ENGRAM_ID = /^(?:ENG|ABS|META)-[A-Za-z0-9-]+$/

/** History events that change a memory's content, and so explain a store change after a checkpoint. */
const CONTENT_EVENTS: ReadonlySet<string> = new Set([
  'store_synced', 'store_compacted',
  'engram_created', 'engram_updated', 'engram_merged', 'engram_retired', 'engram_promoted',
  'engram_rescoped', 'engram_rekeyed', 'engram_duplicate_absorbed', 'procedure_evolved',
  'scope_promoted', 'buffer_pruned', 'engram_decremented',
])

const REMOVALS: Partial<Record<string, RecordedRemoval['kind']>> = { store_compacted: 'compacted', conflicts_purged: 'conflicts' }

/** Sentinel claim key for genesis events (cannot be a 64-hex hash; surfaces duplicate genesis as a fork). */
const GENESIS_CLAIM = '(genesis)'

export interface VerifyChainOptions {
  /** Verify Ed25519 checkpoint signatures against `keys.yaml` (`unknown_signer` is reported, `invalid` is a break). */
  verifySignatures?: boolean
}

/** Collect all engram IDs referenced by a history event. */
function eventEngramIds(ev: HistoryEvent): string[] {
  const out: string[] = []
  if (typeof ev.engram_id === 'string' && ev.engram_id) out.push(ev.engram_id)
  const d = (ev.data ?? {}) as Record<string, unknown>
  for (const key of ID_FIELDS) {
    const v = d[key]
    if (typeof v === 'string') out.push(v)
    else if (Array.isArray(v)) for (const x of v) if (typeof x === 'string') out.push(x)
  }
  // An engram id mentioned inside free text never excuses a change to that memory; only whole-value id fields count.
  const walk = (v: unknown, depth: number): void => {
    if (depth > 6) return
    if (typeof v === 'string') { if (WHOLE_ENGRAM_ID.test(v)) out.push(v) }
    else if (Array.isArray(v)) for (const x of v) walk(x, depth + 1)
    else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x, depth + 1)
  }
  walk(d, 0)
  return out
}

type ScanOutcome =
  | { ok: true; scanned: Scanned[]; torn_tail: { month: string; line: number } | null }
  | { ok: false; outcome: ChainVerifyOutcome }

function scanHistoryFiles(root: string): ScanOutcome {
  const months = listHistoryMonths(root)
  const scanned: Scanned[] = []
  let torn_tail: { month: string; line: number } | null = null
  let globalIndex = 0

  for (const month of months) {
    const filePath = join(root, 'history', `${month}.jsonl`)
    let content: string
    try {
      content = fs.readFileSync(filePath, 'utf8')
    } catch (err) {
      return { ok: false, outcome: { status: 'cannot_verify', reason: `could not read history file: ${(err as Error).message}`, month } }
    }
    const lines = content.split('\n')
    let lastContentLine = -1
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].trim().length > 0) { lastContentLine = i; break }
    }
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (line.trim().length === 0) continue
      let event: HistoryEvent
      try {
        event = JSON.parse(line) as HistoryEvent
      } catch (err) {
        if (i === lastContentLine && month === months[months.length - 1]) {
          torn_tail = { month, line: i + 1 }
          continue
        }
        return {
          ok: false,
          outcome: {
            status: 'cannot_verify',
            reason: `could not parse history line as JSON: ${(err as Error).message}`,
            month,
            line: i + 1,
          },
        }
      }
      if (event === null || typeof event !== 'object' || Array.isArray(event)) {
        return { ok: false, outcome: { status: 'cannot_verify', reason: 'history line is not an event object', month, line: i + 1 } }
      }
      scanned.push({ month, index: globalIndex++, event })
    }
  }
  return { ok: true, scanned, torn_tail }
}

interface LinkPassResult {
  byHash: Map<string, Scanned>
  prevClaims: Map<string, Scanned[]>
  sawFirstChained: boolean
}

function verifyEventLinks(scanned: Scanned[], result: ChainVerifyResult): LinkPassResult {
  const byHash = new Map<string, Scanned>()
  const prevClaims = new Map<string, Scanned[]>()
  let expectedPrev: string | null = null
  let sawFirstChained = false
  let beforeGap: string | null | undefined
  let allGenesisSoFar = true
  let unchainedAfterChain = 0
  let unaccepted: Scanned[] = []

  for (let k = 0; k < scanned.length; k++) {
    const { month, index, event } = scanned[k]
    const id = event.engram_id || `(${event.event})`
    if (event.hash === undefined) {
      if (sawFirstChained) { unchainedAfterChain++; unaccepted.push(scanned[k]) }
      continue
    }

    const recorded = event.hash
    const recomputed = computeEventHash(event)
    if (recomputed !== recorded) {
      result.breaks.push({ month, index, event_id: id, reason: 'hash_mismatch', expected: recorded, actual: recomputed })
    } else {
      result.verified_events++
    }

    const prev = event.prev ?? null
    const linksPastGap = prev !== null && beforeGap !== undefined && prev === beforeGap
    if (sawFirstChained && prev !== expectedPrev && !linksPastGap) {
      result.breaks.push({
        month, index, event_id: id,
        reason: prev === null ? 'declared_gap' : 'prev_mismatch',
        expected: expectedPrev, actual: prev,
      })
    }

    if (prev !== null || allGenesisSoFar) {
      const claimKey = prev ?? GENESIS_CLAIM
      const claims = prevClaims.get(claimKey) ?? []
      claims.push(scanned[k])
      prevClaims.set(claimKey, claims)
    }
    if (prev !== null) allGenesisSoFar = false
    if (sawFirstChained && prev === null) {
      if (beforeGap === undefined) beforeGap = expectedPrev
    } else {
      beforeGap = undefined
    }

    byHash.set(recorded, scanned[k])
    expectedPrev = recorded
    sawFirstChained = true
    result.chain_head = recorded

    if (event.event === 'checkpoint') {
      result.checkpoints_checked++
      const accepts = (event.data as { accepts_unchained?: unknown } | undefined)?.accepts_unchained
      if (recomputed === recorded && typeof accepts === 'number' && accepts === unchainedAfterChain) unaccepted = []
    }
  }

  if (unaccepted.length > 0) {
    const first = unaccepted[0]
    result.breaks.push({
      month: first.month, index: first.index,
      event_id: first.event.engram_id || `(${first.event.event})`,
      reason: 'unchained_after_chain',
      expected: 'a hash on every event written after the chain began',
      actual: `${unaccepted.length} event(s) without one`,
    })
  }
  return { byHash, prevClaims, sawFirstChained }
}

function verifyDanglingForksAndCheckpoints(
  scanned: Scanned[],
  byHash: Map<string, Scanned>,
  prevClaims: Map<string, Scanned[]>,
  result: ChainVerifyResult,
): void {
  for (const [prev, claims] of prevClaims) {
    if (prev === GENESIS_CLAIM || byHash.has(prev)) continue
    for (const c of claims) {
      result.breaks.push({
        month: c.month, index: c.index,
        event_id: c.event.engram_id || `(${c.event.event})`,
        reason: 'dangling_prev', expected: 'an event with this hash', actual: prev,
      })
    }
  }

  for (const [prev, claims] of prevClaims) {
    if (claims.length < 2) continue
    result.forks.push({
      prev: prev === GENESIS_CLAIM ? null : prev,
      claimed_by: claims.map(c => ({
        month: c.month, index: c.index,
        event_id: c.event.engram_id || `(${c.event.event})`,
        hash: c.event.hash!,
      })),
    })
  }

  for (const { month, index, event } of scanned) {
    if (event.event !== 'checkpoint') continue
    const head = (event.data as { chain_head?: unknown } | undefined)?.chain_head
    if (typeof head !== 'string' || byHash.has(head)) continue
    result.breaks.push({ month, index, event_id: '(checkpoint)', reason: 'checkpoint_head_missing', expected: head, actual: null })
  }
}

function verifyStoreAttestation(
  root: string,
  scanned: Scanned[],
  result: ChainVerifyResult,
): ChainVerifyOutcome | null {
  // Only the newest checkpoint is compared; usage counters never move it.
  const newestIdx = scanned.map(s => s.event.event).lastIndexOf('checkpoint')
  const newestCheckpoint = newestIdx >= 0 ? scanned[newestIdx] : undefined
  if (!newestCheckpoint) return null

  const data = (newestCheckpoint.event.data ?? {}) as { store_hash?: unknown; engram_count?: unknown; store_buckets?: unknown }
  const attested = data.store_hash
  if (typeof attested !== 'string') return null

  const engramsPath = join(root, 'engrams.yaml')
  let actual: string | null
  let actualBuckets: string[] | null = null
  if (!fs.existsSync(engramsPath)) {
    actual = null
  } else {
    try {
      const now = attestStore(engramsPath)
      actual = now.store_hash
      actualBuckets = now.store_buckets
    } catch (err) {
      return { status: 'cannot_verify', reason: `could not read the store the newest checkpoint attests: ${(err as Error).message}` }
    }
  }
  const attestedCount = typeof data.engram_count === 'number' ? data.engram_count : 1
  const differs = actual === null ? attestedCount > 0 : actual !== attested
  if (!differs) return null

  const after = scanned.slice(newestIdx + 1).filter(s => CONTENT_EVENTS.has(s.event.event))
  const since = after.length
  const attestedBuckets = Array.isArray(data.store_buckets) && data.store_buckets.length === STORE_BUCKETS
    ? data.store_buckets as string[] : null
  let explained = since > 0
  if (attestedBuckets && actualBuckets) {
    const named = new Set<number>()
    for (const s of after) for (const id of eventEngramIds(s.event)) named.add(storeBucketOf(id))
    explained = attestedBuckets.every((b, i) => b === actualBuckets![i] || named.has(i))
  }
  if (explained && actual !== null) {
    result.store_changed_since_checkpoint = { month: newestCheckpoint.month, index: newestCheckpoint.index, events_since: since }
  } else {
    result.breaks.push({
      month: newestCheckpoint.month, index: newestCheckpoint.index, event_id: '(checkpoint)',
      reason: 'store_hash_mismatch', expected: attested, actual,
    })
  }
  return null
}

function verifyCheckpointSignatures(root: string, scanned: Scanned[], result: ChainVerifyResult): void {
  for (const { month, index, event } of scanned) {
    if (event.event !== 'checkpoint') continue
    const dataSigner = (event.data as { signer?: unknown }).signer
    const signer = typeof event.signer === 'string' ? event.signer
      : typeof dataSigner === 'string' ? dataSigner
      : null
    const sigB64 = typeof event.signature === 'string' ? event.signature : null

    let verdict: SignatureVerdict
    if (sigB64 === null) verdict = 'unsigned'
    else if (signer === null) verdict = 'unknown_signer'
    else {
      const pubKeyB64 = lookupPublicKey(root, signer)
      verdict = pubKeyB64 === null
        ? 'unknown_signer'
        : verifySignature(canonicalEventBytes(event), sigB64, pubKeyB64) ? 'valid' : 'invalid'
    }

    const sigResult: SignatureResult = { index, month, event_id: event.engram_id || '(checkpoint)', verdict, signer }
    result.signatures!.push(sigResult)
    if (verdict === 'invalid') {
      result.breaks.push({
        month, index, event_id: sigResult.event_id,
        reason: 'signature_invalid',
        expected: 'valid Ed25519 signature',
        actual: `invalid signature by ${signer ?? '(unknown)'}`,
      })
    }
  }
}

/** Verify the store's history chain from raw JSONL lines (refuses malformed lines except a torn final line; never verifies an unreadable store). */
export function verifyChain(root: string, options?: VerifyChainOptions): ChainVerifyOutcome {
  const verifySignatures = options?.verifySignatures === true
  const scan = scanHistoryFiles(root)
  if (!scan.ok) return scan.outcome
  const { scanned, torn_tail } = scan

  const result: ChainVerifyResult = {
    ok: true,
    chain_head: null,
    total_events: scanned.length,
    verified_events: 0,
    unprotected_legacy: null,
    breaks: [],
    removals: scanned.filter(s => REMOVALS[s.event.event] !== undefined).map(({ month, index, event }) => ({
      kind: REMOVALS[event.event]!,
      engram_ids: Array.isArray(event.data?.engram_ids) ? event.data.engram_ids.filter((x): x is string => typeof x === 'string') : [],
      at: event.timestamp, by: event.actor?.asserted_by ?? null, reason: event.reason ?? null, month, index,
    })),
    forks: [],
    checkpoints_checked: 0,
    torn_tail: null,
    signatures: verifySignatures ? [] : null,
    store_changed_since_checkpoint: null,
  }

  // Unchained legacy events are reported as an unprotected range, never as an error and never as verified.
  const legacyIdx = scanned.map((s, i) => (s.event.hash === undefined ? i : -1)).filter(i => i >= 0)
  if (legacyIdx.length > 0) {
    result.unprotected_legacy = { from: legacyIdx[0], to: legacyIdx[legacyIdx.length - 1], count: legacyIdx.length }
  }

  const { byHash, prevClaims, sawFirstChained } = verifyEventLinks(scanned, result)
  if (scanned.length > 0 && !sawFirstChained) {
    return { status: 'cannot_verify', reason: 'no event in this history carries a hash, so there is no chain to verify' }
  }

  verifyDanglingForksAndCheckpoints(scanned, byHash, prevClaims, result)
  const attestError = verifyStoreAttestation(root, scanned, result)
  if (attestError) return attestError

  result.torn_tail = torn_tail
  if (verifySignatures) verifyCheckpointSignatures(root, scanned, result)

  result.ok = result.breaks.length === 0 && result.forks.length === 0
  return { status: result.ok ? 'verified' : 'broken', result }
}

/** Canonical JSON hash of parsed `engrams.yaml`, or null when absent or cannot be computed. */
export function hashStoreFile(engramsPath: string): string | null {
  try {
    return hashEngramsFile(engramsPath)
  } catch {
    return null
  }
}
