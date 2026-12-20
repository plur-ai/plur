import { createHash } from 'crypto'
import { createRequire } from 'module'
import { sep } from 'path'
import { isPlainObject } from '../canonical-json.js'
import { tokenFromEnv } from '../config.js'
import type { Plur } from '../index.js'
import type { StoreEntry } from '../schemas/config.js'
import type { Engram } from '../schemas/engram.js'
import { ATTRIBUTION_UNIDENTIFIED } from '../schemas/engram.js'
import { SENSITIVITY_CATEGORIES, type SensitivityCategory } from '../schemas/scope-metadata.js'
import { EXPANDED_FROM, safeOrigin } from '../store-expand.js'
import { normalizeEndpointUrl } from '../store/remote-store.js'
import { PlurError } from '../errors.js'
import type {
    LearnContext
} from '../types.js'
export { isPlainObject } from '../canonical-json.js'

/** The version in core's own package.json (beside `src` and `dist`), or undefined when core was bundled into something else. */
const CORE_VERSION: string | undefined = (() => {
  const req = createRequire(import.meta.url)
  for (const rel of ['../package.json', '../../package.json']) {
    try {
      const pkg = req(rel) as { name?: string; version?: string }
      if (pkg.name === '@plur-ai/core') return pkg.version
    } catch { /* try next relative path */ }
  }
  return undefined
})()


/**
 * Sanitize a remote-served `forbid` list to the known SENSITIVITY_CATEGORIES.
 * Belt-and-braces behind the /me schema validation: persistScopeMetadata may
 * receive discoveries built by other callers, and a `forbid` that sanitizes to
 * EMPTY would be maximal loosening — so empty falls to the safe default, mirroring
 * ScopeSensitivitySchema's preprocess. See the trust rule on
 * {@link Plur.persistScopeMetadata}.
 */
export function sanitizeForbidCategories(forbid: readonly string[]): SensitivityCategory[] {
  const kept = forbid.filter((c): c is SensitivityCategory =>
    (SENSITIVITY_CATEGORIES as readonly string[]).includes(c))
  return kept.length ? [...new Set(kept)] : [...SENSITIVITY_CATEGORIES]
}


/**
 * Key-order-insensitive JSON for VALUE-equality comparison.
 * persistScopeMetadata's change-detector compares "what will be persisted"
 * against the loaded entry; a plain JSON.stringify is key-order sensitive, and
 * object spreads vs a zod re-parse can order the same keys differently, which
 * would report a phantom change and rewrite config on every session start. Arrays
 * keep their order (element order is meaningful for covers/forbid).
 */
export function stableJson(v: unknown): string {
  return JSON.stringify(v, (_key, val) =>
    val !== null && typeof val === 'object' && !Array.isArray(val)
      ? Object.fromEntries(Object.entries(val as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : val)
}


/**
 * Total time an ambiguity guard may spend probing remotes, across ALL stores.
 * Guards run inside the primary store lock (180s acquire budget), so N stalled
 * remotes at the per-request 30s bound could starve every waiting writer.
 * 45s fits a handful of healthy stores and stays well under the lock budget.
 * Expiry takes the existing "cannot tell" branch: `forget` refuses (retire is
 * irreversible), `feedback` warns and proceeds (recoverable, hot path).
 */
export const REMOTE_GUARD_BUDGET_MS = 45_000


/**
 * Cap on the persisted outbox local→server id map.
 *
 * One row per remote write, forever, unless bounded. Sized so a busy install
 * keeps months of mappings while the file stays well under a megabyte.
 */
export const OUTBOX_ID_MAP_MAX = 5000


/**
 * How long a push claim is honoured when its owner is on ANOTHER host, whose
 * pid cannot be checked: longer than one bounded request (30s). An owner on
 * this host holds its claim while its process is alive (see
 * `_outboxClaimHeld`).
 */
export const OUTBOX_CLAIM_LEASE_MS = 60_000


/**
 * Hard cap on a live same-host owner's claim: far above one push's worst case
 * (a 30s request plus the 180s store-lock wait before the merge-back), so it
 * never cuts a real push short, but finite so a recycled pid cannot hold an
 * entry forever.
 */
export const OUTBOX_CLAIM_MAX_AGE_MS = 15 * 60_000


/**
 * How many dead takeover markers a claimer walks past before it gives up.
 * Each level is a racer that died inside a critical section a few syscalls
 * long, so reaching this means something is badly wrong; the entry waits.
 */
export const OUTBOX_TAKEOVER_MAX_DEPTH = 8


/** id → idempotency key of every row still queued in the outbox (not retired). */
export function queuedOutboxKeys(rows: Engram[]): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>()
  for (const e of rows) {
    const ob = (e as any).structured_data?._outbox
    if (ob && e.status !== 'retired') out.set(e.id, typeof ob.idempotency_key === 'string' ? ob.idempotency_key : undefined)
  }
  return out
}


/** `push:<id>` / `retire:<id>` for every outbox entry in `rows`, selected as `listOutbox()` selects them. */
export function outboxEntryKeys(rows: Engram[]): Set<string> {
  const out = new Set<string>()
  for (const e of rows) {
    const sd = (e as any).structured_data
    if (sd?._outbox && e.status !== 'retired') out.add(`push:${e.id}`)
    if (sd?._retireRemote) out.add(`retire:${e.id}`)
  }
  return out
}


/** Names one exact claim (or marker) content, for its takeover marker. */
export function outboxClaimTag(raw: string): string {
  return createHash('sha256').update(raw).digest('hex').slice(0, 16)
}


/** Is this process still running? (`kill 0` probes without signalling.) */
export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM' }
}


