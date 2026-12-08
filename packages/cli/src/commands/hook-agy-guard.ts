import { type GlobalFlags } from '../plur.js'
import { agyHookFolder, isWorkingMode } from '../lib/folder-gate.js'
import {
  readStdinJson,
  runAgyHook,
  isPlurSessionStartTool,
  agyConversationId,
  agyIsSessionStarted,
  agyMarkSessionStarted,
  agyIncrementCounter,
  agyCounterPath,
} from '../lib/agy-hook-io.js'
import { runSessionGuard, MAX_BLOCKS_BEFORE_FALLBACK } from '../lib/hook-guard.js'

/**
 * plur hook-agy-guard — Antigravity `PreToolUse` session guard: deny tool calls until
 * `plur_session_start` has run (one nudge, then give up, to avoid deadlock).
 * Verdict is FLAT `{decision, reason}`; only deny or silence — `allow` would bypass prompts.
 */

export async function run(_args: string[], flags: GlobalFlags): Promise<void> {
  await runSessionGuard({
    failOpenName: 'agy guard',
    readInput: readStdinJson,
    runWrapper: runAgyHook,
    folderAllowed: (input, f) => {
      const folder = agyHookFolder(input.workspacePaths, f)
      return !folder || isWorkingMode(folder.policy)
    },
    toolName: input => {
      const toolCall = (input.toolCall && typeof input.toolCall === 'object')
        ? input.toolCall as Record<string, unknown>
        : {}
      return String(toolCall.name ?? '')
    },
    sessionId: agyConversationId,
    isExempt: isPlurSessionStartTool,
    onExempt: sid => agyMarkSessionStarted(sid),
    isStarted: agyIsSessionStarted,
    incrementBlockCount: sid => agyIncrementCounter(agyCounterPath(sid, 'guard-count')),
    onFallback: (sid, maxBlocks) => {
      agyMarkSessionStarted(sid)
      process.stderr.write(
        `[plur] guard: allowing tools after ${maxBlocks} nudge(s) without an ` +
        'explicit session start. Marking the session started so memory can resume in degraded ' +
        'mode. If plur_session_start never ran, the MCP server may be down — run `plur doctor`.\n',
      )
    },
    denyPayload: () => ({
      decision: 'deny',
      reason:
        'PLUR: call plur_session_start once with a short task description before using other ' +
        'tools, so this session has memory. This stops blocking as soon as that call succeeds, ' +
        'and only nudges once even if it does not.',
    }),
    maxBlocks: MAX_BLOCKS_BEFORE_FALLBACK,
  }, flags)
}
