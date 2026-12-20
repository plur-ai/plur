import { isPlainObject } from '../canonical-json.js'
import { staysHere } from '../may-leave.js'
import { createHash } from 'crypto'
import type { Engram } from '../schemas/engram.js'
import { logger } from '../logger.js'
import { internalMetaOf } from '../internal-meta.js'
import type { ScopeSource } from '../scope-routing.js'
import { redactToken } from '../redact-token.js'
import { authenticatedFetch, RemoteConfigurationError, RemoteRequestError, safeOrigin } from './authenticated-fetch.js'
import {
  assertMaySend, clearRemoteHostDown, DraftNotAcceptedError, FileStoreEngramNotSentError,
  isFileStoreRow, markRemoteHostDown, normalizeEndpointUrl, outOfScopeMessage,
  PrivateEngramNotSentError, RemoteAbortedError, RemoteHttpError, remoteHostDownRemainingMs,
  RemoteProtocolError, RemoteTimeoutError, sanitiseResponseBody, TOKEN_ENV_UNSET_RE,
  TokenEnvUnsetError, tokenEnvUnsetDetail, tokenEnvUnsetFix, tokenEnvUnsetMessage,
  _resetRemoteHostBreaker,
} from './remote-errors.js'
import {
  DRAFT_CAPABILITY, FEEDBACK_SOURCE_CAPABILITY, isSafeHost, parseMeResponse, type MeResponse,
} from './remote-me.js'
import {
  errorBodyFields, isServerId, LOAD_FETCH_TIMEOUT_MS, loadRemotePages, MAX_REMOTE_PAGE_BYTES,
  MAX_REMOTE_STORE_RESPONSE_BYTES, nestValidity, readBodyCapped, readJsonCapped,
  RemoteRowSchema, reshapeRemoteRow, salvageRemoteRow,
} from './remote-pagination.js'

export {
  RemoteRequestError, safeOrigin,
  clearRemoteHostDown, DraftNotAcceptedError, FileStoreEngramNotSentError,
  isFileStoreRow, markRemoteHostDown, normalizeEndpointUrl, outOfScopeMessage,
  PrivateEngramNotSentError, RemoteAbortedError, RemoteHttpError, remoteHostDownRemainingMs,
  RemoteProtocolError, RemoteTimeoutError, TOKEN_ENV_UNSET_RE,
  TokenEnvUnsetError, tokenEnvUnsetDetail, tokenEnvUnsetFix, tokenEnvUnsetMessage,
  _resetRemoteHostBreaker,
  DRAFT_CAPABILITY, FEEDBACK_SOURCE_CAPABILITY, isSafeHost, type MeResponse,
  LOAD_FETCH_TIMEOUT_MS, nestValidity, readBodyCapped, RemoteRowSchema, salvageRemoteRow,
}

export interface WriteCheckResult { scope: string; writable: boolean; review_held: boolean; reason?: string }

/** The values `scope_source` may carry on the wire; anything else is omitted. */
const SCOPE_SOURCES: ReadonlySet<string> = new Set<ScopeSource>(['explicit', 'session', 'default', 'routed'])

/** PATCH fields that say nothing about a memory's content. */
const PATCH_STATE_FIELDS: ReadonlySet<string> = new Set(['pinned', 'status'])

/**
 * A response whose body has already been read, inside the request deadline.
 *
 * `json` is present only for a 2xx (and is `undefined` when the payload would
 * not parse); `text` only for a non-2xx, already sanitised. Keeping both off
 * the same object as a live `Response` is what stops a caller reading a body
 * after the deadline has been cleared.
 */
interface BoundedResponse {
  readonly ok: boolean
  readonly status: number
  readonly json?: unknown
  readonly text?: string
  /** A non-2xx body's `error` code and `id`, read from the raw body. */
  readonly code?: string
  readonly errorId?: string
}

/**
 * Advertised capabilities per `(apiBase, token)`, scoped to one `EngineRuntime`
 * (or the default fallback cache for standalone `RemoteStore` callers).
 * Filled by every successful `me()` and consulted by `hasCapability()`, which
 * calls `/me` at most once per `(url, token)` when nothing has filled it yet.
 * Never one call per rating.
 */
export class RemoteCapabilityCache {
  readonly pending = new Map<string, Promise<string[]>>()
  /** Capability sets that have already arrived, for synchronous readers. */
  readonly known = new Map<string, string[]>()

  clear(): void {
    this.pending.clear()
    this.known.clear()
  }
}