/**
 * LLM dedup circuit breaker.
 *
 * Sliding window rather than a consecutive-failure counter (see
 * `_recordLlmSuccess`); the window is what makes it concurrency-safe. It is
 * generous enough (5 min) that three failures inside it still mean "the LLM is
 * broken", and short enough that three failures spread across an afternoon do not.
 */
export const LLM_BREAKER_THRESHOLD = 3

export const LLM_BREAKER_WINDOW_MS = 5 * 60 * 1000

export const LLM_BREAKER_COOLDOWN_MS = 60 * 60 * 1000


/**
 * `LearnContext.related` as a list of ids. A plain string is one id; anything
 * else that is not an array of non-empty strings contributes nothing.
 */
export function relatedIds(related: unknown): string[] {
  if (typeof related === 'string') return related ? [related] : []
  if (!Array.isArray(related)) return []
  return [...new Set(related.filter((x): x is string => typeof x === 'string' && x.length > 0))]
}


/** Map engram type to default cognitive level. */
export const TYPE_TO_COGNITIVE: Record<string, string> = {
  behavioral: 'apply',
  terminological: 'remember',
  procedural: 'apply',
  architectural: 'evaluate',
}


/** Default memory_class per engram type when the caller sets none. */
export const TYPE_TO_MEMORY_CLASS: Record<string, 'semantic' | 'episodic' | 'procedural' | 'metacognitive'> = {
  behavioral: 'semantic',
  terminological: 'semantic',
  procedural: 'procedural',
  architectural: 'semantic',
}


export const VALID_ENGRAM_TYPES = new Set<string>(['behavioral', 'terminological', 'procedural', 'architectural'])


export const INGEST_PATTERNS = [
  { re: /(?:we decided|the decision is|agreed to)\s+(.+?)\.?$/gim, type: 'architectural' as const },
  { re: /(?:always|never|must|should)\s+(.+?)\.?$/gim, type: 'behavioral' as const },
  { re: /(?:the convention is|the rule is|the pattern is)\s+(.+?)\.?$/gim, type: 'procedural' as const },
  { re: /(?:use|prefer)\s+(\w+)\s+(?:for|over|instead of)\s+(.+?)\.?$/gim, type: 'behavioral' as const },
  { re: /(?:important|note|remember):\s*(.+?)\.?$/gim, type: 'behavioral' as const },
]


/**
 * How many extra candidates a pushdown fetches per requested result.
 *
 * The store cannot evaluate expiry or `min_strength`, so those run after the
 * SQL LIMIT. Without headroom a page of `limit` rows that are then filtered
 * returns short — and short is invisible: the caller gets fewer results and no
 * indication that any were removed.
 */
