/**
 * Folder map policy resolution, load, save, and repair (`<PLUR home>/folders.yaml`).
 * The folder map is written only through the CLI; a repository's settings file is
 * never adopted without an explicit folder decision.
 */
import { realpathSync } from 'fs'
import { basename, dirname, join, resolve } from 'path'
import { homedir } from 'os'
import { walkUpToCeiling } from './fs-walk.js'
import { canonicalize, canonicalSpellings, findProjectConfigPath, readProjectConfigFromPath } from './project-config.js'
import { resolveProjectRemoteFromConfig } from './project-remote.js'
import { isSharedScope } from './scope-util.js'
import { isLocalOnlyScope } from './scope-target.js'
import { escapedPath, folderCommandOfferable } from './folder-ask.js'
import { plurCommand } from './shell.js'
import { resolveScopeTarget } from './store-resolver.js'
import { loadConfig } from './config.js'
import { resolvePinningConfig, type StoreEntry } from './schemas/config.js'
import { findGitRoot, gitDefaultScope, type GitScopeSource, type GitScopeOutcome, type OriginRead } from './git-origin.js'
import {
  counted, coversHomeOrRoot, entryCovers, entryForms, entryIsFolder, entryIsGlob,
  expandHome, findEntryIndex, findOffEntries, folderEntryIsRelative, folderEntryKey,
  folderMapPath, folderPatternMatches, folderPatternSpecificity, hasGlob, isTrustedInMap,
  mostRestrictive, mostSpecific, sameFolderIgnoringCase, sameFolderPath,
  type FolderEntry, type FolderMap, type FolderMode,
} from './folder-match.js'
import {
  answerFolderNotNow, consumeFolderNonce, endFolderNonceSession, FOLDER_HOST_START_TOLERANCE_MS,
  FOLDER_NONCE_TTL_MS, folderAnswerKey, folderNonceOutstanding, folderNotNowGiven,
  FolderMapError, hostFolderNonces, issueFolderNonce, sweepFolderNonces, verifyFolderNonce,
  verifyNonceForKey, withFolderMapLock,
  type FolderAnswer, type FolderAskHost, type FolderChange, type FolderMapErrorCode,
} from './folder-nonces.js'
import {
  changeMap, cleanEntry, findPlurMarker, folderMapProblem, loadFolderMap, loadFolderMapRaw as load,
  loadForWrite, mergeWithheld, readLegacyTrustEntries, removeLegacyTrustEntry, removeLegacyTrustEntryUnlocked,
  repairFolderMap, saveFolderMap,
  type FolderMapFault, type FolderMapProblem, type FolderMapRepairResult, type WithheldServers,
} from './folder-map-io.js'

export {
  coversHomeOrRoot, expandHome, folderEntryIsRelative, folderEntryKey, folderMapPath,
  folderPatternMatches, folderPatternSpecificity, isTrustedInMap, sameFolderPath,
  type FolderEntry, type FolderMap, type FolderMode,
}
export {
  answerFolderNotNow, consumeFolderNonce, endFolderNonceSession, FOLDER_HOST_START_TOLERANCE_MS,
  FOLDER_NONCE_TTL_MS, folderAnswerKey, folderNonceOutstanding, folderNotNowGiven,
  FolderMapError, hostFolderNonces, issueFolderNonce, sweepFolderNonces, verifyFolderNonce,
  withFolderMapLock,
  type FolderAnswer, type FolderAskHost, type FolderChange, type FolderMapErrorCode,
}
export {
  findPlurMarker, folderMapProblem, loadFolderMap, mergeWithheld, readLegacyTrustEntries, removeLegacyTrustEntry,
  repairFolderMap, saveFolderMap,
  type FolderMapFault, type FolderMapProblem, type FolderMapRepairResult, type WithheldServers,
}

/**
 * The folder map: `<PLUR home>/folders.yaml` holds the user's own decisions about
 * folders — on / off / ask / remote-only, a default write `scope`, and `trusted`.
 * It is written only through the CLI; a repo's `.plur.yaml` is only a REQUEST.
 * `remote-only`: memory lives only on the team server in `scope` (served by a url
 * store); unscoped writes go there, personal/local scopes are refused, recall reads
 * that scope plus packs, never the local store (enforced by `Plur.bindFolder`).
 * New files start from renderFolderMapText (folder-map-text.ts); later writes edit
 * only changed entries and keep comments and order (surgicalFolderMapText).
 */

export type FolderPolicySource = 'map' | 'plur-yaml' | 'mcp-config' | 'default' | 'git'

