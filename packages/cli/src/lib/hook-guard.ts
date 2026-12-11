import { type GlobalFlags } from '../plur.js'
import { readHookPayload } from './stdin.js'
import { runFailOpenHook } from './hook-runtime.js'

/**
 * Shared PreToolUse session-guard engine and PostToolUse sentinel/nudge flow
 * used by Claude Code, Codex, Cursor, and Antigravity hooks.
 */

/** Nudge at most once per session, then let every tool through so guards never deadlock. */
export const MAX_BLOCKS_BEFORE_FALLBACK = 1

export interface SessionGuardAdapter {
  /** Wrap execution in a fail-open runner (used by Codex and Antigravity). */
  failOpenName?: string
  /** Optional stdin JSON reader (defaults to `readHookPayload`). */
  readInput?: () => Record<string, unknown>
  /** Optional fail-open wrapper (defaults to `runFailOpenHook`). */
  runWrapper?: (name: string, body: () => Promise<void>) => Promise<void>
  /** Return true when the folder policy permits this guard to run. */
  folderAllowed: (input: Record<string, unknown>, flags: GlobalFlags) => boolean
  /** Extract the invoked tool name from the hook payload. */
  toolName: (input: Record<string, unknown>) => string
  /** Extract the session/conversation id (empty string = cannot track, allow through). */
  sessionId: (input: Record<string, unknown>) => string
  /** Return true when the tool is exempt from the guard (e.g. plur_session_start). */
  isExempt: (toolName: string) => boolean
  /** Optional callback when an exempt tool runs (Antigravity marks its sentinel here). */
  onExempt?: (sessionId: string, toolName: string) => void
  /** Return true when the session already has its start sentinel. */
  isStarted: (sessionId: string) => boolean
  /**
   * Increment and return the distinct block count for this session.
   * Returning null signals an unwritable/refused state dir (fail open).
   */
  incrementBlockCount: (sessionId: string) => number | null
  /** Optional stderr line written when `incrementBlockCount` returns null. */
  unwritableMessage?: string
  /** Invoked when block count exceeds `maxBlocks` (deadlock-prevention fallback). */
  onFallback: (sessionId: string, maxBlocks: number) => void
  /** Exact deny JSON payload for this harness's PreToolUse contract. */
  denyPayload: () => unknown
  /** Maximum nudges before failing open (defaults to MAX_BLOCKS_BEFORE_FALLBACK). */
  maxBlocks?: number
}

export async function runSessionGuard(
  adapter: SessionGuardAdapter,
  flags: GlobalFlags,
): Promise<void> {
  const body = async (): Promise<void> => {
    const input = (adapter.readInput ?? readHookPayload)()
    if (!adapter.folderAllowed(input, flags)) return

    const tool = adapter.toolName(input)
    if (adapter.isExempt(tool)) {
      if (adapter.onExempt) {
        const sid = adapter.sessionId(input)
        if (sid) adapter.onExempt(sid, tool)
      }
      return
    }

    const sid = adapter.sessionId(input)
    if (!sid) return
    if (adapter.isStarted(sid)) return

    const maxBlocks = adapter.maxBlocks ?? MAX_BLOCKS_BEFORE_FALLBACK
    // Never crash the tool call when the state dir is unwritable; fail open.
    const blockCount = adapter.incrementBlockCount(sid)
    if (blockCount === null) {
      if (adapter.unwritableMessage) process.stderr.write(adapter.unwritableMessage)
      return
    }
    if (blockCount > maxBlocks) {
      adapter.onFallback(sid, maxBlocks)
      return
    }

    process.stdout.write(JSON.stringify(adapter.denyPayload()))
  }

  if (adapter.failOpenName) {
    await (adapter.runWrapper ?? runFailOpenHook)(adapter.failOpenName, body)
  } else {
    await body()
  }
}

export interface PostToolNudgeAdapter<C> {
  /** Wrap execution in a fail-open runner when set. */
  failOpenName?: string
  /** Optional stdin JSON reader (defaults to `readHookPayload`). */
  readInput?: () => Record<string, unknown>
  /** Optional fail-open wrapper (defaults to `runFailOpenHook`). */
  runWrapper?: (name: string, body: () => Promise<void>) => Promise<void>
  /** Gate on the folder map and return harness context, or null to skip. */
  resolveContext: (input: Record<string, unknown>, flags: GlobalFlags) => C | null
  /** Extract the session/conversation id (empty string = skip). */
  sessionId: (input: Record<string, unknown>) => string
  /** True when the completed tool was `plur_session_start`. */
  isSessionStartTool: (toolName: string) => boolean
  /** Mark the session as started when `plur_session_start` completed. */
  markStarted: (sessionId: string) => void
  /** True when the session sentinel is present. */
  isStarted: (sessionId: string) => boolean
  /** Return true when this tool completion should trigger a learn nudge. */
  isNudgeDue: (sessionId: string) => boolean
  /** Deliver the learn nudge for this harness. */
  emitNudge: (sessionId: string, ctx: C) => void
}

export async function runPostToolNudge<C>(
  adapter: PostToolNudgeAdapter<C>,
  flags: GlobalFlags,
): Promise<void> {
  const body = async (): Promise<void> => {
    const input = (adapter.readInput ?? readHookPayload)()
    const ctx = adapter.resolveContext(input, flags)
    if (ctx === null) return

    const sid = adapter.sessionId(input)
    if (!sid) return

    const toolName = String(input.tool_name ?? '')
    if (adapter.isSessionStartTool(toolName)) {
      adapter.markStarted(sid)
      return
    }

    if (!adapter.isStarted(sid)) return
    if (!adapter.isNudgeDue(sid)) return
    adapter.emitNudge(sid, ctx)
  }

  if (adapter.failOpenName) {
    await (adapter.runWrapper ?? runFailOpenHook)(adapter.failOpenName, body)
  } else {
    await body()
  }
}
