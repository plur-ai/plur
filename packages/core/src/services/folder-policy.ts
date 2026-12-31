import { escapedPath as folderEscaped } from '../folder-ask.js'
import {
  resolveFolderPolicy as _resolveFolderPolicy,
  type FolderMode,
  type FolderPolicy,
  type WithheldServers,
} from '../folders.js'
import { loadGitScopeSources, readGitOrigin, type GitScopeOutcome, type GitScopeSource, type OriginRead } from '../git-origin.js'
import { canonicalize } from '../project-config.js'
import type { RemoteOnlyBinding } from '../remote-only.js'
import type { StoreEntry } from '../schemas/config.js'
import type { ScopeLock } from '../scope-lock.js'
import { isLocalOnlyScope } from '../scope-target.js'
import { isSharedScope } from '../scope-util.js'
import { resolveScopeTarget } from '../store-resolver.js'
import { normalizeEndpointUrl } from '../store/remote-store.js'
import type { PlurPaths } from '../storage.js'

/**
 * Immutable folder-policy binding attached to a scoped `Plur` view (`plur.forFolder(...)`).
 * Precedes AsyncLocalStorage lock captures and root mutable bindings on every read/write check.
 */
export interface FolderBinding {
  readonly folder: string
  readonly policy: FolderPolicy
  readonly remoteOnly: RemoteOnlyBinding | null
  readonly git: GitScopeOutcome | undefined
  readonly mode: FolderMode
  readonly withheld: WithheldServers | undefined
  readonly defaultScope: string | null
  readonly scopeLock: ScopeLock | undefined
}

function remoteOnlyOf(dir: string, policy: FolderPolicy): RemoteOnlyBinding | null {
  if (policy.reason === 'resolver-error') {
    return { folder: dir, scope: null, blocked: `the folder decision for ${folderEscaped(dir)} could not be resolved` }
  }
  if (policy.reason === 'malformed-map') {
    const where = policy.mapError
    const line = where?.line !== undefined ? ` (line ${where.line})` : ''
    return { folder: dir, scope: null, blocked: `the folder map ${where ? `${folderEscaped(where.file)}${line} ` : ''}could not be read` }
  }
  return policy.mode === 'remote-only' ? { folder: dir, scope: policy.scope ?? null } : null
}

function scopeLockOf(dir: string, policy: FolderPolicy): ScopeLock | undefined {
  return policy.scopeLocked && policy.scope ? { folder: dir, scope: policy.scope } : undefined
}

/**
 * Per-engine folder-policy resolution, git-origin cache, and immutable binding builder.
 */
export class FolderPolicyService {
  readonly gitOrigins = new Map<string, { at: number; origin: OriginRead }>()

  constructor(private readonly paths: PlurPaths) {}

  resolve(dir: string, options?: { home?: string; readOnly?: boolean }): FolderPolicy {
    return _resolveFolderPolicy(dir, {
      root: this.paths.root,
      gitScopes: loadGitScopeSources(this.paths.root),
      readOrigin: d => {
        const path = canonicalize(d)
        const now = Date.now()
        const cached = this.gitOrigins.get(path)
        if (cached && now >= cached.at && now - cached.at < 30_000) return cached.origin
        const origin = readGitOrigin(path)
        // Bound memory for long-lived clients that visit many folders.
        if (this.gitOrigins.size >= 256) this.gitOrigins.clear()
        this.gitOrigins.set(path, { at: now, origin })
        return origin
      },
      ...(options?.home ? { home: options.home } : {}),
      ...(options?.readOnly ? { readOnly: true } : {}),
    })
  }

  gitScopeSources(): GitScopeSource[] {
    return loadGitScopeSources(this.paths.root)
  }

  folderDefaultScope(dir: string): { mode: FolderPolicy['mode']; scope: string | null; git: GitScopeOutcome | null } {
    const policy = this.resolve(dir, { readOnly: true })
    return { mode: policy.mode, scope: policy.scope ?? null, git: policy.git ?? null }
  }

  buildBinding(dir: string, policy: FolderPolicy): FolderBinding {
    const git = policy.mode === 'on' ? policy.git : undefined
    const mode = policy.mode
    const withheld = policy.withheld
    const remoteOnly = remoteOnlyOf(dir, policy)
    const defaultScope = policy.scope ?? this.gitFolderScope(git)
    const scopeLock = scopeLockOf(dir, policy)
    return Object.freeze({ folder: dir, policy, remoteOnly, git, mode, withheld, defaultScope, scopeLock })
  }

  buildUnresolvedBinding(dir: string, why: string): FolderBinding {
    const policy: FolderPolicy = { mode: 'ask', remoteAllowed: false, source: 'default', reason: 'resolver-error' }
    const blocked = `the folder decision for ${folderEscaped(dir)} could not be resolved (${folderEscaped(why)})`
    return Object.freeze({
      folder: dir,
      policy,
      remoteOnly: { folder: dir, scope: null, blocked },
      git: undefined,
      mode: 'ask' as const,
      withheld: undefined,
      defaultScope: null,
      scopeLock: undefined,
    })
  }

  withholdsServer(withheld: WithheldServers | undefined, url: string, opts: { certain?: boolean } = {}): boolean {
    if (!withheld || (opts.certain && !withheld.certain)) return false
    return withheld.servers === 'all' || withheld.servers.includes(normalizeEndpointUrl(url))
  }

  gitFolderScope(git: GitScopeOutcome | undefined): string | null {
    return git?.kind === 'scope' ? git.scope
      : git?.kind === 'local' || git?.kind === 'unknown' ? 'local' : null
  }

  isDeliverableTeamScope(scope: string, stores: readonly StoreEntry[]): boolean {
    if (!scope || !isSharedScope(scope)) return false
    if (isLocalOnlyScope(scope, stores)) return false
    if (scope.toLowerCase().startsWith('user:')) return false
    const target = resolveScopeTarget(scope, stores)
    return target.kind === 'remote' && target.writable
  }
}
