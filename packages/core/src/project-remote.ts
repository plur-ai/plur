/**
 * The one place that decides whether a project's `.plur.yaml` may route prompt text to the
 * host it names. `remote_url` and `remote_token` both come from the file, so an untrusted
 * repo could choose destination AND credential; remote settings are adopted only from a
 * directory approved with `plur trust <dir>`.
 * Every integration must use this helper rather than reading the fields itself (the CLI
 * re-exports it from `lib/project-remote.ts`). `scope` / `domain` are NOT gated here:
 * they are local filters that send nothing.
 */
import { dirname } from 'path'
import { findProjectConfigPath, readProjectConfigFromPath, type ProjectConfig } from './project-config.js'
import type { FolderPolicy } from './folders.js'
import type { RemoteProjectConfig } from './types.js'
import { storeSourceOf } from './store-additions.js'
import { escapedText, plurCommand } from './shell.js'

/** Just the bit of Plur this needs — keeps the helper testable without a store. */
export interface TrustChecker {
  isDirectoryTrusted(dir: string): boolean
  /** The pin policy for an actor; absent counts as restricted (request). */
  pinPolicyFor?(actor?: 'owner' | 'agent'): string
  /** The loaded config, for the servers the owner registered. */
  config?: { stores?: ReadonlyArray<{ url?: string }> }
}

export interface ProjectRemote {
  /** The project config, whether or not its remote fields were adopted. */
  config: ProjectConfig
  /** Directory the `.plur.yaml` was read from; `null` when there is none. */
  configDir: string | null
  /**
   * The remote config to pass as `remote_project`, or `null` when the project
   * declares none or declares one from an untrusted directory.
   */
  remoteProject: RemoteProjectConfig | null
  /**
   * Set when the project DID declare remote settings and they were refused.
   * Callers must surface this: a remote leg that stops working without
   * explanation is indistinguishable from one that is broken.
   */
  refusedFrom: string | null
  /**
   * Set when the directory is trusted but, under pinning.agents request or
   * deny, the server the file names is not one config.yaml lists: it is not
   * used until the owner adds it at a terminal (0.24 review round 9, part of
   * #1947). Callers surface it with {@link projectRemoteWithheldNotice}.
   */
  withheldUrl?: string
}

/**
 * Decide whether an ALREADY-READ project config's remote settings may be used, for callers
 * that read the resolved path themselves (a second walk would be a TOCTOU). Callers with no
 * path use `resolveProjectRemote`. Fails CLOSED: any trust-check error drops the remote leg.
 * The check runs only when remote fields are present.
 */
export function resolveProjectRemoteFromConfig(
  plur: TrustChecker,
  config: ProjectConfig,
  configPath: string | null,
): ProjectRemote {
  const configDir = configPath ? dirname(configPath) : null

  if (!config.remote_url || !config.remote_token) {
    return { config, configDir, remoteProject: null, refusedFrom: null }
  }

  let trusted = false
  try {
    trusted = configDir !== null && plur.isDirectoryTrusted(configDir)
  } catch {
    trusted = false
  }
  if (!trusted) {
    return { config, configDir, remoteProject: null, refusedFrom: configDir ?? '(unknown directory)' }
  }

  // Under pinning.agents request or deny, trust alone (which an agent can
  // relay through the folder question's one-time code) does not choose a
  // server: the file's server is used only when config.yaml already lists it,
  // which only the owner can add (the store-registration rule, #1946).
  if (!registeredWhenRestricted(plur, config.remote_url)) {
    return { config, configDir, remoteProject: null, refusedFrom: null, withheldUrl: config.remote_url }
  }

  return {
    config,
    configDir,
    remoteProject: {
      url: config.remote_url,
      token: config.remote_token,
      ...(config.remote_scopes && config.remote_scopes.length > 0 ? { scopes: config.remote_scopes } : {}),
    },
    refusedFrom: null,
  }
}

/**
 * True unless pinning.agents restricts agents and `url` is not a server
 * config.yaml lists. A policy that cannot be read, or a checker that cannot
 * tell it (no pinPolicyFor), counts as restricted (0.24 review round 10).
 */
