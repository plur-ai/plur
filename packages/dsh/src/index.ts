/**
 * PLUR memory for DeepSeek Harness. Engrams reach the model through a
 * `ctx.systemPrompt` section re-rendered on every assembly, NOT an appended
 * `user/message`: dsh keeps injected user messages in history verbatim, so tail
 * injection would accrete a block every step (`form: 'snapshot'` does not
 * prevent this). Do not "simplify" this into appending to
 * `PreStepDecision.messages`. See docs/specs/2026-08-14-dsh-plugin-design.md §1.
 *
 * @module @plur-ai/dsh
 */
import type { Context } from '@deepseek-ai/cordis'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
// Side-effect type imports. Each of these packages augments Cordis's Context and
// Events via `declare module '@deepseek-ai/cordis'`, which is how `ctx.systemPrompt`,
// `ctx.tools`, and the `agent/*` event names become typed here.
import '@deepseek-ai/dsh-agent'
import '@deepseek-ai/dsh-system-prompt'
import '@deepseek-ai/dsh-tools'
import type { MemoryFor, PlurClient } from './client.js'
import { registerCapture } from './capture.js'
import { registerCommands } from './commands.js'
import { Config } from './config.js'
import { createCounters } from './counters.js'
import { createWriteQueue, guard, WRITE_HARD_CAP_MS } from './guard.js'
import { registerLearning } from './learn.js'
import { constraintsWithheld, createMemoryCache, renderBlock } from './memory-section.js'
import { createRefreshPolicy } from './refresh.js'
import { createScopeResolver, readScope } from './scope.js'
import { dshHome, settingsFallback } from './settings.js'
import { firstTurnMode } from './first-turn.js'
import { recallQueryFrom, type LogEvent } from './session-log.js'
import { trustedWorkspaceScope, trustRemedy, type TrustSupport } from './workspace-scope.js'
import { registerSkills } from './skills.js'
import { createEngine, FALLBACK_INJECTION_BUDGET } from './engine.js'
import { createViewer } from './viewer.js'
import { registerTools } from './tools.js'

export { Config }
export type { PlurClient }

/** Cordis plugin name, used by loader diagnostics and as the context source tag. */
export const name = 'plur'

/** Services this plugin needs before it activates. */
export const inject = ['systemPrompt', 'tools']

/** Kept in step with package.json by scripts/release.sh --dsh. */
export const VERSION = '0.24.1'

/**
 * Section order. The convention in dsh is -100 harness identity, 0 deployment
 * persona, 100-199 tool guidance. Memory sits with tool guidance: it is
 * operating context, not a competing persona.
 */
const SECTION_ORDER = 120

/** The memory section's name in the system prompt. */
const SECTION_NAME = 'plur:memory'

/** The slice of the prompt waterfall's presentation this plugin rewrites. */
interface Presentation {
  sections: Array<{ name?: string; text?: string }>
}

/** The newest turn number in an agent's log, for the recall query. */
function currentTurn(agent: AgentLike | undefined): number {
  const events = agent?.session?.events
  if (!Array.isArray(events)) return 0
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i] as { type?: string; data?: { turn?: unknown } } | null
    if (event?.type === 'turn/start' && typeof event.data?.turn === 'number') return event.data.turn
  }
  return 0
}

/**
 * Ceiling on tracked live agents.
 *
 * Per-agent state is normally reclaimed on `agent/disposed`, but a host that
 * drops sessions on disconnect or crash may never emit it. Without a cap, a
 * long-lived server accumulates cached blocks for dead sessions forever.
 * Evicting the oldest is safe: the state is a cache, and a still-live agent
 * simply repopulates it on its next step.
 */
const MAX_TRACKED_AGENTS = 512

/**
 * An optional host service, read without declaring it: Cordis throws on reading an
 * undeclared service through the property proxy, so this goes through `ctx.get`.
 */
function optionalService<T = unknown>(ctx: Context, name: string): T | undefined {
  try {
    const get = (ctx as unknown as { get?: (n: string) => unknown }).get
    return typeof get === 'function' ? get.call(ctx, name) as T | undefined : undefined
  } catch {
    return undefined
  }
}

/** Warn through the host's logger, so the host decides where it goes; the console without one. */
function hostWarn(ctx: Context, message: string): void {
  try {
    (ctx as unknown as { logger: (name: string) => { warn: (m: string) => void } }).logger('plur').warn(message)
  } catch {
    console.warn(message)
  }
}

