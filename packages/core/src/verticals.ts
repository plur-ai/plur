/**
 * Open Engram Standard v2.1 validators and bounded JSON helpers:
 *  - `verticals`: top-level namespaced extension bags (`^[a-z][a-z0-9_-]{1,31}$`)
 *  - `epistemic`: explicit epistemic status (`untested` | `inconclusive` | `confirmed` | `falsified`)
 *  - `reconsider_when`: explicit trigger conditions under which a claim should be re-evaluated
 *  - Shared bounded plain-JSON sanitizer and structural equality helper.
 */
import {
  EpistemicSchema,
  MeasuredUnderSchema,
  VERTICAL_NAMESPACE_RE,
  type Epistemic,
  type MeasuredUnder,
  type Verticals,
} from './schemas/engram.js'

/** Maximum UTF-8 byte size of a single JSON-serialized vertical namespace object. */
export const MAX_VERTICAL_NAMESPACE_BYTES = 8 * 1024

/** Maximum number of vertical namespaces on one engram. */
export const MAX_VERTICAL_NAMESPACES = 16

/** Maximum aggregate UTF-8 byte size of a top-level `verticals` bag. */
export const MAX_VERTICALS_TOTAL_BYTES = 32 * 1024

/** Maximum nesting depth of a vertical namespace or custom `structured_data` value. */
export const MAX_JSON_EXTENSION_DEPTH = 16

/** Maximum number of `reconsider_when` conditions on one engram. */
export const MAX_RECONSIDER_WHEN_ITEMS = 20

/** Maximum character length of a single `reconsider_when` trigger string. */
export const MAX_RECONSIDER_WHEN_ITEM_CHARS = 400

/** Maximum number of `contraindications` conditions on one engram. */
export const MAX_CONTRAINDICATIONS_ITEMS = 20

/** Maximum character length of a single `contraindications` item string. */
export const MAX_CONTRAINDICATION_CHARS = 400

/** Maximum number of `evidence_refs` or `contradictory_refs` pointers on an `epistemic` block. */
export const MAX_EPISTEMIC_REFS = 32

/** Maximum character length of a single epistemic reference string. */
export const MAX_EPISTEMIC_REF_CHARS = 300

/** Maximum number of dimensions on a `measured_under` block. */
export const MAX_MEASURED_UNDER_KEYS = 24

/** Maximum character length of a single `measured_under` dimension key or value. */
export const MAX_MEASURED_UNDER_VALUE_CHARS = 400

/** Keys forbidden at any nesting depth to prevent prototype pollution. */
export const FORBIDDEN_NESTED_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

function sanitizeJsonObject(
  value: Record<string, unknown>,
  label: string,
  maxDepth: number,
  onError: (msg: string) => Error,
  depth: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue
    if (FORBIDDEN_NESTED_KEYS.has(k)) throw onError(`${label} contains forbidden key "${k}"`)
    out[k] = sanitizeBoundedJsonValue(v, `${label}.${k}`, maxDepth, onError, depth + 1)
  }
  return out
}

/**
 * Validate and deep-clone a bounded JSON-safe value.
 * Throws via `onError` on functions, symbols, bigints, non-finite numbers,
 * forbidden nested keys, or excessive depth.
 */
export function sanitizeBoundedJsonValue(
  value: unknown,
  label: string,
  maxDepth: number = MAX_JSON_EXTENSION_DEPTH,
  onError: (msg: string) => Error = msg => new TypeError(msg),
  depth = 0,
): unknown {
  if (depth > maxDepth) throw onError(`${label} exceeds maximum nesting depth of ${maxDepth}`)
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw onError(`${label} contains a non-finite number`)
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item, i) =>
      sanitizeBoundedJsonValue(item === undefined ? null : item, `${label}[${i}]`, maxDepth, onError, depth + 1),
    )
  }
  if (typeof value === 'object') {
    return sanitizeJsonObject(value as Record<string, unknown>, label, maxDepth, onError, depth)
  }
  throw onError(`${label} must be JSON-serializable (got ${typeof value})`)
}

