import { configFileStamp, updateConfigFile } from '../config.js'
import type { Plur } from '../index.js'

export interface SessionScopeMethods {
  /**
   * Dismiss a scope from the "authorized but unregistered" offer. It is
   * remembered in config (`dismissed_scopes`) and excluded from
   * discoverRemoteScopes().unregistered + the session-start hint until
   * {@link reofferScopes}. No-op if already dismissed.
   */
  dismissScope(scope: string): void

  /** Lowercased `dismissed_scopes` for case-insensitive membership tests.
   *  The stored values keep their original case. */
  /** @internal */
  _dismissedScopeKeys(): Set<string>

  /** Clear all dismissals — dismissed scopes are offered again. */
  reofferScopes(): void

  /** The scopes currently dismissed from the offer. */
  getDismissedScopes(): string[]

  /**
   * Persist `dismissed_scopes` to config.yaml, preserving every other top-level
   * key, then refresh the in-memory config + mtime. Mirrors {@link persistStores}:
   * a config that exists but cannot be read aborts rather than truncating,
   * and the read-modify-write runs under the config lock
   * ({@link updateConfigFile}) so a concurrent config persist path can't be
   * last-writer-wins'd away. Dedup is case-insensitive (first spelling wins)
   * so case variants of one scope never accumulate.
   */
  /** @internal */
  persistDismissedScopes(list: string[]): void

  /** @internal The dismissed list, changed from what is on disk now; `null` from `next` writes nothing. */
  _updateDismissedScopes(next: (current: string[]) => string[] | null): void

  /**
   * Set the session default scope used by learn/learnRouted when none is given.
   * Without `session` it sets the process-wide slot (CLI, one-session MCP).
   * A `Plur` serving concurrent sessions MUST pass `session` and thread the same
   * key through `LearnContext.session`, or one session decides where another's
   * write lands. `null` for a keyed session means "no scope" (auto-route), unlike
   * an unregistered key, which inherits the process slot.
   */
  setSessionScope(scope: string | null, opts?: { session?: string }): void

  /**
   * Adjust the session default scope MID-session: `setSessionScope` plus a
   * `session_scope_changed` history event, so the active scope can be
   * reconstructed later. `setSessionScope` stays the silent primitive for
   * bootstrap. Same keying rules (ADR-0004). Returns previous and new scope.
   */
  adjustSessionScope(scope: string | null, opts?: { session?: string; reason?: string; trigger?: 'set' | 'clear' }): { previous: string | null; next: string | null }

  /**
   * Get the session-level default scope for `opts.session`, or the process-wide
   * one when no session is named. Returns null if not set.
   */
  getSessionScope(opts?: { session?: string }): string | null

  /**
   * Forget a session's scope registration. Call on session end: a long-lived
   * deployment would otherwise retain one entry per session it has ever served.
   * Omitting `session` clears the process-wide slot.
   */
  clearSessionScope(opts?: { session?: string }): void

  /** Session keys with their own scope registration. Diagnostic / test seam. */
  trackedSessionScopes(): string[]
}

export const sessionScopeMethods: SessionScopeMethods & ThisType<Plur> = {
  dismissScope(scope: string): void {
    // Added to the list as it is on disk now, under the config lock, so
    // another instance's dismissal is kept. Case-insensitive membership:
    // dismissing `Group:x` when `group:x` is already recorded stays a no-op.
    this._updateDismissedScopes(current => (current.some(s => s.toLowerCase() === scope.toLowerCase()) ? null : [...current, scope]))
  },

  _dismissedScopeKeys(): Set<string> {
    return new Set((this.config.dismissed_scopes ?? []).map(s => s.toLowerCase()))
  },

  reofferScopes(): void {
    this.persistDismissedScopes([])
  },

  getDismissedScopes(): string[] {
    return [...(this.config.dismissed_scopes ?? [])]
  },

  persistDismissedScopes(list: string[]): void {
    this._updateDismissedScopes(() => list)
  },

  _updateDismissedScopes(next: (current: string[]) => string[] | null): void {
    // Through the one config writer: the list is changed from what is on disk
    // now, and config.yaml is replaced atomically, so a crash mid-write leaves
    // the previous complete config.
    updateConfigFile(this.paths.config, (configData) => {
      const onDisk = Array.isArray(configData.dismissed_scopes)
        ? (configData.dismissed_scopes as unknown[]).filter((s): s is string => typeof s === 'string')
        : []
      const list = next(onDisk)
      if (list === null) return false
      const seen = new Set<string>()
      const deduped: string[] = []
      for (const s of list) {
        const key = s.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        deduped.push(s)
      }
      configData.dismissed_scopes = deduped.sort()
    })
    this.config = this._loadConfig()
    this.configStamp = configFileStamp(this.paths.config)
  },

  setSessionScope(scope: string | null, opts?: { session?: string }): void {
    this._sessionScopes.set(scope, opts?.session)
  },

  adjustSessionScope(scope: string | null, opts?: { session?: string; reason?: string; trigger?: 'set' | 'clear' }): { previous: string | null; next: string | null } {
    const previous = this._sessionScopes.get(opts?.session)
    this._sessionScopes.set(scope, opts?.session)
    this._appendHistory({
      event: 'session_scope_changed',
      engram_id: '', // session-level event — no engram (see HistoryEvent doc)
      timestamp: this._now().toISOString(),
      data: {
        previous,
        next: scope,
        ...(opts?.trigger ? { trigger: opts.trigger } : {}),
        ...(opts?.reason ? { reason: opts.reason } : {}),
        ...(opts?.session ? { session_id: opts.session } : {}),
      },
    })
    return { previous, next: scope }
  },

  getSessionScope(opts?: { session?: string }): string | null {
    return this._sessionScopes.get(opts?.session)
  },

  clearSessionScope(opts?: { session?: string }): void {
    this._sessionScopes.clear(opts?.session)
  },

  trackedSessionScopes(): string[] {
    return this._sessionScopes.trackedSessions
  },
}
