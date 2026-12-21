import { statSync } from 'fs'
import { join } from 'path'
import {
  DEFAULT_INJECTION_BUDGET,
  DEADLINE_MISSED,
  semanticModelState,
  withDeadline,
  type Plur,
} from '@plur-ai/core'
import { buildHookQueryContext, contentWordCount, isEventLabel, readGitBranch, readLastUserTurns } from './hook-query.js'
import { readSessionTask } from './session-task.js'
import {
  hybridEnabled,
  injectWithFallback,
  type InjectFallbackHooks,
  type InjectOutcome,
  type Injectable,
} from './hook-runtime.js'
import {
  freshLockAt,
  HOOK_CEILING_MS,
  releaseInjectLock,
  takeInjectLock,
  type InjectLockHold,
} from './hook-lock.js'
import { WARM_MARKER, warmMarkerHeld } from './embedding-warmup.js'
import { REMOTE_TIMEOUT_MS } from './hook-remote-log.js'
import { type ProjectRemote } from './project-remote.js'

/**
 * Event retrieval planning (H1/H3/H5), bounded hybrid/BM25 injection wrapper
 * (`injectForHook`), and bounded settle helper (`settleWithin`).
 */

export const EVENT_HYBRID_DEADLINE_DEFAULT_MS = 4_000
export const EVENT_CEILING_DEFAULT_MS = 9_000
/** How long the event watchdog, once fired, waits for this process's store lock (H5). */
export const EVENT_WATCHDOG_LOCK_WAIT_MS = 500
/** How long an event waits for the "is the model on disk" check before taking the keyword leg (H1). */
export const EVENT_MODEL_CHECK_MS = 1_500

export const EVENT_HYBRID_DEADLINE_MS =
  parseInt(process.env.PLUR_HOOK_EVENT_DEADLINE_MS ?? '', 10) || EVENT_HYBRID_DEADLINE_DEFAULT_MS
export const EVENT_CEILING_MS = Math.min(
  HOOK_CEILING_MS,
  parseInt(process.env.PLUR_HOOK_EVENT_CEILING_MS ?? '', 10) || EVENT_CEILING_DEFAULT_MS,
)

/** H5: the most an event run can take — its watchdog ceiling plus the store-idle wait after it fires. */
export function eventWatchdogBudgetMs(): number {
  return EVENT_CEILING_MS + EVENT_WATCHDOG_LOCK_WAIT_MS
}

/** Is the embeddings cache warm enough that a hybrid search does not have to embed the store? */
function embeddingCacheWarm(storeRoot: string): boolean {
  try { return statSync(join(storeRoot, '.embeddings-cache.json')).size > 0 } catch { return false }
}

/** The model's files are on disk (or it is loaded). Never loads or downloads it. */
async function modelOnDisk(): Promise<boolean> {
  try {
    const state = await semanticModelState()
    return state === 'ready' || state === 'cached'
  } catch {
    return false
  }
}

export interface EventRetrievalPlan {
  mode: 'hybrid' | 'keyword'
  reason: 'hybrid-off' | 'cache-cold' | 'cache-warming' | 'hybrid-busy' | 'no-lock' | 'model-missing' | 'ok'
  /** Held only for `hybrid`: the per-session single-flight lock, released by the caller. */
  hold?: InjectLockHold
}

/**
 * H1: decide whether an event injection runs hybrid or keyword-only.
 * Cheap file checks run first, and an event never downloads the model.
 */
export async function planEventRetrieval(opts: {
  lockPath: string | null
  firstPromptLockPath: string | null
  storeRoot: string
  modelReady?: () => Promise<boolean>
  hybridEnabled?: boolean
  modelCheckMs?: number
}): Promise<EventRetrievalPlan> {
  if (!(opts.hybridEnabled ?? hybridEnabled())) return { mode: 'keyword', reason: 'hybrid-off' }
  if (!embeddingCacheWarm(opts.storeRoot)) return { mode: 'keyword', reason: 'cache-cold' }
  if (warmMarkerHeld(join(opts.storeRoot, WARM_MARKER))) return { mode: 'keyword', reason: 'cache-warming' }
  if (freshLockAt(opts.firstPromptLockPath)) return { mode: 'keyword', reason: 'hybrid-busy' }
  const lock = takeInjectLock(opts.lockPath)
  if (lock.status === 'busy') return { mode: 'keyword', reason: 'hybrid-busy' }
  if (lock.status !== 'acquired' || !lock.hold) return { mode: 'keyword', reason: 'no-lock' }
  const check = (opts.modelReady ?? modelOnDisk)().catch(() => false)
  const ready = await withDeadline(check, opts.modelCheckMs ?? EVENT_MODEL_CHECK_MS)
  if (ready === DEADLINE_MISSED || !ready) {
    releaseInjectLock(lock.hold)
    return { mode: 'keyword', reason: 'model-missing' }
  }
  return { mode: 'hybrid', reason: 'ok', hold: lock.hold }
}

/**
 * H3: the inject options of an event injection. Events never dial a team server
 * unless the folder is remote-only (its only store).
 */
