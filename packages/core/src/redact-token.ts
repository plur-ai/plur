/**
 * Remove a known secret from text about to be shown, in every fixed encoding a server may
 * echo it in: raw; percent-encoded (encodeURIComponent and encodeURI, either hex case);
 * JSON-escaped; base64 with and without padding; base64url.
 * Not covered: a prefix or fragment of the token, or its base64 at an offset in a larger blob.
 */
const REDACTED = '[redacted]'

/** The longest key taken for a server; none issues a longer one, and header limits are near it. */
export const MAX_TOKEN_CHARS = 8 * 1024

/** `s` with its percent-escapes in upper case. Same length. */
const upperEscapes = (s: string): string => s.replace(/%[0-9a-f]{2}/gi, m => m.toUpperCase())

/** A lone surrogate has no percent-encoding. */
const encoded = (encode: (s: string) => string, token: string): string => {
  try { return encode(token) } catch { return '' }
}

export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Every encoding of `token` this module removes, longest first. */
export function tokenForms(token: string): string[] {
  if (!token) return []
  const b64 = Buffer.from(token, 'utf8').toString('base64')
  const forms = new Set<string>([
    token,
    encoded(encodeURIComponent, token),
    encoded(encodeURI, token),
    JSON.stringify(token).slice(1, -1),
    b64,
    b64.replace(/=+$/, ''),
    Buffer.from(token, 'utf8').toString('base64url'),
  ])
  return [...forms].filter(f => f.length > 0).sort((a, b) => b.length - a.length)
}

/**
 * `text` with every form of `token` replaced by `[redacted]`. Plain string
 * search: a pattern built from a long token fails, with the token in the error.
 */
export function redactToken(text: string, token: string): string {
  let out = String(text)
  for (const form of tokenForms(token)) {
    // Percent-escapes are case-insensitive in hex; everything else is exact.
    const wanted = upperEscapes(form)
    const searched = upperEscapes(out)
    let from = 0
    let next = ''
    for (let at = searched.indexOf(wanted); at !== -1; at = searched.indexOf(wanted, from)) {
      next += out.slice(from, at) + REDACTED
      from = at + wanted.length
    }
    out = next + out.slice(from)
  }
  return out
}

/** True when `text` carries any form of `token`. */
export function containsToken(text: string, token: string): boolean {
  return Boolean(token) && redactToken(text, token) !== String(text)
}

/** Deep copy of `value` with every string passed through {@link redactToken}. */
export function redactTokenDeep<T>(value: T, token: string): T {
  if (typeof value === 'string') return redactToken(value, token) as unknown as T
  if (Array.isArray(value)) return value.map(v => redactTokenDeep(v, token)) as unknown as T
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redactTokenDeep(v, token)]),
    ) as T
  }
  return value
}
