import { logger } from '../logger.js'
import { ScopeMetadataSchema, type ScopeMetadata } from '../schemas/scope-metadata.js'
import { safeOrigin } from './authenticated-fetch.js'

/**
 * `/api/v1/me` response types, host/path/date grammar validators, and trust
 * boundary parser (split from store/remote-store.ts).
 */

/**
 * Capability a server advertises in `GET /api/v1/me` → `capabilities[]` when it
 * honours `source` on `POST /engrams/:id/feedback`.
 */
export const FEEDBACK_SOURCE_CAPABILITY = 'feedback.source'

/**
 * Capability a server advertises when it takes a save with `commitment: draft`
 * into its review queue, and gives it to nobody else before it is approved.
 */
export const DRAFT_CAPABILITY = 'commitment.draft'

/** Host grammar for server-supplied strings. */
const HOST_RE = /^[a-z0-9.-]+(:\d{1,5})?$/
/** A bracketed IPv6 literal with an optional port, e.g. `[2001:db8::1]:8443`. */
const IPV6_HOST_RE = /^(\[[0-9a-f:.]+\])(?::(\d{1,5}))?$/

/**
 * A server-supplied host: a name or IPv4 address (HOST_RE), or a bracketed
 * IPv6 literal in the canonical form the URL parser prints, with an optional
 * port in range. No userinfo, path or other characters can pass.
 */
export function isSafeHost(h: string): boolean {
  if (HOST_RE.test(h)) return true
  const m = IPV6_HOST_RE.exec(h)
  if (!m) return false
  if (m[2] !== undefined && Number(m[2]) > 65535) return false
  try {
    return new URL(`http://${m[1]}/`).hostname === m[1]
  } catch {
    return false
  }
}

/** Path grammar for server-supplied project paths.
 *  Each segment must start with a word char to prevent path traversal (e.g. `..`). */
const PATH_RE = /^[\w][\w.-]*(\/[\w][\w.-]*)*$/
/** ISO-8601 date or date-time. `Date.parse` alone also accepts '1', '2026' and 'March 7, 2026'. */
const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?)?$/

/**
 * The resolved fields returned by GET /api/v1/me.
 * Older servers omit some fields; see per-field comments for the absent values.
 */
export interface MeResponse {
  username: string
  org_id: string
  role: string
  scopes: string[]
  scope_metadata: ScopeMetadata[]
  capabilities: string[]
  /** 'absent' when the server sent no field (older server). */
  scopes_status: 'ok' | 'not_synced' | 'absent'
  /** 'absent' when the server sent no field (older server). */
  scope_metadata_status: 'ok' | 'unavailable' | 'absent'
  /** undefined = field absent; null = GitLab not configured. */
  gitlab_host: string | null | undefined
  /** Host-neutral code host for `project_paths` (preferred over `gitlab_host` when present). */
  code_host?: string | null | undefined
  /** Only entries whose key is in `scopes` and whose value passes the path grammar. */
  project_paths: Record<string, string>
  /** undefined = absent = unknown; null = no expiry; string = ISO-8601. */
  key_expires_at: string | null | undefined
  /**
   * True when the body's `scopes` was missing, null, not an array, or an array
   * with a member that failed the grammar: `scopes` above is then not the
   * server's list, and discovery treats the answer as degraded (keeps a
   * non-empty cache). Absent/false = an explicit, valid array (`[]` included).
   */
  scopes_malformed?: boolean
}

