/**
 * Chain verification for the history log: prev/hash linkage and checkpoints.
 * - Detects every edit that does NOT recompute the chain (tampered content,
 *   broken link, deleted event, fork, dangling `prev`), and an event left
 *   without a hash after the chain began (`unchained_after_chain`).
 * - A history in which no event carries a hash has no chain: `cannot_verify`.
 * - Cannot detect a full recompute from the log alone; checkpoints pin a
 *   `chain_head` a rewrite cannot reproduce (`checkpoint_head_missing`).
 * - The result is never a bare bool: it names each break, fork and unprotected
 *   legacy range, and refusal is its own outcome
 *   (docs/design/failure-must-be-distinguishable.md).
 */
import * as fs from 'node:fs'
import { join } from 'node:path'
import { computeEventHash, hashEngramsFile, attestStore, canonicalEventBytes, listHistoryMonths, storeBucketOf, STORE_BUCKETS, type HistoryEvent } from './history.js'
import { lookupPublicKey, verifySignature } from './actor-keys.js'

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
  /**
   * Unchained events carrying no hash/prev, wherever they appear in the log.
   * Before the first chained event they are plain legacy. After it they are an
   * `unchained_after_chain` break unless a later checkpoint accepts them.
   */
  unprotected_legacy: { from: number; to: number; count: number } | null
  breaks:             ChainBreak[]
  /** Every recorded removal, oldest first. Content questions about these records cannot be answered from the store. */
  removals:           RecordedRemoval[]
  forks:              ChainFork[]
  checkpoints_checked: number
  /**
   * An incomplete final line in the newest month file, if present.
   *
   * Reported rather than refused: it is a write that was still in flight (or a
   * writer that crashed mid-flush), so the chain up to it is intact and the
   * honest answer is "verified, and one append was in progress", not "cannot
   * verify".
   */
  torn_tail: { month: string; line: number } | null
  /**
   * Per-checkpoint signature results. Populated only when
   * `verifyChain` is called with `{ verifySignatures: true }`.
   * null means signatures were not checked.
   */
  signatures: SignatureResult[] | null
  /**
   * The store's content differs from what the newest checkpoint attested, and
   * history records changes after that checkpoint that explain it (a learn, an
   * edit, a retire). Ordinary use since the last checkpoint: reported, never
   * a break. null when the store matches, or there is no checkpoint. A
   * difference that history does NOT explain is a `store_hash_mismatch` break.
   */
  store_changed_since_checkpoint?: { month: string; index: number; events_since: number } | null
}

export type ChainVerifyOutcome =
  | { status: 'verified'; result: ChainVerifyResult }
  | { status: 'broken';   result: ChainVerifyResult }
  | { status: 'cannot_verify'; reason: string; month?: string; line?: number }

interface Scanned { month: string; index: number; event: HistoryEvent }

/**
 * Every engram id a history event names: its own, and any id-shaped string
 * anywhere in its data, so event writers and verify share no field list that
 * could drift. Ids from sync pulls of stores with free-form ids are named in
 * `data.engram_ids`, read here verbatim.
 */
function eventEngramIds(ev: HistoryEvent): string[] {
  const out: string[] = []
  if (typeof ev.engram_id === 'string' && ev.engram_id) out.push(ev.engram_id)
  const d = (ev.data ?? {}) as Record<string, unknown>
  // Fields that name an engram are read verbatim, whatever the id's shape
  // (rekeys and server ids need not look like ENG-…).
  for (const key of ID_FIELDS) {
    const v = d[key]
    if (typeof v === 'string') out.push(v)
    else if (Array.isArray(v)) for (const x of v) if (typeof x === 'string') out.push(x)
  }
  // Anywhere else, only a value that IS an id counts, never an id mentioned
  // inside free text such as a statement preview or a reason, which would let
  // an event about one memory excuse an edit to another.
  const walk = (v: unknown, depth: number): void => {
    if (depth > 6) return
    if (typeof v === 'string') { if (WHOLE_ENGRAM_ID.test(v)) out.push(v) }
    else if (Array.isArray(v)) for (const x of v) walk(x, depth + 1)
    else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x, depth + 1)
  }
  walk(d, 0)
  return out
}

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

/**
 * Claims key for an event with no predecessor.
 *
 * Not a hash, and cannot be mistaken for one: every real key is 64 hex
 * characters. Genesis events must share a key so that two of them are visible
 * as a fork.
 */
const GENESIS_CLAIM = '(genesis)'

