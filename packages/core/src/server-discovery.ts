/**
 * Server scope discovery — pure rules for whether one GET /api/v1/me answer (or its error) replaces a server
 * entry's cached `scopes`. No network, no config writes.
 * - Failed, unauthorised, timed-out or network answers never replace the cache.
 * - `scopes_status: 'ok'` replaces it with the server's list, even [].
 * - A malformed list (`scopes_malformed`) or an answer with no `org_id` (every scope rejected, `org-prefix`) is
 *   `degraded` and never replaces a non-empty cache; only an explicit valid `[]` clears one.
 * - `not_synced`, or an older server answering [] without `scopes_status`, replaces only an empty cache.
 * - An answer whose org_id differs from `cachedOrgId` is `degraded` with `orgChanged` (security audit 2026-11-06).
 * - Accepted scopes are filtered to the server's org; a scope another store entry already serves (another
 *   server, or a local path store) is refused.
 */
import { isDeepStrictEqual } from 'node:util'
import type { MeResponse } from './store/remote-store.js'
import { normalizeEndpointUrl, safeOrigin } from './store/remote-store.js'
import { isServerStoreEntry, withCompatScope, entryMetadata, isSafeScopeName } from './store-expand.js'
import { isSharedScope } from './scope-util.js'
import { ServerStoreEntrySchema, StoreEntrySchema } from './schemas/config.js'
import { PlurError } from './errors.js'

export type DiscoveryStatus = 'ok' | 'not_synced' | 'failed' | 'auth_failed' | 'degraded'

export interface ScopeRejection {
  scope: string
  reason: 'org-prefix' | 'foreign-personal' | 'claimed-by-other-server'
}

export interface AcceptedDiscovery {
  status: DiscoveryStatus
  /** true → the caller writes `scopes` as the new cache. */
  replaceCache: boolean
  /** When replaceCache, the new list. When not, a copy of `cached`. */
  scopes: string[]
  rejected: ScopeRejection[]
  /** The answer named another org than `cachedOrgId`; nothing was accepted. */
  orgChanged?: true
}

export interface AcceptDiscoveredScopesInput {
  me: MeResponse | null
  error?: { status?: number; message: string }
  cached: string[]
  /** scope → url (or `path:<dir>`) of the other store entry that already serves it. */
  otherServersScopes: ReadonlyMap<string, string>
  /** `discovery.org_id` from sign-in or first discovery; an answer naming another org is not trusted. */
  cachedOrgId?: string
}

const ORG_PREFIXED_KINDS = ['group', 'project', 'team', 'space'] as const

function orgRejection(scope: string, orgId: string, username: string): ScopeRejection['reason'] | null {
  if (!orgId) return 'org-prefix'
  if (scope.startsWith('user:')) {
    return scope.toLowerCase() === `user:${orgId}:${username}`.toLowerCase() ? null : 'foreign-personal'
  }
  if (scope === `org:${orgId}`) return null
  for (const kind of ORG_PREFIXED_KINDS) {
    const head = `${kind}:${orgId}`
    if (scope === head || scope.startsWith(`${head}/`)) return null
  }
  return 'org-prefix'
}

function filterScopes(
  me: MeResponse,
  otherServersScopes: ReadonlyMap<string, string>,
): { scopes: string[]; rejected: ScopeRejection[] } {
  const scopes: string[] = []
  const rejected: ScopeRejection[] = []
  for (const scope of me.scopes) {
    const reason =
      orgRejection(scope, me.org_id, me.username) ??
      (otherServersScopes.has(scope) ? 'claimed-by-other-server' : null)
    if (reason) rejected.push({ scope, reason })
    else scopes.push(scope)
  }
  return { scopes, rejected }
}

/**
 * Pure decision table for scope discovery.
 *
 * Takes a /me answer (or an error) and the existing cache, and decides
 * whether to replace the cached scope list and which scopes to accept.
 * Never reads from disk, never writes to disk, no I/O.
 */