/** Fallback cache for standalone `new RemoteStore(...)` callers without an `EngineRuntime`. */
const DEFAULT_CAPABILITY_CACHE = new RemoteCapabilityCache()

/** Test seam — forget every cached capability set in the standalone default cache. */
export function _resetRemoteCapabilityCache(): void {
  DEFAULT_CAPABILITY_CACHE.clear()
}

/**
 * The POST body for a team write: the one builder, for a first attempt and for
 * the copy the outbox keeps. `undefined` fields drop out.
 */
export function buildWireBody(engram: Engram, idempotencyKey?: string): string {
  // Transmit the full engram, not just the core four, so pins, validity
  // windows, supersedes etc. round-trip. Optional fields are included only
  // when set, so older servers that ignore unknown keys see no change.
  const compat = engram as Engram & {
    valid_from?: string
    valid_until?: string
    supersedes?: string[]
    locked_reason?: string
    source?: string
    claim_class?: string
  }
  // Flat top-level fallbacks are always undefined on canonical production engrams.
  const valid_from = engram.temporal?.valid_from ?? compat.valid_from
  const valid_until = engram.temporal?.valid_until ?? compat.valid_until
  const supersedes = Array.isArray(engram.relations?.supersedes) && engram.relations.supersedes.length > 0
    ? engram.relations.supersedes
    : compat.supersedes
  const rawScopeSource: unknown = internalMetaOf(engram)?._scopeSource
  const scope_source = typeof rawScopeSource === 'string' && SCOPE_SOURCES.has(rawScopeSource)
    ? rawScopeSource
    : undefined
  return JSON.stringify({
    ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
    statement: engram.statement,
    scope: engram.scope,
    domain: engram.domain,
    type: engram.type,
    ...(scope_source != null ? { scope_source } : {}),
    ...(Array.isArray(engram.tags) && engram.tags.length > 0 ? { tags: engram.tags } : {}),
    ...(engram.pinned !== undefined ? { pinned: engram.pinned } : {}),
    ...(engram.rationale != null ? { rationale: engram.rationale } : {}),
    ...(engram.commitment !== undefined ? { commitment: engram.commitment } : {}),
    ...(valid_from != null ? { valid_from } : {}),
    ...(valid_until != null ? { valid_until } : {}),
    ...(Array.isArray(supersedes) && supersedes.length > 0 ? { supersedes } : {}),
    ...(compat.locked_reason != null ? { locked_reason: compat.locked_reason } : {}),
    ...(compat.source != null ? { source: compat.source } : {}),
    ...(engram.provenance != null ? { provenance: engram.provenance } : {}),
    ...(engram.measured_under != null ? { measured_under: engram.measured_under } : {}),
    ...(engram.verticals != null ? { verticals: engram.verticals } : {}),
    ...(engram.epistemic != null ? { epistemic: engram.epistemic } : {}),
    ...(Array.isArray(engram.reconsider_when) && engram.reconsider_when.length > 0
      ? { reconsider_when: engram.reconsider_when } : {}),
    ...(Array.isArray(engram.knowledge_anchors) && engram.knowledge_anchors.length > 0
      ? { knowledge_anchors: engram.knowledge_anchors } : {}),
    ...(engram.dual_coding != null ? { dual_coding: engram.dual_coding } : {}),
    ...(engram.attribution != null ? { attribution: engram.attribution } : {}),
    ...(compat.claim_class != null ? { claim_class: compat.claim_class } : {}),
  })
}

/**
 * Remote engram store — speaks to a PLUR Enterprise server over its REST API
 * (/api/v1), with the same load/append/getById/remove shape as file-backed stores.
 * load() holds a per-instance TTL cache (default 60s), since recall calls it every
 * time. Any network error makes load() return an empty array (logged), not throw.
 */
export class RemoteStore {
  private cache: { ts: number; engrams: Engram[] } | null = null
  private inFlight: Promise<Engram[]> | null = null
  private readonly capabilityCache: RemoteCapabilityCache

  constructor(
    private readonly url: string,    // e.g. https://plur.example.com/sse — but we hit /api/v1
    private readonly token: string,
    private readonly scope: string,  // narrow listing on the server side
    private readonly opts: {
      ttlMs?: number; tokenEnv?: string
      /** Is this one of the scopes configured for the token? Asked about a row fetched by id. Absent: any. */
      acceptsScope?: (scope: string) => boolean
      /** Runtime-scoped capability cache; defaults to the standalone fallback cache when omitted. */
      capabilityCache?: RemoteCapabilityCache
    } = {},
  ) {
    this.capabilityCache = opts.capabilityCache ?? DEFAULT_CAPABILITY_CACHE
  }

