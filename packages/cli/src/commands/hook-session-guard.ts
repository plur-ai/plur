import { join } from 'path'
import { tmpdir } from 'os'
import { type GlobalFlags } from '../plur.js'
import { hookFolderOn, payloadDir } from '../lib/folder-gate.js'
import { safeSessionKey } from '@plur-ai/core'
import { ensureSessionDir, ownFileExists, ticketCounter } from '../lib/hook-runtime.js'
import { runSessionGuard, MAX_BLOCKS_BEFORE_FALLBACK } from '../lib/hook-guard.js'

/**
 * plur hook-session-guard — PreToolUse hook that blocks all tools until
 * plur_session_start has been called (sentinel /tmp/plur-session-{session_id}, written
 * by hook-session-mark). After MAX_BLOCKS_BEFORE_FALLBACK blocks it stops blocking and
 * warns on stderr, so a failed MCP server cannot deadlock the session.
 * Exempt tools (allowed without session): ToolSearch, mcp__plur__plur_session_start
 * Input: JSON on stdin (Claude Code PreToolUse hook format)
 * Output: JSON with permissionDecision: "deny" if session not started
 */

const EXEMPT_TOOLS = new Set([
  'mcp__plur__plur_session_start',
  'ToolSearch',
])

/**
 * Exempt by suffix as well as by exact name so a plur server registered under
 * another name (`mcp__<other>__plur_session_start`) is never denied.
 */
function isExempt(toolName: string): boolean {
  return EXEMPT_TOOLS.has(toolName) || toolName.endsWith('__plur_session_start')
}

function sentinelPath(sessionId: string): string {
  return join(tmpdir(), `plur-session-${safeSessionKey(sessionId)}`)
}

function blockCountPath(sessionId: string): string {
  const dir = join(tmpdir(), 'plur-sessions')
  // Vetted like every other hook family's state dir: a symlinked or foreign
  // dir is refused, and the caller's fail-open branch allows the tool through.
  if (!ensureSessionDir(dir)) throw new Error('session state dir refused')
  return join(dir, `${safeSessionKey(sessionId)}.guard-count`)
}

export async function run(_args: string[], flags: GlobalFlags): Promise<void> {
  await runSessionGuard({
    // Silent unless the folder map says on: an off or ask folder never has its tools blocked.
    folderAllowed: (data, f) => hookFolderOn(payloadDir(data), f),
    toolName: data => String(data.tool_name ?? ''),
    sessionId: data => (typeof data.session_id === 'string' ? data.session_id : ''),
    isExempt,
    isStarted: sid => ownFileExists(sentinelPath(sid)),
    incrementBlockCount: sid => {
      try {
        return ticketCounter(blockCountPath(sid))
      } catch {
        return null
      }
    },
    unwritableMessage:
      '[plur] session guard: state dir not writable — allowing tools through ' +
      '(fail-open). Memory injection is best-effort; run `plur doctor` to diagnose.\n',
    onFallback: (_sid, maxBlocks) => {
      process.stderr.write(
        `[plur] session guard: allowing tools after ${maxBlocks} nudge(s) ` +
        `without a session start. If plur_session_start never ran, the MCP server ` +
        `may be down — run \`plur doctor\` to diagnose. Memory injection is best-effort.\n`,
      )
    },
    denyPayload: () => ({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          'Reminder: call mcp__plur__plur_session_start once before other tools ' +
          'so this session has memory. It is a deferred tool — first run ' +
          "ToolSearch 'select:mcp__plur__plur_session_start' as its own step, " +
          'then call it a single time with a short task description. Do not batch ' +
          'the ToolSearch with the call, and do not repeat it. This reminder fires ' +
          'only once; your next tool call proceeds normally whether or not ' +
          'session_start succeeded.',
      },
    }),
    maxBlocks: MAX_BLOCKS_BEFORE_FALLBACK,
  }, flags)
}
