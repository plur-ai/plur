import { configFileStamp, updateConfigFile } from '../config.js'
import type { Plur } from '../index.js'

export interface SessionScopeMethods {
  /** Dismiss a scope from the unregistered-scope offer (`dismissed_scopes`) until {@link reofferScopes}. */
  dismissScope(scope: string): void

  /** @internal */
  _dismissedScopeKeys(): Set<string>

  /** Clear all scope dismissals so dismissed scopes are offered again. */
  reofferScopes(): void

  /** Return scopes currently dismissed from the offer. */
  getDismissedScopes(): string[]

  /** @internal Persist `dismissed_scopes` under the config lock, deduplicating case-insensitively so variants never accumulate. */
  persistDismissedScopes(list: string[]): void

  /** @internal */
  _updateDismissedScopes(next: (current: string[]) => string[] | null): void

  /** Set the default write scope for `opts.session` (isolated per session key) or the process-wide slot when omitted. */
  setSessionScope(scope: string | null, opts?: { session?: string }): void

  /** Adjust the session default scope mid-session and log a `session_scope_changed` history event. */
  adjustSessionScope(scope: string | null, opts?: { session?: string; reason?: string; trigger?: 'set' | 'clear' }): { previous: string | null; next: string | null }

  /** Get the session default scope for `opts.session` (or the process-wide slot), or null if unset. */
  getSessionScope(opts?: { session?: string }): string | null

  /** Clear a session's scope registration (or the process-wide slot when `session` is omitted). */
  clearSessionScope(opts?: { session?: string }): void

  /** List session keys with their own scope registration (diagnostic/test seam). */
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