export interface FolderPolicy {
  mode: FolderMode
  git?: GitScopeOutcome
  /**
   * Default write scope: a map entry's `scope`, else a TRUSTED `.plur.yaml`'s
   * hint. For `remote-only`, the team scope all of the folder's memory uses.
   */
  scope?: string
  /** The map entry `scope` comes from locks it: every save goes there (scope-lock.ts). Never set by a repository. */
  scopeLocked?: true
  /** True only when a `.plur.yaml` names a remote AND a covering entry is `trusted`. */
  remoteAllowed: boolean
  source: FolderPolicySource
  /**
   * Why the decision is not simply what the map or a marker says:
   *  - `untrusted-plur-yaml` (mode `on`, source `plur-yaml`): the repo's
   *    `.plur.yaml` requests settings that need trust. Decision D1 as revised
   *    by the owner on 2026-11-14 ("load memories but ignore untrusted
   *    settings"): memory loads as if the file requested nothing — no scope,
   *    domain or remote from it — and the hooks offer the one-time trust
   *    question (`requested` says what it asks for).
   *  - `malformed-map` / `resolver-error` (mode `ask`): the decision could not
   *    be read; no memory (fail safe).
   */
  reason?: 'untrusted-plur-yaml' | 'malformed-map' | 'resolver-error'
  /** The team servers that get no request from here unless a call names one of their scopes. */
  withheld?: WithheldServers
  /**
   * For `malformed-map`: the folder map that could not be read, the line and
   * column of the problem when there is one (1-based), the problem in plain
   * words (it quotes at most the key on that line), and whether
   * `plur folders repair` can fix it. The decision fails SAFE: the folder is
   * `ask` — no memory — until the file is fixed, never `on` because a
   * project marker is there.
   */
  mapError?: FolderMapFault
  /** What that `.plur.yaml` requests, for the question. Never the token. */
  requested?: { scope?: string; domain?: string; remote_url?: string }
}

/**
 * True when the USER decided on `dir` itself: the folder is on, and a non-pattern folder-map entry names
 * exactly this folder — written by `plur folders set <folder> --on`, a yes to
 * the folder question, or `plur trust`. Nothing a repository ships counts: a
 * project marker in the folder (an MCP config naming plur, a `.plur.yaml`)
 * can switch memory on there, but is not the user's decision about the
 * repository's own store. A folder that is on only through a parent (a
 * parent's entry or pattern, or a marker) has no decision of its own either.
 * Store auto-discovery registers a folder's `.plur/engrams.yaml` only when
 * this is true.
 */
export function hasOwnFolderDecision(dir: string, opts: FolderPolicyOptions): boolean {
  if (resolveFolderPolicy(dir, opts).mode !== 'on') return false
  return hasExactOnEntry(dir, opts.root, opts.home ?? homedir(), opts.readOnly === true)
}

/** A non-pattern folder-map entry that names exactly `dir` and turns it on (or trusts / scopes it). */
function hasExactOnEntry(dir: string, root: string, home: string, readOnly: boolean): boolean {
  const targets = [...new Set([canonicalize(dir), ...canonicalSpellings(dir)])]
  return counted(load(root, readOnly).map.folders).some(e =>
    (e.plur === 'on' || (e.plur === undefined && (e.scope !== undefined || e.trusted === true))) &&
    !entryIsGlob(e) &&
    entryForms(e.path, home, false, e.literal === true).some(f => targets.some(t => sameFolderPath(f, t))))
}

// ---------------------------------------------------------------------------
// Resolution.
// ---------------------------------------------------------------------------

export interface FolderPolicyOptions {
  /** PLUR home (`Plur.paths.root`). */
  root: string
  /** Defaults to `os.homedir()`. */
  home?: string
  /**
   * Write nothing: a legacy `trust.yaml` is read into memory but not imported
   * into `folders.yaml`. For callers that only look.
   */
  readOnly?: boolean
  gitScopes?: readonly GitScopeSource[]
  readOrigin?: (dir: string) => OriginRead
}

/**
 * Every map entry that turns PLUR off in `dir` (resolution step 1). A more
 * specific `on` entry never overrides an `off`, so turning the folder back on
 * means changing ALL of these, which may be parent folders or globs: callers
 * name them in their "how to turn it back on" text.
 */
export function folderOffEntries(dir: string, opts: FolderPolicyOptions): FolderEntry[] {
  return findOffEntries(loadFolderMap(opts.root, opts.readOnly === true).folders, dir, opts.home ?? homedir())
}

/**
 * Decide what PLUR does in `dir`, first match wins:
 *  1. any matching `off` entry → off; an unreadable folders.yaml → ask ('malformed-map');
 *  2. most specific explicit-mode entry is `remote-only` → remote-only (markers and
 *     trusted/scope-only entries never override it);
 *     Then the user's closest entry is `ask` → ask, whatever the repository ships;
 *  3. a `.plur.yaml`: trusted or requesting nothing → on (map `scope` beats its hint,
 *     its remote only when trusted); untrusted with requests → hints ignored, map
 *     decision applies, else on WITHOUT any of its settings, with
 *     `reason: 'untrusted-plur-yaml'` and `requested` so the hooks can offer the
 *     trust question (revised by the owner 2026-11-14: "load
 *     memories but ignore untrusted settings"; it used to be `ask`, no memory);
 *  4. a project MCP config → on;  5. the most specific map entry;  6. else ask (incl. `$HOME`).
 */
