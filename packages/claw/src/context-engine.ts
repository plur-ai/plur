import { Plur, escapedText, folderMapProblem, folderMapProblemText, recordEvent, flushIfNeeded, extractSelfReportedLearnings } from '@plur-ai/core'
import { CLAW_VERSION } from './version.js'
import { createHash } from 'node:crypto'
import type { LearnContext } from '@plur-ai/core'
import type {
  ContextEngine, ContextEngineInfo, AssembleResult, IngestResult,
  CompactResult, BootstrapResult, SubagentSpawnPreparation, SubagentEndReason,
  AgentMessage,
} from './types.js'
import { extractLearnings, isCorrection } from './learner.js'
import { assembleContext } from './assembler.js'

/** A stable, non-identifying session id for provenance: `oc:` + 16 hex of sha256(key). */
function sessionDigest(sessionKey: string): string {
  return 'oc:' + createHash('sha256').update(sessionKey).digest('hex').slice(0, 16)
}

// If recordEvent rolled the day, ship yesterday's pending snapshot now rather
// than waiting for process exit — long-lived plugin sessions can span
// multiple days. Fire-and-forget; flushIfNeeded swallows errors.
// Telemetry is core's module; `packageVersion` keeps the heartbeat reporting
// the claw version.
function maybeFlushAfter(rolledOver: boolean): void {
  if (rolledOver) void flushIfNeeded({ packageVersion: CLAW_VERSION }).catch(() => {})
}

/**
 * Extract text from message content — handles string and array-of-blocks formats.
 *
 * Kept local: `assemble()` and the episodic-capture branch of `afterTurn()`
 * call this directly on their own messages. Core has its own private copy
 * behind `extractSelfReportedLearnings` — see that function's docstring for
 * why it isn't shared.
 */
function extractMessageText(message: AgentMessage): string {
  const content = message.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return (content as any[])
      .filter((block: any) => block?.type === 'text' && typeof block?.text === 'string')
      .map((block: any) => block.text)
      .join('\n')
  }
  return ''
}

/**
 * How many sessions' state the engine keeps. OpenClaw's ContextEngine has no
 * session-end hook, so without a bound a top-level session's scope, message
 * buffer and learned-set would never be dropped in a long-lived gateway.
 * The three maps are LRU-bounded: every use touches the session, so only
 * sessions idle while this many others were active are evicted. An evicted
 * session loses its per-session dedup (core still dedups) and its scope
 * (it re-bootstraps, or writes take core's unscoped routing).
 */
export const MAX_TRACKED_SESSIONS = 1000

/** Map.get that marks the key most-recently used. */
function touch<V>(m: Map<string, V>, k: string): V | undefined {
  const v = m.get(k)
  if (v !== undefined) { m.delete(k); m.set(k, v) }
  return v
}

/** Map.set that marks most-recently used and evicts the least-recent over the cap. */
function put<V>(m: Map<string, V>, k: string, v: V): void {
  m.delete(k)
  m.set(k, v)
  while (m.size > MAX_TRACKED_SESSIONS) {
    const oldest = m.keys().next().value as string
    m.delete(oldest)
  }
}

export interface PlurContextEngineOptions {
  path?: string
  auto_learn?: boolean
  auto_capture?: boolean
  injection_budget?: number
  /** The agent's workspace: where the folder map turns it off, the engine does nothing. */
  folder?: string
}

/** The agent an OpenClaw session key names (`agent:main:…`, `user:john:agent:helper`) and the person it acts for, when the key says so. */
export function requesterOf(sessionKey: string | undefined): { agent: string; ownScopes?: string[] } | undefined {
  const agent = /(?:^|:)agent:([^:/]+)/.exec(sessionKey ?? '')?.[1]
  if (!agent) return undefined
  const person = /(?:^|:)user:([^:/]+)/.exec(sessionKey!)?.[1]
  return { agent, ...(person ? { ownScopes: [`user:${person}`] } : {}) }
}

export class PlurContextEngine implements ContextEngine {
  readonly info: ContextEngineInfo = {
    id: 'plur-claw',
    name: 'PLUR Memory Engine',
    version: CLAW_VERSION,
    ownsCompaction: false,
  }

  public readonly plur: Plur
  private options: PlurContextEngineOptions
  /**
   * In-flight background learns, so a caller can wait for them.
   *
   * `ingest()` deliberately does not block on `_learnIfNew` — a shared-scope
   * learn may touch a remote, and stalling the ingest hook on that would make
   * every turn wait on the network. Anything that needs to observe the result
   * (a test, a shutdown path) waits via `settle()`. It is NOT a queue or a
   * scheduler — the writes still run concurrently and are still not awaited
   * by `ingest()`.
   */
  private inflight = new Set<Promise<unknown>>()

