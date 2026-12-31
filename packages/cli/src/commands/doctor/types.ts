import type { HeldServerClaims, ServerStoreCheck, StoreUpkeep } from '@plur-ai/core'
import type { InstallWarning } from '../../lib/install-checks.js'
import type { HookTool } from '../../lib/hook-runs.js'

/**
 * Shared report types for `plur doctor`.
 */

export interface ConfigFileReport {
  label: string
  path: string
  exists: boolean
  hasPlurMcp: boolean
  hasDatacoreMcp: boolean
  hasPlurHooks: boolean
  /** First offending path where the file's `hooks` section breaks the harness shape (#1897). */
  hooksProblem?: string
}

export interface HookShimReport {
  valid: boolean
  shimPath: string
  error?: string
}

/**
 * Where Claude Code itself would find the `plur` MCP server: user scope
 * (`mcpServers` in ~/.claude.json), local scope for this folder
 * (`projects[<folder>].mcpServers` there), or a project `.mcp.json`. Never
 * ~/.claude/settings.json — Claude Code does not read MCP servers from it;
 * an entry there is reported as `legacySettingsEntry`.
 */
export interface ClaudeCodeMcpReport {
  registered: boolean
  scope: 'user' | 'local' | 'project' | null
  path: string | null
  legacySettingsEntry: boolean
  /** Set when not registered: the command that fixes it. */
  fix?: string
}

export interface VcRuntimeDiagnosis {
  /** The runtime files missing from `folder`; null when the folder could not be checked and the error text decided. */
  missing: string[] | null
  /** The folder checked, or null. */
  folder: string | null
  fix: string
}

/** One store-entry finding of `findStoreProblems` (#1968). */
export interface StoreProblem {
  kind: 'duplicate-server' | 'key-expired' | 'key-expiring' | 'path-missing' | 'path-unreadable' | 'scope-mismatch'
  /** What is wrong, in plain words. Names a server by origin only. */
  detail: string
  /** What to do about it. */
  fix: string
  /** The one command that fixes it, when there is one. */
  command?: string
  /** duplicate-server, key-*: the server's origin and the scopes involved. */
  server?: string
  scopes?: string[]
  /** duplicate-server: how many entries serve those scopes. */
  entries?: number
  /** key-*: when the key expires (from its JWT `exp`). */
  expiresAt?: string
  /** path-missing, scope-mismatch: the entry's scope and file. */
  scope?: string
  path?: string
  /** scope-mismatch: the scopes on the memories the store's scope does not admit, and how many there are. */
  memoryScopes?: string[]
  skipped?: number
}

export interface OpencodeReport {
  /** The config file doctor read — `opencodeConfigPath()`'s result (.json, or .jsonc when only that exists). */
  configPath: string
  exists: boolean
  /** False when the file exists but PLUR's declarations can't be safely read out of it. */
  ok: boolean
  pluginDeclared: boolean
  pluginDisabled?: boolean
  /** Resolution is not proof that the host loaded the plugin. */
  pluginLoadVerified?: false
  pluginUpgrade?: { from: string; to: string }
  mcpPlurDeclared: boolean
  mcpPlurDisabled?: boolean
  mcpPlurMissingPaths: string[]
  /**
   * Whether the declared plugin will resolve when opencode starts:
   * 'not-declared' | 'yes' | 'no' | 'unknown' (never coerced on offline/timeout).
   */
  pluginResolvable: 'not-declared' | 'yes' | 'no' | 'unknown'
  resolvedVia: 'local install' | 'npm registry' | null
  registry?: { host: string; reason: string }
}

/** The registry lookup's verdict, with the registry named when it gave no answer. */
export interface OpencodePluginLookup {
  state: 'published' | 'not-published' | 'unknown'
  registry?: { host: string; reason: string }
}

/**
 * Full diagnostic report produced by `plur doctor`.
 * A server registered only in settings.json, an unset token variable, a queued
 * team write that cannot be delivered, or a broken folder map each fail `overall`;
 * token values are never shown.
 */