export const PUSHDOWN_OVERFETCH = 3

/**
 * How many times `recall`'s pushdown may widen its fetch: 3x per round, 27x
 * total, so residual filters may reject up to 26/27 of every page and a full
 * `limit` still returns; past that the shortfall is bounded, never an
 * unbounded scan. `PostgresAdapter.searchBM25` recomputes the full candidate
 * set each round; adapters reporting exhaustion (`searchBM25Exhaustive`) stop early.
 */
export const PUSHDOWN_MAX_ROUNDS = 3


/**
 * Rows per `listEngramsMissingEmbeddings` batch in the primary-store
 * auto-embed pass. Bounds how much of the corpus is ever held in
 * memory by the pass — the pass itself runs to convergence, one batch at a
 * time, in the background. Each batch is a fresh anti-join, so concurrent
 * writers and a mid-pass crash both converge on the next pass.
 */
export const PRIMARY_AUTO_EMBED_BATCH = 100


/**
 * True when a background-pass error means the store was torn down mid-pass (a
 * benign cancellation in short-lived processes), not a real failure worth a warning.
 * Patterns, one per teardown path:
 *   - Postgres `42P01` / `3F000`: `dropSchema()` won the race.
 *   - "adapter is closed": `close()` beat the next `getPool()`.
 *   - "after calling end": node-postgres's pool-ended error for an in-flight checkout.
 */
export function isStoreTeardownError(err: unknown): boolean {
  const code = (err as { code?: string }).code
  if (code === '42P01' || code === '3F000') return true
  const msg = (err as Error)?.message ?? ''
  return msg.includes('adapter is closed') || msg.includes('after calling end')
}


/** How far back a derivation chain is followed before it is truncated. */
export const MAX_CHAIN_DEPTH = 32


/**
 * The ancestors of a new engram, nearest first: a SHORTCUT for readers without
 * the history log (e.g. portable records); where they disagree, the log wins.
 * `supersedes` precedes `derived_from` (a replacement is the nearer relation).
 * The walk is bounded and cycle-guarded, since store data can be hand-edited.
 */
export function buildChain(
  context: LearnContext | undefined,
  ancestorsOf: (id: string) => string[],
): string[] {
  const immediate = [...(context?.supersedes ?? []), ...(context?.derived_from ? [context.derived_from] : [])]
  const chain: string[] = []
  const seen = new Set<string>()
  const queue = [...immediate]
  while (queue.length && chain.length < MAX_CHAIN_DEPTH) {
    const id = queue.shift() as string
    if (!id || seen.has(id)) continue
    seen.add(id)
    chain.push(id)
    for (const parent of ancestorsOf(id)) {
      if (!seen.has(parent)) queue.push(parent)
    }
  }
  return chain
}


/**
 * The origin block, written whenever any of origin, chain or licence has
 * content.
 *
 * A licence is still only recorded when somebody chose one. A default written
 * here would be indistinguishable from a decision, which is the whole point of
 * marking defaults.
 */
export function buildProvenanceBlock(
  context: LearnContext | undefined,
  ancestorsOf: (id: string) => string[] = () => [],
): NonNullable<Engram['provenance']> | undefined {
  const chain = buildChain(context, ancestorsOf)
  const origin = context?.source
    ?? (context?.session_episode_id ? `session:${context.session_episode_id}` : undefined)
  if (!context?.license && !origin && chain.length === 0) return undefined
  return {
    // `direct` only when there is other content worth a block. As the sole
    // occupant it said nothing at all.
    origin: origin ?? 'direct',
    chain,
    signature: null,
    ...(context?.license ? { license: context.license } : {}),
  } as NonNullable<Engram['provenance']>
}


/** The calling client recorded as `attribution.runtime` (#1470). */
export type ClientRuntime = { name: string; version?: string }

/** Longest client name or version kept, in code points (#1470, #1597). */
export const CLIENT_RUNTIME_MAX_LENGTH = 128

