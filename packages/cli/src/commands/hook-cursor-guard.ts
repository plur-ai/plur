import { type GlobalFlags } from '../plur.js'
import { cursorHookFolder } from '../lib/folder-gate.js'
import {
  cursorConversationId,
  isPlurSessionStartTool,
  sentinelPath,
  isSessionStarted,
  markSessionStarted,
  incrementCounter,
} from '../lib/cursor-hook-io.js'
import { runSessionGuard, MAX_BLOCKS_BEFORE_FALLBACK } from '../lib/hook-guard.js'

/**
 * plur hook-cursor-guard — Cursor `preToolUse` session guard. Emits a deny or nothing,
 * never an allow. After one nudge it stops blocking and marks the session started,
 * so a broken MCP server cannot wedge the agent and post-tool reminders still fire.
 */

export async function run(_args: string[], flags: GlobalFlags): Promise<void> {
  await runSessionGuard({
    folderAllowed: (input, f) => cursorHookFolder(input, f).policy.mode === 'on',
    toolName: input => String(input.tool_name ?? ''),
    sessionId: cursorConversationId,
    isExempt: isPlurSessionStartTool,
    isStarted: isSessionStarted,
    incrementBlockCount: sid => incrementCounter(`${sentinelPath(sid)}.guard-count`),
    onFallback: (sid, maxBlocks) => {
      markSessionStarted(sid)
      process.stderr.write(
        `[plur] guard: allowing tools after ${maxBlocks} nudge(s) without an ` +
        'explicit session start. Marking the session started anyway so memory reminders can ' +
        'still resume in degraded mode. If plur_session_start never ran, the MCP server may be ' +
        'down — run `plur doctor` to diagnose.\n',
      )
    },
    denyPayload: () => ({
      permission: 'deny',
      user_message: 'PLUR: starting memory for this session first.',
      agent_message:
        'Call plur_session_start once with a short task description before using other ' +
        'tools, so this session has memory. This will stop blocking automatically once that ' +
        'call succeeds, and only nudges once even if it does not.',
    }),
    maxBlocks: MAX_BLOCKS_BEFORE_FALLBACK,
  }, flags)
}
