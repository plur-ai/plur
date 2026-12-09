import { CORE_VERSION } from './core-version.js'

/**
 * What triggered a read from a team server (#1973). A fixed list, so a server
 * can count the values:
 *
 * - `hook:prompt`: a hook that runs when the user sends a prompt;
 * - `hook:session-start`: a hook that runs when a session starts or resumes;
 * - `hook:event`: the other event hooks (a skill, an agent, plan mode, a subagent);
 * - `tool`: the agent called a tool (`plur_recall`, `plur_inject`, `plur_session_start`);
 * - `cli`: a person typed a command (`plur recall`, `plur inject`).
 *
 * The value names the trigger only. It carries nothing about the query, the
 * folder or the user.
 */
export const REQUEST_TRIGGERS = ['hook:prompt', 'hook:session-start', 'hook:event', 'tool', 'cli'] as const
export type RequestTrigger = typeof REQUEST_TRIGGERS[number]

/** The request header that carries the trigger. Sent only when the caller names one. */
export const REQUEST_TRIGGER_HEADER = 'X-Plur-Source'
/** The request header that carries the client: `plur-core/<version>`, or `plur-core` when the version is not known. */
export const CLIENT_HEADER = 'X-Plur-Client'

const KNOWN = new Set<string>(REQUEST_TRIGGERS)

export function isRequestTrigger(value: unknown): value is RequestTrigger {
  return typeof value === 'string' && KNOWN.has(value)
}

/**
 * The headers a read from a team server carries. A value outside the list is
 * not sent (a caller in plain JavaScript can pass anything), so a server never
 * sees a trigger it cannot count.
 */
export function requestTriggerHeaders(trigger: unknown, version: string | null | undefined = CORE_VERSION): Record<string, string> {
  return {
    [CLIENT_HEADER]: version ? `plur-core/${version}` : 'plur-core',
    ...(isRequestTrigger(trigger) ? { [REQUEST_TRIGGER_HEADER]: trigger } : {}),
  }
}
