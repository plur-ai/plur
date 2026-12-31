import { type GlobalFlags } from '../plur.js'
import { clearFolderAsk, hookFolderPolicy, isResumeStart, payloadDir } from '../lib/folder-gate.js'
import { readStdinJson, runCodexHook } from '../lib/codex-hook-io.js'
import { setHookHost, type HookHostName } from '../lib/hook-host.js'
import { recordHookRun } from '../lib/hook-runs.js'
import { run as inject } from './hook-codex-inject.js'
import { run as postTool } from './hook-codex-post-tool.js'
import { run as sessionEnd } from './hook-codex-session-end.js'
import { run as sessionStart } from './hook-codex-session-start.js'

/**
 * plur hook-host <vibe|copilot> <event> — the hooks of Mistral Vibe and GitHub
 * Copilot CLI (see lib/hook-host.ts). Fail-open: an unknown host or event
 * prints nothing on stdout and exits 0.
 */

type Run = (args: string[], flags: GlobalFlags) => Promise<void>

/**
 * Copilot drops what a prompt hook prints, so everything Codex gets with a
 * prompt (recall, pinned memories, the folder question) comes at session
 * start, recalled for the first prompt when Copilot was started with one.
 */
const copilotSessionStart: Run = async (args, flags) => {
  const input = readStdinJson()
  if (isResumeStart(input)) clearFolderAsk(String(input.session_id ?? ''))
  if (hookFolderPolicy(payloadDir(input), flags).mode !== 'off') recordHookRun('copilot', flags.path)
  const first = typeof input.initial_prompt === 'string' ? input.initial_prompt.trim() : ''
  await inject(args, flags, { ...input, prompt: first || 'general session start' })
}

const EVENTS: Record<Exclude<HookHostName, 'codex'>, Record<string, Run>> = {
  vibe: { 'session-start': sessionStart, inject: (a, f) => inject(a, f), 'post-tool': postTool, 'session-end': sessionEnd },
  copilot: { 'session-start': copilotSessionStart, 'post-tool': postTool, 'session-end': sessionEnd },
}

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const [host = '', event = ''] = args
  const events = Object.hasOwn(EVENTS, host) ? EVENTS[host as keyof typeof EVENTS] : {}
  await runCodexHook(`${host} ${event}`, async () => {
    if (!Object.hasOwn(events, event)) throw new Error('unknown host or event')
    setHookHost(host as HookHostName)
    await events[event](args.slice(2), flags)
  })
}