export function resolveFolderPolicy(dir: string, opts: FolderPolicyOptions): FolderPolicy {
  return withRepositoryScope(dir, opts, resolveMappedFolderPolicy(dir, opts))
}

/**
 * With PLUR_FOLDER_SCOPE=project, a folder that is on and has no scope of its
 * own gets one named after its repository. Without a scope, injection applies
 * no filter, so one project's notes reach every other. Only adds a missing
 * scope: never turns a folder on and never replaces a scope already chosen.
 */
function withRepositoryScope(dir: string, opts: FolderPolicyOptions, policy: FolderPolicy): FolderPolicy {
  if (process.env.PLUR_FOLDER_SCOPE !== 'project' || policy.mode !== 'on' || policy.scope || policy.reason) return policy
  const home = opts.home ?? homedir()
  const base = findGitRoot(dir) ?? plainFolderBase(dir, opts.root, home)
  if (coversHomeOrRoot(base, home)) return policy
  const name = basename(base).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  if (!name) return policy
  const scope = `project:${name}`
  // A folder's name never chooses where its writes go: a scope a url store
  // claims would make this folder's memory a push target (review of #1870,
  // with #1860). The folder then keeps no scope, as without the variable.
  if (!isLocalOnlyScope(scope, configuredStores(opts.root))) return policy
  return { ...policy, scope }
}

/**
 * The folder a scope is named after outside a git repository: the nearest
 * `.plur.yaml`'s folder, else the folder the most specific covering map entry
 * turned on (for a glob entry, the folder it matched), else `dir` itself. So
 * `notes/src` and `notes/docs` share `notes`'s scope instead of each having
 * its own.
 */
function plainFolderBase(dir: string, root: string, home: string): string {
  const configPath = findProjectConfigPath(dir)
  if (configPath) return dirname(configPath)
  const target = canonicalize(dir)
  const covering = counted(load(root, true).map.folders).map((e, i) => ({ e, i }))
    .filter(c => c.e.plur === 'on' && entryCovers(c.e, [target], home, false))
  const best = mostSpecific(covering, home)
  if (!best) return dir
  // The highest folder the entry still covers, below home: walking up uses
  // the same matching that chose the entry, so a `~` entry under a symlinked
  // home and a `**` in the middle of a pattern land on the folder they name.
  let base = target
  walkUpToCeiling(target, (candidate, { isStart }) => {
    if (isStart) return undefined
    if (coversHomeOrRoot(candidate, home) || !entryCovers(best, [candidate], home, false)) return true
    base = candidate
    return undefined
  })
  return base
}

function configuredStores(root: string): readonly StoreEntry[] {
  try {
    return loadConfig(join(root, 'config.yaml')).stores ?? []
  } catch {
    return []
  }
}

function resolveMappedFolderPolicy(dir: string, opts: FolderPolicyOptions): FolderPolicy {
  return withWithheldServers(dir, opts, withGitDefault(dir, opts, resolveExplicitFolderPolicy(dir, opts)))
}

/**
 * Says which team servers get nothing from `dir` on its own (WithheldServers).
 * A repository counts as listed by a server only when that server maps its
 * origin to a scope, and the repository is trusted or already uses that
 * scope: the origin is a line in the repository's own .git/config.
 */
function withWithheldServers(dir: string, opts: FolderPolicyOptions, policy: FolderPolicy): FolderPolicy {
  if (policy.reason === 'untrusted-plur-yaml') return { ...policy, withheld: { servers: 'all', certain: true } }
  if (policy.mode !== 'on' || !opts.gitScopes?.length) return policy
  const home = opts.home ?? homedir()
  const gitRoot = findGitRoot(canonicalize(dir))
  if (gitRoot === null || coversHomeOrRoot(gitRoot, home)) return policy
  const git = gitDefaultScope(dir, opts.gitScopes, { read: opts.readOrigin })
  if (git.kind === 'not-git') return policy
  const listed = git.kind === 'scope' &&
    (policy.scope === git.scope || isTrustedInMap(load(opts.root, true).map.folders, gitRoot, home)) ? git.server : null
  const servers = [...new Set(opts.gitScopes.map(s => s.server))].filter(s => s !== listed)
  return servers.length ? { ...policy, withheld: { servers, certain: git.kind !== 'unknown' } } : policy
}

