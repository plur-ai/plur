import { type GlobalFlags } from '../plur.js'
import { clearFolderAsk, hookFolderPolicy, isResumeStart, isWorkingMode, payloadDir } from '../lib/folder-gate.js'
import { bumpPinEpoch } from '../lib/pin-marker.js'
import { readHookPayload } from '../lib/stdin.js'

/**
 * plur hook-session-resume — Claude Code SessionStart hook, matcher "resume".
 * `claude --resume` keeps the session id, and SessionEnd deleted its nonces but
 * not the ask-once record, so clear that record and the resumed session asks
 * again with a fresh nonce. `source` is checked too: startup/clear/compact must
 * not re-ask. Prints nothing; clearing a missing record is a no-op.
 * Input: JSON on stdin — { session_id, cwd, hook_event_name, source }
 */
export async function run(_args: string[], flags: GlobalFlags): Promise<void> {
  const payload = readHookPayload()
  if (!isResumeStart(payload)) return
  const sessionId = typeof payload.session_id === 'string' ? payload.session_id : ''
  clearFolderAsk(sessionId)
  // A resumed context may not hold the pins an earlier injection gave it
  // (overhaul R7): start a new pin epoch, so the next skill, agent or
  // plan-mode event includes them until a delivery is recorded. Only where
  // memory is on: an off folder gets nothing written.
  if (!isWorkingMode(hookFolderPolicy(payloadDir(payload as Record<string, unknown>), flags))) return
  bumpPinEpoch(sessionId, { notesRoot: flags.path })
}