  private sessionScopes = new Map<string, string>() // sessionKey → scope
  private sessionMessages = new Map<string, AgentMessage[]>() // track messages per session for afterTurn
  private sessionLearned = new Map<string, Set<string>>() // track learned statements per session to prevent duplicates

  constructor(options?: PlurContextEngineOptions) {
    this.options = {
      auto_learn: true,
      auto_capture: true,
      ...options,
    }
    this.plur = new Plur({ path: options?.path })
  }

  /**
   * Why memory is paused for `folder` (the agent's workspace), or null.
   * Paused when the folder map cannot be read, or sets the workspace to off
   * or remote-only (the engine cannot keep personal memory out); read on every call, so a change applies at once. A workspace nobody
   * decided about works: installing the plugin for it is the decision, and
   * OpenClaw has no way to show the folder question.
   */
  paused(folder: string | undefined = this.options.folder): string | null {
    const root = this.plur.storageRoot
    let why: string | null = null
    try {
      const problem = folderMapProblem(root)
      const mode = !problem && folder ? this.plur.resolveFolderPolicy(folder, { readOnly: true }).mode : undefined
      if (problem) why = folderMapProblemText(problem, root)
      else if (folder && mode === 'remote-only') {
        why = `This workspace (${escapedText(folder)}) is remote-only, which the OpenClaw plugin does not support, so it has no memory here: ` +
          'nothing was read from or written to memory. The PLUR tools (MCP) use the team scope here.'
      } else if (folder && mode === 'off') {
        why = `PLUR memory is off in this workspace (${escapedText(folder)}): your folder map turns it off, so nothing was read from or ` +
          'written to memory. Only the user can turn it back on, from a terminal (plur folders list shows the entry).'
      }
    } catch (err) {
      why = `PLUR memory is off here: the folder decision could not be looked up (${escapedText((err as Error)?.message ?? String(err))}).`
    }
    if (why !== null && why !== this.pausedSaid) console.error(`[plur-claw] ${why}`)
    this.pausedSaid = why
    return why
  }
  private pausedSaid: string | null = null

  /** Bootstrap: inject relevant engrams for the session */
  async bootstrap(params: {
    sessionId: string
    sessionKey?: string
    sessionFile: string
  }): Promise<BootstrapResult> {
    try {
      // Store scope from sessionKey if available (e.g., "user:john:agent:helper")
      if (params.sessionKey) {
        put(this.sessionScopes, params.sessionKey, `session:${params.sessionKey}`)
      }
      return { bootstrapped: true, reason: 'PLUR memory loaded' }
    } catch (err) {
      console.error('[plur-claw] bootstrap error:', err)
      return { bootstrapped: false, reason: `PLUR bootstrap failed: ${err}` }
    }
  }

  /** Ingest: process each message for real-time corrections */
  async ingest(params: {
    sessionId: string
    sessionKey?: string
    message: AgentMessage
    isHeartbeat?: boolean
  }): Promise<IngestResult> {
    if (params.isHeartbeat || this.paused()) return { ingested: false }

    try {
      // Track messages for afterTurn
      const key = params.sessionKey || params.sessionId
      const buf = touch(this.sessionMessages, key) ?? []
      buf.push(params.message)
      put(this.sessionMessages, key, buf)

      // Real-time correction detection
      if (this.options.auto_learn && isCorrection(params.message)) {
        const learnings = extractLearnings([params.message])
        for (const candidate of learnings) {
          if (candidate.confidence >= 0.7) {
            // Fire-and-forget: learnRouted may touch a remote for shared scopes;
            // don't stall the ingest hook on it. Scope `|| undefined` (not
            // `|| 'global'`) so an unscoped session reaches the core unscoped
            // routing path (_guardSensitiveScope sees scope == null).
            const pending = this._learnIfNew(key, candidate.statement, {
              type: candidate.type,
              scope: this._scopeOf(params.sessionKey) || undefined,
              source: 'openclaw:ingest',
              // security audit 2026-11-06: auto-harvested, so core's injection refusal applies
              claim_class: 'inferred',
              rationale: 'user correction detected in real-time',
              tags: [candidate.type],
            }).catch(err => console.error('[plur-claw] _learnIfNew error:', err))
            this._track(pending)
          }
        }
      }

      return { ingested: true }
    } catch (err) {
      console.error('[plur-claw] ingest error:', err)
      return { ingested: false }
    }
  }

