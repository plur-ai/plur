/** A forgotten memory as a lookup by id may show it: what it was and what became of it, not what it said. */
import type { Engram } from './schemas/engram.js'

export const FORGOTTEN_TEXT = '(forgotten memory: text withheld)'

/** Fields that hold ids, dates, states and counts. Everything else can carry text. */
const FACTS = [
  'id', 'version', 'status', 'consolidated', 'type', 'scope', 'visibility', 'temporal', 'activation', 'feedback_signals', 'knowledge_type', 'relations',
  'pack', 'polarity', 'content_hash', 'commitment', 'locked_at', 'created_at', 'updated_at', 'write_count', 'injection_count', 'recurrence_count',
  'derivation_count', 'derived_from', 'engram_version', 'episode_ids', 'pinned', 'pinned_tier', 'pinned_priority', 'claim_class',
  '_originalId', '_storeScope', '_fromRemoteStore', '_pack',
] as const

export function withoutText(engram: Engram): Engram {
  const row = engram as unknown as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const field of FACTS) if (row[field] !== undefined) out[field] = row[field]
  return { ...out, statement: FORGOTTEN_TEXT, tags: [], associations: [], knowledge_anchors: [] } as unknown as Engram
}
