import type { Engram, MetaField } from '@plur-ai/core'

/** The extension's slot: `structured_data['plur-meta']`, where it keeps the meta field of what it saves. */
export const META_SLOT = 'plur-meta'

/**
 * A meta field as the plur-meta extension keeps it. An extension may not
 * retire a memory, so it records a retirement in its slot.
 */
export type MetaRecord = MetaField & { status?: 'active' | 'retired'; retired_at?: string }

/**
 * The meta field of a memory: the plur-meta slot once it has been written,
 * else the legacy `structured_data.meta` (META- memories saved before 0.26).
 * Every reader of a meta field goes through this, so they agree on one field.
 */
export function metaFieldOf(engram: Engram): MetaRecord | undefined {
  const data = engram.structured_data as Record<string, unknown> | undefined
  const slot = data?.[META_SLOT]
  if (slot && typeof slot === 'object') return slot as MetaRecord
  const legacy = data?.meta
  if (legacy && typeof legacy === 'object') return legacy as MetaRecord
  return undefined
}

/** Whether a memory is a meta memory: a legacy META- id or a meta field. */
export function isMetaEngram(engram: Engram): boolean {
  return engram.id.startsWith('META-') || metaFieldOf(engram) !== undefined
}