function withGitDefault(dir: string, opts: FolderPolicyOptions, policy: FolderPolicy): FolderPolicy {
  // Only fill an absent default. Never bypass a refusal, a user's explicit
  // ask, or a remote-only choice; legacy trusted settings keep precedence.
  if (!opts.gitScopes?.length || policy.scope || policy.reason ||
    !(policy.mode === 'on' || (policy.mode === 'ask' && policy.source === 'default'))) return policy
  // Rule 5 keeps the home directory (and a root or an ancestor of home) on
  // ask: a dotfiles checkout in $HOME must not switch memory on for
  // everything under it, nor make its origin's project the default there.
  // The origin lookup walks up to the nearest `.git`, so a folder under home
  // with no repository of its own would inherit the home repository's origin:
  // check the enclosing repository's root as well as the folder. On the real
  // path, as the git reader goes: a link from outside home into it is in home.
  const home = opts.home ?? homedir()
  if (coversHomeOrRoot(dir, home)) return policy
  const gitRoot = findGitRoot(canonicalize(dir))
  if (gitRoot !== null && coversHomeOrRoot(gitRoot, home)) return policy
  const git = gitDefaultScope(dir, opts.gitScopes, { read: opts.readOrigin })
  if (git.kind === 'not-git') return policy
  // The origin is read from the folder's own .git/config: repository content,
  // exactly like a .plur.yaml scope hint. A folder can arrive with a .git its
  // author wrote (an archive, a shared or copied folder), so the team scope it
  // names becomes the push destination for unscoped memories only when a
  // trusted map entry covers the repository (security audit 2026-11-06).
  // Otherwise an undecided folder stays an ask that names the scope (the
  // user's yes writes it to the map), and a folder already on stays local.
  if (git.kind === 'scope' && !isTrustedInMap(load(opts.root, true).map.folders, gitRoot ?? dir, home)) {
    if (policy.mode === 'ask') return { ...policy, requested: { scope: git.scope } }
    return { ...policy, mode: 'on', source: 'git', git: { kind: 'local', reason: 'untrusted-origin' } }
  }
  return { ...policy, mode: 'on', source: 'git', git, ...(git.kind === 'scope' ? { scope: git.scope } : {}) }
}

function resolveExplicitFolderPolicy(dir: string, opts: FolderPolicyOptions): FolderPolicy {
  const home = opts.home ?? homedir()
  const loaded = load(opts.root, opts.readOnly === true)
  if (loaded.malformed) {
    // Fail SAFE: an unreadable map could hold an `off`
    // for this folder, so nothing — not even a project marker — turns memory
    // on until it is fixed. `plur folders set` refuses to write it too.
    return {
      mode: 'ask', remoteAllowed: false, source: 'default', reason: 'malformed-map',
      mapError: { file: folderMapPath(opts.root), ...(loaded.error ?? {}) },
    }
  }
  const entries = counted(loaded.map.folders)
  const strict = [canonicalize(dir)]
  // The spellings `off` matches (findOffEntries); remote-only uses them too.
  const lax = [...new Set([strict[0], ...canonicalSpellings(dir), resolve(dir)])]

  if (findOffEntries(entries, dir, home).length > 0) {
    return { mode: 'off', remoteAllowed: false, source: 'map' }
  }

  const matching = entries.map((e, i) => ({ e, i })).filter(c => entryCovers(c.e, strict, home, false))
  const scopeEntry = mostSpecific(matching.filter(c => c.e.scope), home)
  const mapScope = scopeEntry?.scope
  const lockOf = (e: FolderEntry | undefined) => (e?.scope && e.lock_scope === true ? { scopeLocked: true as const } : {})

  const configPath = findProjectConfigPath(dir)
  const marker = configPath ? 'plur-yaml' : findPlurMarker(dir, home)
  const deciding = matching.filter(c => c.e.plur !== undefined || c.e.scope !== undefined || c.e.trusted === true)
  const config = readProjectConfigFromPath(configPath)
  const requests = !!(config.scope || config.domain || config.remote_url)
  const untrustedRequest = configPath !== null && requests &&
    !isTrustedInMap(entries, dirname(configPath), home)
  // remote-only is the user's decision that this
  // folder's memory stays on the team server, so a repo marker (`.plur.yaml`,
  // a project MCP config) must not turn it back into local memory. `off`
  // (above) still wins, and so does a MORE specific entry of the user's own.
  //
  // Only an explicit MODE (on/off/ask/remote-only) decides here: an entry
  // that only sets `trusted` or a `scope` is not a decision about memory.
  // A remote-only entry matches the same spellings
  // `off` does: a confidentiality mode fails closed, like `off`.
  const modeEntries = entries.map((e, i) => ({ e, i })).filter(c => c.e.plur !== undefined &&
    (c.e.plur === 'remote-only' ? entryCovers(c.e, lax, home, true) : entryCovers(c.e, strict, home, false)))
  const bestMode = mostSpecific(modeEntries, home)
  if (bestMode?.plur === 'remote-only') {
    const scope = bestMode.scope ?? mapScope
    return { mode: 'remote-only', ...(scope ? { scope } : {}), ...lockOf(bestMode.scope ? bestMode : scopeEntry), remoteAllowed: false, source: 'map' }
  }
  // An `ask` of the user's own (the closest entry with a mode) is a decision
  // too: no marker a repository ships turns memory on there, and neither does
  // an entry below it that only sets a scope or only trusts. An entry that
  // also says `trusted` is past that: the user answered "yes, and trust", or
  // ran `plur trust`, in a folder they had set to ask.
  const best = mostSpecific(deciding, home)
  if (bestMode?.plur === 'ask' && bestMode.trusted !== true) return { mode: 'ask', remoteAllowed: false, source: 'map' }
  if (untrustedRequest && deciding.length === 0) {
    // Decision D1, revised (owner, 2026-11-14: "load memories but ignore
    // untrusted settings"). Memory loads exactly as for a `.plur.yaml` that
    // requests nothing: no scope from it (and, because `reason` is set, no
    // git-origin default either), never its remote. `reason` and `requested`
    // stay so every hook can offer the trust question once per session; trust
    // remains the only way the file's scope, domain or remote apply. Every
    // stricter decision was taken above (off, remote-only, a malformed map) or
    // is a `deciding` entry (an `ask` the user set), so none of them reach here.
    return {
      mode: 'on', remoteAllowed: false, source: 'plur-yaml', reason: 'untrusted-plur-yaml',
      requested: {
        ...(config.scope ? { scope: config.scope } : {}),
        ...(config.domain ? { domain: config.domain } : {}),
        ...(config.remote_url ? { remote_url: config.remote_url } : {}),
      },
    }
  }
  if (marker && !untrustedRequest) {
    // The pin policy and the registered servers come from config.yaml, so a
    // trusted repository's server counts as allowed here exactly when the
    // hooks would dial it (0.24 review round 10, part of #1947).
    let plurConfig: ReturnType<typeof loadConfig> | undefined
    try { plurConfig = loadConfig(join(opts.root, 'config.yaml')) } catch { plurConfig = undefined }
    const remote = resolveProjectRemoteFromConfig({
      isDirectoryTrusted: d => isTrustedInMap(entries, d, home),
      pinPolicyFor: () => (plurConfig ? resolvePinningConfig(plurConfig).agents : 'request'),
      config: plurConfig,
    }, config, configPath)
    const scope = mapScope ?? config.scope
    return {
      mode: 'on',
      ...(scope ? { scope } : {}),
      ...lockOf(scopeEntry),
      remoteAllowed: remote.remoteProject !== null,
      source: marker,
    }
  }

  if (best) {
    const mode = best.plur ?? 'on'
    return { mode, ...(mode === 'on' && mapScope ? { scope: mapScope, ...lockOf(scopeEntry) } : {}), remoteAllowed: false, source: 'map' }
  }
  return { mode: 'ask', remoteAllowed: false, source: 'default' }
}