/** Validate and normalise a parsed `/api/v1/me` JSON body at the trust boundary. */
export function parseMeResponse(json: unknown, url: string): MeResponse {
  // A 200 whose JSON body is not an object (a string, number, array or null) is
  // read as an older server that sent no fields — never a TypeError from `in`.
  const body = (json !== null && typeof json === 'object' && !Array.isArray(json)
    ? json : {}) as Record<string, unknown>
  // Values dropped at this boundary, as `field: reason` — never the value.
  const dropped: string[] = []
  // Optional, additive. Older servers omit it → []. Same safe-grammar
  // filter as scope names: nothing malformed enters from a hostile remote.
  const capabilities = Array.isArray(body['capabilities'])
    ? (body['capabilities'] as unknown[]).filter((c): c is string => typeof c === 'string' && /^[\w.:-]{1,64}$/.test(c))
    : []
  const rawScopes = body['scopes']
  const scopes = Array.isArray(rawScopes)
    // Validate every /me scope to a safe grammar at the trust boundary:
    //  - a non-string element would later throw in isSharedScope's
    //    `scope.startsWith(...)` BEFORE the per-scope try/catch — drop non-strings.
    //  - scope names render verbatim into the session-start guide (the
    //    agent's directive surface); a name carrying newlines/control chars is a
    //    prompt-injection channel — require `[\w:./-]+` (allows group:org/team,
    //    user:*, etc.) so nothing malformed enters from a hostile/MITM remote.
    ? (rawScopes as unknown[]).filter((s): s is string => typeof s === 'string' && /^[\w:./-]+$/.test(s))
    : []
  // Only an explicit array whose every member passed is the server's list.
  // Missing/null/non-array or a dropped member must not read as an
  // authoritative [] that clears a cache.
  const scopes_malformed = !Array.isArray(rawScopes) || scopes.length !== (rawScopes as unknown[]).length
  if (scopes_malformed && rawScopes !== undefined) dropped.push(Array.isArray(rawScopes) ? `scopes: ${(rawScopes as unknown[]).length - scopes.length} invalid` : 'scopes: not a list')

  // scopes_status — unknown values → 'absent' (forward-compat)
  const rawScopesStatus = body['scopes_status']
  const scopes_status: MeResponse['scopes_status'] =
    rawScopesStatus === 'ok' || rawScopesStatus === 'not_synced' ? rawScopesStatus : 'absent'

  // scope_metadata_status — unknown values → 'absent'
  const rawScopeMetadataStatus = body['scope_metadata_status']
  const scope_metadata_status: MeResponse['scope_metadata_status'] =
    rawScopeMetadataStatus === 'ok' || rawScopeMetadataStatus === 'unavailable'
      ? rawScopeMetadataStatus : 'absent'

  // gitlab_host — must pass host grammar; null stays null; absent → undefined
  const rawGitlabHost = body['gitlab_host']
  const gitlab_host: MeResponse['gitlab_host'] =
    rawGitlabHost === null ? null
    : typeof rawGitlabHost === 'string' && isSafeHost(rawGitlabHost) ? rawGitlabHost
    : undefined
  if (rawGitlabHost !== undefined && gitlab_host === undefined) dropped.push('gitlab_host: invalid')

  // code_host — host-neutral equivalent of gitlab_host (#1980); same host grammar
  const rawCodeHost = body['code_host']
  const code_host: MeResponse['code_host'] =
    rawCodeHost === null ? null
    : typeof rawCodeHost === 'string' && isSafeHost(rawCodeHost) ? rawCodeHost
    : undefined
  if (rawCodeHost !== undefined && code_host === undefined) dropped.push('code_host: invalid')

  // project_paths — only entries whose key is in scopes AND whose value
  // passes the path grammar; an absent field yields {}
  const project_paths: Record<string, string> = {}
  const rawPaths = body['project_paths']
  if (rawPaths !== null && typeof rawPaths === 'object') {
    let notGranted = 0
    let badPath = 0
    for (const [k, v] of Object.entries(rawPaths as Record<string, unknown>)) {
      if (!scopes.includes(k)) notGranted++
      else if (typeof v !== 'string' || !PATH_RE.test(v)) badPath++
      else project_paths[k] = v
    }
    if (notGranted) dropped.push(`project_paths: ${notGranted} not-granted`)
    if (badPath) dropped.push(`project_paths: ${badPath} invalid`)
  }

  // key_expires_at — absent → undefined (unknown); null → null (no expiry);
  // a string that is not valid ISO-8601 → undefined
  const rawKeyExpiry = body['key_expires_at']
  const key_expires_at: MeResponse['key_expires_at'] =
    !('key_expires_at' in body) ? undefined
    : rawKeyExpiry === null ? null
    : typeof rawKeyExpiry === 'string' && ISO_8601_RE.test(rawKeyExpiry) && !isNaN(Date.parse(rawKeyExpiry)) ? rawKeyExpiry
    : undefined
  if (rawKeyExpiry !== undefined && key_expires_at === undefined) dropped.push('key_expires_at: invalid')
  if (dropped.length) {
    logger.warning(`[plur:remote-store] ${safeOrigin(url)} sent /me fields that do not conform (${dropped.join('; ')}) — DROPPED.`)
  }

  return {
    username: typeof body['username'] === 'string' ? body['username'] : '',
    org_id:   typeof body['org_id'] === 'string' ? body['org_id'] : '',
    role:     typeof body['role'] === 'string' ? body['role'] : '',
    scopes,
    capabilities,
    scopes_status,
    scope_metadata_status,
    gitlab_host,
    ...(code_host !== undefined ? { code_host } : {}),
    project_paths,
    key_expires_at,
    ...(scopes_malformed ? { scopes_malformed: true } : {}),
    // Self-describing scope metadata served by the enterprise
    // `scopes` table. Validate each entry through the SAME ScopeMetadataSchema
    // the local config path uses — a hostile/old remote can send anything, so
    // drop entries that don't parse (and any whose `scope` isn't in the
    // authorized set, so a remote can't smuggle metadata for an unrelated
    // scope into discovery). Absent/empty → [] (older servers).
    scope_metadata: Array.isArray(body['scope_metadata'])
      ? (body['scope_metadata'] as unknown[]).flatMap((m) => {
          const parsed = ScopeMetadataSchema.safeParse(m)
          if (!parsed.success) {
            // Log PATHS and CODES only, never server-controlled values.
            const why = parsed.error.issues
              .map(i => `${i.path.join('.') || '(root)'}: ${i.code}`)
              .join('; ')
            const rawScope = (m as { scope?: unknown } | null)?.scope
            const safeScope = typeof rawScope === 'string' && scopes.includes(rawScope)
              ? rawScope.replace(/[^\w:./-]/g, '?').slice(0, 64)
              : '<a scope not granted>'
            logger.warning(
              `[plur:remote-store] ${safeOrigin(url)} sent scope metadata for "${safeScope}" that does not conform ` +
              `(${why}) — DROPPED. That scope cannot participate in covers-based auto-routing until the ` +
              `server sends a conforming shape, so unscoped writes may fall back to the personal default.`,
            )
            return []
          }
          if (!scopes.includes(parsed.data.scope)) return []
          return [parsed.data]
        })
      : [],
  }
}