export function acceptDiscoveredScopes(input: AcceptDiscoveredScopesInput): AcceptedDiscovery {
  const { me, error, cached, otherServersScopes, cachedOrgId } = input
  const keep = (status: DiscoveryStatus, rejected: ScopeRejection[] = []): AcceptedDiscovery =>
    ({ status, replaceCache: false, scopes: [...cached], rejected })
  const empty = (status: DiscoveryStatus, rejected: ScopeRejection[] = []): AcceptedDiscovery =>
    ({ status, replaceCache: true, scopes: [], rejected })

  if (error || !me) {
    const status = error?.status
    return keep(status === 401 || status === 403 ? 'auth_failed' : 'failed')
  }

  // A malformed scope list (missing, null, not an array, or a member that
  // failed the grammar) is not the server's list: whatever scopes_status
  // says, it never clears or replaces a non-empty cache.
  if (me.scopes_malformed) {
    return cached.length > 0 ? keep('degraded') : empty('degraded')
  }

  // An empty org_id means the server's response cannot be checked against an
  // org — treat it as degraded regardless of scopes_status. not_synced is
  // excluded because its scope list is always [], so there is nothing to check.
  if (!me.org_id && me.scopes_status !== 'not_synced') {
    const rejected = me.scopes.map((scope): ScopeRejection => ({ scope, reason: 'org-prefix' }))
    return cached.length > 0 ? keep('degraded', rejected) : empty('degraded', rejected)
  }

  // security audit 2026-11-06: the org filter trusts this answer's org_id, so it is bound to the cached org
  if (cachedOrgId && me.org_id && me.org_id.toLowerCase() !== cachedOrgId.toLowerCase()) {
    return { ...keep('degraded', me.scopes.map((scope): ScopeRejection => ({ scope, reason: 'org-prefix' }))), orgChanged: true }
  }

  switch (me.scopes_status) {
    case 'ok':
      return { status: 'ok', replaceCache: true, ...filterScopes(me, otherServersScopes) }
    case 'not_synced':
      return cached.length > 0 ? keep('not_synced') : empty('not_synced')
    default: {
      // 'absent': an older server that does not say whether its list is real.
      if (me.scopes.length > 0) return { status: 'ok', replaceCache: true, ...filterScopes(me, otherServersScopes) }
      return cached.length > 0 ? keep('degraded') : empty('degraded')
    }
  }
}

// ── Registration and fold ────────────────────────────────────────────────────

/** Why a per-scope entry on the registered server was not folded into it. */
export type FoldKeptReason =
  | 'different-token' | 'different-token-env' | 'readonly-differs'
  /** Its explicit `shared` flag is not the one the scope expands with. */
  | 'shared-differs'
  /** Its scope fails the safe grammar, so expansion would drop it. */
  | 'invalid-scope'
  /** Another entry that stays (another key, server or path) also serves the
   *  scope; which of them a write takes depends on config order, so moving it
   *  into the server entry could move the scope onto another key. */
  | 'scope-served-elsewhere'
  /** Its metadata differs from another source for the scope (another entry
   *  folded with it, or the server entry's own settings); the one in force
   *  is the first in config order, so merging could change it — for one,
   *  weaken a sensitivity policy. */
  | 'metadata-differs'
  /** The loader rejects the entry (schema), so it serves nothing today;
   *  folding it would start sending its scope to the server. */
  | 'invalid-entry'

export interface FoldReport {
  /** Per-scope entries absorbed into the server entry. */
  folded: Array<{ scope: string }>
  /** Per-scope entries on the same server left as they are, and why. */
  kept_separate: Array<{ scope: string; why: FoldKeptReason }>
  /** Outbox entries per scope the server entry serves, after the fold. */
  queued_by_scope: Record<string, number>
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === 'object' && !Array.isArray(v)
}

/** A non-empty string, else undefined (an empty token is no token). */
function str(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined
}

/** Positions of the server entries (url + own `scopes`) whose url has the
 *  canonical endpoint identity `key` ({@link normalizeEndpointUrl}). */
function serverEntriesAt(rawStores: unknown[], key: string): number[] {
  return rawStores.flatMap((r, i) =>
    isPlainObj(r) && isServerStoreEntry(r) && typeof r.url === 'string' && normalizeEndpointUrl(r.url) === key ? [i] : [])
}

/** The scopes a raw entry serves: its `scope`, and a server entry's `scopes`
 *  and `pinned_scopes`. */
export function servedScopes(r: unknown): string[] {
  if (!isPlainObj(r)) return []
  const out = typeof r.scope === 'string' ? [r.scope] : []
  for (const k of ['scopes', 'pinned_scopes'] as const) {
    const v = r[k]
    if (Array.isArray(v)) for (const x of v) if (typeof x === 'string') out.push(x)
  }
  return out
}