// ---------------------------------------------------------------------------
// Writes (CLI only): set / remove, with the nonce and shared-scope guards.
// ---------------------------------------------------------------------------

export interface SetFolderOptions {
  /** Scopes of the stores configured in config.yaml — a shared scope must be one of them. */
  configuredScopes: string[]
  /**
   * Scopes served by a writable url (remote) store. A `remote-only` entry's
   * scope must be one of them; absent means none, so remote-only is refused.
   */
  remoteScopes?: string[]
  /**
   * The configured (expanded) stores. With them a `project:` scope is
   * checked like write routing checks it (`isLocalOnlyScope`, the one
   * resolver): a project scope a server serves or withholds must be one of
   * `configuredScopes`. Without them every `project:` scope is local.
   * `Plur.setFolder` passes them.
   */
  stores?: readonly StoreEntry[]
  /** Present when the write comes from the ask flow. */
  nonce?: string
  /**
   * The git default scopes the folder question was resolved with, so a
   * nonce-redeemed write sees the folder's policy as the question did.
   */
  gitScopes?: readonly GitScopeSource[]
  /**
   * The session the redeeming command runs in, when its host says so
   * (PLUR_FOLDER_SESSION). Only that session's nonces are
   * consulted, and a session-bound nonce needs it.
   */
  session?: string
  home?: string
  now?: number
  /**
   * Record `folder` as a literal folder even when its name contains `*` or
   * `?` (`plur remote` records the current folder this way). Without it such
   * a path is stored as a glob, as `plur folders set` intends.
   */
  literal?: boolean
  /**
   * Refuse (FolderMapError 'covers-home', nothing written) when the path this
   * write records is the home folder, a filesystem root or an ancestor of the
   * home: such an entry would cover every folder under it. Checked under the
   * folder-map lock on the key actually written, so a folder swapped for a
   * symlink to the home after the caller's own check is still refused.
   * `plur remote` sets it.
   */
  refuseCoveringHome?: boolean
}

/**
 * THE default scope of a workspace, shared by the MCP server and the CLI. Each
 * input is realpath-resolved and must be `on` with a scope (map's, else a trusted
 * `.plur.yaml`'s), all the SAME. Otherwise null — no scope, no fallback — incl. no
 * inputs, mixed/missing scopes, `off`/`ask`, home or above or a filesystem root,
 * or any resolution error.
 */
export function workspaceFolderScope(inputs: string[], policyOf: (dir: string) => FolderPolicy): string | null {
  const decision = workspaceScopeDecision(inputs, policyOf)
  return decision.kind === 'agreed' ? decision.scope : null
}

export type WorkspaceScopeDecision =
  | { kind: 'agreed'; scope: string }
  | { kind: 'none' }
  | { kind: 'disagree'; roots: Array<{ root: string; scope: string | null }> }

