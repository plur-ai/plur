/**
 * Remote store response reading, schema-drift row salvage, reshaping,
 * and bounded page loading for `/api/v1/engrams`.
 */
import { isPlainObject } from '../canonical-json.js'
import { z } from 'zod'
import { ActivationSchema, type Engram } from '../schemas/engram.js'
import {
  validateEpistemic,
  validateMeasuredUnder,
  validateReconsiderWhen,
  validateVerticals,
} from '../verticals.js'
import { logger } from '../logger.js'
import { normalizeEngramInput } from '../normalize-engram.js'
import { isScopeWithin } from '../scope-util.js'
import { authenticatedFetch, RemoteConfigurationError, RemoteRequestError, safeOrigin } from './authenticated-fetch.js'
import {
  clearRemoteHostDown, markRemoteHostDown, outOfScopeMessage, remoteHostDownRemainingMs,
} from './remote-errors.js'

/**
 * Lenient validation for semi-trusted remote rows: optional fields may be omitted,
 * but security-relevant fields are type-checked and broken rows rejected, so a
 * malicious remote cannot inject type-confused data into the injection pool.
 * `.passthrough()` keeps unmodeled fields. Exported so remote-recall.ts validates
 * /api/v1/recall rows through the SAME schema — one trust boundary.
 */
const validOrNullish = <T>(fn: (raw: unknown) => T) =>
  z.unknown().transform((v, ctx) => {
    if (v === undefined || v === null) return v
    try { return fn(v) } catch {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'invalid metadata field' })
      return z.NEVER
    }
  }).optional()

export const RemoteRowSchema = z.object({
  id: z.string().regex(/^(ENG|ABS|META)-[A-Za-z0-9-]+$/),
  scope: z.string().min(1),
  status: z.enum(['active', 'dormant', 'retired', 'candidate']),
  statement: z.string().min(1),
  type: z.enum(['behavioral', 'terminological', 'procedural', 'architectural']).optional(),
  pinned: z.boolean().optional(),
  commitment: z.enum(['exploring', 'leaning', 'decided', 'locked', 'draft']).optional(),
  visibility: z.enum(['private', 'public', 'template']).optional(),
  confidence_score: z.number().nullish(),
  rationale: z.string().nullish(),
  summary: z.string().nullish(),
  domain: z.string().nullish(),
  contraindications: z.array(z.string()).nullish(),
  epistemic: validOrNullish(validateEpistemic),
  verticals: validOrNullish(validateVerticals),
  reconsider_when: validOrNullish(validateReconsiderWhen),
  measured_under: validOrNullish(validateMeasuredUnder),
}).passthrough()

/** Timeout for each page fetch inside load() when a degraded network never delivers headers. */
export const LOAD_FETCH_TIMEOUT_MS = 30_000

/**
 * Fields whose ABSENCE is more permissive than any present value, so salvage must
 * never strip them (that would turn a fail-closed check into fail-open):
 *   - `visibility`: the pack-export privacy gate; an unvalidated row must DROP.
 *   - `pinned`: stripping silently un-pins a team engram.
 *   - `commitment`: stripping turns a draft into an approved memory.
 */
const NEVER_STRIP = new Set(['visibility', 'pinned', 'commitment'])

/** Per-process dedupe for salvage warnings: one line per (store, field-set), on BOTH read paths. */
const warnedSalvages = new Set<string>()

/** Remote store response byte caps (a page, any other response). */
export const MAX_REMOTE_PAGE_BYTES = 4 * 1024 * 1024
export const MAX_REMOTE_STORE_RESPONSE_BYTES = 1024 * 1024

/**
 * Read a response body as text, refusing it (null) once it passes `cap`
 * bytes: an oversized content-length is refused before reading, and a stream
 * is counted and cancelled at the cap, so the excess is never buffered.
 * Shared by this store and the recall client (remote-recall.ts).
 */
export async function readBodyCapped(res: Response, cap: number): Promise<string | null> {
  const len = res.headers?.get('content-length')
  if (len && parseInt(len, 10) > cap) return null
  const body = (res as { body?: { getReader?: () => { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> } } }).body
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader()
    const chunks: Buffer[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        total += value.byteLength
        if (total > cap) {
          try { await reader.cancel() } catch { /* already dead */ }
          return null
        }
        chunks.push(Buffer.from(value))
      }
    }
    return Buffer.concat(chunks).toString('utf8')
  }
  const text = await res.text()
  return Buffer.byteLength(text, 'utf8') > cap ? null : text
}

/** {@link readBodyCapped} parsed as JSON (undefined when unparseable); a test double without a body stream uses its json(). */
export async function readJsonCapped(res: Response, cap: number): Promise<{ json: unknown } | null> {
  if (typeof (res as { body?: { getReader?: unknown } | null }).body?.getReader !== 'function') return { json: await res.json().catch(() => undefined) }
  const text = await readBodyCapped(res, cap)
  if (text === null) return null
  try { return { json: JSON.parse(text) } } catch { return { json: undefined } }
}

