/** An object with keys: not null, not a list. No imports here, so any module can use it. */
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}
