import * as fs from 'fs'
import { dirname } from 'path'
import { configFileStamp, describeConfigIssue, readConfig, storeEntryForDisk, updateConfigFile, type ConfigIssue, type ConfigStatus } from '../config.js'
import { initFilesystemStore, storePrefix } from '../engrams.js'
import { Plur } from '../index.js'
import { logger } from '../logger.js'
import { canonicalize } from '../project-config.js'
import { MAX_TOKEN_CHARS, containsToken, redactToken } from '../redact-token.js'
import type { PlurConfig, StoreEntry } from '../schemas/config.js'
import { mergeSensitivityForWriteback } from '../sensitivity-writeback.js'
import { PersonalScopeTakenError, registerServerEntry, SignInHeldError, withoutRememberedAccount, type FoldReport, type ScopeHolder } from '../server-discovery.js'
import { IndexedStorage } from '../storage-indexed.js'
import { classifyStoreDuplicates, removePrimaryStoreEntries } from '../store-duplicates.js'
import { collapseExpandedStores, identityBaseOf, isSafeScopeName, isServerStoreEntry, safeOrigin, serverEntryIdentities } from '../store-expand.js'
import { scopeArg } from '../shell.js'
import { classifyRemoteFailure, isAuthFailure } from '../remote-failure.js'
import { normalizeEndpointUrl, RemoteStore } from '../store/remote-store.js'
import { isLoopback } from '../device-sign-in.js'
import { withLock } from '../file-lock.js'
import { REFUSED_CREDENTIAL_WRITE } from '../atomic-write.js'
import { PinDeniedError, type PinActor } from '../pin-policy.js'
import { checkStoreWrite, storeRegistrationRefusal, type StoreWriteAuthority } from '../store-additions.js'
import { AddRemoteStoreError, isFromServerEntry, serverEntryIdOf, serverEntryScopeRefusal, stringList } from './helpers.js'

export interface ConfigStoresMethods {
  /**
   * Register an additional engram store (addStore): a filesystem path, or a
   * remote store via `options.url` + `options.token` (first arg unused).
   * Dedup: REMOTE by url + scope; LOCAL by path only (two entries on one file
   * would double-load global engrams). Returns `added`, `already_registered`
   * (`scope` is the EXISTING entry's) or `overwritten` (via overwriteScope).
   */
  /**
   * Load config.yaml for in-memory use, dropping a LOCAL store entry (by
   * canonical path) only when its file is the primary store, or its file AND
   * scope repeat an earlier entry — either would load engrams twice.
   * One file under two different scopes keeps both (each admits different
   * engrams) with an informational warning. Drops are in memory only; config.yaml
   * is never rewritten here. `ignoredDuplicateStores()` reports them.
   */
  /** @internal */
  _loadConfig(): PlurConfig

  /** Local store entries in config.yaml that are ignored because they name the
   *  primary file, or repeat an earlier entry's file and scope. */
  ignoredDuplicateStores(): StoreEntry[]

  /**
   * Remove the config.yaml store entries that name the primary engrams file
   * (`plur stores prune`). They are already ignored at load; this stops
   * the warning for good. Only those entries are removed and the rest of
   * config.yaml is kept byte for byte — see {@link removePrimaryStoreEntries}.
   * Returns the removed entries.
   */
  removeDuplicatePrimaryStores(): StoreEntry[]

  /**
   * What in config.yaml was not used as written, as of the last load (the
   * file is re-read first when it changed on disk): one entry per setting,
   * block or store entry, with its key path, a reason and the type of the
   * value found. The value itself is not included. A file that cannot be read
   * at all is one issue with the key `(file)`. Empty when nothing is wrong,
   * and when there is no config.yaml.
   */
  configIssues(): ConfigIssue[]

  /** Whether config.yaml was there and could be read at the last load. */
  configStatus(): ConfigStatus

  /**
   * Reload this.config if config.yaml's mtime changed since the last load, so
   * the long-lived MCP instance sees stores added by hand or by another process
   * without a restart. Store operations call this first; costs one statSync.
   * @returns true if the config was reloaded.
   */
  /** @internal */
  reloadConfigIfChanged(): boolean

  /** Persist a new stores list to config.yaml, preserving other keys, then
   *  refresh the in-memory config + mtime. `serverSensitivityScopes` is passed
   *  by persistScopeMetadata (see {@link mergeStoresForWriteback}).
   *  The read-merge-write runs under {@link withLock} on config.yaml so
   *  concurrent writers cannot lose each other's change; the in-memory refresh
   *  happens after release. */
  /** @internal */
  persistStores(stores: StoreEntry[], opts: {
    /** Who is writing (required): an addition follows {@link checkStoreWrite}. */
    authority: StoreWriteAuthority
    serverSensitivityScopes?: Set<string>
    onConfigWrite?: (before: string | null, after: string) => void
    /** A new key for a server entry: written in place onto the one
     *  on-disk server entry `entry` was expanded from, found by identity on
     *  the fresh read under the lock. No match, or more than one, is refused
     *  and nothing is written. The collapse step never writes a token. */
    serverEntryToken?: { entry: StoreEntry; token: string; tokenEnv?: string }
  }): void

  /**
   * MERGE typed `stores` onto the RAW YAML entries so a writeback never strips
   * unknown fields: unknown top-level keys, and unknown keys nested in
   * `sensitivity` (one-level deep merge; a shallow spread would lose them).
   * Parsed deltas land on top of raw values.
   * `serverSensitivityScopes`: scopes whose typed `sensitivity.forbid` was just
   * synced from `/me` and must win over the raw-forbid restore; other callers
   * omit it.
   */
  /** @internal */
  mergeStoresForWriteback(rawStores: unknown, stores: StoreEntry[], serverSensitivityScopes?: Set<string>): StoreEntry[]

  addStore(storePath: string, scope: string, options?: {
      shared?: boolean; readonly?: boolean; url?: string; token?: string; overwriteScope?: boolean
      /** The environment variable `token` was read from. The entry then
       *  stores `token_env: <name>` and never the token itself. */
      tokenEnv?: string
      /** Who registers it (else this instance's default actor). A NEW store
       *  is refused with PinDeniedError when `pinning.agents` restricts the
       *  caller: a store's rows load with their pins. */
      actor?: PinActor
      /** Refuse a NEW path store (code `owner_required`) before anything is
       *  created; an already-registered path still answers. Set by the MCP
       *  tool: a path store is a new source of rows, which only the owner adds. */
      requireConfiguredPath?: boolean
    }): {
    status: 'added' | 'already_registered' | 'updated' | 'overwritten' | 'token_rotated'; scope: string
    /** On `token_rotated` for a scope of a server entry: every scope
     *  the new token now serves. The key is shared by all of them. */
    token_scopes?: string[]
  }

