import { createHookSessionStore } from './hook-session-store.js'
import {
  ensureSessionDir,
  sessionDirSafeToSweep,
  sessionDirTrusted,
  writeFileNoFollow,
  ownFileExists,
  ticketCounter,
  emitHookSpecificOutput,
  emitConfirmed,
  runFailOpenHook,
  hybridEnabled,
  HYBRID_DEADLINE_MS,
  CORE_DEADLINE_MARGIN_MS,
  effectiveInjectMode,
  injectWithFallback,
  type InjectOutcome,
  type InjectFallbackHooks,
  type Injectable,
} from './hook-runtime.js'

/**
 * Shared stdin-reading and sentinel helpers for the hook-codex-* commands.
 * Codex's hook contract mirrors Claude Code's (nested `{ matcher, hooks }`
 * config, snake_case stdin, `hookSpecificOutput.additionalContext`), and Codex
 * delivers that context reliably, so no Cursor-style `.mdc` side channel is needed.
 * Sentinels live in a Codex-specific directory: a project can be open in several
 * harnesses at once, and guards disagreeing about session start is worse than
 * each nudging once.
 */

export { readHookPayload as readStdinJson } from './stdin.js'
export {
  ensureSessionDir,
  sessionDirSafeToSweep,
  sessionDirTrusted,
  writeFileNoFollow,
  ownFileExists,
  ticketCounter,
  emitHookSpecificOutput as emitContext,
  emitConfirmed as emitContextConfirmed,
  runFailOpenHook as runCodexHook,
  hybridEnabled,
  HYBRID_DEADLINE_MS,
  CORE_DEADLINE_MARGIN_MS,
  effectiveInjectMode,
  injectWithFallback,
  type InjectOutcome,
  type InjectFallbackHooks,
  type Injectable,
}

const codexStore = createHookSessionStore('plur-codex-sessions')

/**
 * Codex sends `session_id` on every hook event. `conversation_id`
 * is accepted as a fallback purely because Cursor uses that name and the two
 * payloads are otherwise near-identical — cheap insurance against Codex
 * renaming toward the same word, not evidence that it ever sends it.
 */
export function codexSessionId(input: Record<string, unknown>): string {
  const id = String(input.session_id ?? input.conversation_id ?? '')
  if (!id) {
    process.stderr.write(
      '[plur] codex hook: no session_id in hook payload — skipping (memory injection/' +
      'enforcement inactive for this event). Run `plur doctor` if this persists.\n',
    )
  }
  return id
}

/**
 * Codex prefixes MCP tools with the server name. The exact separator is not
 * pinned down across versions — Codex has a `non_prefixed_mcp_tool_names`
 * feature flag — so match on the suffix rather than on any one
 * spelling of the prefix, and accept the bare name for the unprefixed case
 * that flag turns on.
 */
export function isPlurSessionStartTool(toolName: string): boolean {
  if (toolName === 'plur_session_start') return true
  return /(^|[^a-z0-9])plur_session_start$/.test(toolName)
}

export function sentinelPath(sessionId: string): string {
  return codexStore.sentinelPath(sessionId)
}

/**
 * Path for a named per-session counter file (guard block count, learn-nudge
 * cadence). Built from the sanitized key rather than by string-munging
 * `sentinelPath()`, so it stays correct on Windows path separators.
 */
export function counterPath(sessionId: string, name: string): string {
  return codexStore.counterPath(sessionId, name)
}

export function markSessionStarted(sessionId: string): void {
  codexStore.markStarted(sessionId)
}

export function isSessionStarted(sessionId: string): boolean {
  return codexStore.isStarted(sessionId)
}

/**
 * Per-session counter for the guard's block count and the learn-nudge
 * cadence. Every caller gets a distinct value (ticketCounter), and an
 * unpersistable counter reports itself as exceeded so callers fail open.
 */
export function incrementCounter(path: string): number {
  return codexStore.increment(path)
}

/** Sweep stale session files in the Codex folder (or explicit dir override). */
export function cleanupStaleSessionFiles(now: number = Date.now(), dir?: string): void {
  codexStore.sweep(now, dir)
}

/** Test seam — the directory sentinels live in. */
export function sessionDir(): string {
  return codexStore.dir()
}