/** Whether a served scope `x` competes with `scope` for a write: equal, or for
 *  a personal `user:` scope equal case-folded (the personal selection folds). */
function sameRoute(x: string, scope: string): boolean {
  if (x === scope) return true
  return scope.toLowerCase().startsWith('user:') && x.toLowerCase() === scope.toLowerCase()
}

/**
 * Whether the server entry at `si` of `stores`, newly serving the personal
 * scope `scope`, could take its writes from an entry that serves it now
 * (scope-target.ts `personalStoreEntry`: exact matches, else case-folded; a
 * path entry, then a writable url entry, then a readonly one; config order
 * breaks ties). Judged on every raw entry, valid at load or not, so an entry
 * the loader drops cannot hide a takeover: true when any other url entry
 * serving it exactly would rank behind this one, when one serves it only in
 * another letter case, or when a path entry serves it only in another case.
 */
function personalScopeHolders(stores: unknown[], si: number, scope: string): number[] {
  const me = stores[si] as Record<string, unknown>
  const rank = (r: Record<string, unknown>): number => (r.readonly === true ? 2 : 1)
  return stores.flatMap((r, j) => {
    if (!isPlainObj(r)) return []
    const served = servedScopes(r)
    // The entry itself, after the fold, serving it in another case: an entry
    // folded into it served the personal scope (case-folded) before.
    if (j === si) return served.some(x => x !== scope && x.toLowerCase() === scope.toLowerCase()) ? [j] : []
    const exact = served.includes(scope)
    if (!exact) return served.some(x => x.toLowerCase() === scope.toLowerCase()) ? [j] : []
    if (typeof r.url !== 'string') return []
    return rank(me) < rank(r) || (rank(me) === rank(r) && si < j) ? [j] : []
  })
}

/**
 * An entry that holds the personal scope's writes, as `plur login` names it:
 * the url's origin (never a user name, password or key) or the path,
 * the scope as that entry spells it, and whether it is readonly. `sameServer`
 * marks the server entry being registered itself, serving the scope in
 * another letter case; that one is not removed for the caller.
 */
export interface ScopeHolder {
  url?: string
  path?: string
  scope: string
  readonly: boolean
  sameServer?: true
}

/**
 * Registration refused: another entry takes the personal scope's writes and
 * registering would take them over (the installer offers to remove the
 * stale entry). `holders` names those entries;
 * `removable` is true when all of them are separate entries that
 * `removeStale` can remove.
 */
export class PersonalScopeTakenError extends PlurError {
  constructor(message: string, readonly personalScope: string, readonly holders: ScopeHolder[], readonly removable: boolean) {
    super('personal_scope_taken', message)
    this.name = 'PersonalScopeTakenError'
  }
}

function describeHolder(r: Record<string, unknown>, scope: string, sameServer: boolean): ScopeHolder {
  const served = servedScopes(r)
  const variant = served.find(x => x !== scope && x.toLowerCase() === scope.toLowerCase())
  const spelled = (sameServer ? variant : served.find(x => x === scope) ?? variant) ?? scope
  return {
    ...(typeof r.url === 'string' ? { url: safeOrigin(r.url) } : typeof r.path === 'string' ? { path: r.path } : {}),
    scope: spelled,
    readonly: r.readonly === true,
    ...(sameServer ? { sameServer: true as const } : {}),
  }
}

/**
 * Registration with `keepSignIn` refused: config.yaml already holds a sign-in
 * (an entry with that server's url) for the server, which is never replaced.
 * Names the origin only.
 */
export class SignInHeldError extends PlurError {
  constructor(message: string) {
    super('sign_in_held', message)
    this.name = 'SignInHeldError'
  }
}

/** True when a url string carries a user name or password. */
function hasUserinfo(url: unknown): boolean {
  if (typeof url !== 'string') return false
  try { const u = new URL(url); return u.username !== '' || u.password !== '' } catch { return false }
}

/** The reason a same-server per-scope entry is not folded, or null to fold it.
 *  The credential is compared as stored on disk: the reference (`token_env`)
 *  first, then the inline key, then `readonly`. */