/** A server-assigned engram id this client accepts. */
export function isServerId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 128 && /^[\w:./-]+$/.test(id)
}

/** The machine-readable part of an error body: parsed whole, not from the shortened display text. */
export function errorBodyFields(raw: string | null): { code?: string; errorId?: string } {
  let body: unknown
  try { body = JSON.parse(raw ?? '') } catch { return {} }
  if (!isPlainObject(body)) return {}
  return {
    ...(typeof body.error === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(body.error) ? { code: body.error } : {}),
    ...(isServerId(body.id) ? { errorId: body.id } : {}),
  }
}

/**
 * Top-level `_`-prefixed keys are LOADER bookkeeping, never server data.
 * Stripped here at the shared trust boundary so loaders' own stamps are the
 * only markers a remote row can carry.
 */
function withoutLoaderMarkers(candidate: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(candidate)) if (!k.startsWith('_')) out[k] = v
  return out
}

const optString = (o: Record<string, unknown>, k: string): boolean => o[k] === undefined || typeof o[k] === 'string'

/** Nested fields of a remote row whose items downstream code iterates as strings. */
const STRING_ARRAY_FIELDS = ['tags', 'contraindications', 'source_patterns', 'episode_ids', 'reconsider_when'] as const

/** Nested fields whose items downstream code dereferences, with the shape each item must have. */
const OBJECT_ARRAY_FIELDS: Record<string, (item: Record<string, unknown>) => boolean> = {
  knowledge_anchors: a => typeof a.path === 'string' && optString(a, 'snippet') && optString(a, 'relevance') && optString(a, 'snippet_extracted_at'),
  entities: e => typeof e.name === 'string' && optString(e, 'type') && optString(e, 'uri'),
  associations: a => typeof a.target === 'string' && typeof a.target_type === 'string' && typeof a.type === 'string' && typeof a.strength === 'number',
  sources: s => typeof s.scope === 'string',
}

/** Nested fields downstream code reads as objects. */
const OBJECT_FIELDS = [
  'relations', 'feedback_signals', 'structured_data', 'temporal', 'dual_coding', 'provenance', 'attribution',
  'knowledge_type', 'usage', 'episodic', 'exchange', 'insight', 'measured_under', 'verticals', 'epistemic',
  'previous_version_ref',
] as const

/**
 * Normalise the nested shape of a remote row so malformed nested items or
 * non-iterable values cannot throw in downstream recall/injection code.
 * Returns a new object; the input is not mutated.
 */
function normalizeRemoteRowShape(candidate: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...candidate }
  for (const k of STRING_ARRAY_FIELDS) {
    if (!(k in out) || out[k] === undefined) continue
    if (Array.isArray(out[k])) out[k] = (out[k] as unknown[]).filter(v => typeof v === 'string')
    else if (out[k] !== null) delete out[k]
  }
  for (const [k, valid] of Object.entries(OBJECT_ARRAY_FIELDS)) {
    if (!(k in out) || out[k] === undefined) continue
    if (Array.isArray(out[k])) out[k] = (out[k] as unknown[]).filter(v => isPlainObject(v) && valid(v))
    else delete out[k]
  }
  for (const k of OBJECT_FIELDS) {
    if (!(k in out) || out[k] === undefined) continue
    if (!isPlainObject(out[k])) { delete out[k]; continue }
    if (k === 'relations') {
      const rel: Record<string, unknown> = {}
      for (const [rk, rv] of Object.entries(out[k] as Record<string, unknown>)) {
        if (Array.isArray(rv)) rel[rk] = rv.filter(v => typeof v === 'string')
      }
      out[k] = rel
    }
  }
  return out
}

/** Can the row's replacement link be read? A malformed one must drop the row. */
function replacementLinkReadable(candidate: Record<string, unknown>): boolean {
  const relations = candidate.relations
  if (relations === undefined || relations === null) return true
  if (!isPlainObject(relations)) return false
  const links = relations.superseded_by
  return links === undefined || links === null || (Array.isArray(links) && links.every(v => typeof v === 'string'))
}

/**
 * A server keeps the validity window FLAT in row data (valid_from /
 * valid_until), while every local consumer reads the nested `temporal` block.
 * Map flat → nested so a remote window drives local expiry, on the cached and
 * the live leg alike. Nested values win; only text is mapped. Changes `row`.
 */