function validateVerticalNamespace(ns: string, payload: unknown): Record<string, unknown> {
  if (FORBIDDEN_NESTED_KEYS.has(ns) || !VERTICAL_NAMESPACE_RE.test(ns)) {
    throw new TypeError(`verticals: invalid namespace "${ns}"; must match ${VERTICAL_NAMESPACE_RE.source}`)
  }
  if (!isPlainRecord(payload)) throw new TypeError(`verticals.${ns}: must be a plain object`)
  const clean = sanitizeBoundedJsonValue(payload, `verticals.${ns}`, MAX_JSON_EXTENSION_DEPTH) as Record<string, unknown>
  const bytes = Buffer.byteLength(JSON.stringify(clean), 'utf8')
  if (bytes > MAX_VERTICAL_NAMESPACE_BYTES) {
    throw new TypeError(`verticals.${ns}: serialized payload is ${bytes} bytes; limit is ${MAX_VERTICAL_NAMESPACE_BYTES} bytes`)
  }
  return clean
}

/** Validate a top-level `verticals` bag; returns a clean clone or `undefined`. */
export function validateVerticals(raw: unknown): Verticals | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isPlainRecord(raw)) throw new TypeError('verticals: must be a plain object mapping namespace -> object')
  const entries = Object.entries(raw).filter(([, payload]) => payload !== undefined)
  if (entries.length > MAX_VERTICAL_NAMESPACES) {
    throw new TypeError(`verticals: at most ${MAX_VERTICAL_NAMESPACES} namespaces allowed (got ${entries.length})`)
  }
  const out: Verticals = {}
  for (const [ns, payload] of entries) {
    out[ns] = validateVerticalNamespace(ns, payload)
  }
  if (Object.keys(out).length === 0) return undefined
  const totalBytes = Buffer.byteLength(JSON.stringify(out), 'utf8')
  if (totalBytes > MAX_VERTICALS_TOTAL_BYTES) {
    throw new TypeError(`verticals: total serialized size is ${totalBytes} bytes; limit is ${MAX_VERTICALS_TOTAL_BYTES} bytes`)
  }
  return out
}

function trimBoundedRefList(xs: string[] | undefined, field: string): string[] | undefined {
  if (!xs) return undefined
  if (xs.length > MAX_EPISTEMIC_REFS) {
    throw new TypeError(`epistemic.${field}: at most ${MAX_EPISTEMIC_REFS} refs allowed (got ${xs.length})`)
  }
  const cleaned: string[] = []
  for (let i = 0; i < xs.length; i++) {
    const trimmed = xs[i].trim()
    if (!trimmed) continue
    if (trimmed.length > MAX_EPISTEMIC_REF_CHARS) {
      throw new TypeError(`epistemic.${field}[${i}]: exceeds ${MAX_EPISTEMIC_REF_CHARS} characters`)
    }
    cleaned.push(trimmed)
  }
  return cleaned.length > 0 ? cleaned : undefined
}

