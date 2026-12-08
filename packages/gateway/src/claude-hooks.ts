/**
 * The Claude Code hook set PLUR installs, shared by `plur init` and
 * `plur-mcp init` so both write the same hooks.
 */

/**
 * Claude Code timeout (seconds) for the synchronous `hook-inject` registrations (UserPromptSubmit, SessionStart
 * "compact"), sync so first replies see memory. Since the retrieval and injection overhaul the event registrations
 * (plan mode, skill, agent, subagent) use it too; an event run still bounds itself inside the old 10s
 * (`EVENT_CEILING_DEFAULT_MS` in @plur-ai/cli's hook-inject.ts). hook-inject stays below it: hybrid search on an 8s soft deadline,
 * then BM25, and a 15s self-watchdog (`HOOK_CEILING_DEFAULT_MS`) that exits 0 first. A cold 10,000-engram store
 * takes ~9s; 20s leaves room, matches Antigravity and stays below Codex's 25s. See docs/runbooks/hook-timeouts.md.
 */
export const CLAUDE_INJECT_TIMEOUT_S = 20

export interface HookEntry {
  matcher?: string
  hooks: Array<{
    type: string
    command: string
    /** Exec form (Windows): argv spawned with no shell. */
    args?: string[]
    timeout?: number
    async?: boolean
  }>
}

/**
 * Builds the launch part of one Claude Code hook: `{ command }` (a shell
 * string, darwin/linux) or `{ command, args }` (exec form, Windows).
 * See `claudeHookSpec`.
 */
export type HookLaunch = (sub: string, ...extra: string[]) => { command: string; args?: string[] }

/**
 * A plain command prefix (`npx @plur-ai/cli`, a shim path) is the shell
 * string form, `<prefix> <sub> [args]`. @plur-ai/mcp's tests pin its mirrored
 * hook set to these builders by passing such a prefix.
 */
export function asHookLaunch(launch: HookLaunch | string): HookLaunch {
  if (typeof launch !== 'string') return launch
  return (sub, ...extra) => ({ command: [launch, sub, ...extra].join(' ') })
}

/** Builds one Claude Code hook entry carrying a single command hook. */
function hookCmd(mk: HookLaunch, sub: string, extra: string[], timeout: number, matcher?: string): HookEntry {
  return {
    ...(matcher !== undefined ? { matcher } : {}),
    hooks: [{ type: 'command', ...mk(sub, ...extra), timeout }],
  }
}

// ── Hook map builders ───────────────────────────────────────────────────────
// Parameterized by command prefix so the same definitions work with both
// the local shim (default) and npx fallback.

// Enforcement hooks ensure plur_session_start is always called first.
// Installed into global ~/.claude/settings.json unconditionally so they fire
// from any subdirectory project. Each hook silent-passes unless the folder map
// says on, so folders without plur are unaffected.
export function buildEnforcementHooks(launch: HookLaunch | string): Record<string, HookEntry[]> {
  const mk = asHookLaunch(launch)
  return {
    SessionStart: [
      hookCmd(mk, 'hook-session-remind', [], 3),
      // `claude --resume` keeps the session id, and SessionEnd below deletes
      // its folder-question nonces: forget that the session was asked, so the
      // resumed session asks again with a fresh nonce. Kept in the same map as
      // SessionEnd so the pair is always installed together.
      hookCmd(mk, 'hook-session-resume', [], 3, 'resume'),
    ],

    // Auto-close the memory lifecycle when the session ends. Captures a
    // closing episode and cleans up the checkpoint even if the agent forgot
    // to call plur_session_end.
    SessionEnd: [
      hookCmd(mk, 'hook-session-end', [], 5),
    ],

    PreToolUse: [
      // Session guard — blocks all tools until plur_session_start is called.
      // Must be first so it runs before any other PreToolUse hook.
      hookCmd(mk, 'hook-session-guard', [], 3, '*'),
    ],

    PostToolUse: [
      // Session sentinel — creates marker file after plur_session_start succeeds.
      // Same rule as the guard's exemption (any `mcp__<server>__plur_session_start`),
      // so a plugin-named server still marks the session started.
      hookCmd(mk, 'hook-session-mark', [], 3, 'mcp__.*__plur_session_start'),
    ],
  }
}