export function nestValidity(row: Record<string, unknown>, createdAt?: unknown): void {
  const nested = isPlainObject(row.temporal) ? row.temporal : {}
  const from = typeof row.valid_from === 'string' && typeof nested.valid_from !== 'string' ? row.valid_from : undefined
  const until = typeof row.valid_until === 'string' && typeof nested.valid_until !== 'string' ? row.valid_until : undefined
  if (from === undefined && until === undefined) return
  row.temporal = {
    ...nested,
    learned_at: typeof nested.learned_at === 'string' ? nested.learned_at
      : typeof createdAt === 'string' ? createdAt
      : new Date().toISOString(),
    ...(from !== undefined ? { valid_from: from } : {}),
    ...(until !== undefined ? { valid_until: until } : {}),
  }
}

/**
 * Validate a remote row against RemoteRowSchema, salvaging schema drift: on failure
 * strip exactly the top-level fields the issues name and re-parse ONCE, so an older
 * or newer server's drifted value does not hide the whole engram. A missing required
 * field still fails. Returns null if unusable. Shared by RemoteStore.reshape and
 * remote-recall's processHostRows.
 */
export function salvageRemoteRow(
  rawCandidate: Record<string, unknown>,
  logContext?: { url: string; rowId?: unknown },
): { data: Record<string, unknown>; salvagedFields: string[] } | null {
  if (!replacementLinkReadable(rawCandidate)) return null
  const candidate = normalizeRemoteRowShape(withoutLoaderMarkers(rawCandidate))
  if (candidate.commitment === null) delete candidate.commitment
  const first = RemoteRowSchema.safeParse(candidate)
  if (first.success) return { data: first.data as Record<string, unknown>, salvagedFields: [] }
  const failing = [...new Set(first.error.issues.map(i => String(i.path[0] ?? '')).filter(Boolean))]
  if (failing.length === 0) return null
  if (failing.some(key => NEVER_STRIP.has(key))) return null // fail closed — see NEVER_STRIP
  const slim: Record<string, unknown> = { ...candidate }
  for (const key of failing) delete slim[key]
  const second = RemoteRowSchema.safeParse(slim)
  if (!second.success) return null
  const salvagedFields = failing.sort()
  if (logContext) {
    const dedupeKey = `${logContext.url}|${salvagedFields.join(',')}`
    if (!warnedSalvages.has(dedupeKey)) {
      warnedSalvages.add(dedupeKey)
      const safeId = String(logContext.rowId ?? '').replace(/[^\w:./-]/g, '?').slice(0, 64)
      logger.warning(
        `[plur:remote-store] ${safeOrigin(logContext.url)} serves engrams with drifted field(s) [${salvagedFields.join(',')}] this client ` +
        `cannot validate (first seen id="${safeId}") — keeping the engrams WITHOUT those fields. ` +
        `The server and client schemas need reconciling; recall is degraded, not blind.`,
      )
    }
  }
  return { data: second.data as Record<string, unknown>, salvagedFields }
}

/**
 * Reshape a DB row {id, scope, status, data} into an Engram and validate it.
 * Authoritative columns (id/scope/status) win over anything in `data`. Returns
 * null (and logs) for malformed rows so callers can drop them.
 */
export function reshapeRemoteRow(
  url: string,
  raw: { id?: unknown; scope?: unknown; status?: unknown; data?: unknown; created_at?: unknown },
): Engram | null {
  const d = raw.data && typeof raw.data === 'object' ? raw.data as Record<string, unknown> : {}
  const candidate = normalizeEngramInput({ ...d, id: raw.id, scope: raw.scope, status: raw.status })
  const salvaged = salvageRemoteRow(candidate as Record<string, unknown>, { url, rowId: raw.id })
  if (!salvaged) {
    const reparse = RemoteRowSchema.safeParse(candidate)
    const why = reparse.success ? 'unknown' : reparse.error.issues
      .map(i => `${i.path.join('.') || '(root)'}: ${i.code}`).join('; ')
    const safeId = String(raw.id ?? '').replace(/[^\w:./-]/g, '?').slice(0, 64)
    logger.warning(`[plur:remote-store] ${safeOrigin(url)} returned a malformed engram (id="${safeId}") — dropped: ${why}`)
    return null
  }
  const out = salvaged.data
  nestValidity(out, raw.created_at)
  if (!Array.isArray(out.tags) || !(out.tags as unknown[]).every(t => typeof t === 'string')) out.tags = []
  if (!ActivationSchema.safeParse(out.activation).success) {
    out.activation = {
      retrieval_strength: 0.7,
      storage_strength: 1.0,
      frequency: 0,
      last_accessed: (typeof raw.created_at === 'string' ? raw.created_at : new Date().toISOString()).slice(0, 10),
    }
  }
  return out as unknown as Engram
}

type PageFetchOutcome =
  | { kind: 'rows'; rows: unknown[]; total: number }
  | { kind: 'empty-complete' }
  | { kind: 'stop' }

