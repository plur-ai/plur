import { isSharedScope } from '@plur-ai/core'
import type { ToolDefinition } from './types.js'
import {
  NO_SESSION_SLOT_WARNING, _folderContext, _resolveScopeSession, _sessionTelemetry, readTrustedProjectConfig,
} from './session-state.js'

export function sessionScopeTools(): ToolDefinition[] {
  return [
    {
      name: 'plur_session_scope',
      description:
        'Adjust or inspect the session default write scope MID-session — narrow, expand, or switch context without ' +
        'restarting the session. op:"set" replaces the default scope used by unscoped plur_learn calls for the ' +
        'rest of the session AND the org context that decides which enterprise hosts plur_recall dials (it needs an open ' +
        'session: with none open it refuses, since no id-less call reads a session-less slot); op:"show" ' +
        'reports the effective scope and how it was derived (project config, session_start default, or a mid-session ' +
        'set); op:"clear" reverts to the scope the session started with. Use when the conversation genuinely pivots — ' +
        'a focused bug fix surfacing a team-wide architecture insight, or switching to another org\'s project. Do NOT ' +
        'oscillate scope call-by-call: for a one-off write to a different scope, pass scope explicitly on that ' +
        'plur_learn instead (explicit per-call scope always beats the session default). Every change is logged as a ' +
        'session_scope_changed history event.',
      annotations: { title: 'Session scope', destructiveHint: false, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          op: {
            type: 'string',
            enum: ['set', 'show', 'clear'],
            description: 'set: replace the session default write scope; show: report the effective scope and its derivation; clear: revert to the session-start default.',
          },
          scope: {
            type: 'string',
            description: 'New session default scope (op:"set" only), e.g. "project:myapp" or "group:org/team". Must match a configured store scope to route writes to a remote store — other strings stay local under that namespace.',
          },
          reason: {
            type: 'string',
            description: 'Optional one-line explanation of why the scope is changing — logged on the session_scope_changed event for retrospective debugging.',
          },
          session_id: {
            type: 'string',
            description: 'Session to target (from plur_session_start). Optional when one session is open; REQUIRED when several are — a scope change must never decide another session\'s writes.',
          },
        },
        required: ['op'],
      },
      handler: async (args, plur) => {
        const op = args.op as string
        if (op !== 'set' && op !== 'show' && op !== 'clear') {
          throw new Error(`plur_session_scope: op must be "set", "show" or "clear", got ${JSON.stringify(args.op)}`)
        }
        const reason = args.reason as string | undefined
        const { session, ambiguous, open } = _resolveScopeSession(args)
        const record = session ? _sessionTelemetry.get(session) : undefined
        // With NO session open, the process-default slot this op targets is
        // not read by id-less writes/injects (they pass NO_SESSION); recall
        // still reads it. Say so rather than imply it governs the next
        // plur_learn.
        const noSessionSlot = session === undefined && open === 0
        const remote_scopes = plur.getWritableRemoteScopes()
        const withCommon = (body: Record<string, unknown>): Record<string, unknown> => ({
          op,
          ...body,
          ...(session ? { session_id: session } : {}),
          ...(remote_scopes.length > 0 ? { remote_scopes } : {}),
        })

        if (op === 'show') {
          const scope = plur.getSessionScope({ session })
          const source = record
            ? (record.scope_adjusted
                ? 'session-adjusted'
                : record.default_scope_source === 'caller'
                  ? 'session-start'
                  : record.default_scope_source ?? 'none')
            : scope == null ? 'none' : 'process-default'
          return withCommon({
            scope,
            source,
            ...(ambiguous ? {
              warning: `${open} sessions are open — this is the process-default slot, not a specific session's scope. Pass session_id (from plur_session_start) to inspect one.`,
            } : noSessionSlot && scope != null ? { warning: NO_SESSION_SLOT_WARNING } : {}),
            guide: scope == null
              ? 'No session default scope is set: unscoped plur_learn writes auto-route on a confident covers match or land at the unscoped default. Explicit per-call scope always wins.'
              : `Unscoped plur_learn calls this session default to "${scope}"; recall dialing follows the same org context. Explicit per-call scope always wins.`,
          })
        }

        // Writes (set/clear) refuse ambiguity — landing in the process slot
        // would let this session's change decide another session's writes.
        if (ambiguous) {
          throw new Error(
            `plur_session_scope: ${open} sessions are open on this server — pass session_id (from plur_session_start) ` +
            `so the scope change targets the right session and cannot bleed into another one.`,
          )
        }

        if (op === 'set') {
          // With NO session open, the process-default slot is read by no
          // id-less call (learn, inject, recall all pass NO_SESSION), so a set
          // would change nothing the caller can observe. Refuse plainly instead
          // of accepting it with a warning.
          if (noSessionSlot) {
            throw new Error(
              'plur_session_scope: no session is open, so there is no session scope to set — an id-less ' +
              'plur_learn / plur_inject / plur_recall uses no session default unless exactly one session is open. ' +
              'Call plur_session_start first (then pass its session_id here), or pass scope explicitly on each plur_learn.',
            )
          }
          const scope = args.scope
          if (typeof scope !== 'string' || scope.trim().length === 0) {
            throw new Error('plur_session_scope: op:"set" requires a non-empty string "scope" (use op:"clear" to revert to the session-start default)')
          }
          if (!/^\S+$/.test(scope) || scope.length > 200) {
            throw new Error(`plur_session_scope: invalid scope ${JSON.stringify(scope)} — a scope is a single token without whitespace (e.g. "project:myapp", "group:org/team"), max 200 chars`)
          }
          const { previous, next } = plur.adjustSessionScope(scope, { session, reason, trigger: 'set' })
          if (record) record.scope_adjusted = true
          // Guard: a shared/team default means every unscoped write for
          // the rest of the session carries team-visible scope — say so at the
          // moment it becomes true, not per-write. The per-write secrets/
          // sensitivity guard still scans every learn.
          const remoteEntry = remote_scopes.find(s => s.scope === scope)
          const sharedWarning = isSharedScope(scope)
            ? (remoteEntry
                ? `"${scope}" routes to the shared remote store at ${remoteEntry.url}: every unscoped plur_learn for the rest of this session defaults there, visible to everyone with read access to that scope. The per-write secrets/sensitivity guard still scans each write (offending content is demoted to local), but relevance is your call — clear or narrow the scope when the conversation leaves team context.`
                : `"${scope}" is a shared-family scope but matches no configured remote store scope, so writes stay on this machine under that namespace. The write-time sensitivity guard treats it as shared (scans + demotes offending content). If you expected a team store, check the remote_scopes list.`)
            : undefined
          return withCommon({
            previous_scope: previous,
            new_scope: next,
            ...(reason ? { reason } : {}),
            ...(sharedWarning ? { warning: sharedWarning } : {}),
          })
        }

        // op === 'clear' — revert to the session-start default. With a live
        // session record that is the recorded default (robust even if another
        // session_start reset the process slot since); otherwise fall back to
        // the project config, the same source session_start derives from.
        // Clearing through the server with no session record restores nothing — never another session's scope or the process slot.
        const clearCtx = _folderContext(args)
        const restored = record !== undefined
          ? (record.default_scope ?? null)
          : (clearCtx ? null : (readTrustedProjectConfig(plur).scope ?? null))
        const restored_source = record !== undefined
          ? (record.default_scope_source === 'caller' ? 'session-start' : record.default_scope_source ?? 'none')
          : (restored != null ? 'project-config' : 'none')
        const { previous, next } = plur.adjustSessionScope(restored, { session, reason, trigger: 'clear' })
        if (record) record.scope_adjusted = false
        return withCommon({
          previous_scope: previous,
          new_scope: next,
          restored_source,
          ...(reason ? { reason } : {}),
        })
      },
    },
  ]
}
