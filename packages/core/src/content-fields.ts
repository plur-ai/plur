/**
 * What the leak guard scans, defined once so write-time and engram-side scans cannot drift apart:
 *  - The write-time HARD scan (`detectSecrets`) covers every `LearnContext` field classified `content` below; the
 *    compiler checks the table against the interface, so a missing row is a type error.
 *  - Engram-side scans do not enumerate: `engramContentFields` serialises everything except the statement (scanned
 *    separately) and PLUR's `_`-prefixed `structured_data` keys.
 * `test/leak-surface.test.ts` checks both engram constructors with a canary per content field.
 */
import { EXTENSION_SLOT_KEY } from './extensions/slots.js'
import type { LearnContext } from './types.js'
import type { Engram } from './schemas/engram.js'

/**
 * The text fields of a memory that are rendered into a prompt. One list, read
 * by the write gate (which normalises them) and by the pack loader (which
 * collapses their line breaks).
 */
export const RENDERED_FIELDS = ['statement', 'rationale', 'source', 'summary', 'domain'] as const

/**
 * How the write-time guard treats each `LearnContext` field.
 *
 *   'content' — caller-supplied text that lands on the engram; scanned.
 *   'control' — an enumerated or structural value (a scope, a type, a date,
 *               a flag, a session key that is never persisted); not text.
 *
 * `satisfies Record<keyof LearnContext, …>` is what makes this a single
 * definition: a key missing from this object, or one that is not on the
 * interface, fails `tsc`.
 */
export const LEARN_CONTEXT_FIELD_ROLES = {
  type: 'control',
  scope: 'control',
  visibility: 'control',
  // Names of people and roles.
  readers: 'content',
  commitment: 'control',
  memory_class: 'control',
  pinned: 'control',
  // Pinned two-tier model: an enum and a validated integer, not text.
  pin_tier: 'control',
  pinned_priority: 'control',
  // Who is writing (D2): an enum, never persisted.
  actor: 'control',
  valid_from: 'control',
  valid_until: 'control',
  session: 'control',
  // Persisted in sources[].session_id, so it is text on the engram.
  session_id: 'content',
  domain: 'content',
  source: 'content',
  tags: 'content',
  rationale: 'content',
  knowledge_anchors: 'content',
  dual_coding: 'content',
  abstract: 'content',
  derived_from: 'content',
  locked_reason: 'content',
  // Becomes `provenance.origin` (`session:<id>`) — free text on the engram.
  session_episode_id: 'content',
  supersedes: 'content',
  // A flag (the duplicate checker's supersede skips a locked target), not text.
  supersedes_unless_locked: 'control',
  // Selects whether an exact restatement reinforces (D8); never persisted.
  reinforce_exact_default: 'control',
  // Engram ids written to `relations.related` (batch never-overwrite link).
  related: 'content',
  measured_under: 'content',
  // Who said it, what kind of claim it is, and the licence, which lands in
  // `provenance.license`.
  attribution: 'content',
  claim_class: 'content',
  license: 'content',
  // W10: the structured body (and its kind/outcome labels) lands in
  // `structured_data` and is indexed — caller text, so scanned.
  structured_data: 'content',
  // For extensions; not stored.
  hints: 'control',
} as const satisfies Record<keyof LearnContext, 'content' | 'control'>

/** The `LearnContext` keys the write-time hard scan reads. */
export const LEARN_CONTENT_FIELDS = (Object.keys(LEARN_CONTEXT_FIELD_ROLES) as Array<keyof LearnContext>)
  .filter(k => LEARN_CONTEXT_FIELD_ROLES[k] === 'content')

/**
 * The caller-supplied text of a write, for the hard secret scan.
 *
 * Returns undefined when the context carries no content field, so a
 * statement-only write scans exactly the statement.
 */
export function learnContextContent(context: LearnContext | undefined): Record<string, unknown> | undefined {
  if (!context) return undefined
  const out: Record<string, unknown> = {}
  for (const key of LEARN_CONTENT_FIELDS) {
    const value = (context as Record<string, unknown>)[key]
    if (value != null) out[key] = value
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * The `structured_data` keys PLUR writes for itself. System-generated, never
 * user content, and `_outbox.target_url` legitimately carries the very host
 * topology the infra detector flags (`http://127.0.0.1:<port>`), so these are
 * left out of every scan. Enumerated rather than matched by the `_` prefix:
 * a prefix rule exempts a key nobody has written yet, and a caller who can
 * set `structured_data` on an update could name one.
 */
export const PLUR_BOOKKEEPING_KEYS: ReadonlySet<string> = new Set([
  '_outbox', '_routed', '_demoted', '_rescoped_from', '_expiry_extracted',
  // The queued "retire on remote" entry (server id + target url/scope).
  '_retireRemote',
  // What a move to a team scope sent and was not answered for.
  '_moving',
  // The names of the memory's extension slots (extensions/slots.ts).
  EXTENSION_SLOT_KEY,
  // Both of them, when they belong to another machine's queue.
  '_queuedElsewhere',
  // A team save that waits here for review: queued when it is approved.
  '_awaitsReview',
])

/** `structured_data` with PLUR's own bookkeeping removed, or undefined if nothing else is in it. */
export function userStructuredData(sd: unknown): unknown {
  if (sd == null) return undefined
  if (typeof sd !== 'object' || Array.isArray(sd)) return sd
  const user: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(sd as Record<string, unknown>)) {
    if (!PLUR_BOOKKEEPING_KEYS.has(k)) user[k] = v
  }
  return Object.keys(user).length > 0 ? user : undefined
}

/**
 * Everything on an engram that a scan should read, apart from the statement.
 *
 * Serialised, not enumerated: every field present on the engram is included,
 * so a new field cannot be missed. The one exclusion is `PLUR_BOOKKEEPING_KEYS`
 * in `structured_data`, above. Scanning those would falsely demote every
 * remote-origin or auto-routed engram on update.
 *
 * Returns undefined when nothing but the statement is present, so a caller's
 * scan text stays statement-only in that case.
 */
export function engramContentFields(engram: Engram): Record<string, unknown> | undefined {
  const fields: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(engram as Record<string, unknown>)) {
    if (k === 'statement' || v == null) continue
    if (k === 'structured_data') {
      const user = userStructuredData(v)
      if (user !== undefined) fields.structured_data = user
      continue
    }
    fields[k] = v
  }
  return Object.keys(fields).length > 0 ? fields : undefined
}