/** Preserve every root's destination so an ambiguous write can ask for a choice. */
export function workspaceScopeDecision(inputs: string[], policyOf: (dir: string) => FolderPolicy): WorkspaceScopeDecision {
  if (inputs.length === 0) return { kind: 'none' }
  const roots: Array<{ root: string; scope: string | null }> = []
  for (const input of inputs) {
    let dir: string
    try { dir = realpathSync.native(input) } catch { return { kind: 'none' } }
    try { if (coversHomeOrRoot(dir)) return { kind: 'none' } } catch { return { kind: 'none' } }
    let policy: FolderPolicy
    try { policy = policyOf(dir) } catch { return { kind: 'none' } }
    if (policy.mode !== 'on') return { kind: 'none' }
    roots.push({ root: dir, scope: policy.scope || null })
  }
  const scopes = new Set(roots.map(r => r.scope))
  if (scopes.size > 1) return { kind: 'disagree', roots }
  const scope = roots[0].scope
  return scope === null ? { kind: 'none' } : { kind: 'agreed', scope }
}

/** The keys of an entry PLUR decides; any other is the user's. */
const OWN_KEYS: ReadonlySet<string> = new Set(['path', 'plur', 'scope', 'lock_scope', 'trusted', 'literal'])

/**
 * Create or update the entry for `folder` (under the folder-map lock). See
 * setFolderEntryUnlocked for the rules.
 */
export function setFolderEntry(root: string, folder: string, change: FolderChange, opts: SetFolderOptions): FolderEntry {
  return changeMap(root, () => setFolderEntryUnlocked(root, folder, change, opts))
}

function validateSetFolderChange(change: FolderChange, opts: SetFolderOptions): void {
  if (change.mode === undefined && change.scope === undefined && change.trusted === undefined && change.lockScope === undefined) {
    throw new FolderMapError('invalid', 'Nothing to set: pass --scope <s>, --on, --off, --ask, --remote-only --scope <s>, --lock-scope, --no-lock-scope, --trusted or --no-trusted.')
  }
  if (change.mode === 'remote-only') {
    if (change.scope === undefined) {
      throw new FolderMapError('invalid', '--remote-only needs --scope <s>: the team scope this folder\'s memory goes to.')
    }
    if (!(opts.remoteScopes ?? []).includes(change.scope)) {
      throw new FolderMapError('scope-unconfigured',
        `${escapedPath(change.scope)} is not served by a remote store (a url store in config.yaml), so a remote-only ` +
        `folder would have nowhere to keep its memory. Add the team store first (plur remote / plur stores add), then retry.`)
    }
  }
  // A team scope with no configured or granted store is refused so memories do not silently stay local.
  const stores = opts.stores ?? []
  if (change.scope !== undefined && isSharedScope(change.scope) && !isLocalOnlyScope(change.scope, stores) &&
      !opts.configuredScopes.includes(change.scope)) {
    const target = resolveScopeTarget(change.scope, stores)
    if (target.kind === 'unauthorized') {
      throw new FolderMapError('scope-unconfigured',
        `"${change.scope}" is not granted to you on ${target.server}; memories would stay local. ` +
        'Ask an admin for access, or pick a granted scope (plur stores list).')
    }
    throw new FolderMapError('scope-unconfigured',
      `"${change.scope}" is a team scope with no store configured in config.yaml, so memories would stay local. ` +
      `Add the store first (plur stores add / plur scopes register), then retry.`)
  }
}

function mergeExistingFolderEntries(
  map: FolderMap,
  folder: string,
  key: string,
  home: string,
  literal: boolean,
  opts: SetFolderOptions,
): {
  entry: FolderEntry
  appliedEntries: Array<{ e: FolderEntry; i: number }>
  matched: number[]
  grantedPaths: string[]
  nameOnlyGrants: string[]
} {
  const { applied, nameOnly } = findEntryIndex(map.folders, folder, key, home, literal)
  // Merging entries never reroutes writes: scope comes only from applied entries (most specific first).
  const appliedEntries = applied.map(i => ({ e: map.folders[i], i }))
  const grantedPaths = [...applied, ...nameOnly].filter(i => map.folders[i].trusted === true).map(i => map.folders[i].path)
  const nameOnlyGrants = nameOnly.filter(i => map.folders[i].trusted === true).map(i => map.folders[i].path)
  const entry: FolderEntry = { path: appliedEntries[0]?.e.path ?? key }
  if (hasGlob(entry.path) && (literal || appliedEntries[0]?.e.literal === true)) entry.literal = true
  if (opts.refuseCoveringHome) {
    const written = new Set([key, entry.path].filter(p => literal || entry.literal === true || !hasGlob(p)).map(p => expandHome(p, home)))
    for (const p of written) {
      if (coversHomeOrRoot(p, home)) {
        throw new FolderMapError('covers-home',
          `${p} is your home folder, a filesystem root or a folder above your home, and an entry for it would cover ` +
          'every folder under it; nothing was changed.')
      }
    }
  }
  if (appliedEntries.some(c => c.e.trusted === true)) entry.trusted = true
  const scoped = mostSpecific(appliedEntries.filter(c => c.e.scope !== undefined), home)
  if (scoped?.scope !== undefined) entry.scope = scoped.scope
  if (scoped?.lock_scope === true) entry.lock_scope = true
  // A name-only entry can only make the mode more restrictive; its `on` never becomes the mode.
  const mode = mostRestrictive([
    ...applied.map(i => map.folders[i].plur),
    ...nameOnly.map(i => map.folders[i].plur).filter(m => m !== 'on'),
  ])
  if (mode !== undefined) entry.plur = mode
  return { entry, appliedEntries, matched: [...applied, ...nameOnly], grantedPaths, nameOnlyGrants }
}