  /** The configured endpoint url — the key the per-host health state uses
   *  (normalized by its readers). Read-only. */
  get endpointUrl(): string {
    return this.url
  }

  /** Never send a request without the token a `token_env` names. */
  private assertToken(): void {
    if (!this.token && this.opts.tokenEnv) throw new TokenEnvUnsetError(this.opts.tokenEnv, this.scope)
  }

  private get apiBase(): string {
    // The user configures the SSE URL (consistent with mcp.json shape);
    // /api/v1 is rooted at the same host. Strip /sse if present, then
    // append /api/v1. Shares normalizeEndpointUrl so HTTP-time and
    // identity-time normalization can never drift.
    return normalizeEndpointUrl(this.url) + '/api/v1'
  }

  private get ttlMs(): number { return this.opts.ttlMs ?? 60_000 }

  /**
   * A response whose body has ALREADY been read, inside the request deadline.
   *
   * Returned instead of a `Response` so that no caller can be handed a live
   * body to read after the timer has been cleared. Callers branch on
   * `ok`/`status`; the payload is already here.
   */
  private readBounded = (res: Response): Promise<BoundedResponse> => this.readBody(res, MAX_REMOTE_STORE_RESPONSE_BYTES)
  private readBoundedPage = (res: Response): Promise<BoundedResponse> => this.readBody(res, MAX_REMOTE_PAGE_BYTES)

  private async readBody(res: Response, cap: number): Promise<BoundedResponse> {
    // 2xx carries the payload; anything else carries an error body that gets
    // sanitised before it can reach a log line or an exception message.
    // security audit 2026-11-06: the caller's token is redacted from every error body, before truncation
    if (!res.ok) {
      const text = await readBodyCapped(res, MAX_REMOTE_STORE_RESPONSE_BYTES).catch(() => '')
      return { ok: false, status: res.status, text: sanitiseResponseBody(redactToken(text ?? '(error body too large)', this.token)), ...errorBodyFields(text) }
    }
    const body = await readJsonCapped(res, cap).catch(() => ({ json: undefined }))
    if (body === null) throw new Error(`remote response from ${safeOrigin(res.url || 'remote')} is too large (over ${cap} bytes); refused`)
    return { ok: true, status: res.status, json: body.json }
  }