// Injection hooks pull relevant engrams into the conversation context. Installed
// at the path chosen by --global/--project (default project) because per-project
// domain/scope tuning may matter for what gets injected.
export function buildInjectionHooks(launch: HookLaunch | string): Record<string, HookEntry[]> {
  const mk = asHookLaunch(launch)
  return {
    // First message: inject engrams based on the prompt.
    // Subsequent messages: periodic reminder to call plur_learn (~0.1s).
    //
    // Sync: async context arrives only at the next safe point, so a first
    // reply without tool calls, and every `claude -p`, would have no memory.
    // hook-inject bounds its own work below the timeout (hybrid on a soft
    // deadline, then BM25; a self-watchdog). Re-running init rewrites any
    // `async: true` entries, since every plur hook is stripped and re-added.
    UserPromptSubmit: [
      hookCmd(mk, 'hook-inject', [], CLAUDE_INJECT_TIMEOUT_S),
    ],

    // Re-inject after context compaction so engrams survive long conversations.
    // SessionStart with matcher "compact" fires right after compaction and can
    // carry context; PostCompact cannot. Re-running init strips any
    // PostCompact entry with the rest of the plur hooks.
    SessionStart: [
      hookCmd(mk, 'hook-inject', ['--rehydrate'], CLAUDE_INJECT_TIMEOUT_S, 'compact'),
    ],

    // Event injections run the same pipeline as the first prompt — hybrid on
    // a soft deadline, keyword fallback — so they get the same timeout.
    // hook-inject still bounds an event run inside the old 10s, so an install
    // made before this keeps working; `plur doctor` names it.
    PreToolUse: [
      // Full injection when entering plan mode — planning needs broad context
      hookCmd(mk, 'hook-inject', ['--event', 'plan_mode'], CLAUDE_INJECT_TIMEOUT_S, 'EnterPlanMode'),
      // Domain-specific engrams when a skill is invoked
      hookCmd(mk, 'hook-inject', ['--event', 'skill'], CLAUDE_INJECT_TIMEOUT_S, 'Skill'),
      // Agent-scoped engrams when spawning an agent
      hookCmd(mk, 'hook-inject', ['--event', 'agent'], CLAUDE_INJECT_TIMEOUT_S, 'Agent'),
      // Observation capture — log tool calls for offline pattern extraction
      hookCmd(mk, 'hook-observe', [], 3, 'Bash|Edit|Write|Agent'),
    ],

    PostToolUse: [
      hookCmd(mk, 'hook-observe', ['--post'], 3, 'Bash|Edit|Write|Agent'),
    ],

    // Inject agent-scoped engrams into subagent context
    SubagentStart: [
      hookCmd(mk, 'hook-inject', ['--event', 'subagent'], CLAUDE_INJECT_TIMEOUT_S, '.*'),
    ],

    // Learning reflection — nudge the LLM to call plur_learn after responses
    // where it discovered or learned something. Fires after a correction, preference or
    // decision in the user's last message, plus every 10th Stop as a fallback.
    Stop: [
      hookCmd(mk, 'hook-learn-check', [], 2, '*'),
      // Auto-rate injected engrams from the reply. Synchronous on purpose: an
      // async Stop hook is killed when the session exits and never rates the
      // last (in headless mode, the only) reply. It skips without opening the
      // store when nothing was injected, and is bounded well inside 10s.
      hookCmd(mk, 'hook-auto-rate', ['claude'], 10, '*'),
    ],
  }
}

export function mergeHookMaps(
  a: Record<string, HookEntry[]>,
  b: Record<string, HookEntry[]>,
): Record<string, HookEntry[]> {
  const out: Record<string, HookEntry[]> = {}
  for (const [event, entries] of Object.entries(a)) out[event] = [...entries]
  for (const [event, entries] of Object.entries(b)) {
    out[event] = [...(out[event] ?? []), ...entries]
  }
  return out
}

/** Every hook PLUR installs into Claude Code settings: enforcement, then injection. */
export function buildClaudeHooks(launch: HookLaunch | string): Record<string, HookEntry[]> {
  return mergeHookMaps(buildEnforcementHooks(launch), buildInjectionHooks(launch))
}