function applySetFolderChange(
  entry: FolderEntry,
  appliedEntries: Array<{ e: FolderEntry; i: number }>,
  root: string,
  folder: string,
  key: string,
  home: string,
  change: FolderChange,
  opts: SetFolderOptions,
): void {
  if (change.scope !== undefined && change.mode === undefined && entry.plur !== 'remote-only' && entry.plur !== 'off') {
    let inherited: FolderPolicy | null = null
    try { inherited = resolveFolderPolicy(key, { root, home, readOnly: true }) } catch { inherited = null }
    if (inherited?.mode === 'remote-only') entry.plur = 'remote-only'
  }
  if (change.trusted === true && change.mode === undefined && entry.plur === undefined) {
    let inherited: FolderPolicy | null = null
    try { inherited = resolveFolderPolicy(key, { root, home, readOnly: true }) } catch { inherited = null }
    if (inherited?.mode === 'ask' && inherited.source === 'map') entry.plur = 'on'
  }
  if (change.scope !== undefined) {
    entry.scope = change.scope
    if (change.mode === undefined && entry.plur === 'remote-only') {
      if (!(opts.remoteScopes ?? []).includes(change.scope)) {
        throw new FolderMapError('scope-unconfigured',
          `${escapedPath(change.scope)} is not served by a remote store (a url store in config.yaml), and ` +
          `${escapedPath(folder)} is remote-only, so its memory would have nowhere to go; nothing was changed. ` +
          (folderCommandOfferable(folder)
            ? `To keep memory on this machine there instead, say so: ${plurCommand(['folders', 'set', folder, '--on'])}.`
            : 'To keep memory on this machine there instead, change its entry to plur: on (plur folders list).'))
      }
    } else if (change.mode === undefined) {
      entry.plur = 'on'
    }
  }
  if (change.mode !== undefined) entry.plur = change.mode
  if (change.trusted === true) entry.trusted = true
  if (change.trusted === false) delete entry.trusted
  if (change.lockScope === false) delete entry.lock_scope
  if (change.lockScope === true) {
    if (entry.scope === undefined) {
      throw new FolderMapError('invalid', '--lock-scope needs a scope to lock, and this folder\'s own entry has none: add --scope <s>. Nothing was changed.')
    }
    entry.lock_scope = true
  }
  for (const k of ['plur', 'scope', 'lock_scope', 'trusted', 'literal'] as const) {
    if (k in entry) { const v = entry[k]; delete entry[k]; (entry as unknown as Record<string, unknown>)[k] = v }
  }
  for (const { e } of appliedEntries) {
    for (const [k, v] of Object.entries(e)) {
      if (!(k in entry) && !OWN_KEYS.has(k)) (entry as unknown as Record<string, unknown>)[k] = v
    }
  }
}

/**
 * Create or update the entry for `folder`. Changing only the scope never
 * switches a remote-only folder back to local memory, and a used nonce is
 * never left valid for a second use.
 */
function setFolderEntryUnlocked(root: string, folder: string, change: FolderChange, opts: SetFolderOptions): FolderEntry {
  const home = opts.home ?? homedir()
  validateSetFolderChange(change, opts)
  // Refuse a malformed map and check the nonce first, but CONSUME the nonce
  // only after the map is saved: a refused or failed write never burns it.
  const { map, source } = loadForWrite(root)
  const literal = opts.literal === true
  const key = folderEntryKey(folder, home, literal)
  const consume = opts.nonce !== undefined ? verifyNonceForKey(root, opts.nonce, key, change, opts.now, opts.session) : null
  if (consume) refuseIfDecided(root, folder, key, home, opts.gitScopes)
  const { entry, appliedEntries, matched, grantedPaths, nameOnlyGrants } = mergeExistingFolderEntries(map, folder, key, home, literal, opts)
  applySetFolderChange(entry, appliedEntries, root, folder, key, home, change, opts)
  if (matched.length) {
    const at = Math.min(...matched)
    map.folders = map.folders.flatMap((e, i) => (i === at ? [entry] : matched.includes(i) ? [] : [e]))
  } else {
    map.folders.push(entry)
  }
  // If a legacy trust.yaml exists, clear revoked lines BEFORE saving the map:
  // if that write fails, the map still shows the grant and the same command,
  // run again, finishes it. Grants are written to folders.yaml only.
  if (change.trusted === false) {
    for (const p of [folder, key, ...grantedPaths]) removeLegacyTrustEntryUnlocked(root, p, home)
  } else {
    for (const p of nameOnlyGrants) removeLegacyTrustEntryUnlocked(root, p, home, entry.trusted === true)
  }
  saveFolderMap(root, map, source)
  consume?.()
  return cleanEntry(entry)
}

