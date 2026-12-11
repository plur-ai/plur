import { type GlobalFlags } from '../plur.js'
import { hookFolderOn, payloadDir } from '../lib/folder-gate.js'
import {
  readStdinJson,
  runCodexHook,
  codexSessionId,
  isPlurSessionStartTool,
  markSessionStarted,
  isSessionStarted,
  incrementCounter,
  counterPath,
  emitContext,
} from '../lib/codex-hook-io.js'
import { runPostToolNudge } from '../lib/hook-guard.js'

/**
 * plur hook-codex-post-tool — Codex `PostToolUse` hook.
 * 1. SENTINEL: when the agent calls `plur_session_start`, mark the session started.
 * 2. LEARN NUDGE every Nth tool via PostToolUse `additionalContext`.
 */

const TOOLS_BETWEEN_NUDGES = 12

export async function run(_args: string[], flags: GlobalFlags): Promise<void> {
  await runPostToolNudge({
    failOpenName: 'codex post-tool',
    readInput: readStdinJson,
    runWrapper: runCodexHook,
    resolveContext: (input, f) => (hookFolderOn(payloadDir(input), f) ? true : null),
    sessionId: codexSessionId,
    isSessionStartTool: isPlurSessionStartTool,
    markStarted: markSessionStarted,
    isStarted: isSessionStarted,
    isNudgeDue: sid => incrementCounter(counterPath(sid, 'tool-count')) % TOOLS_BETWEEN_NUDGES === 0,
    emitNudge: () => {
      emitContext(
        'PostToolUse',
        '[PLUR Memory] If anything in this session is worth remembering — a correction, a ' +
        'preference, a convention you discovered — call plur_learn now with an explicit domain ' +
        'and scope. Call plur_session_end before you finish.',
      )
    },
  }, flags)
}
