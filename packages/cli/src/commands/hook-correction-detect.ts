import { type GlobalFlags } from '../plur.js'
import { hookFolderOn, payloadDir } from '../lib/folder-gate.js'
import { detectCorrectionPrompt as detectCorrection } from '@plur-ai/core'
import { readHookPayload } from '../lib/stdin.js'

/**
 * plur hook-correction-detect — UserPromptSubmit hook. On a strong
 * correction-shaped phrase, emits a reminder to consider plur_learn, since
 * agents often acknowledge corrections without storing them. Advisory only:
 * never blocks or calls plur_learn itself.
 * Input: JSON on stdin (Claude Code UserPromptSubmit hook format)
 * Output: JSON {hookSpecificOutput: {additionalContext}} when matched, else empty.
 */

export { detectCorrection }
/**
 * The reminder text for a correction-shaped prompt, or null. Shared by this
 * standalone hook and by `hook-inject`, which appends it to its
 * UserPromptSubmit output so no second per-prompt process is needed. None with
 * PLUR_INSTRUCTIONS=neutral (the directory plugin): that text tells Claude what to do.
 */
export function correctionReminder(prompt: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.PLUR_INSTRUCTIONS === 'neutral') return null
  const result = detectCorrection(prompt)
  if (!result.matched) return null
  return (
    'CORRECTION SIGNAL DETECTED in user message. Phrase(s) matched: ' +
    result.patterns.map(p => `"${p}"`).join(', ') + '\n\n' +
    'BEFORE you continue this task, consider whether the user just stated a ' +
    'durable rule, preference, or correction. If yes, call plur_learn NOW ' +
    'with the rule + rationale, then proceed. Acknowledging in prose is not ' +
    'enough — that lesson disappears with context-window compression.\n\n' +
    'Skip if the matched phrase is not actually corrective in this context ' +
    '(e.g. "actually" used as filler, "from now on" used in a non-rule sense).'
  )
}

export async function run(_args: string[], flags: GlobalFlags): Promise<void> {
  const data = readHookPayload()

  const reminder = correctionReminder(String(data.prompt ?? data.user_message ?? ''))
  if (!reminder) return
  // Silent unless the folder map says on: there is nothing to save to.
  if (!hookFolderOn(payloadDir(data), flags)) return

  const output = {
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: reminder,
    },
  }
  process.stdout.write(JSON.stringify(output))
}