function keptReason(r: Record<string, unknown>, scope: string, token: string | undefined, tokenEnv: string | undefined,
  readonly: boolean): FoldKeptReason | null {
  // `__proto__` would set the prototype of scope_settings, not a key of it.
  if (!isSafeScopeName(scope) || scope === '__proto__') return 'invalid-scope'
  if (!StoreEntrySchema.safeParse(r).success) return 'invalid-entry'
  if (str(r.token_env) !== tokenEnv) return 'different-token-env'
  if (str(r.token) !== token) return 'different-token'
  if ((r.readonly === true) !== readonly) return 'readonly-differs'
  if (typeof r.shared === 'boolean' && r.shared !== isSharedScope(scope)) return 'shared-differs'
  return null
}

/**
 * Fold the per-scope entries on one server into that server's one entry (pure; input not modified).
 * `rawStores` must hold exactly one entry with `serverUrl`'s canonical endpoint identity, else this throws.
 * A per-scope url entry on that server is folded when its `token_env`, `token` and `readonly` match (and its scope
 * is valid): its scope joins `pinned_scopes` and its other metadata goes to `scope_settings[scope]`.
 * Routes never change: the server entry keeps its position, and an entry is not folded when an entry that stays
 * serves its scope (`scope-served-elsewhere`).
 * `adoptSettings` (the installer's legacy upgrade, #1954): for these scopes a server entry that serves the scope
 * with no settings of its own takes the folded entries' settings, where otherwise that is `metadata-differs`.
 */
export function foldStoresIntoServerEntry(
  rawStores: unknown[], serverUrl: string, token: string | undefined, tokenEnv: string | undefined,
  adoptSettings?: ReadonlySet<string>,
): { stores: unknown[]; report: Omit<FoldReport, 'queued_by_scope'> } {
  const key = normalizeEndpointUrl(serverUrl)
  const at = serverEntriesAt(rawStores, key)
  if (at.length !== 1) {
    throw new Error(at.length
      ? `more than one server entry in config.yaml is for ${safeOrigin(serverUrl)}, so which one the scopes belong to is ambiguous. Nothing was changed. Keep one of them.`
      : `there is no server entry for ${safeOrigin(serverUrl)} in config.yaml. Nothing was changed.`)
  }
  const si = at[0]
  const server: Record<string, unknown> = { ...(rawStores[si] as Record<string, unknown>) }
  const readonly = server.readonly === true
  const pinned = Array.isArray(server.pinned_scopes) ? [...server.pinned_scopes] : []
  const settings: Record<string, unknown> = isPlainObj(server.scope_settings) ? { ...server.scope_settings } : {}
  const report: Omit<FoldReport, 'queued_by_scope'> = { folded: [], kept_separate: [] }
  const tok = str(token)
  const env = str(tokenEnv)

  // Pass 1: the entries that hold the server entry's key and could fold.
  const why = new Map<number, FoldKeptReason | null>()
  rawStores.forEach((r, i) => {
    if (i === si) return
    const candidate = isPlainObj(r) && !isServerStoreEntry(r) && typeof r.url === 'string' && r.path === undefined &&
      typeof r.scope === 'string' && r.scope !== '' && normalizeEndpointUrl(r.url) === key
    if (candidate) why.set(i, keptReason(r as Record<string, unknown>, r.scope as string, tok, env, readonly))
  })
  // Pass 2: an entry that stays and serves the same scope keeps it separate.
  for (const [i, w] of why) {
    if (w !== null) continue
    const scope = (rawStores[i] as Record<string, unknown>).scope as string
    // The same spelling counts from an entry that stays; another letter case
    // of a personal scope counts from any entry, the server entry and other
    // folding ones included, since the personal selection folds case.
    const elsewhere = rawStores.some((r, j) => j !== i && servedScopes(r).some(x =>
      sameRoute(x, scope) && (x !== scope || (j !== si && why.get(j) !== null))))
    if (elsewhere) why.set(i, 'scope-served-elsewhere')
  }
  // Pass 3: fold a scope only when its metadata in force does not change.
  const byScope = new Map<string, number[]>()
  for (const [i, w] of why) {
    if (w !== null) continue
    const scope = (rawStores[i] as Record<string, unknown>).scope as string
    byScope.set(scope, [...(byScope.get(scope) ?? []), i])
  }
  for (const [scope, idx] of byScope) {
    const own = {
      ...(server.scope === scope ? entryMetadata(server) : {}),
      ...(isPlainObj(settings[scope]) ? entryMetadata(settings[scope] as Record<string, unknown>) : {}),
    }
    // The scope's metadata once folded is the server entry's (dormant or
    // not) with the folded entries' over it; every source the scope had in
    // force must already have exactly that, absent keys included (`dial` is
    // read per entry): the folding entries, and the server entry when it
    // serves the scope.
    const mds = idx.map(i => entryMetadata(rawStores[i] as Record<string, unknown>))
    const after = Object.assign({}, own, ...mds) as Record<string, unknown>
    const adopted = adoptSettings?.has(scope) === true && Object.keys(own).length === 0
    const sources = [...(servedScopes(server).includes(scope) && !adopted ? [own] : []), ...mds]
    if (sources.some(m => !isDeepStrictEqual(m, after))) {
      for (const i of idx) why.set(i, 'metadata-differs')
    }
  }

  const slot = Symbol('server entry')
  const out: unknown[] = []
  rawStores.forEach((r, i) => {
    if (i === si) { out.push(slot); return }
    if (!why.has(i)) { out.push(r); return }
    const entry = r as Record<string, unknown>
    const scope = entry.scope as string
    const w = why.get(i)!
    if (w) { report.kept_separate.push({ scope, why: w }); out.push(r); return }
    report.folded.push({ scope })
    if (!pinned.includes(scope)) pinned.push(scope)
    const md = entryMetadata(entry)
    if (Object.keys(md).length) {
      const existing = isPlainObj(settings[scope]) ? settings[scope] as Record<string, unknown> : {}
      settings[scope] = { ...existing, ...md }
    }
  })
  if (!report.folded.length) return { stores: [...rawStores], report }
  server.pinned_scopes = pinned
  if (Object.keys(settings).length) server.scope_settings = settings
  return { stores: out.map(r => (r === slot ? server : r)), report }
}