  /** Assemble: build context with injected engrams */
  async assemble(params: {
    sessionId: string
    sessionKey?: string
    messages: AgentMessage[]
    tokenBudget?: number
  }): Promise<AssembleResult> {
    try {
      // Get the task context from the most recent user message
      const lastUserMsg = [...params.messages].reverse().find(m => m.role === 'user')
      const task = lastUserMsg ? extractMessageText(lastUserMsg) : ''

      // Inject relevant engrams (hybrid: BM25 + embeddings when available)
      let injection = null
      if (task && !this.paused()) {
        const scope = this._scopeOf(params.sessionKey) || undefined
        // #2001: config.yaml `injection_budget` unless the engine was given
        // its own. Pins with EVERY block: assemble() rebuilds the memory
        // block for every prompt build and keeps nothing of the previous one.
        const injectOpts = {
          budget: this.options.injection_budget ?? this.plur.injectionBudget(),
          include_pinned: true,
          scope,
          requester: requesterOf(params.sessionKey),
        }
        try {
          injection = await this.plur.injectHybrid(task, injectOpts)
        } catch {
          // Fall back to BM25 when embeddings unavailable
          injection = await this.plur.inject(task, injectOpts)
        }
        maybeFlushAfter(recordEvent('recall'))
      }

      return assembleContext({
        messages: params.messages,
        injection,
        tokenBudget: params.tokenBudget,
        session: params.sessionKey || params.sessionId,
      })
    } catch (err) {
      console.error('[plur-claw] assemble error:', err)
      // Return messages unchanged on error
      return {
        messages: params.messages,
        estimatedTokens: 0,
      }
    }
  }

  /** Compact: extract learnings from context being compacted */
  async compact(params: {
    sessionId: string
    sessionKey?: string
    sessionFile: string
    tokenBudget?: number
    force?: boolean
    currentTokenCount?: number
  }): Promise<CompactResult> {
    try {
      // During compaction, extract any learnings from the accumulated messages
      const key = params.sessionKey || params.sessionId
      const messages = this.sessionMessages.get(key) || []

      if (this.options.auto_learn && !this.paused() && messages.length > 0) {
        const learnings = extractLearnings(messages)
        for (const candidate of learnings) {
          if (candidate.confidence >= 0.7) {
            this._track(this._learnIfNew(key, candidate.statement, {
              type: candidate.type,
              scope: this._scopeOf(params.sessionKey) || undefined,
              source: 'openclaw:compact',
              claim_class: 'inferred',
              rationale: 'extracted during context compaction',
              tags: [candidate.type],
            }).catch(err => console.error('[plur-claw] _learnIfNew error:', err)))
          }
        }
      }

      return {
        ok: true,
        compacted: false, // we don't own compaction
        reason: 'PLUR extracted learnings before compaction',
      }
    } catch (err) {
      console.error('[plur-claw] compact error:', err)
      return { ok: true, compacted: false, reason: `PLUR compact error: ${err}` }
    }
  }

  /** AfterTurn: extract learnings from LLM self-report + regex fallback, capture episode */
  async afterTurn(params: {
    sessionId: string
    sessionKey?: string
    sessionFile: string
    messages: AgentMessage[]
    prePromptMessageCount: number
    autoCompactionSummary?: string
    isHeartbeat?: boolean
    tokenBudget?: number
  }): Promise<void> {
    if (params.isHeartbeat || this.paused()) return

    try {
      const newMessages = params.messages.slice(params.prePromptMessageCount)
      const key = params.sessionKey || params.sessionId
      // `|| undefined` (not `|| 'global'`) so an unscoped session reaches core's
      // unscoped routing path (_guardSensitiveScope sees scope == null).
      const scope = this._scopeOf(params.sessionKey) || undefined

      if (this.options.auto_learn && newMessages.length > 0) {
        // Primary: LLM self-reported learnings from 🧠 section in assistant response
        const lastAssistant = [...newMessages].reverse().find(m => m.role === 'assistant')
        if (lastAssistant) {
          const selfReported = extractSelfReportedLearnings(lastAssistant)
          for (const statement of selfReported) {
            this._track(this._learnIfNew(key, statement, {
              type: 'behavioral',
              scope,
              source: 'openclaw:self-report',
              claim_class: 'inferred',
              rationale: 'self-reported by agent via learning section',
              tags: ['self-report'],
            }).catch(err => console.error('[plur-claw] _learnIfNew error:', err)))
          }
        }

        // Fallback: regex extraction from user messages (catches what LLM missed)
        const learnings = extractLearnings(newMessages)
        for (const candidate of learnings) {
          if (candidate.confidence >= 0.7) {
            this._track(this._learnIfNew(key, candidate.statement, {
              type: candidate.type,
              scope,
              source: 'openclaw:afterTurn',
              claim_class: 'inferred',
              rationale: 'extracted from conversation via pattern matching',
              tags: [candidate.type],
            }).catch(err => console.error('[plur-claw] _learnIfNew error:', err)))
          }
        }
      }

      // Episodic capture — summarize what happened
      if (this.options.auto_capture && newMessages.length > 0) {
        const lastAssistant = [...newMessages].reverse().find(m => m.role === 'assistant')
        if (lastAssistant) {
          const content = extractMessageText(lastAssistant)
          // Strip the learning section from the episodic summary
          const summary = content.replace(/---\s*\n🧠 I learned:[\s\S]*$/, '').trim().slice(0, 200) || 'Turn completed'
          this.plur.capture(summary, {
            agent: 'openclaw',
            session_id: params.sessionId,
          })
        }
      }

      // Clean up session messages after processing to prevent memory leak
      this.sessionMessages.delete(key)
    } catch (err) {
      console.error('[plur-claw] afterTurn error:', err)
    }
  }

