/**
 * The tool this hook process answers. Mistral Vibe and GitHub Copilot CLI send
 * the payload fields Codex sends (`session_id`, `cwd`, `prompt`, `tool_name`),
 * so they run the Codex hook bodies; what differs is the shape of the answer.
 * One process serves one hook call, so the host is set once, by `hook-host`.
 */
export const HOOK_HOSTS = ['codex', 'vibe', 'copilot'] as const
export type HookHostName = (typeof HOOK_HOSTS)[number]

let current: HookHostName = 'codex'

export function setHookHost(host: HookHostName): void { current = host }
export function hookHost(): HookHostName { return current }

/** The answer that puts `context` in front of the model. */
export function contextPayload(hookEventName: string, context: string): Record<string, unknown> {
  switch (current) {
    case 'vibe': return { hook_specific_output: { additional_context: context } }
    case 'copilot': return { additionalContext: context }
    // Claude Code and Codex.
    default: return { hookSpecificOutput: { hookEventName, additionalContext: context } }
  }
}
