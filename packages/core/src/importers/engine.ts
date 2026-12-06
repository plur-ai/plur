/**
 * Import engine — routes normalized ImportRecords through `plur.learn()` so every write gate applies (secrets,
 * sensitive-scope guard, routing). Imports NEVER raw-append to the store.
 * - Idempotent: a record learn() would dedup (asked via `plur.wouldDeduplicate` BEFORE learning) is reported as
 *   skipped and the existing engram is left untouched — a re-import is a retry, not new evidence.
 * - Conflicts use the tension scan's heuristic pre-filter against engrams that existed before the run; conflicted
 *   records are still imported, counted, and linked via relations.conflicts for `plur tensions --scan`.
 * - created_at → temporal.learned_at (ingested_at = now), last_accessed → activation.last_accessed; skipped
 *   records never overwrite existing temporal data.
 */
import type { Plur } from '../index.js'
import type { Engram } from '../schemas/engram.js'
import type { LearnContext } from '../types.js'
import { computeContentHash, isHashable } from '../content-hash.js'
import { learnContextContent } from '../content-fields.js'
import { scopesOverlap, domainSegmentsOverlap, subjectsOverlap } from '../tensions.js'
import { isSharedScope } from '../scope-util.js'
import type { ImportRecord, ImportRecordResult, MigrationReport } from './types.js'

export interface RunImportOptions {
  /** Source name for the report (generic | gp-engram | mem0 | ...). */
  from: string
  /** Input file path, echoed into the report. */
  path?: string
  /** Analyze and report without writing. */
  dryRun?: boolean
  /** Force every record into this scope (overrides record-level scopes). */
  scope?: string
  /** Source label for records that carry none (e.g. `import:mem0:memories.json`). */
  defaultSource?: string
  /** Who is importing (overhaul D2): pinned records follow `pinning.agents` unless `owner`. */
  actor?: 'owner' | 'agent'
}

/** Max conflict links recorded per imported record. */
const CONFLICT_CAP = 5

export async function runImport(plur: Plur, records: ImportRecord[], opts: RunImportOptions): Promise<MigrationReport> {
  const dryRun = opts.dryRun === true
  const now = new Date().toISOString()

  // Pre-existing view: dedup identity + conflict candidates. include_expired
  // for parity with learn()'s content-hash gate, which ignores temporal
  // validity — a plain list() would drop already-expired engrams and make the
  // engine misreport their duplicates as fresh imports (re-patching temporal
  // metadata on the existing engram along the way).
  const preExisting = await plur.list({ include_expired: true, include_replaced: true })
  const knownIds = new Set(preExisting.map(e => e.id))
  // Dry run only: earlier records of this file, keyed both by hash and by
  // (hash, scope). The store half of the dedup question goes to
  // `plur.wouldDeduplicate` (learn()'s own code: a shared-scope record is never
  // absorbed by another scope's engram). Which key a record is looked up by
  // follows `plur.dedupScopeFor`: scope-blind where learn() dedups across
  // scopes (YAML, non-shared scopes), (hash, scope) where it does not (a shared
  // scope, a delegating Postgres/PGLite store, a writable-remote scope) — so two
  // records of one file in different scopes are predicted as the real run
  // imports them.
  const hashToId = new Map<string, string>()
  const inFileKey = (hash: string, scope: string) => `${hash}\u0000${scope}`

  const results: ImportRecordResult[] = []
  let imported = 0
  let skipped = 0
  let conflicts = 0
  let errors = 0

  for(const record of records) {
    const raw = record.statement ?? ''
    if (typeof raw !== 'string' || raw.length === 0) {
      errors++
      results.push({ statement: '', action: 'error', error: 'empty statement' })
      continue
    }
    const scope = opts.scope ?? record.scope
    // One context for both modes: the dry run must scan and key exactly what
    // learn() will.
    let context: LearnContext
    try {
      context = importContext(record, scope, opts)
    } catch (err) {
      errors++
      results.push({ statement: raw.trim(), action: 'error', error: (err as Error).message })
      continue
    }

    // The write gate, asked the same way by the dry run and the real run, so
    // the dry run predicts the real run: the statement is normalised, and a
    // record learn() would refuse (empty after normalising, over the size
    // limit, a credential in the statement or in any content field such as
    // `source`) is an error with the gate's own reason. Both modes ask FIRST,
    // so the pre-learn dedup below cannot turn a refusal into a skip.
    const content = learnContextContent(context)
    const admission = plur.admitWrite({
      operation: 'import', caller: 'plur.import', statement: raw, fields: content,
      inferred: context.claim_class === 'inferred',
    })
    if (!admission.ok) {
      errors++
      results.push({ statement: raw.trim(), action: 'error', error: admission.reason })
      continue
    }
    const statement = admission.statement!
    if (admission.fields !== content) context = { ...context, ...(admission.fields as Partial<LearnContext>) }

    if (dryRun) {
      // Mirror learn() without writing.
    // learn() never dedups a statement that normalizes to nothing:
      // every such statement shares the empty-string hash. Predict "imported".
      if (isHashable(statement)) {
        const hash = computeContentHash(statement)
        // Against the store: ask learn()'s own dedup (`Plur.wouldDeduplicate`),
        // not a scope-blind hash map — on a delegating store (Postgres/PGLite)
        // learn() does not treat another scope's primary row as a duplicate.
        const existing = await plur.wouldDeduplicate(statement, context)
        if (existing !== null) {
          skipped++
          results.push({ statement, action: 'skipped', id: existing })
          continue
        }
        // Earlier records of THIS file (nothing was written for them).
        const plan = await plur.dedupScopeFor(statement, context)
        const key = plan.acrossScopes ? hash : inFileKey(hash, plan.scope)
        if (hashToId.has(key)) {
          skipped++
          results.push({ statement, action: 'skipped', id: hashToId.get(key) })
          continue
        }
        // in-file duplicates dedup against each other too
        hashToId.set(hash, '')
        hashToId.set(inFileKey(hash, plan.scope), '')
      }
      const conflictIds = findConflicts(statement, scope, record.domain, preExisting)
      imported++
      if (conflictIds.length > 0) conflicts++
      results.push({ statement, action: 'imported', ...(conflictIds.length > 0 ? { conflicts: conflictIds } : {}) })
      continue
    }

    try {
      // A record that already exists is a TRUE skip — asked before
      // learn(), so the existing engram is never touched (learn() on a hit
      // bumps write_count / appends a source / records recurrence).
      const existing = await plur.wouldDeduplicate(statement, context)
      if (existing !== null) {
        skipped++
        results.push({ statement, action: 'skipped', id: existing })
        continue
      }
      const engram = await plur.learn(statement, context)

      if (knownIds.has(engram.id)) {
        // Defensive: learn() still resolved to an existing engram (a write
        // landed between the check and learn()). Reported as skipped.
        skipped++
        results.push({ statement, action: 'skipped', id: engram.id })
        continue
      }
      knownIds.add(engram.id)

      const conflictIds = findConflicts(statement, scope, record.domain, preExisting)
      const patched = applyImportMetadata(engram, record, conflictIds, now)
      if (patched) await plur.updateEngram(patched, opts.actor ? { actor: opts.actor } : undefined)

      imported++
      if (conflictIds.length > 0) conflicts++
      results.push({ statement, action: 'imported', id: engram.id, ...(conflictIds.length > 0 ? { conflicts: conflictIds } : {}) })
    } catch (err) {
      errors++
      results.push({ statement, action: 'error', error: (err as Error).message })
    }
  }

  return {
    from: opts.from,
    ...(opts.path ? { path: opts.path } : {}),
    dry_run: dryRun,
    total: records.length,
    imported,
    skipped,
    conflicts,
    errors,
    records: results,
  }
}