export interface ServerRegistration {
  url: string
  /** The key, stored inline when no `tokenEnv` is given. */
  token?: string
  /** The variable the key is read from; the entry then stores only this name. */
  tokenEnv?: string
  /** The compat `scope`: the personal scope the server's /me answer names
   *  (the caller holds that answer). */
  personalScope: string
  /** Merged into the entry's `enterprise` block. */
  enterprise?: Record<string, string>
  /** Remove the entries that hold the personal scope (the ones a
   *  {@link PersonalScopeTakenError} names) and register, in one result.
   *  Refused when one of them cannot be removed. */
  removeStale?: boolean
  /** Refuse with {@link SignInHeldError} when any entry for this server's
   *  url already holds a key (token or token_env); judged on the file under
   *  the lock. */
  keepSignIn?: boolean
  /** Installer-only upgrade of one exact personal legacy JWT route. The caller
   * has verified the new key and personal scope through a fresh /me response. */
  migrateLegacyPersonal?: boolean
  /** Installer-only upgrade of the server's other legacy JWT entries (#1954):
   * the shared scopes the new key was granted, from the same fresh /me
   * response. An entry for a scope not listed here stays as it is. */
  migrateLegacyScopes?: readonly string[]
}

// Format recognition only, never authentication or identity evidence. Identity
// comes from the new key's /me response, not these unsigned local claims.
function legacyJwt(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > 16384 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)) return false
  try {
    const [header, payload] = value.split('.').slice(0, 2).map(part => JSON.parse(Buffer.from(part, 'base64url').toString('utf8')))
    return isPlainObj(header) && typeof header.alg === 'string' && header.alg.toLowerCase() !== 'none' && isPlainObj(payload)
  } catch { return false }
}

/** A per-scope entry an earlier client wrote for the server `key`: an inline
 *  legacy token, writable, and nothing else but its scope and metadata. */
function isLegacyScopeEntry(r: unknown, key: string): r is Record<string, unknown> & { scope: string; url: string } {
  return isPlainObj(r) && typeof r.scope === 'string' && r.scope !== '' &&
    typeof r.url === 'string' && normalizeEndpointUrl(r.url) === key && !hasUserinfo(r.url) &&
    !('path' in r) && !('token_env' in r) && !('scopes' in r) && !('enterprise' in r) &&
    (r.readonly === undefined || r.readonly === false) && legacyJwt(r.token)
}

/**
 * The legacy per-scope entries that sit beside a server entry which serves
 * the same scope, per server (pure; `plur doctor` warns about them, #1954).
 * Each such scope is served twice, once with a token that has expired or
 * will. Names the server by origin only.
 */
