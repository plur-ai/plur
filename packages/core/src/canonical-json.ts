/** An object with keys: not null, not a list. No imports here, so any module can use it. */
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * Canonical JSON serialisation: object keys sorted recursively by UTF-16 code
 * unit order (JS default `.sort()`), honouring custom `toJSON()` before key
 * traversal just as `JSON.stringify` does.
 *
 * Shared across hash-chain history events, engram duplicate content comparison,
 * and folder-map round-trip checks so canonical bytes are identical everywhere.
 */
export function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep)
  }
  if (value !== null && typeof value === 'object') {
    // Honour toJSON BEFORE walking the object, exactly as JSON.stringify does.
    // Otherwise a value with custom serialisation (e.g. a Date) canonicalises
    // to `{}` while JSON.stringify writes it as an ISO string, so hashes
    // would cover bytes that are not the bytes on disk.
    const maybe = value as { toJSON?: (key?: string) => unknown }
    if (typeof maybe.toJSON === 'function') {
      return sortKeysDeep(maybe.toJSON())
    }
    const obj = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(obj).sort()) {
      sorted[key] = sortKeysDeep(obj[key])
    }
    return sorted
  }
  return value
}

/** Key-sorted compact JSON string (`'null'` for top-level `undefined`). */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value)) ?? 'null'
}
