import { join } from 'path'
import { tmpdir } from 'os'
import { type GlobalFlags } from '../plur.js'
import { hookFolderOn, payloadDir } from '../lib/folder-gate.js'
import { linkSession, plurRoot, safeSessionKey } from '@plur-ai/core'
import { writeFileNoFollow } from '../lib/codex-hook-io.js'
import { readHookPayload } from '../lib/stdin.js'

/**
 * plur hook-session-mark — PostToolUse hook on mcp__plur__plur_session_start.
 *
 * Creates a sentinel file so hook-session-guard allows subsequent tool calls,
 * and links PLUR's session id to the editor's.
 *
 * Input: JSON on stdin (Claude Code PostToolUse hook format)
 * Output: none
 */

export async function run(_args: string[], flags: GlobalFlags): Promise<void> {
  const data = readHookPayload()
  // Silent unless the folder map says on.
  if (!hookFolderOn(payloadDir(data), flags)) return

  const sessionId = typeof data.session_id === 'string' ? data.session_id : ''
  if (!sessionId) return

  // Sanitize before interpolating into a path (shared with hook-session-guard,
  // which reads this same sentinel): a `../`-laden session_id would otherwise
  // escape $TMPDIR and write the sentinel wherever it points (path traversal).
  const sentinel = join(tmpdir(), `plur-session-${safeSessionKey(sessionId)}`)
  // O_NOFOLLOW, 0600: the sentinel sits directly in the shared tmpdir, where a
  // pre-planted `plur-session-<id>` symlink would otherwise make the write
  // truncate whatever it points at. Best-effort — a failed mark costs one
  // extra nudge.
  writeFileNoFollow(sentinel, '')

  // The tool's answer names PLUR's session id: plur_session_end needs the link
  // to find this session's checkpoint. Its shape differs between versions
  // (text, or a list of content blocks), so look for the field, escaped or not.
  const plurId = /\\*"session_id\\*":\s*\\*"([\w-]+)/.exec(JSON.stringify(data.tool_response) ?? '')?.[1]
  linkSession(plurRoot(flags.path), plurId, sessionId)
}