// Control (Cc: C0/C1, line feeds, ANSI escapes) and format (Cf: bidi controls,
// zero-width characters, the Tags block) characters, unpaired surrogates (Cs:
// with the u flag a valid pair is one code point, so only a lone half matches;
// the PGLite index rejects one as invalid JSON), the Unicode line and paragraph
// separators, and the comma and semicolon that separate entries in the
// provenance summary's "Written by" line. Each becomes a space, so removing one
// cannot fuse two words, and runs of whitespace then collapse to one space.
// eslint-disable-next-line no-control-regex
const CLIENT_TEXT_HOSTILE = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029,;]/gu
/** The same for an identifier (a DID, a web address), which may hold a comma or a semicolon. */
// eslint-disable-next-line no-control-regex
const ID_TEXT_HOSTILE = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu

// The input is cut to this many UTF-16 units before cleaning, so a 1 MiB name
// costs no more than a short one. It is 32 times the code-point cap: room for
// leading whitespace and removed characters ahead of the kept text. A pair
// split at the cut leaves a lone half, which the cleaning turns into a space.
const CLIENT_TEXT_SCAN_LIMIT = CLIENT_RUNTIME_MAX_LENGTH * 32

function cleanClientText(value: unknown, hostile = CLIENT_TEXT_HOSTILE, max = CLIENT_RUNTIME_MAX_LENGTH): string | undefined {
  if (typeof value !== 'string') return undefined
  const flat = value.slice(0, CLIENT_TEXT_SCAN_LIMIT)
    .replace(hostile, ' ').replace(/\s+/g, ' ').trim()
  // Cut on code points, never inside a surrogate pair.
  const cappedText = Array.from(flat).slice(0, max).join('').trim()
  return cappedText || undefined
}

/**
 * Bound and clean a client-supplied name and version (MCP `initialize.clientInfo`)
 * before it is stored on every engram the request writes. Both are strings any
 * client chooses: a line break could forge extra lines in a provenance summary,
 * a direction override could disguise the name, and nothing bounded the size.
 * Returns undefined when no usable name is left.
 */
export function sanitizeClientRuntime(runtime: { name?: unknown; version?: unknown } | undefined | null): ClientRuntime | undefined {
  if (!runtime || typeof runtime !== 'object') return undefined
  const given = cleanClientText(runtime.name)
  if (!given) return undefined
  // `plur-core` in this slot is how records before 0.25 named core itself.
  const name = given.toLowerCase() === 'plur-core' ? 'plur-core-client' : given
  const version = cleanClientText(runtime.version)
  return version ? { name, version } : { name }
}

type Attribution = NonNullable<Engram['attribution']>

/**
 * The one cleaner for what a caller says about who wrote a memory, with the
 * rules of {@link sanitizeClientRuntime}: one line, no control, direction or
 * zero-width characters, bounded. A field with nothing usable left is dropped.
 */
export function cleanAttribution(a: LearnContext['attribution']): Attribution {
  const out: Attribution = {}
  if (!a || typeof a !== 'object') return out
  const id = (v: unknown) => cleanClientText(v, ID_TEXT_HOSTILE, 512)
  const asserted = id(a.asserted_by)
  if (asserted) out.asserted_by = asserted
  const behalf = id(a.on_behalf_of)
  if (behalf) out.on_behalf_of = behalf
  const runtime = sanitizeClientRuntime(a.runtime)
  if (runtime) out.runtime = runtime
  const tool = cleanClientText(a.tool?.name)
  if (tool) { const version = cleanClientText(a.tool?.version); out.tool = { name: tool, ...(version ? { version } : {}) } }
  const model = cleanClientText(a.model?.name)
  if (model) {
    out.model = { ...a.model, name: model }
    for (const key of ['prompt_id', 'prompt_version', 'prompt_sha256'] as const) {
      const v = id(a.model?.[key])
      if (v) out.model[key] = v
      else delete out.model[key]
    }
  }
  return out
}

/**
 * Assemble the attribution block for a new engram.
 *
 * Records the writing tool (`plur-core` unless the caller names another) and
 * who asserted it. `runtime` is the calling app (#1470): kept when the caller
 * or the request scope (`Plur.withRuntime`) supplies one, otherwise absent. We
 * never invent a runtime, and we never read the operating system account for
 * an identity.
 */