export function eventInjectOptions(o: {
  remoteOnly: boolean
  remoteProject?: ProjectRemote['remoteProject']
  scope?: string
  sessionId?: string
  queryContext?: string[]
  includePinned?: boolean
  configBudget?: number
}) {
  return {
    budget: o.configBudget ?? DEFAULT_INJECTION_BUDGET,
    source: 'hook' as const,
    trigger: 'hook:event' as const, // #1973
    include_pinned: o.includePinned ?? true,
    ...(o.remoteOnly
      ? { remote_timeout_ms: REMOTE_TIMEOUT_MS, ...(o.remoteProject ? { remote_project: o.remoteProject } : {}) }
      : { remote: false as const }),
    ...(o.scope ? { scope: o.scope } : {}),
    ...(o.sessionId ? { session_id: o.sessionId } : {}),
    ...(o.queryContext && o.queryContext.length > 0 ? { query_context: o.queryContext } : {}),
  }
}

/**
 * What a team server is told triggered the session's injection (#1973): the
 * SessionStart hook (compact or resume) or the first UserPromptSubmit.
 */
export function sessionInjectTrigger(hookEventName: string): 'hook:session-start' | 'hook:prompt' {
  return hookEventName === 'SessionStart' ? 'hook:session-start' : 'hook:prompt'
}

export interface HookInjectCallbacks extends InjectFallbackHooks {
  /** Called with true when `injectHybrid` starts and false when it settles. */
  onHybridInFlight?: (inFlight: boolean) => void
}

/**
 * First-prompt / rehydrate / event bounded retrieval: races hybrid against a
 * soft deadline and serves BM25 when missed or hybrid throws, while returning
 * handles to any in-flight losing leg so the caller can wait cleanly before exit.
 */
export async function injectForHook<O, R>(
  plur: Injectable<O, R>,
  task: string,
  opts: O,
  deadlineMs?: number,
  hooks?: HookInjectCallbacks,
): Promise<InjectOutcome<R> & { hybrid: Promise<unknown> | null; pending: Promise<unknown> | null }> {
  let hybrid: Promise<unknown> | null = null
  let fallback: Promise<unknown> | null = null
  const tracked: Injectable<O, R> = {
    inject: (t, o) => {
      const p = plur.inject(t, o)
      fallback = p.catch(() => undefined)
      return p
    },
    injectHybrid: (t, o) => {
      const p = plur.injectHybrid(t, o)
      hooks?.onHybridInFlight?.(true)
      hybrid = p.catch(() => undefined).finally(() => { hooks?.onHybridInFlight?.(false) })
      return p
    },
  }
  const outcome = await injectWithFallback(tracked, task, opts, deadlineMs, hooks)
  const pending = outcome.mode === 'bm25' ? hybrid : fallback
  return { ...outcome, hybrid, pending }
}

/**
 * Before force-exiting past a missed hybrid deadline, how long to wait for the
 * abandoned search to settle (ms).
 */
export const ABANDONED_HYBRID_WAIT_MS = 5_000

/** Resolve true when `p` settles, or false after `ms`, whichever comes first. */
export function settleWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  return withDeadline(p.then(() => true, () => true), Math.max(0, ms)).then(r => r === true)
}

/** Extract the task description for a Claude Code `--event` payload. */
export function extractEventTask(input: Record<string, unknown>, event: string): string {
  const toolInput = input.tool_input as Record<string, unknown> | undefined
  switch (event) {
    case 'plan_mode':
      return (input.prompt as string) || 'implementation planning and architecture'
    case 'skill': {
      const skillName = String(toolInput?.skill ?? input.tool_name ?? '')
      return skillName ? `skill: ${skillName}` : 'skill invocation'
    }
    case 'agent': {
      const agentType = String(toolInput?.subagent_type ?? toolInput?.description ?? '')
      const agentPrompt = String(toolInput?.prompt ?? '').slice(0, 200)
      return agentType ? `agent: ${agentType} ${agentPrompt}` : agentPrompt || 'agent task'
    }
    case 'subagent': {
      const desc = String(toolInput?.description ?? input.agent_type ?? input.agent_name ?? '')
      return desc ? `subagent: ${desc}` : 'subagent task'
    }
    default:
      return ''
  }
}

/**
 * Strip the synthetic event label prefix ("skill:", "agent:", "subagent:")
 * before passing an event task to retrieval so the prefix word never pollutes
 * BM25 or semantic ranking (#2030).
 */
export function eventSearchQuery(task: string): string {
  return task.replace(/^(?:skill|agent|subagent):\s*/i, '').trim() || task
}

/** The agent a hook payload names, for agent-scoped memory isolation. */
export function hookAgent(input: Record<string, unknown>): { requester?: { agent: string } } {
  const agent = typeof input.agent_type === 'string' ? input.agent_type.trim() : ''
  return agent ? { requester: { agent } } : {}
}

/**
 * W5: session context to extend a vague prompt or event label with. Never throws.
 */
export function hookQueryContext(
  plur: Plur,
  input: Record<string, unknown>,
  task: string,
  isEvent: boolean,
  scope: string | undefined,
  dir: string,
): string[] {
  try {
    const minTerms = plur.injectionSettings().query_min_terms
    if (!isEvent && !isEventLabel(task) && contentWordCount(task) >= minTerms) return []
    const q = buildHookQueryContext({
      prompt: task,
      isEvent,
      sessionTask: readSessionTask(input.session_id),
      scope,
      branch: readGitBranch(dir),
      turns: readLastUserTurns(input.transcript_path, 2),
      minTerms,
    })
    return q.extended ? q.context : []
  } catch {
    return []
  }
}