export function legacyScopeEntries(rawStores: unknown[]): Array<{ server: string; scopes: string[] }> {
  const out: Array<{ server: string; scopes: string[] }> = []
  for (const s of rawStores) {
    if (!isPlainObj(s) || !isServerStoreEntry(s) || typeof s.url !== 'string') continue
    const key = normalizeEndpointUrl(s.url)
    const served = servedScopes(s)
    const scopes = rawStores.flatMap(r => (isLegacyScopeEntry(r, key) && served.includes(r.scope) ? [r.scope] : []))
    if (scopes.length) out.push({ server: safeOrigin(s.url), scopes })
  }
  return out
}

/**
 * Register a server entry in a raw `stores` array (pure).
 * - None for the url's endpoint identity: add `{ url, token | token_env, scope: personalScope, enterprise, scopes: [] }`.
 * - Exactly one: update in place — replace its key, merge `opts.enterprise`, set a new compat `scope` via
 *   {@link withCompatScope}; keep every other key.
 * - More than one: throws.
 * Then {@link foldStoresIntoServerEntry} folds per-scope entries with the same key. `unchanged` = result equals input.
 */
export function registerServerEntry(rawStores: unknown[], reg: ServerRegistration): {
  stores: unknown[]; status: 'added' | 'updated' | 'unchanged'; report: Omit<FoldReport, 'queued_by_scope'>; entry: Record<string, unknown>
  removed: ScopeHolder[]; migratedLegacy: boolean
  /** One scope per legacy entry `migrateLegacyScopes` replaced, in config order. */
  migratedLegacyScopes: string[]
} {
  // One object per position: YAML aliases load as the same object at several
  // positions, and the holders are mapped back to their positions by identity.
  // A shallow copy changes no content.
  rawStores = rawStores.map(r => (isPlainObj(r) ? { ...r } : r))
  const key = normalizeEndpointUrl(reg.url)
  // A sign-in: an entry for the url with a key or a key reference (token or
  // token_env, set or not); an entry with neither signs nothing in.
  if (reg.keepSignIn && rawStores.some(r => isPlainObj(r) && typeof r.url === 'string' && normalizeEndpointUrl(r.url) === key &&
    ((typeof r.token === 'string' && r.token !== '') || (typeof r.token_env === 'string' && r.token_env !== '')))) {
    throw new SignInHeldError(`config.yaml already holds a sign-in for ${safeOrigin(reg.url)}; it is kept. Nothing was changed.`)
  }
  const at = serverEntriesAt(rawStores, key)
  if (at.length > 1) {
    throw new Error(`more than one server entry in config.yaml is for ${safeOrigin(reg.url)}, so which key to replace is ambiguous. Nothing was changed. Keep one of them.`)
  }
  const tokenEnv = str(reg.tokenEnv)
  const token = tokenEnv ? undefined : str(reg.token)
  const cred: Record<string, unknown> = tokenEnv ? { token_env: tokenEnv } : { token }
  let migratedLegacy = false
  let legacyMetadata: Record<string, unknown> = {}
  if (reg.migrateLegacyPersonal && token && !tokenEnv) {
    const candidates = rawStores.filter(r => isLegacyScopeEntry(r, key) && r.scope === reg.personalScope &&
      keptReason({ ...r, token }, reg.personalScope, token, undefined, false) === null)
    if (candidates.length) {
      const routes = rawStores.filter(r => servedScopes(r).some(scope => scope.toLowerCase() === reg.personalScope.toLowerCase()))
      const existing = at.length === 1 ? rawStores[at[0]] as Record<string, unknown> : undefined
      const matchingServer = existing && existing.token === token && !('token_env' in existing) &&
        existing.scope === reg.personalScope && existing.readonly !== true &&
        ServerStoreEntrySchema.safeParse(existing).success && rawStores.indexOf(candidates[0]) < at[0] &&
        isDeepStrictEqual({ ...entryMetadata(existing), ...(isPlainObj(existing.scope_settings) && isPlainObj(existing.scope_settings[reg.personalScope]) ? entryMetadata(existing.scope_settings[reg.personalScope] as Record<string, unknown>) : {}) }, entryMetadata(candidates[0] as Record<string, unknown>))
      if (candidates.length !== 1 || routes.length !== (matchingServer ? 2 : 1) || (existing && !matchingServer)) throw new Error('The legacy personal route is ambiguous. Nothing was changed; inspect the competing config.yaml entries before signing in again.')
      legacyMetadata = entryMetadata(candidates[0] as Record<string, unknown>)
      rawStores = rawStores.map(r => r === candidates[0] ? { ...r as Record<string, unknown>, token } : r)
      migratedLegacy = true
    }
  }
  // The same upgrade for the server's other legacy entries (#1954), for the
  // shared scopes the caller says the new key was granted. Each is given the
  // new key so that the fold below takes it; one the fold leaves is put back
  // as it was, so an entry that stays never holds the new key.
  const input = rawStores
  const givenKey = new Map<unknown, Record<string, unknown> & { scope: string }>()
  if (reg.migrateLegacyScopes?.length && token && !tokenEnv) {
    const granted = new Set(reg.migrateLegacyScopes)
    rawStores = rawStores.map(r => {
      if (!isLegacyScopeEntry(r, key) || r.scope.toLowerCase().startsWith('user:') || !granted.has(r.scope)) return r
      const withKey = { ...r, token }
      givenKey.set(withKey, r)
      return withKey
    })
  }
  let stores: unknown[]
  if (at.length === 0) {
    stores = [...rawStores, { ...legacyMetadata, url: reg.url, ...cred, scope: reg.personalScope, enterprise: { ...(reg.enterprise ?? {}) }, scopes: [] }]
  } else {
    const i = at[0]
    const old = rawStores[i] as Record<string, unknown>
    if (hasUserinfo(old.url)) {
      throw new Error(`the server entry for ${safeOrigin(reg.url)} in config.yaml has a user name or password in its url. Nothing was changed. Remove them from the url (the key belongs in token or token_env), then register again.`)
    }
    // The old compat scope stays served by this entry (pinned) when nothing
    // else on it lists it: replacing it would drop its route, or hand it to
    // another entry with another key.
    const base: Record<string, unknown> = { ...old }
    const oldScope = old.scope
    if (typeof oldScope === 'string' && oldScope !== '' && oldScope !== reg.personalScope &&
      ![...(Array.isArray(old.scopes) ? old.scopes : []), ...(Array.isArray(old.pinned_scopes) ? old.pinned_scopes : [])].includes(oldScope)) {
      base.pinned_scopes = [...(Array.isArray(old.pinned_scopes) ? old.pinned_scopes : []), oldScope]
    }
    let e: Record<string, unknown> = withCompatScope(base, reg.personalScope)
    if (str(e.token_env) !== tokenEnv || str(e.token) !== token || ('token' in e && token === undefined) || ('token_env' in e && tokenEnv === undefined)) {
      e = { ...e }
      if (tokenEnv) { delete e.token; e.token_env = tokenEnv } else { delete e.token_env; e.token = token }
      e = withoutRememberedAccount(e)
    }
    const block = isPlainObj(e.enterprise) ? e.enterprise : undefined
    const merged = { ...(block ?? {}), ...(reg.enterprise ?? {}) }
    if (!block || !isDeepStrictEqual(block, merged)) e = { ...e, enterprise: merged }
    stores = rawStores.map((r, j) => (j === i ? e : r))
  }
  const fold = foldStoresIntoServerEntry(stores, reg.url, token, tokenEnv, new Set([...givenKey.values()].map(r => r.scope)))
  const report = fold.report
  const migratedLegacyScopes = [...givenKey].flatMap(([withKey, r]) => (fold.stores.includes(withKey) ? [] : [r.scope]))
  const folded = fold.stores.map(r => givenKey.get(r) ?? r)
  // From here the input is the entries as they were, so that an entry which
  // stays is the same object on both sides (holders, `unchanged`, a re-run).
  rawStores = input
  const entry = folded[serverEntriesAt(folded, key)[0]] as Record<string, unknown>
  // The compat scope is the one claim registration adds. When another entry
  // already takes the personal scope's writes, this entry must not take them
  // over (another server or key); a re-run with a new key for the entry that
  // already serves it changes its key, which is the point of the re-run.
  const si = serverEntriesAt(folded, key)[0]
  const parsed = ServerStoreEntrySchema.safeParse(entry)
  if (!parsed.success) {
    // Field paths only: a schema message can quote the value.
    throw new Error(`the server entry for ${safeOrigin(reg.url)} in config.yaml is not valid (${parsed.error.issues.map(it => it.path.join('.') || '(root)').join(', ')}), so it would not load. Nothing was changed. Fix or remove it, then register again.`)
  }
  // Only an entry that loaded served its scopes: one the loader rejected
  // (a numeric token, say) gets no re-run exemption.
  const oldEntry = at.length ? rawStores[at[0]] : undefined
  const alreadyServed = ServerStoreEntrySchema.safeParse(oldEntry).success && servedScopes(oldEntry).includes(reg.personalScope)
  if (!alreadyServed) {
    const holders = personalScopeHolders(folded, si, reg.personalScope)
    if (holders.length) {
      // Each holder as an entry of the input: a separate entry is the same
      // object in `folded`; a holder that is the server entry itself comes
      // from the input entries folded into it in another case (removable),
      // or from that entry's own scopes (not removable for the caller).
      const remove = new Set<number>()
      const named: ScopeHolder[] = []
      let removable = true
      const lower = reg.personalScope.toLowerCase()
      for (const j of holders) {
        if (j !== si) {
          const k = rawStores.indexOf(folded[j])
          if (k < 0) removable = false
          else remove.add(k)
          named.push(describeHolder(folded[j] as Record<string, unknown>, reg.personalScope, false))
          continue
        }
        const sources = rawStores.flatMap((r, k) => (k !== at[0] && !folded.includes(r) &&
          servedScopes(r).some(x => x !== reg.personalScope && x.toLowerCase() === lower) ? [k] : []))
        const own = at.length ? servedScopes(rawStores[at[0]]).some(x => x !== reg.personalScope && x.toLowerCase() === lower) : false
        if (own || !sources.length) {
          removable = false
          named.push(describeHolder(entry, reg.personalScope, true))
        }
        for (const k of sources) {
          remove.add(k)
          named.push(describeHolder(rawStores[k] as Record<string, unknown>, reg.personalScope, false))
        }
      }
      if (reg.removeStale && removable && remove.size) {
        const rest = registerServerEntry(rawStores.filter((_, k) => !remove.has(k)), { ...reg, removeStale: false })
        return { ...rest, status: rest.status === 'unchanged' ? 'updated' : rest.status, removed: named }
      }
      throw new PersonalScopeTakenError(`the personal scope ${reg.personalScope} is already served by another entry in config.yaml, and registering ${safeOrigin(reg.url)} would move its writes there. Nothing was changed. Remove that entry, then register again.`,
        reg.personalScope, named, removable)
    }
  }
  // An entry from an older sign-in to this same server, with another key,
  // keeps the personal writes while it serves the scope: nothing is taken over, so nothing above refuses, and
  // `plur login` warns. `removeStale` removes it when it serves only the
  // personal scope; one that also serves other scopes is left for the user.
  if (reg.removeStale && token !== undefined) {
    const lower = reg.personalScope.toLowerCase()
    const remove = new Set<number>()
    const named: ScopeHolder[] = []
    rawStores.forEach((r, k) => {
      if (!isPlainObj(r) || typeof r.url !== 'string' || normalizeEndpointUrl(r.url) !== key || r.token === token || folded.indexOf(r) === si) return
      const served = servedScopes(r)
      if (served.length === 0 || !served.every(x => x.toLowerCase() === lower)) return
      remove.add(k)
      named.push(describeHolder(r, reg.personalScope, false))
    })
    if (remove.size) {
      const rest = registerServerEntry(rawStores.filter((_, k) => !remove.has(k)), { ...reg, removeStale: false })
      return { ...rest, status: rest.status === 'unchanged' ? 'updated' : rest.status, removed: named }
    }
  }
  const status = at.length === 0 ? 'added' : isDeepStrictEqual(folded, rawStores) ? 'unchanged' : 'updated'
  return { stores: folded, status, report, entry, removed: [], migratedLegacy, migratedLegacyScopes }
}

/**
 * A server entry with a new key forgets the account its old key answered
 * as, so the next scope refresh takes the new key's account instead of
 * refusing it as a swap (owner review 2026-11-30). Unchanged when there is
 * nothing to forget.
 */
export function withoutRememberedAccount<T extends Record<string, unknown>>(entry: T): T {
  const d = entry.discovery
  if (!d || typeof d !== 'object' || Array.isArray(d) || !('username' in d)) return entry
  const { username: _forgotten, ...rest } = d as Record<string, unknown>
  return { ...entry, discovery: rest }
}
