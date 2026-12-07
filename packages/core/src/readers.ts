/**
 * Who may read a memory inside its scope (#2020).
 *
 * `visibility` says whether a memory leaves this machine; `readers` says which
 * people it is given to. The serving rule enforces it on every read. On a
 * local store that is a filter, not a lock: whoever can open the store's files
 * reads everything. No team server enforces readers yet, so a memory that
 * names them is not sent to one, to a shared repository or into a pack.
 */
import { z } from 'zod'
import type { Engram } from './schemas/engram.js'
import { ATTRIBUTION_UNIDENTIFIED, ReadersSchema } from './schemas/engram.js'
import { readReaders } from './read-readers.js'

export type Readers = z.infer<typeof ReadersSchema>

/** Does this memory keep anyone in its scope out? A value that cannot be read, by the serving rule's own reading, counts as yes. */
export function hasRestrictedReaders(engram: { readers?: unknown } | null | undefined): boolean {
  return engram?.readers !== undefined && readReaders(engram.readers)?.mode !== 'scope'
}

/** Why such a memory was not sent, in the words every surface uses. */
export const READERS_STAY_REASON = 'it names its readers, and no team server can keep others out yet'

/**
 * The readers to store for a save, or undefined for everyone in the scope.
 * The author can always read what they wrote. Throws when nobody could.
 */
export function readersForSave(readers: unknown, author: string | undefined): Readers | undefined {
  if (readers === undefined || readers === null) return undefined
  const parsed = ReadersSchema.safeParse(readers)
  if (!parsed.success) throw new TypeError('readers must be { mode: "author" }, { mode: "scope" } or { mode: "named", principals, roles }')
  const { mode, principals = [], roles = [] } = parsed.data
  const known = author !== undefined && author !== ATTRIBUTION_UNIDENTIFIED ? author : undefined
  if (mode === 'scope') return undefined
  if (mode === 'author') {
    if (!known) throw new Error('A memory only its author may read needs an author: set an identity (plur identity set <name>) or name who says it.')
    return { mode }
  }
  if (principals.length === 0 && roles.length === 0) throw new TypeError('readers: name at least one of principals and roles')
  const people = [...new Set([...principals, ...(known ? [known] : [])])].sort()
  return { mode, ...(people.length > 0 ? { principals: people } : {}), ...(roles.length > 0 ? { roles: [...new Set(roles)].sort() } : {}) }
}

/** Two memories with the same key are for the same people; '' is everyone in the scope. */
export function readersKey(engram: Pick<Engram, 'readers' | 'attribution'>): string {
  if (!hasRestrictedReaders(engram)) return ''
  return JSON.stringify([engram.readers, engram.readers?.mode === 'author' ? engram.attribution?.asserted_by : null])
}

/** Readers as a person writes them: `author`, `scope`, or names separated by commas, a role as `role:driver`. */
export function parseReaders(text: string): Readers {
  const names = text.split(',').map(n => n.trim()).filter(Boolean)
  if (names.length === 1 && (names[0] === 'author' || names[0] === 'scope')) return { mode: names[0] }
  const roles = names.filter(n => n.startsWith('role:')).map(n => n.slice(5)).filter(Boolean)
  const principals = names.filter(n => !n.startsWith('role:'))
  return { mode: 'named', ...(principals.length > 0 ? { principals } : {}), ...(roles.length > 0 ? { roles } : {}) }
}

/** The same, written out: `ana, bob, role:driver`. Empty for a memory everyone in the scope may read. */
export function readersText(engram: { readers?: unknown; attribution?: { asserted_by?: unknown } | null }): string {
  if (!hasRestrictedReaders(engram)) return ''
  const r = (readReaders(engram.readers) ?? {}) as Partial<Readers>
  const names = r.mode === 'author' ? [String(engram.attribution?.asserted_by ?? 'its author')]
    : [...(r.principals ?? []), ...(r.roles ?? []).map(x => `role:${x}`)]
  return names.map(n => n.replace(/[\s[\]|]+/g, ' ')).join(', ')
}