export function buildAttribution(
  context?: LearnContext,
  /** `provenance.identity` from config, when the user has set one. */
  configuredIdentity?: string,
): NonNullable<Engram['attribution']> | undefined {
  const a = cleanAttribution(context?.attribution)
  const out: NonNullable<Engram['attribution']> = {}

  // WHO: the caller's per-engram override, else the configured identity, else
  // the explicit `unidentified` marker (absent would look like a pre-identity
  // record). Never the OS account: installing software is not consent to be
  // named in shared records.
  out.asserted_by = a.asserted_by ?? configuredIdentity ?? ATTRIBUTION_UNIDENTIFIED

  // Core is the writing tool; the runtime is the calling app, when known.
  out.tool = a.tool ?? { name: 'plur-core', ...(CORE_VERSION ? { version: CORE_VERSION } : {}) }
  if (a.runtime) out.runtime = a.runtime

  if (a.model) out.model = a.model
  if (a.on_behalf_of) out.on_behalf_of = a.on_behalf_of
  return out
}


/** Most remote ids `getByIds` fetches from one store in one call. */
export const GET_BY_IDS_REMOTE_CAP = 20


/** Budget (ms) for ONE live collision probe. */
export const REMOTE_PROBE_TIMEOUT_MS = 5_000


/**
 * Deadline for a routed save's server request when the caller sets none
 * (MCP plur_learn, learnBatch, the Claw and opencode plugins). Past it the
 * engram is saved here and queued in the outbox, so a hanging server costs
 * 10 s instead of the driver's 30 s. A request that lands after the deadline
 * is collapsed on retry by its idempotency key, which the team server honours;
 * a server that ignores the key could store it twice.
 */
export const DEFAULT_REMOTE_WRITE_TIMEOUT_MS = 10_000


/** True for an in-memory entry expanded from a multi-scope server entry. */
export function isFromServerEntry(entry: StoreEntry): boolean {
  return typeof serverEntryIdOf(entry) === 'string'
}


/** The identity of the server entry an in-memory entry was expanded from. */
export function serverEntryIdOf(entry: StoreEntry): string | undefined {
  const id = (entry as unknown as Record<string, unknown>)[EXPANDED_FROM]
  return typeof id === 'string' ? id : undefined
}



/** The string members of a raw YAML list value ([] for anything else). */
export function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}


/** A raw config entry that {@link Plur.refreshServerScopes} may update:
 *  an http(s) `url`, a `scopes` list and an `enterprise` block. */
export function isEnterpriseServerEntry(raw: unknown): raw is Record<string, unknown> & { url: string } {
  return isPlainObject(raw) && typeof raw.url === 'string' && Array.isArray(raw.scopes) && isPlainObject(raw.enterprise)
}


/** scope → where it is served, for every store entry other than the server at `exceptUrl`.
 *  security audit 2026-11-06: path stores count as claimed, or a discovered url entry would take their scope over. */
export function scopesServedElsewhere(rawStores: unknown[], exceptUrl: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const r of rawStores) {
    if (!isPlainObject(r)) continue
    if (typeof r.url === 'string' && normalizeEndpointUrl(r.url) === exceptUrl) continue
    const where = typeof r.url === 'string' ? r.url : typeof r.path === 'string' ? `path:${r.path}` : undefined
    if (!where) continue
    const scopes = [...stringList(r.scopes), ...stringList(r.pinned_scopes), ...(typeof r.scope === 'string' ? [r.scope] : [])]
    for (const sc of scopes) if (!out.has(sc)) out.set(sc, where)
  }
  return out
}


/** The key a server entry's /me request is sent with, and its revision: the source (`token`, or `token_env:<NAME>`) plus a
 *  sha256 fingerprint of the resolved key — never the key. An answer may land
 *  only on an entry whose revision is still the one it was requested with. */
