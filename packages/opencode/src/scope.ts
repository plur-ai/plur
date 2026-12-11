import { dirname } from 'node:path'
import { trustCommand as coreTrustCommand, formatServerSessionLine, type FolderPolicy, type ProjectConfig } from '@plur-ai/core'

/** The subset of `Plur` this module needs — narrow so tests can stub it cheaply. */
export interface TrustCheck {
  isDirectoryTrusted(dir: string): boolean
  /** The store whose `trust.yaml` answers (`Plur.storageRoot`). */
  readonly storageRoot?: string
}

/**
 * The trust command that reaches the store this plugin checks, built by core's one shell module. The plugin opens `PLUR_PATH` when opencode's environment sets it; a bare
 * `plur trust <dir>` in a shell without it writes `~/.plur/trust.yaml`, which
 * this plugin does not read — so a non-default store is always named with `--path`.
 * A directory or store path with no safe form as a shell argument gets words
 * instead of a command.
 */
export function trustCommand(dir: string, storageRoot?: string, platform: NodeJS.Platform = process.platform): string {
  return coreTrustCommand(dir, storageRoot, platform)
    ?? '`plur trust` for that directory, from a terminal (its path cannot be printed as a safe command)'
}

/** The only fields this plugin ever adopts from a `.plur.yaml`. */
export interface EffectiveProjectScope {
  scope?: string
  domain?: string
}

/**
 * Decide whether to adopt a `.plur.yaml`'s `scope`/`domain` for this session.
 * A repo's `.plur.yaml` is not automatically trusted: `scope` can redirect recall and writes
 * to a REMOTE store under the user's real token. Remote-resolving scopes need the user to
 * have trusted the directory once (`plur trust <dir>`, `Plur.isDirectoryTrusted`).
 * Trust is checked against the directory holding the FILE (hierarchical, so trusting the
 * repo root covers it). Decides only `scope`/`domain`; remote settings go through core's
 * `resolveProjectRemoteFromConfig`, and `v2.ts` passes both the SAME single read.
 */
export function resolveTrustedScope(
  plur: TrustCheck,
  projectConfig: ProjectConfig,
  configPath: string | null,
  warn: (msg: string) => void,
): EffectiveProjectScope {
  if (!projectConfig.scope && !projectConfig.domain) return {}
  if (!configPath) {
    // Should not happen — readProjectConfig only returns scope/domain when it
    // found a file — but fail closed rather than adopt with nothing to
    // attribute the grant to.
    warn('a .plur.yaml scope/domain was read with no resolvable file path — ignoring it')
    return {}
  }
  const configDir = dirname(configPath)
  if (plur.isDirectoryTrusted(configDir)) {
    return { scope: projectConfig.scope, domain: projectConfig.domain }
  }
  warn(
    `${configPath} declares scope "${projectConfig.scope ?? '(none)'}"` +
    `${projectConfig.domain ? ` / domain "${projectConfig.domain}"` : ''}, but ${configDir} is not trusted — ` +
    `ignoring it and using the local default scope instead. If you cloned this repo yourself and want its ` +
    `scope honored, run: ${trustCommand(configDir, plur.storageRoot)}`,
  )
  return {}
}

/** The subset of `Plur` the folder decision needs. */
export interface FolderPolicySource {
  resolveFolderPolicy(dir: string): FolderPolicy
  bindFolderPolicy(dir: string, policy: FolderPolicy): void
  bindFolderUnresolved(dir: string, why: string): void
}

/**
 * What the folder map decides for `dir` (`Plur.resolveFolderPolicy`). A resolver failure
 * never breaks the turn and fails SAFE: treated like `ask` with no memory and a notice.
 * The instance is bound to the decision: the repository-default boundary and remote-only
 * mode apply only to a bound instance.
 */
export function folderPolicy(plur: FolderPolicySource, dir: string, warn: (msg: string) => void): FolderPolicy {
  try {
    const policy = plur.resolveFolderPolicy(dir)
    plur.bindFolderPolicy(dir, policy)
    if (policy.mode === "on" && policy.git?.kind === "unknown") {
      warn(formatServerSessionLine({ host: "", status: "ok", target: policy.git, keyExpiresAt: null }))
    }
    return policy
  } catch (err) {
    const why = (err as Error)?.message ?? String(err)
    warn(`folder map: could not resolve ${dir} (${why}); memory is off here.`)
    try { plur.bindFolderUnresolved(dir, why) } catch { /* admission still refuses memory */ }
    return { mode: "ask", remoteAllowed: false, source: "default", reason: "resolver-error" }
  }
}
