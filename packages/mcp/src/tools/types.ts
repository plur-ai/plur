import type { Plur } from '@plur-ai/core'

export interface ToolAnnotations {
  title?: string
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export interface ToolDefinition {
  name: string
  description: string
  inputSchema: { type: 'object'; [key: string]: unknown }
  annotations?: ToolAnnotations
  handler: (args: Record<string, unknown>, plur: Plur) => Promise<unknown>
}

export type ToolProfile = 'full' | 'lean' | 'cursor'

/**
 * The workspace's default write scope, attached by the server to a call's
 * arguments as a FolderScopeContext. Every path that picks a default for an
 * unscoped write reads it, and asks it at the moment the write is admitted,
 * so the roots are the current ones. A Symbol key, so a client cannot set it:
 * JSON arguments carry only string keys.
 */
export const FOLDER_SCOPE: unique symbol = Symbol('plur.folderScope')

/**
 * Per-server tool runtime state (active profile + session telemetry), attached
 * by `createServer()` under a Symbol key so concurrent server instances in one
 * process stay isolated while direct `getToolDefinitions()` callers share a
 * default state.
 */
export const SERVER_STATE: unique symbol = Symbol('plur.serverState')

export interface ServerSessionState {
  readonly telemetry: Map<string, SessionTelemetry>
  readonly pendingScopeEvictions: Set<string>
  activeProfile: ToolProfile | null
}

/**
 * What the server attaches under FOLDER_SCOPE. `resolve()` fetches the
 * workspace now and runs the one resolver (folder-gate.ts
 * workspaceWriteScope): the scope every root agrees on, or null — and null is
 * final, nothing falls back after it. `key` identifies the workspace (its
 * roots), so a session default from plur_session_start is dropped when the
 * roots change. null from resolve(): the workspace could not be read, which
 * also means no scope.
 */
export interface FolderScopeContext {
  /** Set where memory is off or undecided: the tool writes nothing and contacts nobody, but see plur_doctor. */
  memoryOff?: { why: string; decided: boolean }
  resolve(): Promise<{ scope: string | null; key: string; roots?: Array<{ root: string; scope: string | null }> } | null>
  /** Cached status for the policy admitted by the gate, never process cwd. */
  serverStatus?(explicitScope?: string): Promise<string[]>
  /**
   * The same answer for the workspace the folder gate admitted this call in,
   * with no new roots request. Reads use it; writes use resolve(), which
   * re-reads the roots at the moment the write is admitted. Absent when the
   * call was not gated: reads then use resolve().
   */
  admitted?(): { scope: string | null; key: string; roots?: Array<{ root: string; scope: string | null }> } | null
  /** Resolve an explicit `folder` hint inside the current workspace roots (#1980). Refuses paths outside the roots. */
  resolveFolder?(folder: string): Promise<{ ok: true; scope: string | null; key: string; dir: string } | { ok: false; error: string }>
}

/**
 * Session injection telemetry: session_id → { pack_name → engram count, __total_injections → inject calls },
 * surfaced at plur_session_end. Process-scoped; entries are removed at session_end, and a TTL guard caps memory if
 * session_end never runs.
 */
export interface SessionTelemetry {
  pack_counts: Record<string, number>
  /** Number of distinct inject calls (plur_session_start + plur_inject/hybrid). */
  injection_calls: number
  /** ISO timestamp of session_start — used for TTL cleanup. */
  started_at: string
  /**
   * Session-start default write scope — what `plur_session_scope`
   * op:"clear" reverts to. Kept in this session-keyed state rather than in a
   * process-global.
   */
  default_scope?: string | null
  /** How the session-start default was derived. */
  default_scope_source?: 'caller' | 'folder-map' | 'project-config' | 'none'
  /** True while a mid-session plur_session_scope op:"set" is in effect. */
  scope_adjusted?: boolean
  /**
   * The workspace (its roots) the session started in, and the resolver's
   * answer for it then: the start default holds only while both are unchanged.
   */
  workspace_key?: string
  workspace_scope?: string | null
}

/**
 * Resolved session and optional per-call workspace default scope.
 * Carries `defaultScope` explicitly rather than registering synthetic keys in
 * `SessionScopeRegistry`.
 */
export interface WriteSessionTarget {
  session: string
  defaultScope?: string | null
}
