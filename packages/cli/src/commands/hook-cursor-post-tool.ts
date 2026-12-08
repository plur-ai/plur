import { statSync } from 'fs'
import { type GlobalFlags } from '../plur.js'
import { cursorHookFolder } from '../lib/folder-gate.js'
import {
  cursorConversationId,
  isPlurSessionStartTool,
  lastReminderPath,
  isSessionStarted,
  touchReminder,
  markSessionStarted,
  writeContextRule,
} from '../lib/cursor-hook-io.js'
import { cursorReminderRulePath } from '../mcp-config.js'
import { runPostToolNudge } from '../lib/hook-guard.js'

/**
 * plur hook-cursor-post-tool — Cursor `postToolUse` hook.
 * On plur_session_start it marks the sentinel; otherwise it reminds about
 * plur_learn every 10 minutes via `.cursor/rules/plur-reminder.mdc` (never
 * overwriting the session-context rule file) and `{ additional_context }`.
 */

const REMINDER_INTERVAL_MS = 10 * 60 * 1000

const REMINDER_TEXT =
  '[PLUR Memory Reminder] If the user corrected you, stated a preference, or you ' +
  'discovered a pattern — call plur_learn now. Call plur_session_end before the ' +
  'conversation ends.'

function isReminderDue(conversationId: string): boolean {
  try {
    const stat = statSync(lastReminderPath(conversationId))
    return Date.now() - stat.mtimeMs > REMINDER_INTERVAL_MS
  } catch {
    return true
  }
}

export async function run(_args: string[], flags: GlobalFlags): Promise<void> {
  await runPostToolNudge({
    resolveContext: (input, f) => {
      const folder = cursorHookFolder(input, f)
      return folder.policy.mode === 'on' && folder.dir ? folder.dir : null
    },
    sessionId: cursorConversationId,
    isSessionStartTool: isPlurSessionStartTool,
    markStarted: markSessionStarted,
    isStarted: isSessionStarted,
    isNudgeDue: isReminderDue,
    emitNudge: (sid, dir) => {
      touchReminder(sid)
      writeContextRule(REMINDER_TEXT, cursorReminderRulePath(dir))
      process.stdout.write(JSON.stringify({ additional_context: REMINDER_TEXT }))
    },
  }, flags)
}