/** The LearnContext a record is written with (shared by the dry and real runs). */
function importContext(record: ImportRecord, scope: string | undefined, opts: RunImportOptions): LearnContext {
  const context: LearnContext = {
    source: record.source ?? opts.defaultSource ?? `import:${opts.from}`,
  }
  if (record.type) context.type = record.type
  if (scope) context.scope = scope
  if (record.domain) context.domain = record.domain
  if (record.tags && record.tags.length > 0) context.tags = record.tags
  if (record.valid_from) context.valid_from = record.valid_from.slice(0, 10)
  if (record.valid_until) context.valid_until = record.valid_until.slice(0, 10)
  if (record.pinned) context.pinned = true
  if (record.visibility === 'private') context.visibility = 'private'
  if (opts.actor) context.actor = opts.actor
  return context
}

/**
 * Heuristic conflict candidates: the tension scan's non-LLM pre-filter
 * (tensions.ts getCandidatePairs stages) applied between one incoming record
 * and the pre-existing active engrams. The same text in another scope agrees
 * with the record, so it is no conflict (#1459).
 */
function findConflicts(statement: string, scope: string | undefined, domain: string | undefined, existing: Engram[]): string[] {
  const effScope = scope ?? 'global'
  const hash = isHashable(statement) ? computeContentHash(statement) : null
  const out: string[] = []
  for (const e of existing) {
    if (e.status !== 'active') continue
    if (!scopesOverlap(e.scope, effScope)) continue
    if (!domainSegmentsOverlap(e.domain, domain)) continue
    if (!subjectsOverlap(e.statement, statement)) continue
    if (hash !== null && computeContentHash(e.statement) === hash) continue
    out.push(e.id)
    if (out.length >= CONFLICT_CAP) break
  }
  return out
}

/**
 * Post-learn metadata the LearnContext cannot express: source-preserved
 * temporal anchors, confidence, and heuristic conflict links. Returns the
 * patched engram, or null when the record adds nothing.
 */
function applyImportMetadata(engram: Engram, record: ImportRecord, conflictIds: string[], now: string): Engram | null {
  let changed = false
  const out: Engram = { ...engram }

  if (record.created_at || record.last_accessed) {
    out.temporal = {
      learned_at: record.created_at ?? engram.temporal?.learned_at ?? now,
      ...(engram.temporal?.valid_from ? { valid_from: engram.temporal.valid_from } : {}),
      ...(engram.temporal?.valid_until ? { valid_until: engram.temporal.valid_until } : {}),
      ingested_at: now,
    }
    const lastAccessed = record.last_accessed ?? record.created_at ?? now
    out.activation = { ...engram.activation, last_accessed: lastAccessed.slice(0, 10) }
    changed = true
  }

  if (record.confidence !== undefined) {
    const conf = Math.min(10, Math.max(1, Math.round(1 + record.confidence * 9)))
    out.episodic = {
      emotional_weight: engram.episodic?.emotional_weight ?? 5,
      confidence: conf,
      ...(engram.episodic?.trigger_context ? { trigger_context: engram.episodic.trigger_context } : {}),
      ...(engram.episodic?.journal_ref ? { journal_ref: engram.episodic.journal_ref } : {}),
    }
    changed = true
  }

  if (conflictIds.length > 0) {
    out.relations = {
      broader: engram.relations?.broader ?? [],
      narrower: engram.relations?.narrower ?? [],
      related: engram.relations?.related ?? [],
      conflicts: [...new Set([...(engram.relations?.conflicts ?? []), ...conflictIds])],
      // Preserve intentional-update edges when merging conflict ids
      supersedes: engram.relations?.supersedes ?? [],
      superseded_by: engram.relations?.superseded_by ?? [],
    }
    changed = true
  }

  return changed ? out : null
}