export interface DoctorReport {
  extensions?: Array<{ name: string; state: string; version?: string; note?: string; hooks?: string[]; jobs?: Array<{ name: string; schedule?: string }>; checks?: Array<{ check: string; status: string; detail?: string }>; held?: number; receipt?: string }>
  perSaveRecords?: string
  toolCallRecording?: 'on' | 'off'
  serverStores?: ServerStoreCheck[]
  installWarnings?: InstallWarning[]
  embeddingLibrary?: { source: 'package' | 'embedder'; path: string } | null
  hookTrust?: Array<{ tool: HookTool; label: string; ok: boolean; detail: string; fix?: string }>
  configs: ConfigFileReport[]
  hooksInstalled: boolean
  /** A plur MCP server is registered somewhere a harness reads it (settings.json never counts). */
  mcpRegistered: boolean
  claudeCodeMcp: ClaudeCodeMcpReport
  datacoreCollision: boolean
  staleNpxHooks: boolean
  staleEventTimeouts?: Array<{ path: string; event: string; timeout?: number }>
  staleNpxMcp: boolean
  brokenNodeMcp: Array<{ label: string; path: string; missing: string[] }>
  hookShim: HookShimReport
  mcpShim: HookShimReport
  handshake: { ok: boolean; skipped?: boolean; serverName?: string; serverVersion?: string; toolCount?: number; error?: string }
  cursorHandshake: { ok: boolean; serverName?: string; serverVersion?: string; toolCount?: number; error?: string } | null
  embedder: {
    available: boolean
    loaded: boolean
    lastError: string | null
    modelLoaded: boolean
    disabled: boolean
    disabledReason: string | null
    vcRuntime?: VcRuntimeDiagnosis
  }
  cursorProjectDetected: boolean
  cursorWired: boolean
  codexDetected: boolean
  codexWired: boolean
  codexCmdShimMcp: boolean
  windowsHookFallback: string[]
  agyDetected: boolean
  agyWired: boolean
  vibeDetected: boolean
  vibeWired: boolean
  copilotDetected: boolean
  copilotWired: boolean
  pgliteGemmaReembedNeeded: boolean
  staleContentHashes: number
  upkeep?: StoreUpkeep & { root: string }
  pinOverflow?: { count: number; overflow_count: number; total_cost: number; share: number; budget: number; overflow_ids: string[] } | null
  pinOverflowError?: string
  pgliteOrphan: { path: string } | null
  ignoredDuplicateStores: Array<{ path: string; scope: string; duplicateOf: string; primary: boolean }>
  legacyScopeEntries: Array<{ server: string; scopes: string[] }>
  heldServerClaims?: HeldServerClaims[]
  storeProblems?: StoreProblem[]
  versionSplit?: { cli: string; mcp: string } | null
  remoteStores?: Array<{ server: string; scopes: string[]; result: 'ok' | 'fail' | 'could-not-check' | 'not-checked'; detail: string }>
  invalidConfigKeys?: string[]
  invalidConfigKeysError?: string
  skippedProjectStores: Array<{ path: string; folder: string }>
  tokenEnvUnset: Array<{ scope: string; url: string; variable: string; detail: string; fix: string }>
  tokenEnvFound: Array<{ scope: string; url: string; variable: string; inShell: boolean; sources: string[] }>
  opencode: OpencodeReport | null
  quarantined?: { count: number; files: string[]; sample: string[] }
  scopesMissingCovers?: string[]
  outbox?: {
    ok: boolean
    pending: number
    retrying: number
    needs_action: number
    scopes: Array<{ scope: string; count: number; reason: string; next_step: string }>
    held?: Array<{ count: number; reason: string; next_step: string }>
    claims_problem?: string
    file_problem?: string
    elsewhere?: Array<{ scope: string; count: number }>
  } | null
  folderMap?: {
    file: string
    problem: string
    line?: number
    column?: number
    fixable: boolean
    repair?: string
    repair_summary?: string
  } | null
  suppressionProblem?: string | null
  /** Pack folders with no registry row: not loaded (#2093). Absent when none. */
  unregisteredPacks?: Array<{ dir: string; path: string; name: string; global: boolean; integrity: 'ok' | 'absent' | 'modified'; command: string; note?: string }>
  /** Set when packs/registry.yaml cannot be read: then no pack is loaded. */
  packRegistryError?: string
  overall: 'ok' | 'fail' | 'unverified'
}
