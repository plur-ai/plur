import { NO_SESSION, type Plur } from '@plur-ai/core'
import type { WriteSessionTarget } from './types.js'
import { _folderContext, _implicitSessionId, _stateOf, readTrustedProjectConfig } from './session-state.js'

/** The scopes of the open folders, or of a trusted `.plur.yaml` when no folder is bound. */
async function folderScopes(args: object, plur: Plur): Promise<Array<string | null | undefined>> {
  const ctx = _folderContext(args)
  if (!ctx) return [readTrustedProjectConfig(plur).scope]
  try {
    const ws = ctx.admitted ? ctx.admitted() : await ctx.resolve()
    return ws ? [ws.scope, ...(ws.roots ?? []).map(r => r.scope)] : []
  } catch { return [] }
}

function sessionScope(args: object, plur: Plur, target?: WriteSessionTarget): string | null {
  if (target && target.session !== NO_SESSION) return plur.getSessionScope({ session: target.session })
  const named = (args as { session_id?: unknown }).session_id
  const session = typeof named === 'string' && named ? named : _implicitSessionId(_stateOf(args))
  return session === undefined ? null : plur.getSessionScope({ session })
}

/** The scopes the user's own setup names for this call: the folders', the session's and the write's default. */
async function ownScopes(args: object, plur: Plur, target?: WriteSessionTarget): Promise<string[]> {
  const named = [...await folderScopes(args, plur), target?.defaultScope, sessionScope(args, plur, target)]
  return named.filter((s): s is string => typeof s === 'string' && s.length > 0)
}

/**
 * Why the scope an agent named for a save cannot be used, or null. In a locked
 * folder the lock decides (core redirects or refuses); elsewhere a team scope
 * nobody set up is refused, so a made-up name never reads as a team save.
 */
export async function namedScopeProblem(
  scope: unknown, args: object, plur: Plur, target?: WriteSessionTarget,
): Promise<string | null> {
  if (typeof scope !== 'string' || scope === '') return null
  if (plur.folderScopeLock()) return plur.scopeLockProblem(scope)
  return plur.teamScopeProblem(scope, await ownScopes(args, plur, target))
}

/** {@link namedScopeProblem} for a tool with one destination: throws it. */
export async function refuseNamedScope(scope: unknown, args: object, plur: Plur, target?: WriteSessionTarget): Promise<void> {
  const problem = await namedScopeProblem(scope, args, plur, target)
  if (problem) throw new Error(problem)
}

/** Says that a locked folder saved to its own scope instead of the one the agent named. */
export function scopeLockedFields(plur: Plur, requested: unknown): { scope_locked?: { requested: string; scope: string; note: string } } {
  const lock = plur.folderScopeLock()
  if (!lock || typeof requested !== 'string' || requested === '' || requested === lock.scope) return {}
  return { scope_locked: { requested, scope: lock.scope, note: 'The user locked this folder to its scope, so the scope you named was not used. Leave it out here.' } }
}