  /** PrepareSubagentSpawn: inject scoped engrams for child agent */
  async prepareSubagentSpawn(params: {
    parentSessionKey: string
    childSessionKey: string
    ttlMs?: number
  }): Promise<SubagentSpawnPreparation | undefined> {
    // Inherit parent scope for the child session
    const parentScope = touch(this.sessionScopes, params.parentSessionKey)
    if (parentScope) {
      put(this.sessionScopes, params.childSessionKey, parentScope)
    }
    return {
      rollback: () => {
        this.sessionScopes.delete(params.childSessionKey)
      },
    }
  }

  /** OnSubagentEnded: absorb child learnings */
  async onSubagentEnded(params: {
    childSessionKey: string
    reason: SubagentEndReason
  }): Promise<void> {
    // Clean up child session state
    this.sessionScopes.delete(params.childSessionKey)
    this.sessionMessages.delete(params.childSessionKey)
    this.sessionLearned.delete(params.childSessionKey)
  }

  /** Dispose: clean up */
  async dispose(): Promise<void> {
    // Drain before clearing: `ingest()` reports success as soon as it has
    // QUEUED a learn, so tearing down without waiting would drop writes the
    // caller was already told had succeeded.
    // Failures are surfaced by the learns themselves; `settle` only waits.
    await this.settle()
    this.sessionScopes.clear()
    this.sessionMessages.clear()
    this.sessionLearned.clear()
  }

  // Helper for tests
  getSessionScope(sessionKey: string): string | undefined {
    return this.sessionScopes.get(sessionKey)
  }

  /** Sizes of the per-session maps (for tests and diagnostics). */
  sessionStateSizes(): { scopes: number; messages: number; learned: number } {
    return { scopes: this.sessionScopes.size, messages: this.sessionMessages.size, learned: this.sessionLearned.size }
  }

  /** A session's scope, touching it (most recently used). */
  private _scopeOf(sessionKey: string | undefined): string | undefined {
    return touch(this.sessionScopes, sessionKey || '')
  }

  /**
   * Learn a statement only if it hasn't been learned in this session already
   * (prevents triple-learning). Uses learnRouted (not learn) so a shared-scope
   * engram is pushed to its remote store / outbox — learn() does no remote
   * routing. Callers fire-and-forget this in async-friendly hooks;
   * a slow remote does not stall the agent turn.
   */
  private async _learnIfNew(sessionKey: string, statement: string, context: LearnContext): Promise<void> {
    const seen = touch(this.sessionLearned, sessionKey) ?? new Set<string>()
    put(this.sessionLearned, sessionKey, seen)
    const key = statement.toLowerCase()
    if (seen.has(key)) return
    // Claimed BEFORE the await so two concurrent occurrences do not both write;
    // released if the write fails so a failed write (lock contention, a remote
    // hiccup) can be retried later in the session.
    seen.add(key)
    try {
      // The engram records the session in sources[].session_id as a digest:
      // the OpenClaw key (`user:john:agent:helper`) names a person, and
      // learnRouted sends the engram to team stores.
      await this.plur.learnRouted(statement, { session_id: sessionDigest(sessionKey), ...context })
    } catch (err) {
      seen.delete(key)
      throw err
    }
    maybeFlushAfter(recordEvent('learn'))
  }

  /** Register a background write so `settle()` can wait for it. */
  private _track(p: Promise<unknown>): void {
    this.inflight.add(p)
    void p.finally(() => this.inflight.delete(p))
  }

  /**
   * Resolve once every background learn started so far has finished.
   *
   * For callers that must observe the effect of an `ingest()` — tests, and any
   * shutdown path that should not drop a write. Does not change scheduling.
   */
  async settle(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.allSettled([...this.inflight])
    }
  }

}