/** Validate a top-level `epistemic` block; returns a clean clone or `undefined`. */
export function validateEpistemic(raw: unknown): Epistemic | undefined {
  if (raw === undefined || raw === null) return undefined
  const parsed = EpistemicSchema.safeParse(raw)
  if (!parsed.success) {
    const issues = parsed.error.issues.map(i => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')
    throw new TypeError(`epistemic: invalid value — ${issues}`)
  }
  const { status, failure_cause, evidence_refs, contradictory_refs } = parsed.data
  const evidence = trimBoundedRefList(evidence_refs, 'evidence_refs')
  const contradictory = trimBoundedRefList(contradictory_refs, 'contradictory_refs')
  return {
    status,
    ...(failure_cause ? { failure_cause } : {}),
    ...(evidence ? { evidence_refs: evidence } : {}),
    ...(contradictory ? { contradictory_refs: contradictory } : {}),
  }
}

function validateMeasuredUnderEntry(k: string, v: unknown): string {
  if (FORBIDDEN_NESTED_KEYS.has(k) || k.length === 0 || k.length > 64) {
    throw new TypeError(`invalid dimension key "${k}"`)
  }
  if (typeof v !== 'string') throw new TypeError(`${k}: expected string, got ${typeof v}`)
  if (v.length > MAX_MEASURED_UNDER_VALUE_CHARS) {
    throw new TypeError(`${k}: exceeds ${MAX_MEASURED_UNDER_VALUE_CHARS} characters`)
  }
  return v
}

/** Validate a `measured_under` record: plain string-only dimensions, bounded count/length, no prototype keys. */
export function validateMeasuredUnder(raw: unknown): MeasuredUnder | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isPlainRecord(raw)) throw new TypeError('must be a plain object mapping dimension -> string')
  const entries = Object.entries(raw).filter(([, v]) => v !== undefined)
  if (entries.length > MAX_MEASURED_UNDER_KEYS) {
    throw new TypeError(`at most ${MAX_MEASURED_UNDER_KEYS} dimensions allowed (got ${entries.length})`)
  }
  const clean: Record<string, string> = {}
  for (const [k, v] of entries) clean[k] = validateMeasuredUnderEntry(k, v)
  const parsed = MeasuredUnderSchema.safeParse(clean)
  if (!parsed.success) {
    throw new TypeError(parsed.error.issues.map(i => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; '))
  }
  return parsed.data
}

function cleanBoundedItem(item: unknown, index: number, field: string, maxChars: number): string | null {
  if (typeof item !== 'string') throw new TypeError(`${field}[${index}]: must be a string`)
  const trimmed = item.trim()
  if (!trimmed) return null
  if (trimmed.length > maxChars) {
    throw new TypeError(`${field}[${index}]: exceeds ${maxChars} characters`)
  }
  return trimmed
}

function validateBoundedStringList(
  raw: unknown,
  field: string,
  maxItems: number,
  maxChars: number,
): string[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) throw new TypeError(`${field}: must be an array of strings`)
  if (raw.length > maxItems) {
    throw new TypeError(`${field}: at most ${maxItems} conditions allowed`)
  }
  const out = raw
    .map((item, idx) => cleanBoundedItem(item, idx, field, maxChars))
    .filter((s): s is string => s !== null)
  return out.length > 0 ? out : undefined
}

/** Validate top-level `reconsider_when` conditions; returns a clean array or `undefined`. */
export function validateReconsiderWhen(raw: unknown): string[] | undefined {
  return validateBoundedStringList(raw, 'reconsider_when', MAX_RECONSIDER_WHEN_ITEMS, MAX_RECONSIDER_WHEN_ITEM_CHARS)
}

/** Validate top-level `contraindications` conditions; returns a clean array or `undefined`. */
export function validateContraindications(raw: unknown): string[] | undefined {
  return validateBoundedStringList(raw, 'contraindications', MAX_CONTRAINDICATIONS_ITEMS, MAX_CONTRAINDICATION_CHARS)
}

function deepRecordEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const ka = Object.keys(a).filter(k => a[k] !== undefined)
  const kb = Object.keys(b).filter(k => b[k] !== undefined)
  if (ka.length !== kb.length) return false
  return ka.every(k => Object.prototype.hasOwnProperty.call(b, k) && deepJsonEqual(a[k], b[k]))
}

const isNonNullObject = (v: unknown): v is object =>
  typeof v === 'object' && v !== null

function deepArrayEqual(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((v, i) => deepJsonEqual(v, b[i]))
}

/** Order-independent structural equality for JSON values. */
export function deepJsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (!isNonNullObject(a) || !isNonNullObject(b)) return false
  const aArr = Array.isArray(a)
  if (aArr !== Array.isArray(b)) return false
  return aArr
    ? deepArrayEqual(a as readonly unknown[], b as readonly unknown[])
    : deepRecordEqual(a as Record<string, unknown>, b as Record<string, unknown>)
}