/** Options for `verifyChain`. */
export interface VerifyChainOptions {
  /**
   * When true, verify Ed25519 signatures on checkpoint events against the
   * store's `keys.yaml` registry. An unknown signer is a named
   * `unknown_signer` result, not a chain break. An invalid signature IS a
   * chain break (signature field reports it as `invalid`).
   * Default: false (chain-only verification).
   */
  verifySignatures?: boolean
}

/**
 * Verify the whole history chain for a store.
 *
 * Reads raw lines rather than going through `readHistory`, which silently
 * skips malformed lines. A verifier that skipped them would report a clean
 * chain over a file it could not fully read. A line that will not parse is a
 * refusal.
 */
export function verifyChain(root: string, options?: VerifyChainOptions): ChainVerifyOutcome {
  const verifySignatures = options?.verifySignatures === true
  const months = listHistoryMonths(root)
  const scanned: Scanned[] = []
  /** A torn final line in the newest month — an in-flight write, reported not refused. */
  let torn_tail: { month: string; line: number } | null = null

  let globalIndex = 0
  for (const month of months) {
    const filePath = join(root, 'history', `${month}.jsonl`)
    let content: string
    try {
      content = fs.readFileSync(filePath, 'utf8')
    } catch (err) {
      return { status: 'cannot_verify', reason: `could not read history file: ${(err as Error).message}`, month }
    }
    const lines = content.split('\n')
    // Index of the last non-empty line: a torn FINAL line is an in-flight
    // write, not corruption.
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
        // A writer that crashed, or one still flushing, leaves the file's LAST
        // line incomplete. That is an in-flight write, and refusing on it would
        // make every concurrent append a spurious "cannot verify".
        // A malformed line ANYWHERE ELSE cannot be explained that way and is
        // real corruption.
        if (i === lastContentLine && month === months[months.length - 1]) {
          torn_tail = { month, line: i + 1 }
          continue
        }
        return {
          status: 'cannot_verify',
          reason: `could not parse history line as JSON: ${(err as Error).message}`,
          month,
          line: i + 1,
        }
      }
      if (event === null || typeof event !== 'object' || Array.isArray(event)) {
        return { status: 'cannot_verify', reason: 'history line is not an event object', month, line: i + 1 }
      }
      scanned.push({ month, index: globalIndex++, event })
    }
  }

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

  // Unchained events carry neither hash nor prev: an "unprotected legacy
  // range", reported wherever they appear and never silently upgraded.
  //
  // Before the first chained event they are a store's pre-chain history. After
  // it they are a break (see the loop): an older PLUR writing to this store
  // produces them, and so does an edit that deletes the hash fields, and the
  // log cannot say which.
  const legacyIdx = scanned.map((s, i) => (s.event.hash === undefined ? i : -1)).filter(i => i >= 0)
  if (legacyIdx.length > 0) {
    result.unprotected_legacy = {
      from: legacyIdx[0],
      to: legacyIdx[legacyIdx.length - 1],
      count: legacyIdx.length,
    }
  }

  const byHash = new Map<string, Scanned>()
  const prevClaims = new Map<string, Scanned[]>()
  let expectedPrev: string | null = null
  let sawFirstChained = false
  // The chained event before a run of declared gaps. A writer that timed out
  // on the lock appends its gap event unlocked, possibly after the lock holder
  // read the tail but before it wrote, so the holder's event links to the
  // event BEFORE the gap, correctly. The gap itself stays a `declared_gap`
  // break; the holder's link is not a mismatch.
  let beforeGap: string | null | undefined
  // Every chained event so far claimed no predecessor. Only then is a null
  // prev a genesis claim (two writers racing on an empty store: a fork); after
  // a real link it is a declared gap, not a second genesis.
  let allGenesisSoFar = true
  // Events with no hash seen after the first chained one: every one so far,
  // and those no checkpoint has accepted yet.
  let unchainedAfterChain = 0
  let unaccepted: Scanned[] = []

  // Every event, in order. Unchained ones are skipped inside the loop because
  // they can appear anywhere.
  for (let k = 0; k < scanned.length; k++) {
    const { month, index, event } = scanned[k]
    const id = event.engram_id || `(${event.event})`

    // An unchained event is never a hash or link failure, and it does NOT
    // advance `expectedPrev`: the next chained event's predecessor is the last
    // CHAINED event, because that is what appendHistory's tail-seek would have
    // found. When the tail-seek instead returned null the next event carries
    // prev:null, which is reported as a declared_gap.
    //
    // After the chain began it is collected, and reported once below unless a
    // checkpoint accepts it.
    if (event.hash === undefined) {
      if (sawFirstChained) { unchainedAfterChain++; unaccepted.push(scanned[k]) }
      continue
    }

    const recorded = event.hash
    const recomputed = computeEventHash(event)
    if (recomputed !== recorded) {
      result.breaks.push({
        month, index, event_id: id, reason: 'hash_mismatch',
        expected: recorded, actual: recomputed,
      })
      // Keep walking: the caller wants every break, not just the first.
    } else {
      result.verified_events++
    }

    const prev = event.prev ?? null
    const linksPastGap = prev !== null && beforeGap !== undefined && prev === beforeGap
    if (sawFirstChained && prev !== expectedPrev && !linksPastGap) {
      // A null prev mid-chain is what appendHistory writes when it cannot take
      // the chain lock: a declared gap, not tampering. It gets its own reason
      // code so an operator can tell a concurrency artifact from an edit;
      // `prev_mismatch` is the reason a rewritten link produces.
      result.breaks.push({
        month, index, event_id: id,
        reason: prev === null ? 'declared_gap' : 'prev_mismatch',
        expected: expectedPrev, actual: prev,
      })
    }

    // Genesis is a claim too: two concurrent writers on an empty store both
    // take the gap path and both write `prev: null`, which must be reported as
    // a fork. Keyed under a sentinel that cannot collide with a hash (hashes
    // are 64 hex characters).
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
      // The owner's acceptance (`plur checkpoint --accept-unchained`) names how
      // many unhashed events precede it. Only that exact count is accepted, so
      // one slipped in later, before or after the checkpoint, is still a break.
      const accepts = (event.data as { accepts_unchained?: unknown } | undefined)?.accepts_unchained
      if (recomputed === recorded && typeof accepts === 'number' && accepts === unchainedAfterChain) unaccepted = []
    }
  }

  // Nothing carries a hash: there is no chain, so nothing was verified. This is
  // also what a history looks like after every hash field is deleted.
  if (scanned.length > 0 && !sawFirstChained) {
    return { status: 'cannot_verify', reason: 'no event in this history carries a hash, so there is no chain to verify' }
  }

  // One break for the whole run, at its first event: a store that an older
  // PLUR wrote to can hold hundreds of these.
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

  // A prev that names a hash no event in the log carries. Distinct from
  // prev_mismatch: the link is not merely to the wrong place, it is to nothing.
  for (const [prev, claims] of prevClaims) {
    if (prev === GENESIS_CLAIM) continue // genesis names no predecessor by design
    if (byHash.has(prev)) continue
    for (const c of claims) {
      result.breaks.push({
        month: c.month, index: c.index,
        event_id: c.event.engram_id || `(${c.event.event})`,
        reason: 'dangling_prev', expected: 'an event with this hash', actual: prev,
      })
    }
  }

  // Two events claiming one predecessor. Its own outcome, not tamper: it is
  // what concurrent writers produce, and the fix is different.
  for (const [prev, claims] of prevClaims) {
    if (claims.length < 2) continue
    result.forks.push({
      // Reported as null rather than the sentinel: the consumer's contract is
      // "the predecessor these events claim", and for genesis that is nothing.
      prev: prev === GENESIS_CLAIM ? null : prev,
      claimed_by: claims.map(c => ({
        month: c.month, index: c.index,
        event_id: c.event.engram_id || `(${c.event.event})`,
        hash: c.event.hash!,
      })),
    })
  }

  // Checkpoints pin a head. If the chain no longer contains it, everything
  // below that checkpoint was rewritten: the one rewrite the linkage checks
  // above cannot see.
  for (const { month, index, event } of scanned) {
    if (event.event !== 'checkpoint') continue
    const head = (event.data as { chain_head?: unknown } | undefined)?.chain_head
    if (typeof head !== 'string') continue
    if (byHash.has(head)) continue
    result.breaks.push({
      month, index, event_id: `(checkpoint)`, reason: 'checkpoint_head_missing',
      expected: head, actual: null,
    })
  }

  // The checkpoint attests the STORE: a store whose engrams.yaml was replaced
  // wholesale, with the chain untouched, must not verify. Compare the NEWEST
  // checkpoint only: older ones attest older states and are expected to differ.
  //
  // The store hash attests content only (attestStore), so recalls and
  // feedback never move it. A difference is then either a change history
  // records after the checkpoint (ordinary use, reported in
  // `store_changed_since_checkpoint`) or one it does not, which is an edit
  // made outside PLUR.
  const newestIdx = scanned.map(s => s.event.event).lastIndexOf('checkpoint')
  const newestCheckpoint = newestIdx >= 0 ? scanned[newestIdx] : undefined
  if (newestCheckpoint) {
    const data = (newestCheckpoint.event.data ?? {}) as { store_hash?: unknown; engram_count?: unknown; store_buckets?: unknown }
    const attested = data.store_hash
    if (typeof attested === 'string') {
      const engramsPath = join(root, 'engrams.yaml')
      let actual: string | null
      let actualBuckets: string[] | null = null
      if (!fs.existsSync(engramsPath)) {
        // Absent is a real state only when the checkpoint attested nothing.
        actual = null
      } else {
        try {
          const now = attestStore(engramsPath)
          actual = now.store_hash
          actualBuckets = now.store_buckets
        } catch (err) {
          // Never "verified" over a store that cannot be read.
          return { status: 'cannot_verify', reason: `could not read the store the newest checkpoint attests: ${(err as Error).message}` }
        }
      }
      const attestedCount = typeof data.engram_count === 'number' ? data.engram_count : 1
      const differs = actual === null ? attestedCount > 0 : actual !== attested
      if (differs) {
        const after = scanned.slice(newestIdx + 1).filter(s => CONTENT_EVENTS.has(s.event.event))
        const since = after.length
        // Localise the difference: every group whose fingerprint moved must
        // hold a memory that history names as changed since the checkpoint.
        // Checkpoints written without groups fall back to "any recorded change
        // explains it".
        const attestedBuckets = Array.isArray(data.store_buckets) && data.store_buckets.length === STORE_BUCKETS ? data.store_buckets as string[] : null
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
            month: newestCheckpoint.month,
            index: newestCheckpoint.index,
            event_id: '(checkpoint)',
            reason: 'store_hash_mismatch',
            expected: attested,
            actual,
          })
        }
      }
    }
  }

  result.torn_tail = torn_tail

  // Signature verification. Performed AFTER chain verification so a
  // caller that only wants chain integrity can skip the key-registry read.
  //
  // An unknown signer is a named `unknown_signer` result, not a chain break:
  // the chain itself is intact, we just cannot verify the external attestation.
  // An invalid signature IS a named failure in `signatures`, and also registers
  // as a break so the exit code signals actionable failure.
  if (verifySignatures) {
    for (const { month, index, event } of scanned) {
      if (event.event !== 'checkpoint') continue
      // signer and signature are top-level HistoryEvent fields (excluded from
      // canonical bytes). Older checkpoints stored signer in event.data, so
      // fall back to that.
      const dataSigner = (event.data as { signer?: unknown }).signer
      const signer = typeof event.signer === 'string' ? event.signer
        : typeof dataSigner === 'string' ? dataSigner
        : null
      const sigB64 = typeof event.signature === 'string' ? event.signature : null

      let verdict: SignatureVerdict
      if (sigB64 === null) {
        verdict = 'unsigned'
      } else if (signer === null) {
        // Signature present but no signer field: treat as unknown.
        verdict = 'unknown_signer'
      } else {
        const pubKeyB64 = lookupPublicKey(root, signer)
        if (pubKeyB64 === null) {
          verdict = 'unknown_signer'
        } else {
          // Verify the signature over the canonical bytes: the event as it was
          // before `hash` and `signature` were added. canonicalEventBytes already
          // excludes both.
          const canonical = canonicalEventBytes(event)
          verdict = verifySignature(canonical, sigB64, pubKeyB64) ? 'valid' : 'invalid'
        }
      }

      const sigResult: SignatureResult = {
        index, month,
        event_id: event.engram_id || '(checkpoint)',
        verdict, signer,
      }
      result.signatures!.push(sigResult)

      // An invalid signature is a break: the checkpoint can no longer be trusted
      // as an external attestation. Unknown signer is NOT a break: it may just
      // mean the key was not registered on this machine yet.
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

  // A torn tail does not make the chain broken: everything before it verified.
  result.ok = result.breaks.length === 0 && result.forks.length === 0
  return { status: result.ok ? 'verified' : 'broken', result }
}

/**
 * The store's CANONICAL hash (canonical JSON of the parsed document — the
 * digest a checkpoint records; raw bytes vary by platform), or null when it
 * cannot be computed. An absent store is not a verification failure.
 *
 * @param engramsPath - absolute path to engrams.yaml.
 * @returns the canonical store hash, or null when absent or unparseable.
 */
export function hashStoreFile(engramsPath: string): string | null {
  try {
    return hashEngramsFile(engramsPath)
  } catch {
    return null
  }
}