  /**
   * Register a company server as ONE store entry (keyed by
   * {@link normalizeEndpointUrl}); a new entry takes `personalScope` as its
   * compat `scope`, a new key updates the entry in place keeping its scope settings.
   * - Same-key per-scope entries fold in ({@link foldStoresIntoServerEntry});
   *   others go to `kept_separate`. Two server entries for the url are refused;
   *   taking the personal scope throws {@link PersonalScopeTakenError} unless `removeStale`.
   * - No network call; atomic write under the config lock, only on change.
   * - No key reaches the result, an error or the log (`tokenEnv` stores only the name).
   */
  registerEnterpriseServer(url: string, opts: {
    token?: string; tokenEnv?: string; personalScope: string; enterprise?: Record<string, string>; removeStale?: boolean
    migrateLegacyPersonal?: boolean
    /** Installer-only: the shared scopes the new key was granted (a fresh /me answer). The server's legacy
     *  per-scope entries for them are replaced by the server entry, their settings kept (#1954). */
    migrateLegacyScopes?: readonly string[]
    /** Required for a legacy conversion; verifies its backup under this lock. */
    beforeLegacyMigration?: (configPath: string) => void
    /** Installer rollback evidence, delivered under the write lock. Contains secrets; never log. */
    onConfigWrite?: (before: string | null, after: string) => void
    /** Refuse ({@link SignInHeldError}) when config.yaml already holds a sign-in for the url. */
    keepSignIn?: boolean
    /** Called under the config lock with config.yaml's path, before a write
     *  that removes stale entries (the file is still as read); a throw writes
     *  nothing. `plur login --remove-stale` backs config.yaml up here. */
    beforeRemove?: (configPath: string) => void
    /** Who registers it (else this instance's default actor). A write that
     *  adds a scope no entry served before (a new server entry, or a new
     *  scope on one) follows addStore's store-registration policy; a new key
     *  for the same scopes does not. */
    actor?: PinActor
  }): Promise<{ status: 'added' | 'updated' | 'unchanged'; fold: FoldReport; removed: ScopeHolder[]; migratedLegacy?: boolean; migratedLegacyScopes?: string[] }>

  /**
   * Register a remote store only after the server vouches for it: validate the
   * URL, call `GET /api/v1/me` with the token (raced against `timeoutMs`),
   * require `scope` among the authorised scopes, THEN delegate to `addStore`.
   * Any refusal throws {@link AddRemoteStoreError} without touching config.yaml.
   * Re-runs return `already_registered`; a new accepted token returns
   * `token_rotated`; a rejected token leaves the old entry intact.
   * The token is scrubbed from every thrown message (the /me error carries an
   * untrusted response body).
   */
  addRemoteStore(opts: {
    url: string; token: string; scope: string
    /** The environment variable `token` was read from: only its name is stored. */
    tokenEnv?: string
    /** Who registers it (else this instance's default actor); see addStore. */
    actor?: PinActor
    shared?: boolean; readonly?: boolean; timeoutMs?: number
    /** Replace an entry that already holds `scope` for a DIFFERENT store.
     *  Never implied: without it such a conflict is refused (code
     *  `scope_conflict`). Applied only after /me has verified the token. */
    overwriteScope?: boolean
    /** Refuse a server that is not configured yet (code `owner_required`),
     *  before contacting it. Set by the MCP tool: /me is answered by the
     *  server being registered, so it cannot tell the owner's server from
     *  one an attacker runs. */
    requireConfiguredServer?: boolean
  }): Promise<{ status: 'added' | 'already_registered' | 'updated' | 'token_rotated' | 'overwritten'; scope: string; username?: string; authorised: string[]; token_scopes?: string[]; stranded_outbox?: number }>

  /**
   * Every check {@link addRemoteStore} makes, and no write: the URL,
   * the token against `/me`, `scope` among the authorised scopes, and no
   * other store already holding `scope` (unless `overwriteScope`). Throws the
   * same {@link AddRemoteStoreError}s. `plur remote --scopes a,b` runs it for
   * every scope first, so one refused scope leaves config.yaml untouched.
   */
  verifyRemoteStore(opts: {
    url: string; token: string; scope: string; timeoutMs?: number; overwriteScope?: boolean
  }): Promise<{ scope: string; username?: string; authorised: string[] }>

  /**
   * Materialize a filesystem store file if absent — the existsSync→write
   * sequence runs under the store's own `<path>.lock` file so it cannot race
   * a concurrent writer or a second registration and clobber their content
   * (store-write convention; see `_withStoreLock`). `addStore` is sync and
   * reachable from the constructor via `autoDiscoverStores`, so this takes
   * the SAME lock file via the sync `withLock` rather than the async
   * `_withStoreLock`. Parent dirs are created up front — the lock file lives
   * next to the store file.
   */
  /** @internal */
  _materializeLocalStore(storePath: string): void
}