async function fetchRemotePage(params: {
  url: string
  apiBase: string
  scope: string
  headers: Record<string, string>
  limit: number
  offset: number
}): Promise<PageFetchOutcome> {
  const { url, apiBase, scope, headers, limit, offset } = params
  const u = `${apiBase}/engrams?scope=${encodeURIComponent(scope)}&limit=${limit}&offset=${offset}`
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), LOAD_FETCH_TIMEOUT_MS)
  try {
    let r: Response
    try {
      r = await authenticatedFetch(u, { headers, signal: ctrl.signal })
    } catch (err) {
      if (err instanceof RemoteConfigurationError || err instanceof RemoteRequestError) {
        logger.warning(`[plur:remote-store] ${scope}: ${err.message}`)
        return { kind: 'stop' }
      }
      markRemoteHostDown(url)
      const msg = (err as Error).name === 'AbortError'
        ? `page fetch timed out after ${LOAD_FETCH_TIMEOUT_MS}ms`
        : (err as Error).message
      console.error(`[plur:remote-store] ${safeOrigin(url)} load page failed: ${msg}`)
      return { kind: 'stop' }
    }
    clearRemoteHostDown(url)
    if (!r.ok) {
      if (r.status === 403 || r.status === 404) return { kind: 'empty-complete' }
      if (r.status >= 500) console.error(`[plur:remote-store] ${safeOrigin(url)} returned ${r.status} loading scope ${scope}`)
      return { kind: 'stop' }
    }
    // Once the host answers, HTTP errors or unreadable/stalled bodies never trip the host-down breaker.
    let body: unknown
    try {
      const capped = await readJsonCapped(r, MAX_REMOTE_PAGE_BYTES)
      if (capped === null) {
        console.error(`[plur:remote-store] ${safeOrigin(url)} returned a page over ${MAX_REMOTE_PAGE_BYTES} bytes loading scope ${scope}; refused`)
        return { kind: 'stop' }
      }
      if (capped.json === undefined) throw new Error('unparseable page')
      body = capped.json
    } catch {
      const why = ctrl.signal.aborted
        ? `a page body that stalled past ${LOAD_FETCH_TIMEOUT_MS}ms`
        : 'an unreadable (non-JSON) page body'
      console.error(`[plur:remote-store] ${safeOrigin(url)} returned ${why} loading scope ${scope}`)
      return { kind: 'stop' }
    }
    const page = body as { rows?: unknown; total_count?: unknown } | null
    if (!page || typeof page !== 'object' || !Array.isArray(page.rows)) {
      console.error(`[plur:remote-store] ${safeOrigin(url)} returned a malformed page (no rows array) loading scope ${scope}`)
      return { kind: 'stop' }
    }
    if (page.rows.length > limit) {
      console.error(`[plur:remote-store] ${safeOrigin(url)} returned a malformed page (${page.rows.length} rows, limit ${limit}) loading scope ${scope}`)
      return { kind: 'stop' }
    }
    return { kind: 'rows', rows: page.rows, total: typeof page.total_count === 'number' ? page.total_count : Infinity }
  } finally {
    clearTimeout(t)
  }
}

/**
 * Page through `/api/v1/engrams` for one scope, bounded by `maxPages` and
 * `MAX_REMOTE_PAGE_BYTES`. Returns whether pagination completed cleanly.
 */
export async function loadRemotePages(params: {
  url: string
  apiBase: string
  scope: string
  headers: () => Record<string, string>
}): Promise<{ engrams: Engram[]; complete: boolean }> {
  const { url, apiBase, scope, headers } = params
  const all: Engram[] = []
  let outOfScope = 0
  let offset = 0
  const limit = 200
  const maxPages = 50
  // Only cache a complete pagination run; an interrupted run never replaces a prior good cache.
  let paginationComplete = false
  for (let i = 0; i < maxPages; i++) {
    if (remoteHostDownRemainingMs(url) > 0) break
    const outcome = await fetchRemotePage({ url, apiBase, scope, headers: headers(), limit, offset })
    if (outcome.kind === 'empty-complete') {
      paginationComplete = true
      break
    }
    if (outcome.kind === 'stop') break
    for (const row of outcome.rows) {
      const e = row && typeof row === 'object' ? reshapeRemoteRow(url, row as Record<string, unknown>) : null
      if (e && e.scope !== 'global' && !isScopeWithin(e.scope, scope)) outOfScope++
      else if (e) all.push(e)
    }
    if (all.length >= outcome.total || outcome.rows.length < limit) {
      paginationComplete = true
      break
    }
    offset += limit
  }
  if (outOfScope > 0) logger.warning(outOfScopeMessage(url, outOfScope))
  return { engrams: all, complete: paginationComplete }
}
