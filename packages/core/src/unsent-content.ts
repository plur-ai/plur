/**
 * What a memory says that a request to a team server does not carry. The server
 * would hold the memory without it, so the original is not retired for that.
 * Compared with the request itself: a content field added later counts until
 * `buildWireBody` sends it.
 */
import { withoutExtensionSlots } from './extensions/slots.js'
import { contentHash } from './outbox-write.js'
import { stableJson } from './plur/helpers.js'
import type { Engram } from './schemas/engram.js'
import { buildWireBody } from './store/remote-store.js'

/**
 * Not content: PLUR's own state, labels every memory has, what is derived from the statement (its polarity,
 * summary and entities), links by ids of this machine, and fields the request carries in another form.
 */
const NOT_CONTENT: ReadonlySet<string> = new Set([
  'id', 'status', 'visibility', 'readers', 'created_at', 'updated_at', 'locked_at', 'content_hash', 'pack', 'abstract', 'derived_from',
  'knowledge_type', 'activation', 'associations', 'relations', 'temporal', 'feedback_signals', 'usage', 'exchange', 'sources', 'episode_ids',
  'source_patterns', 'previous_version_ref', 'pinned_tier', 'server_id', 'polarity', 'summary', 'entities', 'episodic',
])
/** Text, or a list or record with something in it. Counters and flags are not content. */
const says = (v: unknown): boolean => typeof v === 'string' ? v.trim() !== '' : typeof v === 'object' && v !== null && Object.keys(v).length > 0

/** Custom structured-data fields also carry numeric thresholds and boolean flags as content. */
const saysStructured = (v: unknown): boolean =>
  typeof v === 'number' || typeof v === 'boolean' || says(v)

const BUILTIN_STRUCTURED_KEYS: ReadonlySet<string> = new Set(['body', 'outcome'])

function unsent(engram: Engram): Record<string, unknown> {
  const sent = JSON.parse(buildWireBody(engram)) as Record<string, unknown>
  const { structured_data, ...row } = withoutExtensionSlots(engram) as Engram & { structured_data?: Record<string, unknown> }
  const content = Object.entries(row)
    .filter(([k, v]) => !NOT_CONTENT.has(k) && !k.startsWith('_') && !(k in sent) && says(v))
  const structured = Object.entries(structured_data ?? {})
    .filter(([k, v]) => !k.startsWith('_') && k !== 'kind' && saysStructured(v))
    .map(([k, v]): [string, unknown] => [BUILTIN_STRUCTURED_KEYS.has(k) ? k : `structured_data.${k}`, v])
  return Object.fromEntries([...content, ...structured])
}

/** The names of the parts a request would leave out. Extension slots are not among them: those stay here by design. */
export const unsentContent = (engram: Engram): string[] => Object.keys(unsent(engram))

/** Everything a move has to preserve, sent or not. */
export const movedContent = (engram: Engram): string => `${contentHash(engram)}:${JSON.stringify(unsent(engram))}`

/** Where it belongs, how it is found, how firm it is, and who said it: two memories that differ only here say the same. */
const LABELS: ReadonlySet<string> = new Set([
  'statement', 'scope', 'scope_source', 'type', 'domain', 'tags', 'pinned', 'commitment', 'locked_reason', 'supersedes',
  'source', 'provenance', 'attribution', 'claim_class', 'valid_from', 'valid_until',
])

/**
 * Parts of `engram` that `there`, a memory with the same statement, does not
 * have: lost if it stood in for this one. The validity window has to be the same.
 */
export function lacksContent(there: Engram, engram: Engram): string[] {
  const all = (e: Engram): Record<string, unknown> => ({ ...JSON.parse(buildWireBody(e)) as Record<string, unknown>, ...unsent(e) })
  const text = (v: unknown): string => typeof v === 'string' ? v.trim() : stableJson(v) ?? ''
  const mine = all(engram), theirs = all(there)
  return [
    ...Object.keys(mine).filter(k =>
      !LABELS.has(k)
      && (k.startsWith('structured_data.') ? saysStructured(mine[k]) : says(mine[k]))
      && text(mine[k]) !== text(theirs[k]),
    ),
    ...['valid_from', 'valid_until'].filter(k => (mine[k] ?? null) !== (theirs[k] ?? null)),
  ]
}
