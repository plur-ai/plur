/** Dependency-free scope-family predicates (re-exported by `index.ts`). */

/** Shared-scope prefixes (non-personal); personal scopes always pass project-scoped reads. */
export const SHARED_SCOPE_PREFIXES = ['group:', 'project:', 'space:', 'team:', 'org:', 'public'] as const

export function isSharedScope(scope: string): boolean {
  // Case-fold prefix check only; the stored scope value is never mutated.
  const s = scope.toLowerCase()
  // `'public'` lacks a `:` suffix, so require exact match or a `:`/`/` boundary.
  return SHARED_SCOPE_PREFIXES.some(p =>
    p === 'public'
      ? s === 'public' || s.startsWith('public:') || s.startsWith('public/')
      : s.startsWith(p),
  )
}

/** True for any non-shared scope (`local`, `global`, `user:*`, `agent:*`, etc.) — always visible under scoped reads; never hardcode `{local, global}`. */
export function isPersonalScope(scope: string): boolean {
  return !isSharedScope(scope)
}

/** Segment-aware membership (`project:app` matches `project:app:sub` and `project:app/x`, not `project:application`). Kept in lockstep with SQL filters. */
export function isScopeWithin(scope: string, queryScope: string): boolean {
  return scope === queryScope
    || scope.startsWith(queryScope + ':')
    || scope.startsWith(queryScope + '/')
}

/** Read-side visibility filter (in-memory twin of SQL arms): matches `scopeFilter`, personal scopes, or mounted `grants`; never fold into authorization. */
export function makeVisibilityPredicate(
  scopeFilter: string,
  grants?: readonly string[],
): (engramScope: string) => boolean {
  return (engramScope: string) =>
    isScopeWithin(engramScope, scopeFilter)
    || isPersonalScope(engramScope)
    || (grants !== undefined && grants.some(g => isScopeWithin(engramScope, g)))
}

/** Permitted-scope allow-list (`undefined` = unrestricted; `[]` = matches nothing, never unrestricted; non-empty = exact match only). */
export function scopeAllowFilter(scopes: readonly string[] | undefined): (scope: string) => boolean {
  if (scopes === undefined) return () => true
  const allowed = new Set(scopes)
  return (scope: string) => allowed.has(scope)
}