export function serverCredential(r: Record<string, unknown>): { token: string | undefined; tokenEnv: string | undefined; revision: string } {
  const tokenEnv = typeof r.token_env === 'string' ? r.token_env : undefined
  const inline = typeof r.token === 'string' && r.token ? r.token : undefined
  const token = inline ?? tokenFromEnv(tokenEnv)
  const source = inline ? 'token' : tokenEnv ? `token_env:${tokenEnv}` : 'none'
  const revision = `${source}:${token ? createHash('sha256').update(token).digest('hex') : '-'}`
  return { token, tokenEnv, revision }
}


/** The known fields of a server entry's `discovery` snapshot that an accepted
 *  answer replaces; every other key is kept as it is on disk. */
export const DISCOVERY_SNAPSHOT_KEYS = [
  'discovered_at', 'scopes_status', 'gitlab_host', 'code_host', 'project_paths', 'username',
  'org_id', 'key_expires_at', 'status', 'checked_at', 'not_mounted',
] as const


/** How often an unchanged discovery answer refreshes its timestamp.
 *  Well inside the 7-day stale-cache limit, so an unchanged answer keeps the
 *  cache fresh while writing config.yaml at most once a day. */
export const DISCOVERY_TIMESTAMP_REFRESH_MS = 24 * 60 * 60 * 1000


/** Whether `next` must be written over `entry`: anything but the discovery
 *  timestamps changed, or the timestamp that answer would refresh (`stamp`) is
 *  older than {@link DISCOVERY_TIMESTAMP_REFRESH_MS}, in the future or
 *  unparsable. An unchanged answer otherwise never rewrites config.yaml. */
export function discoveryChanged(entry: Record<string, unknown>, next: Record<string, unknown>, stamp: 'discovered_at' | 'checked_at', now: number): boolean {
  const strip = (e: Record<string, unknown>): Record<string, unknown> => {
    if (!isPlainObject(e.discovery)) return e
    const { discovered_at: _d, checked_at: _c, ...rest } = e.discovery
    return { ...e, discovery: rest }
  }
  if (stableJson(strip(next)) !== stableJson(strip(entry))) return true
  const prev = isPlainObject(entry.discovery) ? entry.discovery[stamp] : undefined
  const at = typeof prev === 'string' ? Date.parse(prev) : NaN
  return !Number.isFinite(at) || at > now || now - at >= DISCOVERY_TIMESTAMP_REFRESH_MS
}


/** Why one scope of a server entry cannot be replaced or removed on its own. */
export function serverEntryScopeRefusal(scope: string, url: string): string {
  return `scope "${scope}" belongs to the server entry for ${safeOrigin(url)}, which lists all its scopes in one entry ` +
    `and shares one key between them. A single scope of it cannot be replaced or removed. Nothing was changed. ` +
    `To change that server's scope list, re-run the enterprise setup.`
}


/** Refusal from {@link Plur.addRemoteStore}. `code` is stable for
 *  callers; `message` never contains the token. */
export class AddRemoteStoreError extends PlurError {
  override readonly code: 'invalid_url' | 'missing_token' | 'invalid_token' | 'missing_scope' | 'auth_rejected' | 'unreachable' | 'scope_not_authorised' | 'scope_conflict' | 'owner_required'
  constructor(
    code: 'invalid_url' | 'missing_token' | 'invalid_token' | 'missing_scope' | 'auth_rejected' | 'unreachable' | 'scope_not_authorised' | 'scope_conflict' | 'owner_required',
    message: string,
    readonly authorised: string[] = [],
    /** On a `scope_conflict` that `overwriteScope` would replace: the store that has the scope. */
    readonly holder?: string,
  ) {
    super(code, message)
    this.code = code
    this.name = 'AddRemoteStoreError'
  }
}


/** True when `child` is strictly inside `parent` (both already canonical). */
export function isUnder(child: string, parent: string): boolean {
  if (child === parent) return false
  return child.startsWith(parent.endsWith(sep) ? parent : parent + sep)
}

/**
 * The injection counter (best-effort) is skipped when a caller deadline leaves
 * less than this. On a YAML store the counter is a corpus reload plus a
 * whole-file rewrite — ~1.8 s at 14k engrams — that cannot be interrupted, so
 * starting it near the deadline loses the finished ranking to the race.
 */
export const BOOKKEEPING_RESERVE_MS = 2000