function registeredWhenRestricted(plur: TrustChecker, url: string): boolean {
  let policy: string
  try { policy = typeof plur.pinPolicyFor === 'function' ? plur.pinPolicyFor('agent') : 'request' } catch { policy = 'request' }
  if (policy === 'allow') return true
  const wanted = storeSourceOf({ url })
  return (plur.config?.stores ?? []).some(s => typeof s.url === 'string' && storeSourceOf({ url: s.url }) === wanted)
}

/**
 * Resolve the project config and decide whether its remote settings may be used.
 *
 * The path is resolved ONCE and read from, rather than walking twice — two
 * independent walks are a TOCTOU between the file read and the directory
 * trust-checked, which is the assumption the whole gate rests on.
 */
export function resolveProjectRemote(plur: TrustChecker, startDir?: string): ProjectRemote {
  const configPath = startDir ? findProjectConfigPath(startDir) : findProjectConfigPath()
  const config = readProjectConfigFromPath(configPath)
  return resolveProjectRemoteFromConfig(plur, config, configPath)
}

/**
 * The line for a trusted project whose `.plur.yaml` server is not searched
 * because the repository's git origin keeps its memory local by default, or
 * null when that is not so (#1735). Once the folder has a scope, the server is used again.
 */
export function projectRemoteSuppressedNotice(policy: Pick<FolderPolicy, 'remoteAllowed' | 'scope' | 'git'>, dir: string, storageRoot?: string): string | null {
  if (!policy.remoteAllowed || policy.scope || (policy.git?.kind !== 'local' && policy.git?.kind !== 'unknown')) return null
  const command = plurCommand(['folders', 'set', dir, '--scope', { placeholder: '<scope>' }], storageRoot ? { store: storageRoot } : {})
  return "[PLUR] The team server this project's .plur.yaml names is not searched here: your company server does not list this repository (or its list is out of date), " +
    `so its memory stays on this machine by default. To use that server, give the folder a scope of its own in a terminal: ${command ?? 'plur folders set <folder> --scope <scope>'}`
}

/** The line an adapter shows when a trusted project's server was not used (round 9). */
export function projectRemoteWithheldNotice(url: string): string {
  let origin = url
  try { origin = new URL(url).origin } catch { /* shown as written */ }
  return `[PLUR] Not using the server this project's .plur.yaml names (${origin}): under pinning.agents request or deny ` +
    `only the owner adds a server. The owner can add it in a terminal: plur trust <this folder>, or plur login ${origin}.`
}

/**
 * The trust command a notice tells the user to run, or null when the
 * directory or the store path has no safe form as a shell argument.
 * `dir` null prints the `<dir>` placeholder.
 *
 * `plur trust <dir>` writes `trust.yaml` in the store the CLI resolves:
 * `--path`, else `PLUR_PATH`, else `~/.plur`. A hook, plugin or server running
 * on a different store checks THAT store's file, and the user's shell usually
 * has none of those set, so the bare command would write a grant the adapter
 * does not read. So a store that is not the default one is always named.
 */
export function trustCommand(dir: string | null, storageRoot?: string, platform: NodeJS.Platform = process.platform): string | null {
  return plurCommand(['trust', dir === null ? { placeholder: '<dir>' } : dir], { platform, ...(storageRoot ? { store: storageRoot } : {}) })
}

/**
 * The line an adapter shows when remote settings were refused. One wording
 * everywhere, and it names the directory and what to run — a user must not
 * have to guess why recall went quiet. The directory is a name a repository
 * chose, and this line goes into the model's context: outside the command it
 * is printed only as escaped data (one line, nothing a shell would run), and
 * the command is {@link trustCommand} for the store the adapter checks, or
 * words when that directory has no safe command.
 */
export function projectRemoteRefusalNotice(refusedFrom: string, storageRoot?: string, platform: NodeJS.Platform = process.platform): string {
  const cmd = trustCommand(refusedFrom, storageRoot, platform)
  return (
    `[PLUR] Ignored remote memory settings in this project's .plur.yaml — ` +
    `${escapedText(refusedFrom)} is not a trusted directory, and those settings would send ` +
    `prompt text to the host they name. If this project is yours, run: ` +
    (cmd ?? 'plur trust for that directory, from a terminal (its path cannot be printed as a safe command)')
  )
}
