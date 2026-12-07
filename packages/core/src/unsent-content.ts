/**
 * What a memory says that a request to a team server does not carry. The server
 * would hold the memory without it, so the original is not retired for that.
 * Compared with the request itself: a content field added later counts until
 * `buildWireBody` sends it.
 */
import { withoutExtensionSlots } from './extensions/slots.js'
import { contentHash } from './outbox-write.js'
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

function unsent(engram: Engram): Record<string, unknown> {
  const sent = JSON.parse(buildWireBody(engram)) as Record<string, unknown>
  const { structured_data, ...row } = withoutExtensionSlots(engram) as Engram & { structured_data?: Record<string, unknown> }
  const content = Object.entries(row).filter(([k]) => !NOT_CONTENT.has(k))
  const structured = Object.entries(structured_data ?? {}).filter(([k]) => !k.startsWith('_') && k !== 'kind')
  return Object.fromEntries([...content, ...structured].filter(([k, v]) => !k.startsWith('_') && !(k in sent) && says(v)))
}

/** The names of the parts a request would leave out. Extension slots are not among them: those stay here by design. */
export const unsentContent = (engram: Engram): string[] => Object.keys(unsent(engram))

/** Everything a move has to preserve, sent or not. */
export const movedContent = (engram: Engram): string => `${contentHash(engram)}:${JSON.stringify(unsent(engram))}`