export const configStoresMethods: ConfigStoresMethods & ThisType<Plur> = {
  _loadConfig(): PlurConfig {
    const { config, issues, status } = readConfig(this.paths.config)
    this._configIssues = issues
    this._configStatus = status
    // Each issue is said once per instance, not on every reload; a config
    // with nothing wrong clears the memory, so a later mistake is said again.
    if (issues.length === 0) this._warnedConfigIssues.clear()
    for (const issue of issues) {
      const key = `${issue.key}\0${issue.reason}`
      if (this._warnedConfigIssues.has(key)) continue
      this._warnedConfigIssues.add(key)
      logger.warning(describeConfigIssue(this.paths.config, issue))
    }
    const stores = config.stores ?? []
    // Two different scopes behind one id prefix: said once at load, and every
    // action by a namespaced id for them is refused.
    {
      const byPrefix = new Map<string, Set<string>>()
      for (const s of stores) {
        if (typeof s.scope !== 'string') continue
        const p = storePrefix(s.scope)
        byPrefix.set(p, (byPrefix.get(p) ?? new Set()).add(s.scope))
      }
      for (const [p, scopes] of byPrefix) {
        if (scopes.size < 2) continue
        const key = `prefix\0${p}`
        if (this._warnedDuplicateStores.has(key)) continue
        this._warnedDuplicateStores.add(key)
        logger.warning(`[plur:config] stores ${[...scopes].map(x => `"${x}"`).join(' and ')} share the engram id prefix ${p}. `
          + `Forget, feedback, pin and update by an id with that prefix are refused for them; pass the store's scope instead.`)
      }
    }
    if (!stores.some(s => s.path !== undefined && !s.url)) {
      this._ignoredDuplicates = []
      return config
    }
    const { kept, ignored, sharedFile } = classifyStoreDuplicates(stores, this.paths.engrams)
    const warnOnce = (key: string, message: string): void => {
      if (this._warnedDuplicateStores.has(key)) return
      this._warnedDuplicateStores.add(key)
      logger.warning(message)
    }
    for (const { entry: s, primary } of ignored) {
      warnOnce(`${s.path}\0${s.scope}`, primary
        ? `[plur:config] ignoring store "${s.scope}" (${s.path}): it is the primary store file, which is always loaded. ` +
          `Loading it again would inject every engram in it twice. The entry is left in config.yaml; run \`plur stores prune\` to remove it.`
        : `[plur:config] ignoring store "${s.scope}" (${s.path}): the same file is already registered under the same scope. ` +
          `Loading it again would inject its engrams twice. The entry is left in config.yaml; remove it to silence this warning.`)
    }
    for (const { entry: s, firstScope } of sharedFile) {
      warnOnce(`${s.path}\0${s.scope}`,
        `[plur:config] store "${s.scope}" (${s.path}) is the same file as store "${firstScope}". Both are loaded: ` +
        `each scope admits its own engrams, and engrams scoped "global" in that file appear under both.`)
    }
    this._ignoredDuplicates = ignored
    return ignored.length ? { ...config, stores: kept } : config
  },

  configIssues(): ConfigIssue[] {
    this.reloadConfigIfChanged()
    return this._configIssues.map(i => ({ ...i }))
  },

  configStatus(): ConfigStatus {
    this.reloadConfigIfChanged()
    return this._configStatus
  },

  ignoredDuplicateStores(): StoreEntry[] {
    return this._ignoredDuplicates.map(d => d.entry)
  },

  removeDuplicatePrimaryStores(): StoreEntry[] {
    const removed = removePrimaryStoreEntries(this.paths.config, this.paths.engrams)
    if (removed.length) {
      this.config = this._loadConfig()
      this.configStamp = configFileStamp(this.paths.config)
    }
    return removed
  },

  reloadConfigIfChanged(): boolean {
    const stamp = configFileStamp(this.paths.config)
    if (stamp === '' || stamp === this.configStamp) return false
    this.config = this._loadConfig()
    this.configStamp = stamp
    // `config.index` is `undefined` on a default install (the `.partial()`
    // schema neutralises its default, as in the constructor), so a bare truthy
    // check would skip the refresh this method exists for (a store added by
    // editing config.yaml out of process) on default installs that do have an
    // index. Refresh whenever an index is actually active, or config asks for one.
    if (this.indexedStorage !== null || this.config.index) {
      this.indexedStorage = new IndexedStorage(this.paths.engrams, this.paths.db, this.config.stores)
    }
    logger.info('[plur] Reloaded config.yaml (changed on disk since last load)')
    return true
  },

  persistStores(stores: StoreEntry[], opts: {
    /** Who is writing (required): an addition follows {@link checkStoreWrite}. */
    authority: StoreWriteAuthority
    serverSensitivityScopes?: Set<string>
    onConfigWrite?: (before: string | null, after: string) => void
    /** A new key for a server entry: written in place onto the one
     *  on-disk server entry `entry` was expanded from, found by identity on
     *  the fresh read under the lock. No match, or more than one, is refused
     *  and nothing is written. The collapse step never writes a token. */
    serverEntryToken?: { entry: StoreEntry; token: string; tokenEnv?: string }
  }): void {
    // One read-modify-write under the config lock ({@link updateConfigFile}):
    // the stores list is merged onto the file as it is on disk now, so the
    // other top-level keys (auto_learn, packs, embeddings, routing defaults, …)
    // and another writer's change are kept. A config that exists but cannot be
    // read aborts the writeback; it is never replaced by a stores-only file.
    updateConfigFile(this.paths.config, (configData) => {
      // A `token_env` entry keeps its reference and never the token it was
      // resolved to at load: the typed entries carry that value.
      //
      // Collapse expanded per-scope entries back into their server entry:
      // N in-memory entries with one EXPANDED_FROM identity → the one entry on
      // disk with that identity, wherever it sits now. Positions are never
      // trusted: another process may have inserted or reordered entries since
      // these were loaded.
      const rawArray = Array.isArray(configData.stores) ? (configData.stores as unknown[]) : []
      // A copy for the store-registration check below: nothing here may change it.
      const beforeStores = structuredClone(rawArray)
      const ids = serverEntryIdentities(rawArray)
      const indexById = new Map<string, number>()
      ids.forEach((id, i) => { if (id !== undefined) indexById.set(id, i) })
      const collapsedRaw = collapseExpandedStores(stores, rawArray, opts?.serverSensitivityScopes)
      const rekey = opts?.serverEntryToken
      if (rekey) {
        // Only the selected entry, validated here under the lock: same
        // identity, exactly one on disk. Another entry on the same url keeps
        // its own token and token_env.
        const base = identityBaseOf(serverEntryIdOf(rekey.entry) ?? '#')
        const matches = ids.flatMap((id, i) => (id !== undefined && identityBaseOf(id) === base ? [i] : []))
        if (matches.length !== 1) {
          throw new Error(`addStore: ${matches.length
            ? `more than one server entry for ${safeOrigin(rekey.entry.url!)} has the same url and scopes, so which key to replace is ambiguous`
            : `the server entry for ${safeOrigin(rekey.entry.url!)} changed on disk since it was loaded`}. Nothing was changed.`)
        }
        const i = matches[0]
        // Spread keeps every key where it was; storeEntryForDisk drops an
        // undefined token_env and a token that only repeats its variable.
        collapsedRaw[i] = withoutRememberedAccount({ ...(collapsedRaw[i] as Record<string, unknown>), token: rekey.token, token_env: rekey.tokenEnv })
      }
      // Per-scope entries merge onto per-scope raw entries only: a server entry
      // shares url+scope with its compat `scope`, so letting it be a merge target
      // would turn an older per-scope entry for that scope into a second server entry.
      const merged = this.mergeStoresForWriteback(
        collapsedRaw.filter(r => !isServerStoreEntry(r)),
        stores.filter(s => !isFromServerEntry(s)),
        opts?.serverSensitivityScopes,
      )
      // Write in the in-memory order, which is the on-disk order: each server
      // entry takes the place of the first entry expanded from it.
      const out: unknown[] = []
      const emitted = new Set<number>()
      let next = 0
      for (const s of stores) {
        if (!isFromServerEntry(s)) { out.push(merged[next++]); continue }
        const idx = indexById.get(serverEntryIdOf(s)!)
        // No raw entry with this identity: it changed or went away since load.
        // Nothing of ours is written for it; the raw entry is kept below.
        if (idx !== undefined && !emitted.has(idx)) {
          emitted.add(idx)
          out.push(collapsedRaw[idx])
        }
      }
      // A server entry with no in-memory entry (an empty `scopes`, rejected at
      // load, or written by another process since) is kept, near its place.
      collapsedRaw.forEach((r, i) => {
        if (isServerStoreEntry(r) && !emitted.has(i)) out.splice(Math.min(i, out.length), 0, r)
      })
      // So is a path or per-scope entry another process registered since `stores`
      // was read. No caller removes a scope here: an overwrite replaces the
      // entry of a scope that is in `stores`.
      const known = new Set(stores.map(s => s.scope))
      for (const r of collapsedRaw) {
        const e = r as { scope?: unknown; path?: unknown; url?: unknown } | null
        if (isServerStoreEntry(r) || typeof e?.scope !== 'string' || known.has(e.scope)) continue
        if (typeof e.path === 'string' || typeof e.url === 'string') out.push(r)
      }
      configData.stores = (out as StoreEntry[])
        .map(e => storeEntryForDisk(e as unknown as Record<string, unknown>) as unknown as StoreEntry)
      // The one store-registration rule (0.24 review round 6), on the list
      // read under this lock and the list about to be written.
      checkStoreWrite(beforeStores, configData.stores as unknown[], opts?.authority, actor => this._pinDecisionFor(actor))
      // The write itself is atomic and fsynced (tmp + fsync + rename), so a
      // crash leaves the previous complete config, never a truncated one that
      // would load with no store registrations.
    }, { onWrite: opts?.onConfigWrite })
    this.config = this._loadConfig()
    this.configStamp = configFileStamp(this.paths.config)
  },

  mergeStoresForWriteback(rawStores: unknown, stores: StoreEntry[], serverSensitivityScopes?: Set<string>): StoreEntry[] {
    if (!Array.isArray(rawStores)) return stores
    // Key on url+scope (remote) or path+scope (local); never url alone — one
    // enterprise URL hosts many scopes (addStore dedup identity is url+scope).
    const keyOf = (e: { url?: unknown; path?: unknown; scope?: unknown }): string | null => {
      const scope = typeof e?.scope === 'string' ? e.scope : ''
      if (typeof e?.url === 'string') return `${e.url}\0${scope}`
      if (typeof e?.path === 'string') return `${e.path}\0${scope}`
      return null
    }
    const rawMap = new Map<string, Record<string, unknown>>()
    for (const r of rawStores as unknown[]) {
      const k = keyOf(r as Record<string, unknown>)
      if (k) rawMap.set(k, r as Record<string, unknown>)
    }
    return stores.map((typed) => {
      const k = keyOf(typed)
      const raw = k ? rawMap.get(k) : undefined
      if (!raw) {
        // No raw match (genuinely new entry, e.g. an addStore append) — or an
        // entry with neither url nor path (hand-edited; refine prevents at write
        // time). Use the typed entry as-is rather than dropping it.
        if (!k) logger.warning(`[plur:persistStores] store entry for scope "${typed.scope}" has neither url nor path — writing typed entry as-is`)
        return typed
      }
      // Raw config is unvalidated YAML, so `sensitivity` may be any value; it is
      // merged only when it is a plain object.
      // `forbid` is normalized at read time, so when raw carried one it is
      // restored verbatim, or the first writeback would erase a forward-compat
      // declaration. Exception: scopes in `serverSensitivityScopes` (synced from
      // `/me` by persistScopeMetadata) take the typed `forbid`, or the server
      // policy is discarded and config.yaml is rewritten on every session_start.
      // collapseExpandedStores applies the same rule to scope_settings.
      const mergedSensitivity = mergeSensitivityForWriteback(
        (raw as { sensitivity?: unknown }).sensitivity,
        typed.sensitivity,
        serverSensitivityScopes?.has(typed.scope) === true,
      )
      const merged: Record<string, unknown> = {
        ...raw,
        ...typed,
        // One-level deep-merge of `sensitivity`: parsed deltas over raw nested
        // unknowns. Without this explicit merge a shallow `...typed` would
        // replace `sensitivity` wholesale and lose nested unknowns.
        sensitivity: mergedSensitivity,
      }
      if (merged.sensitivity === undefined) delete merged.sensitivity
      return merged as StoreEntry
    })
  },

  addStore(storePath: string, scope: string, options?: {
      shared?: boolean; readonly?: boolean; url?: string; token?: string; overwriteScope?: boolean
      /** The environment variable `token` was read from. The entry then
       *  stores `token_env: <name>` and never the token itself. */
      tokenEnv?: string
      /** Who registers it (else this instance's default actor). A NEW store
       *  is refused with PinDeniedError when `pinning.agents` restricts the
       *  caller: a store's rows load with their pins. */
      actor?: PinActor
      /** Refuse a NEW path store (code `owner_required`) before anything is
       *  created; an already-registered path still answers. Set by the MCP
       *  tool: a path store is a new source of rows, which only the owner adds. */
      requireConfiguredPath?: boolean
    }): {
    status: 'added' | 'already_registered' | 'updated' | 'overwritten' | 'token_rotated'; scope: string
    /** On `token_rotated` for a scope of a server entry: every scope
     *  the new token now serves. The key is shared by all of them. */
    token_scopes?: string[]
  } {
    const isRemote = Boolean(options?.url)

    // Validation gate: catch malformed URLs and duplicate scopes at
    // registration time instead of silently failing on first use.
    if (isRemote) {
      const url = options!.url!
      // Permissive URL check — must parse, must be http(s).
      let parsed: URL
      try {
        parsed = new URL(url)
      } catch {
        throw new Error(`addStore: invalid URL "${url}" — must be a valid http(s) URL`)
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`addStore: URL "${url}" has unsupported protocol "${parsed.protocol}" — must be http(s)`)
      }
    } else {
      if (!storePath || typeof storePath !== 'string') {
        throw new Error(`addStore: storePath must be a non-empty string, got ${typeof storePath}`)
      }
    }
    if (!scope || typeof scope !== 'string') {
      throw new Error(`addStore: scope must be a non-empty string, got ${typeof scope}`)
    }
    // security audit 2026-11-06: a scope feeds id prefixes, config and routing keys, so it must match the scope grammar
    if (!/^[A-Za-z0-9][A-Za-z0-9:._@/-]{0,199}$/.test(scope)) {
      throw new Error(`addStore: scope "${scope}" has characters a scope cannot contain (letters, digits and : . _ @ / - only)`)
    }
    // `global` (and `local`) is where every unscoped save lands. Binding it to a
    // remote url would send every future default-scope memory off the machine.
    if (isRemote && (scope === 'global' || scope === 'local')) {
      throw new Error(`addStore: scope "${scope}" is a built-in local scope and cannot be bound to a remote store`)
    }

    // Pick up any out-of-process config edit before we dedup/write.
    this.reloadConfigIfChanged()
    const config = readConfig(this.paths.config).config

    // Dedup identity:
    // - REMOTE: normalized url + scope (`https://x.com`, `.../` and `.../sse` are
    //   one server; the stored spelling is never rewritten).
    // - LOCAL: canonical path only (symlinks, /var vs /private/var); a second
    //   scope on one file would double-load global engrams.
    // - The primary engrams.yaml is never a secondary store under any spelling.
    const canonicalStorePath = isRemote ? '' : canonicalize(storePath)
    if (!isRemote && canonicalStorePath === canonicalize(this.paths.engrams)) {
      const ignoredHere = this._ignoredDuplicates
        .filter(d => d.duplicateOf === 'the primary store')
        .map(d => `"${d.entry.scope}" (${d.entry.path})`)
      throw new Error(
        `addStore: "${storePath}" is the primary store (${this.paths.engrams}); it is always loaded and cannot be registered again as "${scope}".` +
        (ignoredHere.length
          ? ` config.yaml already lists it as ${ignoredHere.join(', ')}; that entry is ignored at load. Run \`plur stores prune\` to remove it.`
          : ''),
      )
    }
    // Local stores answer from what is LOADED (this.config, which drops
    // ignored duplicates), not the raw file: an entry that is ignored at load
    // must never be reported as the registration that covers this path. Among
    // loaded entries for the same file, one with the requested scope wins.
    const localMatches = isRemote ? [] : (this.config.stores ?? []).filter(s =>
      s.path !== undefined && !s.url && (s.path === storePath || canonicalize(s.path) === canonicalStorePath))
    const sameEntry = isRemote
      ? config.stores?.find(s => s.url !== undefined && normalizeEndpointUrl(s.url) === normalizeEndpointUrl(options!.url!) && s.scope === scope)
      : (localMatches.find(s => s.scope === scope) ?? localMatches[0])
    if (sameEntry) {
      // Asked to be read-only: applied to the entry that exists (#1289). It is
      // not undone by leaving the option out.
      const makeReadonly = options?.readonly === true && sameEntry.readonly !== true && sameEntry.scope === scope
      if (makeReadonly && isFromServerEntry(sameEntry)) {
        throw new Error(`addStore: scope "${scope}" belongs to the server entry for ${safeOrigin(sameEntry.url!)}, and one scope of it cannot be made read-only. Nothing was changed.`)
      }
      // Token rotation: a matched remote endpoint with a NEW token means the
      // server-side token was rotated/expired and the caller is re-supplying
      // it, so update the token in place rather than keep the stale one.
      // The same token now read from a variable (or no longer) is a change of
      // what config.yaml holds, so it is written like a rotation.
      const tokenEnv = options?.tokenEnv || undefined
      const refChanged = isRemote && options?.token !== undefined && tokenEnv !== (sameEntry.token_env || undefined)
      if (isRemote && options?.token !== undefined && (options.token !== sameEntry.token || refChanged)) {
        // A scope of a server entry: the key is one per server, so the
        // new token goes onto that entry and serves every scope it lists.
        // Only that one entry: another server entry on the same url may hold
        // a different key for other scopes. A scope two server entries on this
        // url both list does not say which key to replace: refused.
        if (isFromServerEntry(sameEntry)) {
          const id = serverEntryIdOf(sameEntry)
          const listing = new Set((config.stores ?? [])
            .filter(s => isFromServerEntry(s) && s.scope === sameEntry.scope && normalizeEndpointUrl(s.url!) === normalizeEndpointUrl(sameEntry.url!))
            .map(serverEntryIdOf))
          if (listing.size > 1) {
            throw new Error(`addStore: scope "${sameEntry.scope}" is listed by more than one server entry for ${safeOrigin(sameEntry.url!)}, ` +
              `so which entry's key to replace is ambiguous. Nothing was changed. Remove the duplicate from config.yaml or re-run the enterprise setup.`)
          }
          this.persistStores(config.stores ?? [], { authority: { kind: 'caller', actor: options?.actor }, serverEntryToken: { entry: sameEntry, token: options.token, tokenEnv } })
          const token_scopes = (config.stores ?? []).filter(s => serverEntryIdOf(s) === id).map(s => s.scope)
          logger.info(`[plur:addStore] rotated the server key for ${safeOrigin(sameEntry.url!)} (${token_scopes.length} scope(s))`)
          return { status: 'token_rotated', scope: sameEntry.scope, token_scopes }
        }
        const rotated = (config.stores ?? []).map(s =>
          s === sameEntry ? { ...s, token: options.token, token_env: tokenEnv, ...(makeReadonly ? { readonly: true } : {}) } : s,
        )
        this.persistStores(rotated, { authority: { kind: 'caller', actor: options?.actor } })
        logger.info(`[plur:addStore] rotated token for ${safeOrigin(options.url ?? "")} (scope "${sameEntry.scope}")`)
        return { status: 'token_rotated', scope: sameEntry.scope }
      }
      // A local store can have a config entry while its file is absent;
      // re-running stores_add with the same path is the natural repair, so the
      // idempotent re-add runs the same init (and the MCP "Store initialized"
      // note is truthful on this path too). Idempotent and cheap when the file
      // exists.
      if (!isRemote) this._materializeLocalStore(storePath)
      if (makeReadonly) {
        this.persistStores((config.stores ?? []).map(s =>
          s.scope === scope && s.url === sameEntry.url && s.path === sameEntry.path ? { ...s, readonly: true } : s,
        ), { authority: { kind: 'caller', actor: options?.actor } })
        return { status: 'updated', scope: sameEntry.scope }
      }
      return { status: 'already_registered', scope: sameEntry.scope }
    }

    // A NEW store is a new source of rows, and its rows load with their
    // pins (team stores are read, not written, so the write-path policy never
    // sees them). Under pinning.agents request/deny a caller the policy
    // restricts may not add one: a pin request cannot be recorded on a store
    // registration, so request refuses as deny does. Re-adding a registered
    // store and rotating its token (handled above) add no source.
    // persistStores applies the rule itself (checkStoreWrite); this earlier
    // copy only stops a refused registration before a local store file is
    // created. Every entry reaching here is a new source or a new scope on
    // one, which the central rule also counts as an addition.
    const authority: StoreWriteAuthority = { kind: 'caller', actor: options?.actor }
    const decision = this._pinDecisionFor(authority.actor)
    if (decision !== 'allow') throw new PinDeniedError(null, 'stores.add', storeRegistrationRefusal(decision))
    // 0.24.1 review: through the MCP tool, registering a new path store is
    // the owner's action, as registering a new server is. Refused here, before
    // the store file or its folders are created.
    if (!isRemote && options?.requireConfiguredPath === true) {
      throw new AddRemoteStoreError('owner_required',
        `registering a new path store is reserved for the owner. Nothing was changed. ` +
        // The path keeps its own bare-or-placeholder rule (a `~/` path must
        // stay unquoted for the shell to expand it); the scope is the module's.
        `The owner runs \`plur stores add ${/^[A-Za-z0-9._~/-]{1,500}$/.test(storePath) ? storePath : '<path>'} ${scopeArg(scope) ?? '<scope>'}\` in a terminal; ` +
        `after that, this store can be used here.`)
    }

    // Different endpoint, same scope: forbid by default to prevent
    // silent ambiguity ("which store does scope X belong to?"). Override
    // with options.overwriteScope=true to replace the existing entry.
    const scopeConflict = config.stores?.find(s => s.scope === scope)
    if (scopeConflict) {
      // One scope of a server entry cannot be replaced or removed on its own:
      // the entry lists its scopes together, and dropping the expanded entry
      // would leave it on disk while reporting success.
      if (isFromServerEntry(scopeConflict)) throw new Error(`addStore: ${serverEntryScopeRefusal(scope, scopeConflict.url!)}`)
      if (options?.overwriteScope !== true) {
        const existingId = scopeConflict.url ?? scopeConflict.path
        throw new Error(
          `addStore: scope "${scope}" is already registered to a different store (${existingId}). ` +
          `Pass overwriteScope: true to replace, or pick a unique scope.`,
        )
      }
      // Caller opted in — drop the conflicting entry before appending.
      logger.warning(`[plur:addStore] overwriting scope "${scope}" (was: ${scopeConflict.url ?? scopeConflict.path})`)
    }

    const newEntry: StoreEntry = isRemote
      ? {
          url:      options!.url!,
          token:    options!.token,
          ...(options?.tokenEnv ? { token_env: options.tokenEnv } : {}),
          scope,
          shared:   options?.shared   ?? true,    // remote stores are shared by definition
          readonly: options?.readonly ?? false,
        }
      : {
          path:     storePath,
          scope,
          shared:   options?.shared   ?? false,
          readonly: options?.readonly ?? false,
        }
    // Filesystem stores: initialize the file now so the path materializes
    // immediately. Fail loudly if the path is unwritable — better than
    // silently landing writes in the primary store when the file never
    // exists.
    if (!isRemote) this._materializeLocalStore(storePath)

    const stores = scopeConflict
      ? [...(config.stores ?? []).filter(s => s.scope !== scope), newEntry]
      : [...(config.stores ?? []), newEntry]
    this.persistStores(stores, { authority })
    return { status: scopeConflict ? 'overwritten' : 'added', scope }
  },

  async registerEnterpriseServer(url: string, opts: {
    token?: string; tokenEnv?: string; personalScope: string; enterprise?: Record<string, string>; removeStale?: boolean
    migrateLegacyPersonal?: boolean
    /** Installer-only: the shared scopes the new key was granted (a fresh /me answer). The server's legacy
     *  per-scope entries for them are replaced by the server entry, their settings kept (#1954). */
    migrateLegacyScopes?: readonly string[]
    /** Required for a legacy conversion; verifies its backup under this lock. */
    beforeLegacyMigration?: (configPath: string) => void
    /** Installer rollback evidence, delivered under the write lock. Contains secrets; never log. */
    onConfigWrite?: (before: string | null, after: string) => void
    /** Refuse ({@link SignInHeldError}) when config.yaml already holds a sign-in for the url. */
    keepSignIn?: boolean
    /** Called under the config lock with config.yaml's path, before a write
     *  that removes stale entries (the file is still as read); a throw writes
     *  nothing. `plur login --remove-stale` backs config.yaml up here. */
    beforeRemove?: (configPath: string) => void
    /** Who registers it (else this instance's default actor). A write that
     *  adds a scope no entry served before (a new server entry, or a new
     *  scope on one) follows addStore's store-registration policy; a new key
     *  for the same scopes does not. */
    actor?: PinActor
  }): Promise<{ status: 'added' | 'updated' | 'unchanged'; fold: FoldReport; removed: ScopeHolder[]; migratedLegacy?: boolean; migratedLegacyScopes?: string[] }> {
    let parsed: URL
    try { parsed = new URL(url) } catch {
      throw new Error('registerEnterpriseServer: the server address is not a valid http(s) URL')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`registerEnterpriseServer: the server address must be http(s), not ${parsed.protocol}`)
    }
    if (parsed.username || parsed.password) {
      // A key in the address would be written to config.yaml and shown in logs.
      throw new Error(`registerEnterpriseServer: the server address for ${safeOrigin(url)} carries a user name or password; pass the key as token or tokenEnv instead`)
    }
    const tokenEnv = opts?.tokenEnv || undefined
    if (tokenEnv !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnv)) {
      throw new Error('registerEnterpriseServer: tokenEnv must be an environment variable name')
    }
    if (!tokenEnv && (typeof opts?.token !== 'string' || opts.token === '')) {
      throw new Error(`registerEnterpriseServer: no key was given for ${safeOrigin(url)} (token or tokenEnv)`)
    }
    const personal = opts?.personalScope
    if (typeof personal !== 'string' || !/^user:[^:/\s]+:[^:/\s]+$/.test(personal) || !isSafeScopeName(personal)) {
      throw new Error('registerEnterpriseServer: personalScope must be the personal scope (user:<org>:<username>) the server named')
    }

    // Read the outbox first: a failure here must not follow a written key.
    const outbox = await this.listOutbox()
    let result: ReturnType<typeof registerServerEntry> | undefined
    try {
      this._updateRawStores(rawStores => {
        try {
          result = registerServerEntry(rawStores, { url, token: tokenEnv ? undefined : opts.token, tokenEnv, personalScope: personal, enterprise: opts.enterprise, removeStale: opts.removeStale === true, keepSignIn: opts.keepSignIn === true, migrateLegacyPersonal: opts.migrateLegacyPersonal === true, migrateLegacyScopes: Array.isArray(opts.migrateLegacyScopes) ? opts.migrateLegacyScopes.filter(s => typeof s === 'string') : undefined })
          if (result.migratedLegacy || result.migratedLegacyScopes.length) {
            if (!opts.beforeLegacyMigration) throw new Error('legacy migration requires a verified configuration backup')
            opts.beforeLegacyMigration(this.paths.config)
          }
        } catch (err) {
          if (err instanceof SignInHeldError) throw new SignInHeldError(`registerEnterpriseServer: ${err.message}`)
          // The refusal keeps its type and the entries it names, so
          // `plur login` can name them and offer to remove them.
          if (err instanceof PersonalScopeTakenError) {
            throw new PersonalScopeTakenError(`registerEnterpriseServer: ${err.message}`, err.personalScope, err.holders, err.removable)
          }
          throw new Error(`registerEnterpriseServer: ${err instanceof Error ? err.message : String(err)}`)
        }
        if (result.status === 'unchanged') return false
        if (result.removed.length && opts.beforeRemove) {
          try { opts.beforeRemove(this.paths.config) } catch (err) {
            throw new Error(`registerEnterpriseServer: the backup of config.yaml before removing the stale ${result.removed.length === 1 ? 'entry' : 'entries'} could not be made (${err instanceof Error ? err.message : String(err)}). Nothing was changed.`)
          }
        }
        // The key is written by _updateRawStores through writeConfigFile, under
        // this lock: owner-only on POSIX (tightened before the write) and on
        // Windows (a verified access list, or the write is refused).
        rawStores.splice(0, rawStores.length, ...result.stores)
        return true
        // A new server address, or a new scope on one, is a new source of
        // rows loaded with its pins: _updateRawStores applies the
        // store-registration rule (0.24 review round 6).
      }, {
        kind: 'caller', actor: opts.actor,
        refusal: decision => `Signing in to a new server, or to a new scope on one, is reserved for the owner on this install (pinning.agents: ${decision}), `
          + `because a store's pinned engrams load into every session. Nothing was registered. Ask the owner to run \`plur login\` in a terminal.`,
      }, opts.onConfigWrite)
    } catch (err) {
      if (err instanceof PinDeniedError) throw err
      const e = err as { message?: unknown; name?: unknown; mark?: { line?: unknown }; code?: unknown }
      if (typeof e?.message === 'string' && e.message.startsWith('registerEnterpriseServer: ')) throw err
      // A refused credential write (owner-only protection) keeps its cause and the
      // opt-out; its text is fixed wording plus icacls details, never the key.
      if (typeof e?.message === 'string' && e.message.startsWith(REFUSED_CREDENTIAL_WRITE)) {
        throw new Error(`registerEnterpriseServer: ${e.message.slice('atomicWrite: '.length)}`)
      }
      // A YAML error quotes the lines around the fault, and its reason can
      // name an alias or tag from the file; either can hold a key. Name the
      // line number only.
      if (e?.name === 'YAMLException') {
        const line = typeof e.mark?.line === 'number' ? ` at line ${e.mark.line + 1}` : ''
        throw new Error(`registerEnterpriseServer: config.yaml is not valid YAML${line}. Nothing was changed.`)
      }
      throw new Error(`registerEnterpriseServer: config.yaml could not be updated${typeof e?.code === 'string' ? ` (${e.code})` : ''}. Nothing was changed.`)
    }
    // The refresh that follows on this instance fetches this sign-in's answer.
    this._signedInServers.add(normalizeEndpointUrl(url))
    const r = result!
    const served = new Set<string>([
      ...(typeof r.entry.scope === 'string' ? [r.entry.scope] : []),
      ...stringList(r.entry.scopes), ...stringList(r.entry.pinned_scopes),
    ])
    const counts = new Map<string, number>()
    for (const row of outbox) {
      if (served.has(row.target_scope)) counts.set(row.target_scope, (counts.get(row.target_scope) ?? 0) + 1)
    }
    const queued_by_scope: Record<string, number> = Object.fromEntries(counts)
    logger.info(`[plur:register] ${r.status} the server entry for ${safeOrigin(url)}: ${r.report.folded.length} folded, ${r.report.kept_separate.length} kept separate${r.removed.length ? `, ${r.removed.length} stale removed` : ''}`)
    return { status: r.status, fold: { ...r.report, queued_by_scope }, removed: r.removed, ...(r.migratedLegacy ? { migratedLegacy: true } : {}), ...(r.migratedLegacyScopes.length ? { migratedLegacyScopes: r.migratedLegacyScopes } : {}) }
  },

  async addRemoteStore(opts: {
    url: string; token: string; scope: string
    /** The environment variable `token` was read from: only its name is stored. */
    tokenEnv?: string
    /** Who registers it (else this instance's default actor); see addStore. */
    actor?: PinActor
    shared?: boolean; readonly?: boolean; timeoutMs?: number
    /** Replace an entry that already holds `scope` for a DIFFERENT store.
     *  Never implied: without it such a conflict is refused (code
     *  `scope_conflict`). Applied only after /me has verified the token. */
    overwriteScope?: boolean
    requireConfiguredServer?: boolean
  }): Promise<{ status: 'added' | 'already_registered' | 'updated' | 'token_rotated' | 'overwritten'; scope: string; username?: string; authorised: string[]; token_scopes?: string[]; stranded_outbox?: number }> {
    // The server being registered answers the /me check itself, so /me cannot
    // tell the owner's server from one an attacker runs. Through the MCP tool
    // an agent may add a scope to, or rotate the key of, a server the owner
    // configured; a server that is not configured yet is the owner's to
    // register (security audit 2026-12, run 3). Checked before any request,
    // so a refused server is not contacted.
    if (opts.requireConfiguredServer === true) {
      this.reloadConfigIfChanged()
      let wanted: string | undefined
      try { wanted = normalizeEndpointUrl(opts.url) } catch { /* verifyRemoteStore reports the bad URL */ }
      const known = wanted !== undefined && (readConfig(this.paths.config).config.stores ?? [])
        .some(s => s.url !== undefined && normalizeEndpointUrl(s.url) === wanted)
      if (wanted !== undefined && !known) {
        // Under pinning.agents request/deny the policy's own refusal answers,
        // as addStore would give it.
        const decision = this._pinDecisionFor(opts.actor ?? this._defaultActor)
        if (decision !== 'allow') throw new PinDeniedError(null, 'stores.add', storeRegistrationRefusal(decision))
        throw new AddRemoteStoreError('owner_required',
          `registering a new server is reserved for the owner. Nothing was changed. ` +
          `The owner runs \`plur stores add --url ${safeOrigin(opts.url)} --scope ${scopeArg(opts.scope) ?? '<scope>'}\` in a terminal; ` +
          `after that, scopes and keys for that server can be added here.`)
      }
    }
    const { username, authorised } = await this.verifyRemoteStore(opts)
    const { url, token, scope } = opts
    // Marked ahead of the config write, so a crash in between leaves none unmarked.
    const stranded = opts.overwriteScope === true ? await this._markStoreChanged(scope, url) : 0
    const { status, token_scopes } = this.addStore('', scope, {
      url, token, shared: opts.shared, readonly: opts.readonly,
      ...(opts.tokenEnv ? { tokenEnv: opts.tokenEnv } : {}),
      ...(opts.overwriteScope === true ? { overwriteScope: true } : {}),
      ...(opts.actor ? { actor: opts.actor } : {}),
    })
    return { status, scope, ...(username ? { username } : {}), authorised, ...(token_scopes ? { token_scopes } : {}), ...(status === 'overwritten' && stranded > 0 ? { stranded_outbox: stranded } : {}) }
  },

  async verifyRemoteStore(opts: {
    url: string; token: string; scope: string; timeoutMs?: number; overwriteScope?: boolean
  }): Promise<{ scope: string; username?: string; authorised: string[] }> {
    const { url, token, scope } = opts
    const timeoutMs = opts.timeoutMs ?? 5000
    // Every encoding of the token, not only the exact string.
    const scrub = (msg: string) => redactToken(msg, token)
    let parsed: URL | undefined
    try { parsed = new URL(url) } catch { /* handled below */ }
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      throw new AddRemoteStoreError('invalid_url', `invalid URL "${scrub(String(url))}" — must be a valid http(s) URL`)
    }
    // A key sent over plain http to another machine travels unencrypted, and so
    // would every memory saved to it (security audit 2026-12, run 3).
    if (parsed.protocol === 'http:' && !isLoopback(parsed.hostname)) {
      throw new AddRemoteStoreError('invalid_url', `the server address must start with https:// (http:// only for this machine): ${scrub(parsed.origin)}`)
    }
    if (!token) throw new AddRemoteStoreError('missing_token', 'a token is required to register a remote store')
    if (token.length > MAX_TOKEN_CHARS) throw new AddRemoteStoreError('invalid_token', `the token is too long (${token.length} characters, at most ${MAX_TOKEN_CHARS}); nothing was sent`)
    if (!scope) throw new AddRemoteStoreError('missing_scope', 'a scope is required to register a remote store')

    // A throwaway driver, not _getRemoteDriver: an unverified token must not
    // be cached as this url's driver.
    const driver = new RemoteStore(url, token, scope)
    let me: Awaited<ReturnType<RemoteStore['me']>>
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined
    try {
      me = await Promise.race([
        driver.me().finally(() => { if (timeoutHandle) clearTimeout(timeoutHandle) }),
        new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => reject(new Error(`/me timeout (${timeoutMs}ms)`)), timeoutMs)
        }),
      ])
    } catch (err) {
      const msg = scrub(err instanceof Error ? err.message : String(err))
      if (isAuthFailure(classifyRemoteFailure(err))) {
        throw new AddRemoteStoreError('auth_rejected', `the server at ${url} rejected the token (${msg})`)
      }
      throw new AddRemoteStoreError('unreachable', `could not verify the token against ${url}: ${msg}`)
    }
    // The /me answer is the server's, not ours: re-apply the strict scope
    // grammar and drop any scope that carries the token in any encoding, so a
    // buggy or hostile server cannot get the token printed through the
    // `authorised` list or the username.
    const authorised = me.scopes.filter(s =>
      typeof s === 'string' && s.length <= 256 && /^[\w:./-]+$/.test(s) && !containsToken(s, token))
    const withheld = me.scopes.length - authorised.length
    const username = me.username && !containsToken(me.username, token) ? me.username : undefined
    if (!authorised.includes(scope)) {
      throw new AddRemoteStoreError(
        'scope_not_authorised',
        `the token is not authorised for scope "${scope}" on ${url}. ` +
        `Authorised: ${authorised.length ? authorised.join(', ') : '(none)'}` +
        (withheld ? ` (${withheld} withheld: malformed or carrying the token)` : ''),
        authorised,
      )
    }
    // Scope held by a different store: refuse here, as a typed error, unless
    // the caller asked to replace it. Mirrors addStore's identity rule (a
    // normalized url+scope match is the SAME entry, not a conflict).
    {
      this.reloadConfigIfChanged()
      const stores = readConfig(this.paths.config).config.stores ?? []
      const same = stores.some(s => s.url !== undefined && s.scope === scope &&
        normalizeEndpointUrl(s.url) === normalizeEndpointUrl(url))
      const other = same ? undefined : stores.find(s => s.scope === scope)
      // overwriteScope never reaches a scope of a server entry.
      if (other && isFromServerEntry(other)) {
        throw new AddRemoteStoreError('scope_conflict', serverEntryScopeRefusal(scope, other.url!), authorised)
      }
      if (other && opts.overwriteScope !== true) {
        throw new AddRemoteStoreError(
          'scope_conflict',
          `scope "${scope}" is already registered to a different store (${scrub(String(other.url ?? other.path))}); pass overwriteScope to replace that entry`,
          authorised,
          scrub(String(other.url ?? other.path)),
        )
      }
    }
    return { scope, ...(username ? { username } : {}), authorised }
  },

  _materializeLocalStore(storePath: string): void {
    try {
      const dir = dirname(storePath)
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
      withLock(storePath, () => {
        if (!fs.existsSync(storePath)) initFilesystemStore(storePath)
      })
    } catch (err) {
      throw new Error(
        `addStore: cannot initialize store at "${storePath}": ${(err as Error).message}`,
      )
    }
  },
}
