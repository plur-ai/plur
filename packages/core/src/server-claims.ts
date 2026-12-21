/**
 * What a team server may claim on this machine: the git host and groups whose
 * repositories it maps to its scopes, and the scopes an unscoped save may be
 * routed to. Recorded when the owner signs in (`enterprise.accepted` on the
 * server entry, a block older versions carry along unread); a later /me
 * answer can use less of it. More of it has no effect until the owner accepts
 * it, except a new repository in a recorded group of the recorded host.
 *
 * The server's answer stays in `discovery` as it was sent. The record is
 * applied where the answer is read, so an answer an older version wrote is
 * held to it too.
 */
import { safeOrigin } from './store/authenticated-fetch.js'

export interface AcceptedClaims {
  git_host: string | null
  /** Top-level groups or owners, lower case. A host alone matches nothing. */
  git_groups: string[]
  scopes: string[]
  /** When the owner last accepted something; absent while nothing was. */
  at?: string
}

/** What one server claims beyond its record. */
export interface HeldServerClaims {
  /** The server's origin. */
  server: string
  /** The host of `paths`. */
  git_host?: string
  /** scope → repository path, not used for routing. */
  paths: Record<string, string>
  /** Scopes an unscoped save is not routed to. */
  scopes: string[]
  /** Scopes granted later under pinning.agents request or deny: nothing is read from or saved to them (#1940). */
  not_mounted?: string[]
}

type Raw = Record<string, unknown>
const obj = (v: unknown): Raw | undefined => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Raw : undefined)
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
const groupOf = (path: string): string => path.split('/')[0].toLowerCase()
const union = (a: string[], b: string[]): string[] => [...new Set([...a, ...b])]

function claimed(entry: Raw): { host: string | null; paths: Record<string, string> } {
  const d = obj(entry.discovery) ?? {}
  return {
    host: typeof d.code_host === 'string' ? d.code_host : (typeof d.gitlab_host === 'string' ? d.gitlab_host : null),
    paths: Object.fromEntries(Object.entries(obj(d.project_paths) ?? {}).filter((p): p is [string, string] => typeof p[1] === 'string')),
  }
}

/**
 * The entry's record. An entry without one was written by an earlier version:
 * what it holds counts as accepted. A record that cannot be read accepts nothing.
 */
export function acceptedClaims(entry: Raw): AcceptedClaims {
  const enterprise = obj(entry.enterprise) ?? {}
  if (!('accepted' in enterprise)) {
    const { host, paths } = claimed(entry)
    const at = obj(entry.discovery)?.discovered_at
    const groups = [...new Set(Object.values(paths).map(groupOf))]
    return {
      git_host: host, git_groups: groups,
      scopes: union([...strings(entry.scopes), ...strings(entry.pinned_scopes)], typeof entry.scope === 'string' ? [entry.scope] : []),
      ...(typeof at === 'string' ? { at } : {}),
    }
  }
  const a = obj(enterprise.accepted) ?? {}
  return {
    git_host: typeof a.git_host === 'string' ? a.git_host : null,
    git_groups: strings(a.git_groups).filter(g => g !== ''),
    scopes: strings(a.scopes),
    ...(typeof a.at === 'string' ? { at: a.at } : {}),
  }
}

/** The host and paths the server claims, cut to its record: what routing uses. */
export function acceptedGitClaims(entry: Raw): { gitlab_host: string | null; project_paths: Record<string, string> } {
  const a = acceptedClaims(entry)
  const { host, paths } = claimed(entry)
  if (host === null || host !== a.git_host) return { gitlab_host: null, project_paths: {} }
  return { gitlab_host: host, project_paths: Object.fromEntries(Object.entries(paths).filter(([, p]) => a.git_groups.includes(groupOf(p)))) }
}

