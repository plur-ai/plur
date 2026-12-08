import { type GlobalFlags } from '../plur.js'
import { hookFolderOn, payloadDir } from '../lib/folder-gate.js'
import {
  readStdinJson,
  runCodexHook,
  codexSessionId,
  isPlurSessionStartTool,
  isSessionStarted,
  markSessionStarted,
  incrementCounter,
  counterPath,
} from '../lib/codex-hook-io.js'
import { runSessionGuard, MAX_BLOCKS_BEFORE_FALLBACK } from '../lib/hook-guard.js'

/**
 * plur hook-codex-guard — Codex `PreToolUse` hook. Codex accepts only
 * `permissionDecision: "deny"` (with a reason) and rejects "allow"/"ask", so this
 * hook denies or stays silent; it can never wave a tool through. Deadlock
 * prevention: nudge once, then mark the session started.
 */

export async function run(_args: string[], flags: GlobalFlags): Promise<void> {
  await runSessionGuard({
    failOpenName: 'codex guard',
    readInput: readStdinJson,
    runWrapper: runCodexHook,
    folderAllowed: (input, f) => hookFolderOn(payloadDir(input), f),
    toolName: input => String(input.tool_name ?? ''),
    sessionId: codexSessionId,
    isExempt: isPlurSessionStartTool,
    isStarted: isSessionStarted,
    incrementBlockCount: sid => incrementCounter(counterPath(sid, 'guard-count')),
    onFallback: (sid, maxBlocks) => {
      markSessionStarted(sid)
      process.stderr.write(
        `[plur] guard: allowing tools after ${maxBlocks} nudge(s) without an ` +
        'explicit session start. Marking the session started so memory reminders can resume in ' +
        'degraded mode. If plur_session_start never ran, the MCP server may be down — run ' +
        '`plur doctor`.\n',
      )
    },
    denyPayload: () => ({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          'PLUR: call plur_session_start once with a short task description before using other ' +
          'tools, so this session has memory. This stops blocking as soon as that call succeeds, ' +
          'and only nudges once even if it does not.',
      },
    }),
    maxBlocks: MAX_BLOCKS_BEFORE_FALLBACK,
  }, flags)
}