/**
 * A folder question is shown only while the user has not decided the folder:
 * it is `ask`, or `on` only because an untrusted `.plur.yaml` was set aside
 * (`reason: 'untrusted-plur-yaml'`, the trust question). Its nonce answers
 * that question. Refuse the nonce-redeemed write when the folder has been
 * decided another way since (by hand, or by a parent entry): nothing is
 * written and the nonce is not consumed. "Not now" writes nothing and is not
 * checked here.
 */
function refuseIfDecided(root: string, folder: string, key: string, home: string, gitScopes?: readonly GitScopeSource[]): void {
  // By the path as typed too: an `off` can cover only that spelling.
  const policy = [key, expandHome(folder, home)].map(f => resolveFolderPolicy(f, { root, home, readOnly: true, ...(gitScopes ? { gitScopes } : {}) }))
    .find(p => p.mode !== 'ask' && p.reason !== 'untrusted-plur-yaml')
  if (!policy) return
  throw new FolderMapError('nonce-stale',
    `${escapedPath(folder)} was decided another way after this question was shown (memory there is now ${policy.mode}), ` +
    'so this answer no longer applies; nothing was changed. See plur folders list, or change it by hand with plur folders set.')
}

/**
 * Remove the entry for `folder` (exact entry, not a covering one), and the
 * folder's line in the legacy trust.yaml. Returns whether either was there. A `nonce` (from the ask flow) is checked like
 * `setFolderEntry`'s and consumed only when an entry was removed and saved.
 */
export function removeFolderEntry(
  root: string, folder: string, home: string = homedir(), opts?: { nonce?: string; now?: number; session?: string; gitScopes?: readonly GitScopeSource[] },
): boolean {
  return changeMap(root, () => removeFolderEntryUnlocked(root, folder, home, opts))
}

function removeFolderEntryUnlocked(
  root: string, folder: string, home: string, opts?: { nonce?: string; now?: number; session?: string; gitScopes?: readonly GitScopeSource[] },
): boolean {
  const { map, source } = loadForWrite(root)
  const key = folderEntryKey(folder, home)
  const consume = opts?.nonce !== undefined ? verifyNonceForKey(root, opts.nonce, key, { remove: true }, opts.now, opts.session) : null
  if (consume) refuseIfDecided(root, folder, key, home, opts?.gitScopes)
  const { applied, nameOnly } = findEntryIndex(map.folders, folder, key, home)
  const matched = [...applied, ...nameOnly]
  const removed = map.folders.filter((_, i) => matched.includes(i))
  // Removing a trusted entry is a revocation: trust.yaml first, as in a set,
  // for EVERY removed entry that held a grant, applied or name-only, and for
  // the folder itself, whose line an interrupted removal may have left.
  // Only ever a removal, never an addition.
  let line = false
  for (const p of [folder, key, ...removed.filter(e => e.trusted === true).map(e => e.path)]) {
    if (removeLegacyTrustEntryUnlocked(root, p, home)) line = true
  }
  if (matched.length === 0) return line
  map.folders = map.folders.filter((_, i) => !matched.includes(i))
  saveFolderMap(root, map, source)
  consume?.()   // consumed once the map is saved
  return true
}

/**
 * Clear `trusted` on the exact entry for `folder`; an entry left with no
 * decision is removed. Returns whether a grant was removed.
 */
export function clearFolderTrust(root: string, folder: string, home: string = homedir()): boolean {
  return changeMap(root, () => clearFolderTrustUnlocked(root, folder, home))
}

function clearFolderTrustUnlocked(root: string, folder: string, home: string): boolean {
  const { map, source } = loadForWrite(root)
  let changed = false
  const cleared: string[] = []
  const raw = resolve(expandHome(folder, home))
  const target = canonicalize(raw)
  map.folders = map.folders.filter(e => {
    // Also an entry for this folder recorded in another letter case, checked
    // for identity like findEntryIndex's fallback. Its grant never
    // applied, but `plur untrust` must still clear it and say so.
    const hit = e.trusted === true && (entryIsFolder(e, folder, raw, target, home) ||
      (!entryIsGlob(e) && entryForms(e.path, home, false, e.literal === true).some(f => sameFolderIgnoringCase(f, target))))
    if (!hit) return true
    changed = true
    cleared.push(e.path)
    delete e.trusted
    return e.plur !== undefined || e.scope !== undefined
  })
  if (changed) {
    // trust.yaml first, as in a set: for EVERY cleared entry, applied or
    // name-only (untrustDirectory also removes the line for the folder as given).
    for (const p of cleared) removeLegacyTrustEntryUnlocked(root, p, home)
    saveFolderMap(root, map, source)
  }
  return changed
}