/** `entry` with `more` added to its record, or with the record it had written out. A new host starts its groups anew. */
export function withAccepted<T extends Raw>(entry: T, had: AcceptedClaims, more?: { host?: string | null; paths: Record<string, string>; scopes: string[]; at: string }): T {
  const host = more && typeof more.host === 'string' ? more.host : had.git_host
  const accepted: AcceptedClaims = !more ? had : {
    git_host: host,
    git_groups: union(host === had.git_host ? had.git_groups : [], Object.values(more.paths).map(groupOf)),
    scopes: union(had.scopes, more.scopes),
    at: more.at,
  }
  return { ...entry, enterprise: { ...obj(entry.enterprise), accepted } }
}

const notMounted = (entry: Raw): string[] => strings(obj(entry.discovery)?.not_mounted)

/**
 * The scopes of a refresh under pinning.agents request or deny: those already
 * served or accepted are mounted, a new one waits for the owner. One the
 * server no longer lists is in neither.
 */
export function splitGranted(entry: Raw, granted: readonly string[]): { mounted: string[]; waiting: string[] } {
  const known = new Set([...acceptedClaims(entry).scopes, ...strings(entry.scopes), ...strings(entry.pinned_scopes), entry.scope]
    .filter((x): x is string => typeof x === 'string').map(x => x.toLowerCase()))
  return { mounted: granted.filter(g => known.has(g.toLowerCase())), waiting: granted.filter(g => !known.has(g.toLowerCase())) }
}

/** `entry` with these waiting scopes mounted. */
export function mountWaiting<T extends Raw>(entry: T, scopes: readonly string[]): T {
  if (scopes.length === 0) return entry
  const { not_mounted: _was, ...discovery } = obj(entry.discovery) ?? {}
  const left = notMounted(entry).filter(x => !scopes.includes(x))
  return { ...entry, scopes: union(strings(entry.scopes), [...scopes]), discovery: { ...discovery, ...(left.length ? { not_mounted: left } : {}) } }
}

/** What each company server in a raw `stores` list claims beyond its record. */
export function heldClaims(rawStores: readonly unknown[]): Array<HeldServerClaims & { url: string }> {
  return rawStores.flatMap(r => {
    const entry = obj(r)
    if (!entry || typeof entry.url !== 'string' || !obj(entry.enterprise)) return []
    const listed = strings(entry.scopes)
    const waiting = notMounted(entry)
    const { host, paths } = claimed(entry)
    const taken = acceptedGitClaims(entry).project_paths
    const accepted = new Set([...acceptedClaims(entry).scopes, ...strings(entry.pinned_scopes), ...Object.keys(taken)])
    const held = host === null ? {} : Object.fromEntries(Object.entries(paths).filter(([s]) => (listed.includes(s) || waiting.includes(s)) && !(s in taken)))
    const scopes = listed.filter(s => !accepted.has(s))
    if (Object.keys(held).length === 0 && scopes.length === 0 && waiting.length === 0) return []
    return [{ url: entry.url, server: safeOrigin(entry.url), ...(Object.keys(held).length ? { git_host: host! } : {}), paths: held, scopes, ...(waiting.length ? { not_mounted: waiting } : {}) }]
  })
}

/** Lines for status and doctor. Hosts, paths and scopes passed the grammar of a /me answer. */
export function describeHeldClaims(held: readonly HeldServerClaims[]): string[] {
  return held.flatMap(h => [
    ...(h.git_host ? [`${h.server} wants saves from these repositories on ${h.git_host}: ${Object.values(h.paths).join(', ')}. `
      + 'You have not accepted that, so they stay on this machine. To accept, run `plur scopes accept` in a terminal.'] : []),
    ...(h.not_mounted?.length ? [`${h.server} now grants you ${h.not_mounted.join(', ')}. Not used here until you accept: run \`plur scopes accept\` in a terminal.`] : []),
    ...(h.scopes.length ? [`${h.server} added ${h.scopes.join(', ')} after you signed in. A save without a scope is not sent there. To accept, run \`plur scopes accept\` in a terminal.`] : []),
  ])
}
