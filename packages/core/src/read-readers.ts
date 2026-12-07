/** Reading a memory's `readers` field: one reading for what is served and for what may leave. A leaf, so both can import it. */
import type { Readers } from './readers.js'

export const isStringList = (v: unknown): v is readonly string[] => Array.isArray(v) && v.every(x => typeof x === 'string')

/**
 * The readers of a memory, or `null` when the field cannot be read. Only a
 * missing field means "everyone in the scope": a null, a wrong shape, an
 * unknown mode or a list that is not text is unreadable, because the absence
 * of this field is its most permissive value.
 */
export function readReaders(value: unknown): Readers | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const r = value as { mode?: unknown; principals?: unknown; roles?: unknown }
  if (r.mode !== 'author' && r.mode !== 'named' && r.mode !== 'scope') return null
  if (r.principals !== undefined && !isStringList(r.principals)) return null
  if (r.roles !== undefined && !isStringList(r.roles)) return null
  return value as Readers
}