/** Live per-agent state, disposed with the agent. */
interface AgentState {
  /** Monotonic refresh counter; a completed refresh writes only if it is still the latest. */
  generation: number
  /** True while a refresh is in flight, so a wedged store cannot pile up work. */
  refreshing: boolean
  /** Set at the agent's first prompt assembly: only that one may wait for recall. */
  assembled: boolean
  /** The first assembly's recall while it runs: an overlapping first assembly waits for it too. */
  firstRecall?: Promise<void>
}

/**
 * The structural slice of a live dsh Agent this plugin reads.
 *
 * Deliberately structural rather than importing `Agent`: the concrete type is
 * large and moving fast on a pre-1.0 dependency, and everything here needs is
 * the id, the event log, and the workspace directory.
 */
interface AgentLike {
  readonly id?: string
  readonly session?: {
    readonly events?: readonly LogEvent[]
    readonly header?: { readonly cwd?: string }
  }
}

/**
 * Mount the plugin.
 *
 * @param ctx - the Cordis context to register against.
 * @param config - validated plugin configuration.
 * @param injected - test seam for the PLUR client. Production passes nothing and
 *   the engine is constructed from config.
 */
export function apply(ctx: Context, rowConfig: Config, injected?: PlurClient): void {
  // `scope` and `path` fall back to $DSH_HOME/settings.yaml, the
  // settings.yaml.imported copy dsh 0.2.x leaves behind, then PLUR_SCOPE /
  // PLUR_PATH (#2002). Before the engine: `path` picks the store.
  const { config, sources } = settingsFallback(rowConfig, { home: dshHome(optionalService<{ home?: string }>(ctx, 'profileContext')?.home) })
  // Cordis calls apply(ctx, config) with two arguments, so the third parameter
  // is a TEST seam only. In production the engine must be constructed here, or
  // every surface would register and then silently recall nothing.
  const plur = injected ?? createEngine(config, undefined, msg => hostWarn(ctx, msg))
  const firstTurn = () => firstTurnMode(config.injectionFirstTurn, {
    headless: optionalService(ctx, 'headlessStartup') !== undefined,
    stdinIsTTY: process.stdin?.isTTY === true,
  })
  const counters = createCounters()
  const cache = createMemoryCache()
  const refresh = createRefreshPolicy({ refreshIntervalMs: config.refreshIntervalMs })
  // The REAL workspace reader, not a stub: without it every session on a
  // multi-session host collapses onto the configured default scope, ignoring
  // each workspace's own .plur.yaml. A workspace scope is adopted only from a
  // `plur trust`ed directory, and `scope: global` never (see workspace-scope.ts).
  const trusts = async (dir: string): Promise<boolean> => {
    const p = plur as PlurClient & { trusts?: (d: string) => Promise<boolean> }
    if (typeof p.trusts === 'function') return p.trusts(dir)
    return p.isDirectoryTrusted?.(dir) === true
  }
  const scopes = createScopeResolver(config, trustedWorkspaceScope(trusts, msg => console.warn(msg), async (dir) => {
    const p = plur as PlurClient & { trustSupport?: () => Promise<TrustSupport> }
    const support: TrustSupport = typeof p.trustSupport === 'function'
      ? await p.trustSupport()
      : typeof p.isDirectoryTrusted === 'function' ? 'ok' : 'no-trust'
    return trustRemedy(dir, support, config.path)
  }), {
    // One scope-name rule with core (#2003): isStorelessScope or a configured store.
    refusal: async (scope) => {
      const p = plur as PlurClient & { scopeRefusal?: (s: string) => Promise<string | undefined> }
      return typeof p.scopeRefusal === 'function' ? p.scopeRefusal(scope) : undefined
    },
    // PLUR_SCOPE as core reads it, ranked as core ranks it.
    operator: async () => {
      const p = plur as PlurClient & { operatorScope?: () => Promise<string | undefined> }
      return typeof p.operatorScope === 'function' ? p.operatorScope() : undefined
    },
    warn: msg => console.warn(msg),
  })
  const live = new Map<string, AgentState>()
  /** User messages claimed for an agent's next step, before they reach its session log. */
  const claimed = new Map<string, unknown[]>()
  /**
   * Disposed agent OBJECTS: a late assembly for one must not start a fresh
   * first-turn recall. Keyed by object, not id: a host may start a new agent
   * under a disposed id, and that agent's first prompt needs its memory (4-F2).
   */
  const disposed = new WeakSet<object>()
  // ONE queue for the plugin's ENGRAM WRITES (learn, capture, tools), so OUR
  // writes do not interleave; store correctness is core's `_withStoreLock`.
  // `refreshBlock`'s per-turn `injectHybrid` (also a write) stays outside it,
  // so a slow store cannot stall the next turn's recall. A write keeps its slot
  // past the soft `timeoutMs` until it settles or the hard cap elapses
  // (guard.ts WRITE_HARD_CAP_MS).
  const queue = createWriteQueue({
    hardCapMs: Math.max(WRITE_HARD_CAP_MS, config.timeoutMs),
    onRelease: (ms) => {
      counters.bump('errors_swallowed')
      console.warn(
        `[plur] a memory write was still running after ${ms}ms; the write queue moved on without it. ` +
        'Later writes may now overlap it (core\'s store lock still guards the file).',
      )
    },
  })
  const onError = () => counters.bump('errors_swallowed')

  /**
   * Resolve the scope of whichever session is calling.
   *
   * Tools receive the calling `agent` on their execution context; the
   * `session/event` paths receive the session. Both carry an id and a cwd,
   * which is all the resolver needs. Falling back to a single shared id here
   * would collapse every concurrent session onto one scope — the cross-project
   * leak this indirection exists to prevent.
   */
  const resolveScope = (caller?: {
    id?: string
    session?: { header?: { cwd?: string } }
    header?: { cwd?: string }
  }): Promise<string> => {
    const cwd = caller?.session?.header?.cwd ?? caller?.header?.cwd
    return scopes.resolve(caller?.id ?? `anon:${cwd ?? 'none'}`, cwd)
  }

  // security audit 2026-11-06: the folder map decides per session cwd; an injected client without forFolder is used as given.
  const memoryFor: MemoryFor = async (caller) => {
    const cwd = caller?.session?.header?.cwd ?? caller?.header?.cwd
    const p = plur as PlurClient & { forFolder?: (cwd: string | undefined) => Promise<Awaited<ReturnType<MemoryFor>>> }
    return typeof p.forFolder === 'function' ? p.forFolder(cwd) : { off: false, plur }
  }

  registerTools(ctx, { config, counters, resolveScope, queue, memoryFor })
  registerLearning(ctx, { config, counters, resolveScope, queue, memoryFor })
  registerCapture(ctx, { config, counters, resolveScope, queue, memoryFor })
  // Skills and commands are OPTIONAL surfaces, so they mount in their own
  // scoped fibers via ctx.inject() rather than joining this plugin's `inject`
  // list. Two reasons. Cordis throws on merely READING `ctx.skills` when
  // `skills` is not declared — a `typeof ctx.skills?.register` guard never
  // runs, because the property ACCESS throws first, which would take the whole
  // dsh boot down. And making them hard requirements would stop memory working
  // at all on a minimal profile that composes no skill or command registry.
  const viewer = createViewer(plur)
  // ctx.effect() is Cordis's disposal seam — there is no 'dispose' event. The
  // returned teardown runs when this plugin's fiber goes away, so unloading
  // PLUR also releases the viewer's port.
  ctx.effect(() => () => { void viewer.dispose() }, 'plur-viewer')

  // ONE section, registered once on the plugin's own context, keyed by the
  // agent the host passes for each assembly. This is verbatim the pattern
  // @deepseek-ai/dsh-plan-mode uses (`text: (context) => context.agent ...`),
  // including its explicit no-agent guard.
  //
  // One section PER AGENT under the same name does not work: registering the
  // duplicate throws by contract. `agent.ctx` is not the answer either: reading
  // `agent.ctx.systemPrompt` throws "cannot get property without inject" on a
  // scope that did not declare it.
  if (config.injectionMode !== 'off') {
    // Contained: this runs at mount, so a host whose section API has moved
    // would otherwise take the whole plugin — and the boot — down with it.
    try {
      const disposeSection = ctx.systemPrompt.section({
        name: SECTION_NAME,
        order: SECTION_ORDER,
      // Synchronous and cache-only, so prompt assembly can never wait on, or
      // be broken by, the memory store. A diagnostic assembly carries no
      // agent; render nothing rather than somebody's memory.
        text: context => {
          const agentId = context?.agent?.id
          return agentId === undefined ? '' : cache.read(agentId)
        },
      })
      ctx.effect(() => () => { try { disposeSection() } catch { onError() } }, 'plur-section')
    } catch {
      onError()
    }
  }

  ctx.inject(['skills'], scoped => { registerSkills(scoped) })
  ctx.inject(['commands'], scoped => { registerCommands(scoped, {
    config, counters, viewer, sources, firstTurn,
    semanticSearchProblem: async () => (plur as PlurClient & { semanticSearchProblem?: () => Promise<string | null> }).semanticSearchProblem?.() ?? null,
  }) })

  if (config.injectionMode !== 'off') {
    ctx.on('agent/pre-step', async ({ agent, messages, turn, step, signal }, next): Promise<PreStepDecision> => {
      const decision = await next()
      const agentId = (agent as { id?: string } | undefined)?.id
      if (agentId === undefined) return decision
      // `decision` is whatever the REST of the plugin chain returned — we
      // register with { prepend: true }, so a neighbour with one path that
      // forgets to return hands back undefined. Cordis's waterfall has no
      // containment, so an unguarded `.kind` here becomes a PLUR-branded crash
      // in someone else's plugin's name.
      if (decision?.kind === 'reject') return decision
      if (signal?.aborted === true) return decision

      const state = trackAgent(agentId)
      // The step's messages are now in the decision; drop the claimed copies.
      claimed.delete(agentId)
      // An in-flight refresh means the store is slower than the user is typing.
      // Skipping is right: guard() times a call out but cannot CANCEL the work
      // behind it, so launching another would pile real work up in the host.
      if (state && !state.refreshing && refresh.shouldRefresh(agentId, step)) {
        refresh.markRefreshed(agentId)
        counters.bump('refresh_attempted')
        state.refreshing = true
        const generation = ++state.generation
        // Deliberately not awaited: a slow or wedged store must not stall the
        // turn. This turn renders whatever is cached; the next one sees the update.
        // The step's own messages when the rest of the chain handed back none (#1821).
        void refreshBlock(agentId, agent as AgentLike, turn, decision?.messages?.length ? decision.messages : messages ?? [], generation)
      }

      // Returned UNCHANGED. Injection happens through the prompt section.
      return decision
    }, { prepend: true })
  }

  if (config.injectionMode !== 'off') {
    // The FIRST assembly of an agent may wait for recall (#2002). dsh assembles
    // the prompt BEFORE `agent/pre-step` (dsh-agent-loop preStep()), so a
    // refresh started there lands from the second assembly — and a headless
    // one-turn run with no tool call has only one. The prompt's own async
    // waterfall is the one place before that first request where waiting can
    // change it. Bounded by timeoutMs: refreshBlock's whole body is guarded.
    ctx.on('agent/inbox/claimed', (payload: { agent?: { id?: string }; message?: unknown }) => {
      const agentId = payload?.agent?.id
      if (agentId === undefined || payload?.message === undefined) return
      claimed.set(agentId, [...(claimed.get(agentId) ?? []), payload.message].slice(-8))
    })
    // Typed structurally: 0.1.x passes a PromptAssembly, 0.2.x a PromptPresentation.
    ctx.on('system-prompt/assemble' as never, (async (_assembly: Presentation, context: { agent?: AgentLike } | undefined, next: () => Promise<Presentation>) => {
      const result = await next()
      try {
        const agent = context?.agent
        const agentId = agent?.id
        if (agentId === undefined || !Array.isArray(result?.sections)) return result
        if (disposed.has(agent as object) || firstTurn() !== 'wait') return result
        const existing = live.get(agentId)
        if (existing?.assembled === true) {
          // Another first assembly of this agent is still waiting (4-F3): wait for the same recall.
          if (!existing.firstRecall) return result
          await existing.firstRecall
        } else {
          const state = trackAgent(agentId)
          state.assembled = true
          counters.bump('refresh_attempted')
          const generation = ++state.generation
          state.firstRecall = refreshBlock(agentId, agent, currentTurn(agent), claimed.get(agentId) ?? [], generation, true)
          try { await state.firstRecall } finally { state.firstRecall = undefined }
        }
        const text = cache.read(agentId)
        return { ...result, sections: result.sections.map(section => section?.name === SECTION_NAME ? { ...section, text } : section) }
      } catch {
        onError()
        return result
      }
    }) as never)
  }

  // The payload is `{ agent }`, NOT the agent.
  ctx.on('agent/disposed', (payload: { agent?: { id?: string } }) => {
    const agentId = payload?.agent?.id
    if (agentId === undefined) return
    releaseAgent(agentId)
    if (typeof payload.agent === 'object' && payload.agent !== null) disposed.add(payload.agent)
  })

  /**
   * The block's token ceiling: an explicit operator `injectionBudget`, else PLUR's
   * own `injection_budget` (#2001/#2002), else core's default.
   */
  async function budgetFor(): Promise<number> {
    if (config.injectionBudget !== undefined) return config.injectionBudget
    const p = plur as PlurClient & { injectionBudget?: () => Promise<number> }
    if (typeof p.injectionBudget !== 'function') return FALLBACK_INJECTION_BUDGET
    const budget = await p.injectionBudget()
    return typeof budget === 'number' && budget > 0 ? budget : FALLBACK_INJECTION_BUDGET
  }

  /** Core's one-per-machine line that semantic search is off, when it is this agent's to carry. */
  async function semanticNotice(agentId: string): Promise<string | null> {
    return (plur as PlurClient & { semanticSearchNotice?: (id: string) => Promise<string | null> }).semanticSearchNotice?.(agentId) ?? null
  }

  /** True when core says the embedding model is on disk or missing but not loaded in this process. */
  async function modelNotLoaded(): Promise<boolean> {
    const p = plur as PlurClient & { semanticModelState?: () => Promise<string> }
    if (typeof p.semanticModelState !== 'function') return false
    const state = await p.semanticModelState()
    return state === 'missing' || state === 'cached'
  }

  /** Drop the oldest tracked agents once the ceiling is reached. */
  function evictIfNeeded(): void {
    while (live.size >= MAX_TRACKED_AGENTS) {
      const oldest = live.keys().next()
      if (oldest.done) return
      releaseAgent(oldest.value)
    }
  }

  /** Tear down everything held for one agent. Safe to call for an unknown id. */
  function releaseAgent(agentId: string): void {
    live.delete(agentId)
    claimed.delete(agentId)
    cache.clear(agentId)
    refresh.clear(agentId)
    scopes.clear(agentId)
  }

  /** Per-agent refresh bookkeeping. Creates it on first sight. */
  function trackAgent(agentId: string): AgentState {
    const existing = live.get(agentId)
    if (existing) return existing
    evictIfNeeded()
    const state: AgentState = { generation: 0, refreshing: false, assembled: false }
    live.set(agentId, state)
    return state
  }

  /**
   * Recompute and cache one agent's block.
   *
   * The ENTIRE body is inside `guard`, not just the store call. This function is
   * invoked with `void` from the pre-step listener, so anything that escapes it
   * becomes an unhandled promise rejection — which modern Node treats as fatal
   * and would take the user's whole agent down. Query construction reads
   * host-supplied data that can be malformed (a junk event array), so it must
   * be inside the guard too.
   */
  async function refreshBlock(
    agentId: string,
    agent: AgentLike | undefined,
    turn: number,
    proposed: readonly unknown[],
    generation: number,
    waited = false,
  ): Promise<void> {
    const block = await guard(async () => {
      const events = agent?.session?.events ?? []
      // security audit 2026-11-06: an `off` folder renders an empty block, not the cached one.
      const memory = await memoryFor(agent)
      // An undecided folder carries a one-line notice instead (no store read).
      if (memory.off) return memory.notice ?? ''
      const plur = memory.plur
      const query = recallQueryFrom(events, turn, proposed)
      if (!query) return undefined
      const scope = await scopes.resolve(agentId, agent?.session?.header?.cwd)
      // Hybrid first; fall back to BM25-only exactly as @plur-ai/mcp does, so a
      // machine without the embedder still gets memory rather than nothing.
      const where = readScope(scope, config.includeGlobal)
      // A waited first assembly does not also wait for the embedding model to
      // load: keyword search until it is loaded (core's own model state).
      const keywordOnly = waited && plur?.inject !== undefined && await modelNotLoaded()
      const injection = plur?.injectHybrid && !keywordOnly
        ? await plur.injectHybrid(query, where)
        : await plur?.inject?.(query, where)
      // By the COUNT, not by one per attempt. `/plur` exists to answer "why
      // didn't it remember that?", and a per-attempt counter would read healthy
      // even when every recall returned nothing.
      const rendered = injection?.count ?? 0
      for (let i = 0; i < rendered; i++) counters.bump('engrams_rendered')
      const semantic = await semanticNotice(agentId)
      // Rendering is INSIDE the guard: a malformed engram must not escape either.
      if (injection?.mode === 'hybrid-degraded') counters.bump('degraded_refreshes')
      const rendering = renderBlock(injection, await budgetFor())
      if (constraintsWithheld(rendering)) counters.bump('constraints_withheld')
      return [semantic, rendering].filter(Boolean).join('\n\n')
    }, { timeoutMs: config.timeoutMs, onError })

    const state = live.get(agentId)
    if (state) state.refreshing = false
    if (block === undefined) return
    // Drop a stale result. Two turns can be in flight when the first recall is
    // slow; without this the older one lands last and the model is shown memory
    // retrieved for a question the user has already moved on from.
    if (!state || state.generation !== generation) return
    counters.bump(cache.write(agentId, block) ? 'blocks_written' : 'blocks_unchanged')
  }
}
