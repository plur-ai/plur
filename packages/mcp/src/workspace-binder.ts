import { disagreeingRoots, mergeWithheld, type FolderPolicy, type Plur } from '@plur-ai/core'

export interface WorkspaceBinder {
  bindNothing(): void
  bindUnresolved(reason: string): void
  bindForWorkspace(ws: { roots: string[]; cwd: string }, includeRootDefaults?: boolean): void
  serverStatus(explicitScope?: string): Promise<string[]>
}

/**
 * Consolidates workspace folder-policy binding and cached status policy for one
 * MCP server instance. Precedence: malformed/error > remote-only > on.
 */
export function createWorkspaceBinder(instance: Plur, folder: string): WorkspaceBinder {
  let boundStatusPolicy: { dir: string; policy: FolderPolicy } | undefined

  const bindNothing = (): void => {
    boundStatusPolicy = undefined
    instance.bindFolderPolicy(folder, { mode: 'ask', remoteAllowed: false, source: 'default', withheld: { servers: 'all', certain: true } })
  }

  const bindUnresolved = (reason: string): void => {
    boundStatusPolicy = undefined
    instance.bindFolderUnresolved(folder, reason)
  }

  const bind = (dirs: string[], defaultDirs: string[] = dirs): void => {
    boundStatusPolicy = undefined
    const resolved: Array<{ dir: string; policy: FolderPolicy }> = []
    for (const dir of dirs) {
      try {
        resolved.push({ dir, policy: instance.resolveFolderPolicy(dir) })
      } catch (err) {
        instance.bindFolderUnresolved(dir, (err as Error)?.message ?? String(err))
        return
      }
    }
    const pick = resolved.find(r => r.policy.reason === 'malformed-map' || r.policy.reason === 'resolver-error')
      ?? resolved.find(r => r.policy.mode === 'remote-only')
      ?? resolved.find(r => defaultDirs.includes(r.dir))
      ?? resolved[resolved.length - 1]
    const defaultPolicies = resolved.filter(r => defaultDirs.includes(r.dir)).map(r => r.policy)
    const defaults = defaultPolicies.map(p => p.git)
    const key = (git: FolderPolicy['git']) => git?.kind === 'scope' ? `scope:${git.scope}`
      : git?.kind === 'local' || git?.kind === 'unknown' ? 'local' : 'absent'
    const git = defaults.every(d => key(d) === key(defaults[0])) ? defaults[0]
      : defaults.some(Boolean) ? disagreeingRoots(defaults) : undefined
    const scope = defaultPolicies.every(p => p.scope === defaultPolicies[0]?.scope) ? defaultPolicies[0]?.scope : undefined
    boundStatusPolicy = {
      dir: pick.dir,
      policy: { ...pick.policy, git, scope: pick.policy.mode === 'remote-only' ? pick.policy.scope : scope },
    }
    // A lock holds in a window only when every open folder has the same one: a save does not say which folder it is about.
    const sameLock = scope !== undefined && defaultPolicies.every(p => p.scopeLocked === true)
    const { scopeLocked: _own, ...picked } = pick.policy
    const lock = pick.policy.mode === 'remote-only' ? pick.policy.scopeLocked === true : sameLock
    instance.bindFolderPolicy(pick.dir, { ...picked, ...(lock ? { scopeLocked: true as const } : {}), ...(sameLock && pick.policy.mode === 'on' ? { scope } : {}), git, withheld: mergeWithheld(defaultPolicies.map(p => p.withheld)) })
  }

  const bindForWorkspace = (ws: { roots: string[]; cwd: string }, includeRootDefaults = true): void => {
    const allDirs = [...new Set([...ws.roots, ws.cwd])]
    bind(allDirs, includeRootDefaults ? (ws.roots.length ? ws.roots : [ws.cwd]) : allDirs)
  }

  const serverStatus = async (explicitScope?: string): Promise<string[]> => {
    const admitted = boundStatusPolicy
    if (!admitted) return []
    return instance.serverSessionLines(admitted.dir, explicitScope && admitted.policy.mode !== 'remote-only'
      ? { ...admitted.policy, scope: explicitScope, git: undefined } : admitted.policy)
  }

  return { bindNothing, bindUnresolved, bindForWorkspace, serverStatus }
}