  /**
   * Run a request AND read its body under ONE deadline; every request in this class
   * goes through here. Unbounded requests inherit undici's 300s timeout while some
   * callers hold the primary store lock (180s budget), and `fetch()` resolves on
   * headers, so the body read must be inside the bound too.
   *
   * @param consume - reads the body. Runs INSIDE the deadline, and the abort
   *   signal is wired to the response stream, so a stalled read rejects.
   */
  private async fetchBounded<T>(
    url: string,
    init: RequestInit,
    consume: (res: Response) => Promise<T>,
    /** The caller's own budget. Aborting it cuts the request with a
     *  {@link RemoteAbortedError}, which does not mark the host down. */
    callerSignal?: AbortSignal,
  ): Promise<T> {
    // A network-level failure here MARKS the host down (so the passive
    // read path fast-fails), but this method never fast-fails itself. It
    // carries writes, /me and explicit retries — an outbox flush the user just
    // invoked against a host that recovered must be allowed to probe, not be
    // told "still down" for the rest of the cooldown. The probe doubles as the
    // breaker's recovery check: on success the next failure window starts
    // clean; on failure the mark is refreshed.
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), LOAD_FETCH_TIMEOUT_MS)
    const timedOut = () => callerSignal?.aborted
      ? new RemoteAbortedError(url)
      : new RemoteTimeoutError(url, LOAD_FETCH_TIMEOUT_MS)
    const onCallerAbort = () => ctrl.abort()
    if (callerSignal?.aborted) ctrl.abort()
    else callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
    try {
      let res: Response
      try {
        res = await authenticatedFetch(url, { ...init, signal: ctrl.signal })
      } catch (err) {
        // The address or key on this machine has to change: no news about the host.
        if (err instanceof RemoteConfigurationError || err instanceof RemoteRequestError) throw err
        // A cut at the CALLER's budget says nothing about the host.
        if (callerSignal?.aborted) throw new RemoteAbortedError(url)
        // fetch only throws on network-level failures (and our abort) — an HTTP
        // error status resolves normally — so any throw here marks the host.
        markRemoteHostDown(url)
        throw ctrl.signal.aborted ? timedOut() : (err as Error)
      }
      clearRemoteHostDown(url) // the host answered — any HTTP status is a live host
      try {
        const out = await consume(res)
        // The SIGNAL is the authority on whether the deadline was met, not the
        // shape of what came back. A reader that tolerates a malformed payload
        // — `readBounded` returns `json: undefined` rather than throwing — will
        // otherwise swallow an abort and hand back an empty body as if the
        // request had succeeded: a stalled `/me` would return zero scopes,
        // silently, instead of timing out.
        if (ctrl.signal.aborted) throw timedOut()
        return out
      } catch (err) {
        // Deliberately NOT a host-down mark. The peer answered; a 5xx body, a
        // decode failure or a stalled stream says nothing about reachability,
        // and tripping the breaker on them would fast-fail a live host. Only
        // the deadline is reinterpreted, so a stalled body reports as the
        // timeout it is rather than as a bare AbortError.
        throw ctrl.signal.aborted ? timedOut() : (err as Error)
      }
    } finally {
      clearTimeout(timer)
      callerSignal?.removeEventListener('abort', onCallerAbort)
    }
  }


  /** One row the server sent for `id`: usable, that row, and of a scope this token is configured for; else null. */
  private rowFor(id: string, raw: unknown): Engram | null {
    const row = reshapeRemoteRow(this.url, raw as { id?: unknown; scope?: unknown; status?: unknown; data?: unknown })
    if (!row || row.id !== id) return null
    if (row.scope === 'global' || !this.opts.acceptsScope || this.opts.acceptsScope(row.scope)) return row
    logger.warning(outOfScopeMessage(this.url, 1))
    return null
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    this.assertToken()
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/json',
      ...extra,
    }
  }

  /** Read-only permission prediction, with complete request-ordered evidence. */
  async writeCheck(scopes: string[], signal?: AbortSignal): Promise<WriteCheckResult[]> {
    if (!Array.isArray(scopes) || scopes.length < 1 || scopes.length > 50 || !scopes.every(s => typeof s === 'string')) {
      throw new Error('write-check requires one to fifty scope strings')
    }
    const r = await this.fetchBounded(`${this.apiBase}/write-check`, {
      method: 'POST', headers: this.headers({ 'Content-Type': 'application/json' }), body: JSON.stringify({ scopes }),
    }, this.readBounded, signal)
    if (!r.ok) throw new RemoteHttpError(r.status, `Remote write-check failed: ${r.status} ${r.text}`)
    const results = (r.json as { results?: unknown } | undefined)?.results
    if (!Array.isArray(results) || results.length !== scopes.length) throw new Error('write-check returned an incomplete result list')
    return results.map((item: unknown, i): WriteCheckResult => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('write-check returned an invalid result')
      const row = item as Record<string, unknown>
      if (row.scope !== scopes[i] || typeof row.writable !== 'boolean' || typeof row.review_held !== 'boolean' ||
        (row.reason !== undefined && typeof row.reason !== 'string')) throw new Error('write-check returned invalid scope or permission evidence')
      return { scope: scopes[i], writable: row.writable, review_held: row.review_held,
        ...(typeof row.reason === 'string' ? { reason: sanitiseResponseBody(redactToken(row.reason, this.token)) } : {}) }
    })
  }

  /**
   * Resolve the identity behind this token — `GET /api/v1/me`: the full authorized
   * scope set plus `scopes_status`, `scope_metadata_status`, `gitlab_host`,
   * `project_paths` and `key_expires_at`, validated at this trust boundary.
   * Scope-independent (keyed on the token alone).
   * Throws {@link RemoteHttpError} on non-2xx; callers classify it by status.
   */
  async me(signal?: AbortSignal): Promise<MeResponse> {
    const r = await this.fetchBounded(`${this.apiBase}/me`, { headers: this.headers() }, this.readBounded, signal)
    if (!r.ok) {
      // The status only: a body can repeat part of the key, which no redaction finds (#1288).
      // Only a 503 with this code is evidence that the key was accepted.
      const code = r.code === 'scope_lookup_failed' && r.status !== 503 ? undefined : r.code
      throw new RemoteHttpError(r.status, `Remote /me failed: ${r.status}`, code)
    }
    const parsed = parseMeResponse(r.json, this.url)
    this.capabilityCache.pending.set(this.capabilityKey(), Promise.resolve(parsed.capabilities))
    this.capabilityCache.known.set(this.capabilityKey(), parsed.capabilities)
    return parsed
  }

  /**
   * Load all engrams visible to this token at this scope. Cached up to
   * ttlMs; in-flight calls deduplicate to avoid thundering-herd on
   * the remote when 5 things ask for engrams at once.
   */
  /**
   * Load all engrams visible to this token at this scope (cached up to ttlMs).
   * A remote page with more rows than requested is refused and not cached.
   */
  async load(): Promise<Engram[]> {
    // Before the page loop, whose catch would read a missing token as a dead host.
    this.assertToken()
    const now = Date.now()
    if (this.cache && now - this.cache.ts < this.ttlMs) return this.cache.engrams
    if (this.inFlight) return this.inFlight

    this.inFlight = (async () => {
      try {
        const { engrams: all, complete } = await loadRemotePages({
          url: this.url,
          apiBase: this.apiBase,
          scope: this.scope,
          headers: () => this.headers(),
        })
        if (complete) {
          this.cache = { ts: Date.now(), engrams: all }
          return all
        }
        return this.cache?.engrams ?? all
      } catch (err) {
        console.error(`[plur:remote-store] ${safeOrigin(this.url)} load failed: ${(err as Error).message}`)
        return this.cache?.engrams ?? []
      } finally {
        this.inFlight = null
      }
    })()
    return this.inFlight
  }

  /**
   * Which of these writes does the server hold? `ours` are the rows that carry
   * one of the keys: only a key shows that a row is this client's. A row without
   * any key but with the same text is `maybe`: it can be a teammate's. Throws
   * when the whole scope could not be read: "could not look" is not "not there".
   */
  async findWrites(writes: ReadonlyArray<{ key: string; text: string }>): Promise<{ ours: string[]; maybe: string[] }> {
    const keys = new Set(writes.map(w => w.key)), texts = new Set(writes.map(w => w.text))
    const ours: string[] = [], maybe: string[] = []
    const limit = 200
    for (let offset = 0; ;) {
      const r = await this.fetchBounded(`${this.apiBase}/engrams?scope=${encodeURIComponent(this.scope)}&limit=${limit}&offset=${offset}`, { headers: this.headers() }, this.readBoundedPage)
      if (!r.ok) throw new RemoteHttpError(r.status, `Remote look-up failed: ${r.status} ${r.text}`, r.code)
      const { rows, total_count } = (isPlainObject(r.json) ? r.json : {}) as { rows?: unknown; total_count?: unknown }
      if (!Array.isArray(rows)) throw new RemoteProtocolError('Remote look-up: the server sent no list')
      for (const row of rows) {
        if (!isPlainObject(row) || !isServerId(row.id)) continue
        const data = isPlainObject(row.data) ? row.data : {}
        if (typeof data.idempotency_key === 'string') {
          if (keys.has(data.idempotency_key)) ours.push(row.id)
        } else if (row.status !== 'retired' && typeof data.statement === 'string'
          && texts.has(createHash('sha256').update(data.statement).digest('hex'))) maybe.push(row.id)
      }
      offset += rows.length
      if (typeof total_count === 'number' ? offset >= total_count : rows.length < limit) return { ours, maybe }
      if (rows.length === 0) throw new RemoteProtocolError(`Remote look-up: the list ended after ${offset} of ${String(total_count)} rows`)
    }
  }

  /**
   * Append a single engram to the remote store. POST /api/v1/engrams
   * carries the core four (statement + scope + domain + type) plus every
   * optional field that is set — pinned, rationale, tags, commitment,
   * validity window, supersedes, locked_reason. The server handles
   * ID assignment, content_hash, status.
   *
   * Returns void. Callers that need the server-assigned ID (e.g. so the
   * user can later forget/feedback on it) should use `appendAndGetServerId()`
   * instead.
   */
  async append(engram: Engram): Promise<void> {
    await this.appendAndGetServerId(engram)
  }

  /**
   * Like append() but returns the server-assigned ID. Required because
   * the server picks its own ID (e.g. ENG-2026-05-06-007) and ignores
   * any id we'd send. Without this, callers see the local placeholder
   * ID (e.g. ENG-2026-0506-017) and a later `forget(id)` against that
   * placeholder will fail — the engram only exists on the server with
   * the server's ID.
   */
  async appendAndGetServerId(
    engram: Engram,
    /** `body`: the body already built for this key; sent as it is. */
    opts?: { signal?: AbortSignal; idempotencyKey?: string; body?: string },
  ): Promise<{ id: string; review_required?: true; deduplicated?: true; by_key?: true }> {
    // The last gate before the wire: an engram that says `private` is never
    // POSTed. Every caller already keeps such a row back (learn, learnRouted,
    // upload, rescope, the outbox flush) or removes the mark on the user's
    // explicit say-so; this holds if one of them is changed or a new caller
    // forgets. Thrown before any request is built.
    assertMaySend(engram, this.scope)
    const draft = (engram as { commitment?: unknown }).commitment === 'draft' || (opts?.body !== undefined && JSON.parse(opts.body).commitment === 'draft')
    if (draft && staysHere({ commitment: 'draft' }, await this.hasCapability(DRAFT_CAPABILITY))) throw new DraftNotAcceptedError(engram.id, this.url)
    const idempotencyKey = opts?.idempotencyKey
    const body = opts?.body ?? buildWireBody(engram, idempotencyKey)
    const r = await this.fetchBounded(`${this.apiBase}/engrams`, {
      method: 'POST',
      // Unique per LOGICAL write and stable across that write's retries — a
      // random UUID the caller mints once and persists (docs/remote-store-
      // contract.md). NEVER derived from the engram id: that is `__pending__`
      // on every direct write and a per-day sequence that collides across
      // machines. No key, no header.
      headers: this.headers({
        'Content-Type': 'application/json',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      }),
      body,
    }, this.readBounded, opts?.signal)
    // The key was used before, and the server names what it stored under it.
    if (r.status === 409 && idempotencyKey && r.errorId) {
      this.cache = null
      return { id: r.errorId, deduplicated: true, by_key: true }
    }
    if (!r.ok) throw new RemoteHttpError(r.status, `Remote store append failed: ${r.status} ${r.text}`, r.code)
    const data = (r.json ?? {}) as { id?: unknown; review_required?: unknown; deduplicated?: unknown }
    // Validate the server-assigned id's SHAPE, not just truthiness. It
    // becomes this engram's id (cached, rendered, used as a key), so a non-string,
    // empty, over-long, or control-char-bearing id from a buggy/hostile endpoint
    // must be rejected rather than trusted.
    const id = data.id
    if (!isServerId(id)) {
      const shown = typeof id === 'string' ? `"${id.slice(0, 64).replace(/[^\w:./-]/g, '?')}"` : typeof id
      throw new RemoteProtocolError(`Remote store append: server returned an invalid id (${shown})`)
    }
    // Optimistic cache insert: the POST succeeded so the server
    // has the engram. Insert with the server-assigned id so the very next
    // recall sees it without waiting for a background refresh. If the server
    // transformed other fields, the next refresh corrects them.
    if (data.review_required === true) {
      this.cache = null
      return { id, review_required: true, ...(data.deduplicated === true ? { deduplicated: true as const } : {}) }
    }
    const stored: Engram = { ...engram, id }
    if (this.cache) {
      this.cache.engrams.push(stored)
    } else {
      // Cold cache (no prior load()): one engram is not "all engrams in
      // this scope". Mark stale (ts: 0) so the next load() refetches
      // from the server instead of treating the partial view as fresh.
      this.cache = { ts: 0, engrams: [stored] }
    }
    return { id, ...(data.deduplicated === true ? { deduplicated: true as const } : {}) }
  }

  /**
   * `save(all)` — used by migrations to bulk-replace. Not supported
   * on remote: the server keeps an audit trail and we don't want a
   * single client to be able to nuke + replace the whole store. Throws.
   */
  async save(_engrams: Engram[]): Promise<void> {
    throw new Error('Remote store does not support bulk save() — use append()/remove() per engram')
  }

  async getById(id: string): Promise<Engram | null> {
    try {
      const r = await this.fetchBounded(`${this.apiBase}/engrams/${encodeURIComponent(id)}`, { headers: this.headers() }, this.readBounded)
      if (r.status === 404) return null
      if (!r.ok) return null
      // An unparseable 2xx body arrives as `undefined` rather than throwing.
      if (r.json === undefined) return null
      return this.rowFor(id, r.json)
    } catch {
      return null
    }
  }

  /**
   * Existence probe that distinguishes "definitely absent" from "cannot tell"
   * (`getById` returns `null` for both). Returns false ONLY on an authoritative 404;
   * transport failure, 5xx or auth rejection throw, so `forget()` never mistakes an
   * unreachable store for absence. BOUNDED: `forget()`/`feedback()` call it inside the
   * primary store lock, and a stalled host must not outlast the lock acquire timeout.
   */
  async existsById(id: string, opts?: { signal?: AbortSignal }): Promise<boolean> {
    // Uses the shared helper so the body read is bounded too (see the method
    // doc: an unbounded probe here, inside the store lock, loses writes).
    let r: BoundedResponse
    try {
      r = await this.fetchBounded(`${this.apiBase}/engrams/${encodeURIComponent(id)}`, {
        headers: this.headers(),
      }, this.readBounded, opts?.signal)
    } catch (err) {
      // An abort is "cannot tell", not "absent" — the whole point of this
      // method — so it must surface as a throw like any other transport
      // failure, with a message that says which it was. A cut at the
      // CALLER's budget (the collision probe is bounded well below the 30 s
      // request deadline) is a timeout too.
      throw new Error(
        err instanceof RemoteTimeoutError
          ? `existence probe for ${id} timed out after ${LOAD_FETCH_TIMEOUT_MS}ms against ${this.apiBase}`
          : err instanceof RemoteAbortedError
            ? `existence probe for ${id} timed out (no answer within the probe budget) against ${this.apiBase}`
            : `existence probe for ${id} failed against ${this.apiBase}: ${(err as Error).message}`,
      )
    }
    if (r.status === 404) return false
    // The status rides along so a caller can tell a rejected token (401/403)
    // from a server it could not reach.
    if (!r.ok) throw new RemoteHttpError(r.status, `HTTP ${r.status} from ${this.apiBase}`)
    // A 200 is not on its own proof of existence — confirm the body actually
    // describes THIS engram. Servers and proxies return 200 with collection or
    // envelope payloads on routes they do not recognise, and inferring
    // existence from the status line alone would turn that into a false
    // collision report on every forget.
    const row = (r.json ?? null) as { id?: unknown } | null
    return typeof row?.id === 'string' && row.id === id
  }

  /**
   * Ownership probe with a THIRD state, `unknown`. Ownership is decided by `reshape`
   * exactly as in `getById`; only "absent" (404) and "could not look" are split.
   * Not `existsById`, which rejects a bare 200 (proxy envelopes) — too strict here.
   */
  async probeById(id: string, opts?: { signal?: AbortSignal }): Promise<'owned' | 'absent' | 'unknown'> {
    let r: BoundedResponse
    try {
      r = await this.fetchBounded(`${this.apiBase}/engrams/${encodeURIComponent(id)}`, {
        headers: this.headers(),
      }, this.readBounded, opts?.signal)
    } catch {
      return 'unknown'
    }
    if (r.status === 404) return 'absent'
    // Any other non-ok says nothing about whether the row exists.
    if (!r.ok) return 'unknown'
    const row = r.json ?? null
    if (row === null) return 'unknown'
    return this.rowFor(id, row) ? 'owned' : 'absent'
  }

  /**
   * Retire `id` on the server, idempotently (used by the queued "retire on
   * remote" entry). `'removed'` on 2xx; `'absent'` on 404/410 —
   * the row is already gone, which is the goal, so the entry is done. Any
   * other status throws (the caller keeps the entry queued and retries);
   * a network failure throws from `fetchBounded` as usual.
   */
  async removeIdempotent(id: string): Promise<'removed' | 'absent'> {
    const r = await this.fetchBounded(`${this.apiBase}/engrams/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: this.headers(),
    }, this.readBounded)
    if (r.ok) { this.cache = null; return 'removed' }
    if (r.status === 404 || r.status === 410) return 'absent'
    throw new RemoteHttpError(r.status, `Remote delete failed: ${r.status} ${r.text}`)
  }

  /** Remove → DELETE /api/v1/engrams/:id (server soft-retires). */
  async remove(id: string): Promise<boolean> {
    const r = await this.fetchBounded(`${this.apiBase}/engrams/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: this.headers(),
    }, this.readBounded)
    if (!r.ok) return false
    this.cache = null
    return true
  }

  /**
   * Apply feedback to a remote engram. POST /api/v1/engrams/:id/feedback
   * sends the raw signal; the server owns the mutation logic (strength
   * adjustment, commitment promotion, counter increment).
   *
   * RemoteStore-specific — no file-backed counterpart; requires server support.
   */
  async feedback(
    id: string,
    signal: 'positive' | 'negative' | 'neutral',
    options?: { source?: 'auto' },
  ): Promise<void> {
    // `source` is sent only when set, so an explicit rating's request body
    // is unchanged. Callers send `source: 'auto'` only to
    // a server that advertises FEEDBACK_SOURCE_CAPABILITY.
    const payload = options?.source === 'auto' ? { signal, source: 'auto' } : { signal }
    const r = await this.fetchBounded(`${this.apiBase}/engrams/${encodeURIComponent(id)}/feedback`, {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    }, this.readBounded)
    if (!r.ok) throw new Error(`Remote feedback failed: ${r.status} ${r.text}`)
    this.cache = null
  }

  private capabilityKey(): string {
    return `${this.apiBase}::${this.token}`
  }

  /**
   * Does the server advertise `name` in `/me` → `capabilities`? Cached per
   * (url, token) for the process; a failed `/me` reads as "no" and is cached
   * too, so an unreachable host costs one bounded attempt, not one per call.
   */
  async hasCapability(name: string): Promise<boolean> {
    const key = this.capabilityKey()
    let pending = this.capabilityCache.pending.get(key)
    if (!pending) {
      pending = this.me().then(m => m.capabilities, () => [] as string[])
      this.capabilityCache.pending.set(key, pending)
    }
    return (await pending).includes(name)
  }

  /** {@link hasCapability} from what is already known; no request. */
  knownCapability(name: string): boolean {
    return this.capabilityCache.known.get(this.capabilityKey())?.includes(name) === true
  }

  async count(filter?: { status?: string }): Promise<number> {
    // Cheap-ish: load (cached) and filter client-side.
    const all = await this.load()
    if (filter?.status) return all.filter(e => e.status === filter.status).length
    return all.length
  }

  /**
   * Partial update of a remote engram. PATCH /api/v1/engrams/:id accepts
   * any subset of {pinned, status, statement, ...}. The server applies
   * the diff atomically; unsupplied fields are unchanged.
   *
   * RemoteStore-specific — no file-backed counterpart; requires server support.
   * Used by setPinned, promote, reportFailure for remote routing.
   * `structured_data` is left out, as in append: it holds PLUR's bookkeeping
   * and extension slots, which stay on this machine.
   *
   * @param row the local row the text comes from. Text of a private row, or of
   *   one read from a file store, is refused before any request.
   */
  async patch(id: string, changes: Partial<Engram>, row?: Engram): Promise<Engram | null> {
    const { structured_data: _local, ...updates } = changes
    if (Object.entries(updates).some(([k, v]) => v !== undefined && !PATCH_STATE_FIELDS.has(k))) {
      assertMaySend({ ...updates, id }, this.scope)
      if (row) assertMaySend(row, this.scope)
    }
    const r = await this.fetchBounded(`${this.apiBase}/engrams/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(updates),
    }, this.readBounded)
    if (r.status === 404) return null
    if (!r.ok) throw new Error(`Remote patch failed: ${r.status} ${r.text}`)
    // The server confirmed the write (2xx). Capture the pre-write row
    // from the cache BEFORE invalidating so the fallback below can merge it.
    const prev = this.cache?.engrams.find(e => e.id === id) ?? null
    this.cache = null
    // Server returns {engram: {id, scope, status, data: {...}, ...}}; reshape
    // to top-level Engram (same as load() does for rows[]).
    const body = (r.json ?? null) as { engram?: { id: string; scope: string; status: string; data?: unknown } } | null
    const reshaped = body?.engram ? this.rowFor(id, body.engram) : null
    if (reshaped) return reshaped
    // 2xx but the echoed row was missing or failed validation. Returning
    // null here would be indistinguishable from the 404 above — callers would
    // misreport a successful write as not-found, or retry it. Return the
    // optimistically-merged engram (pre-write cached row + the acknowledged
    // updates); the next load() observes the server's authoritative state.
    // Only defined update values are applied, mirroring what JSON.stringify
    // actually sent to the server. Same id sanitization as reshape().
    const safeId = id.replace(/[^\w:./-]/g, '?').slice(0, 64)
    logger.warning(`[plur:remote-store] ${safeOrigin(this.url)} PATCH ${safeId} succeeded but the echoed row was unusable — returning optimistic merge`)
    const merged: Record<string, unknown> = prev ? { ...(prev as unknown as Record<string, unknown>) } : {}
    for (const [k, v] of Object.entries(updates)) if (v !== undefined) merged[k] = v
    merged.id = id
    return merged as unknown as Engram
  }

  async close(): Promise<void> {
    // Stateless HTTP — nothing to close. Drop the cache for hygiene.
    this.cache = null
  }
}
