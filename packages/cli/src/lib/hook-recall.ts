import {
  semanticSearchNotice,
  skippedStoreNotice,
  type FolderPolicy,
  type Plur,
} from '@plur-ai/core'
import { createPlur, type GlobalFlags } from '../plur.js'
import {
  bindHookFolder,
  remoteOnlyLines,
  sessionSettings,
  untrustedPlurYamlAsk,
} from './folder-gate.js'
import {
  projectRemoteRefusalNotice,
  projectRemoteWithheldNotice,
  resolveProjectRemote,
  type ProjectRemote,
} from './project-remote.js'
import { cachedServerLines } from './server-session.js'
import { cleanupLegacyProjectAtSessionStart } from './legacy-plur-yaml.js'

/**
 * Shared recall-context setup and session/prompt notice builder used across
 * Claude Code, Codex, Cursor, and Antigravity session-start and prompt hooks.
 */

export interface PreparedHookPlur {
  plur: Plur
  projectRemote: ProjectRemote
  projectConfig: { scope?: string; domain?: string }
  legacyLines: string[]
}

/**
 * Create a Plur instance bound to the hook's folder, optionally run legacy
 * `.plur.yaml` token cleanup, and resolve trust-gated project remote/scope settings.
 */
export function prepareHookPlur(
  flags: GlobalFlags,
  dir: string | null,
  policy: FolderPolicy | null,
  opts: { cleanupLegacy?: boolean } = {},
): PreparedHookPlur {
  const plur = createPlur(flags)
  if (dir && policy) bindHookFolder(plur, dir, policy)
  const legacyLines = (opts.cleanupLegacy && dir)
    ? cleanupLegacyProjectAtSessionStart(dir, plur.storageRoot)
    : []
  const projectRemote = resolveProjectRemote(plur, dir ?? process.cwd())
  const projectConfig = policy ? sessionSettings(policy, projectRemote.config) : {}
  return { plur, projectRemote, projectConfig, legacyLines }
}

/** Format non-empty engram sections from an injection result. */
export function formatEngramBody(result: {
  count?: number
  directives?: string
  constraints?: string
  consider?: string
}): string {
  if (result.count === 0) return ''
  return [result.directives, result.constraints, result.consider].filter(Boolean).join('\n')
}

/** Trust refusal or withheld-URL notice for a project's `.plur.yaml`, or null. */
export function projectRemoteNotice(
  projectRemote: ProjectRemote,
  storageRoot: string,
): string | null {
  if (projectRemote.refusedFrom) {
    return projectRemoteRefusalNotice(projectRemote.refusedFrom, storageRoot)
  }
  if (projectRemote.withheldUrl) {
    return projectRemoteWithheldNotice(projectRemote.withheldUrl)
  }
  return null
}

export interface SessionNoticesInput {
  plur: Plur
  dir: string | null
  policy: FolderPolicy | null
  projectRemote: ProjectRemote
  flags: GlobalFlags
  sessionId: string
  result: Parameters<typeof remoteOnlyLines>[1]
  /** Include trust refusal / withheld-URL notice. */
  includeRefusal: boolean
  /** Include skipped-store notice (requires dir + sessionId). */
  includeSkippedStore?: boolean
  /** Include semantic-search notice. */
  includeSemantic?: boolean
  /** Include remote-only notice lines (and whether this is session start). */
  includeRemoteOnly?: boolean
  remoteOnlySessionStart?: boolean
  /** Include untrusted `.plur.yaml` trust question. */
  includeUntrustedAsk?: boolean
  /** Optional override session id for the untrusted `.plur.yaml` ask (defaults to `sessionId`). */
  trustAskSessionId?: string
  prompt?: string
  /** Include cached server status lines (requires dir + policy). */
  includeCachedServer?: boolean
  /** Pre-computed legacy cleanup lines from `prepareHookPlur`. */
  legacyLines?: string[]
}

export interface SessionNotices {
  refusal: string | null
  skippedStore: string | null
  semantic: string | null
  remoteOnly: string[]
  cachedServer: string[]
  legacy: string[]
  trustAsk: string | null
}

/**
 * Collect all model-visible session/prompt notices (refusal/withheld, skipped
 * store, semantic search, remote-only, cached server, legacy cleanup, and
 * untrusted `.plur.yaml` ask) through one shared path.
 */
export async function buildSessionNotices(opts: SessionNoticesInput): Promise<SessionNotices> {
  const refusal = opts.includeRefusal
    ? projectRemoteNotice(opts.projectRemote, opts.plur.storageRoot)
    : null
  const skippedStore = (opts.includeSkippedStore && opts.dir && opts.sessionId)
    ? skippedStoreNotice(opts.plur, opts.sessionId, opts.dir)
    : null
  const semantic = opts.includeSemantic
    ? semanticSearchNotice(opts.sessionId)
    : null
  const remoteOnly = opts.includeRemoteOnly
    ? remoteOnlyLines(opts.plur, opts.result as Parameters<typeof remoteOnlyLines>[1], opts.remoteOnlySessionStart ?? false)
    : []
  const cachedServer = (opts.includeCachedServer && opts.dir && opts.policy)
    ? await cachedServerLines(opts.plur, opts.dir, opts.policy)
    : []
  const legacy = opts.legacyLines ?? []
  const trustAsk = (opts.includeUntrustedAsk && opts.dir && opts.policy)
    ? untrustedPlurYamlAsk({
      dir: opts.dir,
      policy: opts.policy,
      sessionId: opts.trustAskSessionId ?? opts.sessionId,
      flags: opts.flags,
      plur: opts.plur,
      ...(opts.prompt !== undefined ? { prompt: opts.prompt } : {}),
    })
    : null

  return { refusal, skippedStore, semantic, remoteOnly, cachedServer, legacy, trustAsk }
}
