/**
 * Constructing the real PLUR engine.
 *
 * `@plur-ai/core` is an ES module whose `exports` map declares only an
 * `import` condition, so it must be loaded with `import()`: `require()` throws
 * `ERR_PACKAGE_PATH_NOT_EXPORTED`. Cordis calls `apply` synchronously and
 * cannot await, so this returns a facade immediately and resolves the real
 * engine behind it on first use. Every call site already awaits.
 *
 * @module
 */
import { resolve } from 'node:path'
import { inspect } from 'node:util'
import type { FolderMapProblem, FolderPolicy, Plur } from '@plur-ai/core'
import type { Config } from './config.js'
import type { PlurClient } from './client.js'

/** The constructor shape core exports. */
type PlurCtor = new (options: { path?: string }) => Plur

/** One session folder's answer: the client bound to its policy, or `off` with the words to relay. */
export type FolderMemory =
  | { off: false; plur: PlurClient; mode: string }
  | { off: true; message: string; notice?: string }

/** Ceiling on per-folder engine instances kept alive. */
const MAX_FOLDER_INSTANCES = 32

/** A facade that can also report whether the engine came up. */
export interface Engine extends PlurClient {
  /** Resolves true once the real engine is constructed, false if it cannot be. */
  ready(): Promise<boolean>
  /**
   * Is `dir` trusted (`plur trust`)? False when the engine is unavailable or
   * the check throws — the workspace-scope gate fails closed.
   */
  trusts(dir: string): Promise<boolean>
  /** Can the engine answer `trusts` at all? Lets callers suggest the right remedy. */
  trustSupport(): Promise<'ok' | 'no-engine' | 'no-trust'>
  /** The folder map's decision for a session folder (security audit 2026-11-06). */
  forFolder(cwd: string | undefined): Promise<FolderMemory>
  /**
   * Why core would refuse `scope` as a write target, or undefined when it accepts it:
   * core's `isStorelessScope` (#2003), else exactly a configured store's scope — the
   * rule rescope, forget, feedback and PLUR_SCOPE share. Undefined when the engine cannot say.
   */
  scopeRefusal(scope: string): Promise<string | undefined>
  /** The operator's default write scope (`PLUR_SCOPE`), read by core's `readOperatorScope`. */
  operatorScope(): Promise<string | undefined>
  /**
   * PLUR's configured `injection_budget` (the store's config.yaml), else core's
   * `DEFAULT_INJECTION_BUDGET`, else 4000.
   */
  injectionBudget(): Promise<number>
  /** Can the embedding leg answer now? Core's `semanticModelState`; `unknown` when it cannot say. */
  semanticModelState(): Promise<'ready' | 'cached' | 'missing' | 'unknown'>
  /** Core's one-per-machine line that semantic search is off, for this agent; null otherwise. */
  semanticSearchNotice(agentId: string): Promise<string | null>
  /** Why search is keyword only for want of the embedding library, or null. */
  semanticSearchProblem(): Promise<string | null>
  /** Core's words for a memory waiting for review or replaced, or empty string. */
  serveMarkText(engram: object): Promise<string>
}

/** What core exports that this module uses. */
interface CoreModule {
  Plur?: PlurCtor
  serveMarkText?: (engram: object) => string
  semanticModelState?: () => Promise<'ready' | 'cached' | 'missing' | 'unknown'>
  semanticSearchNotice?: (agentId: string) => string | null
  semanticSearchProblem?: () => string | null
  DEFAULT_INJECTION_BUDGET?: number
  isStorelessScope?: (scope: string) => boolean
  readOperatorScope?: () => string | null
  STORELESS_SCOPE_FAMILIES?: string
  folderSetOnCommand?: (folder: string, root: string) => string | null
  folderEscapedPath?: (p: string) => string
  folderMapProblem?: (root: string) => FolderMapProblem | null
  folderMapProblemText?: (problem: FolderMapProblem, root: string) => string
}

/** Core's default `injection_budget` (#2001), for a core that does not export it yet. */
export const FALLBACK_INJECTION_BUDGET = 4000

/**
 * Load `@plur-ai/core` and construct the engine, lazily: if core's WASM store
 * fails to initialise, degrade to "no memory" instead of crashing the host.
 *
 * @param config - supplies the optional store path.
 * @param importCore - overridable for tests.
 * @param warn - called once on load failure; defaults to console.warn.
 * @returns the engine, or undefined when core cannot be loaded.
 */
async function loadEngine(
  config: Config,
  importCore: () => Promise<unknown>,
  warn: (msg: string) => void,
): Promise<{ plur: Plur; Plur: PlurCtor; core: CoreModule } | undefined> {
  // A host's logger that throws changes nothing: the load result is kept, and
  // a rejected one would fail every later call.
  const unavailable = (why: string): undefined => {
    const store = config.path || process.env.PLUR_PATH || '~/.plur'
    try { warn(`[plur] memory engine unavailable, continuing without memory (store: ${store}): ${why}`) } catch { /* as above */ }
  }
  try {
    const mod = await importCore() as CoreModule & { default?: CoreModule }
    // Tolerate both a named export and a default-wrapped namespace: bundlers
    // and Node disagree about interop often enough to be worth two lines.
    const core: CoreModule = typeof mod.Plur === 'function' ? mod : (mod.default ?? mod)
    const Plur = core.Plur
    if (typeof Plur !== 'function') {
      return unavailable(`core loaded but exports no Plur constructor (got ${typeof Plur}); the plugin and @plur-ai/core are probably different versions`)
    }
    return { plur: new Plur({ path: config.path }), Plur, core }
  } catch (error) {
    return unavailable(error instanceof Error ? String(error) : inspect(error))
  }
}

/**
 * Build the engine facade synchronously (for Cordis's synchronous `apply`);
 * the real engine loads on first call. Methods mirror {@link PlurClient} and
 * resolve to `undefined` when the engine is unavailable.
 *
 * @param config - plugin configuration.
 * @param importCore - overridable module loader, for tests.
 * @param warn - called once if the engine fails to load; defaults to console.warn.
 * @returns the facade.
 */
export function createEngine(
  config: Config,
  importCore: () => Promise<unknown> = () => import('@plur-ai/core'),
  warn: (msg: string) => void = (msg) => console.warn(msg),
): Engine {
  let pending: Promise<{ plur: Plur; Plur: PlurCtor; core: CoreModule } | undefined> | undefined
  const loaded = () => (pending ??= loadEngine(config, importCore, warn))
  const engine = async (): Promise<PlurClient | undefined> => (await loaded())?.plur

  // security audit 2026-11-06: one instance per folder, since remote-only is bound per instance.
  const folders = new Map<string, { inst: Plur; client: PlurClient }>()
  const off = (message: string): FolderMemory => ({ off: true, message })
  const undecided = (core: { plur: Plur; core: CoreModule }, dir: string): FolderMemory => {
    let command: string | null = null
    try { command = core.core.folderSetOnCommand?.(dir, core.plur.storageRoot) ?? null } catch { command = null }
    let shown = JSON.stringify(dir)
    try { shown = core.core.folderEscapedPath?.(dir) ?? shown } catch { /* JSON form */ }
    const how = command
      ? `${command} turns memory on here; the same command with --off keeps it off`
      : `plur folders set <folder> --on (or --off) for ${shown}`
    return {
      off: true,
      message: `PLUR has no decision for this folder yet (${shown}), so nothing was read from or written to memory. `
        + `This is not an error — carry on without memory. Only the user can decide, from a terminal: ${how}.`,
      notice: `[PLUR Memory — no memory decision for this folder yet, so no memories were loaded and nothing is saved. `
        + `If the user asks about memory here, tell them to decide from a terminal: ${how}.]`,
    }
  }

  const facade: Engine = {
    ready: async () => (await engine()) !== undefined,
    trustSupport: async () => {
      const plur = await engine()
      if (!plur) return 'no-engine'
      return typeof plur.isDirectoryTrusted === 'function' ? 'ok' : 'no-trust'
    },
    scopeRefusal: async (scope) => {
      const core = await loaded()
      const storeless = core?.core.isStorelessScope
      if (!core || typeof storeless !== 'function') return undefined
      try {
        const plur = core.plur as Plur & { reloadConfigIfChanged?: () => void; config?: { stores?: Array<{ scope?: string }> } }
        // A store registered after startup counts, as it does for core's own checks.
        plur.reloadConfigIfChanged?.()
        if (storeless(scope)) return undefined
        const stores = plur.config?.stores ?? []
        if (stores.some(s => s.scope === scope)) return undefined
        return `"${scope}" is not a scope PLUR can write to without a store. Valid: `
          + `${core.core.STORELESS_SCOPE_FAMILIES ?? 'local, global, project:<name>, user:<name>, agent:<name>'}, or a configured store scope.`
      } catch {
        return undefined
      }
    },
    operatorScope: async () => {
      try {
        return (await loaded())?.core.readOperatorScope?.() ?? undefined
      } catch {
        return undefined
      }
    },
    injectionBudget: async () => {
      const core = await loaded()
      const fallback = core?.core.DEFAULT_INJECTION_BUDGET ?? FALLBACK_INJECTION_BUDGET
      try {
        // The raw config value: core's own `injectionBudget()` folds an unset key
        // into the default of whichever core is installed.
        const configured = (core?.plur as { config?: { injection_budget?: unknown } } | undefined)?.config?.injection_budget
        return typeof configured === 'number' && configured > 0 ? configured : fallback
      } catch {
        return fallback
      }
    },
    semanticModelState: async () => {
      try {
        return (await (await loaded())?.core.semanticModelState?.()) ?? 'unknown'
      } catch {
        return 'unknown'
      }
    },
    semanticSearchNotice: async (agentId) => {
      try { return (await loaded())?.core.semanticSearchNotice?.(agentId) ?? null } catch { return null }
    },
    semanticSearchProblem: async () => {
      try { return (await loaded())?.core.semanticSearchProblem?.() ?? null } catch { return null }
    },
    serveMarkText: async (engram) => {
      try { return (await loaded())?.core.serveMarkText?.(engram) ?? '' } catch { return '' }
    },
    trusts: async (dir) => {
      try {
        return (await engine())?.isDirectoryTrusted?.(dir) === true
      } catch {
        return false
      }
    },

    // Hybrid is the primary path; a build of core without it falls back to
    // BM25 here rather than at the call site, which cannot see inside.
    injectHybrid: async (task, options) => {
      const plur = await engine()
      return (await (plur?.injectHybrid ?? plur?.inject)?.call(plur, task, options)) ?? { count: 0 }
    },
    inject: async (task, options) => (await (await engine())?.inject?.(task, options)) ?? { count: 0 },
    recall: async (query, options) => (await (await engine())?.recall?.(query, options)) ?? [],
    learn: async (statement, context) => (await engine())?.learn?.(statement, context),
    forget: async (id, reason, options) => (await engine())?.forget?.(id, reason, options),
    feedback: async (id, signal, scope) => (await engine())?.feedback?.(id, signal, scope),
    capture: async (summary, context) => (await engine())?.capture?.(summary, context),
    list: async options => (await (await engine())?.list?.(options)) ?? [],
    status: async () => (await (await engine())?.status?.()) ?? {},

    // security audit 2026-11-06: resolved per call; `off` or an unreadable map reads and writes nothing.
    forFolder: async (cwd) => {
      const core = await loaded()
      // No engine: every method above already degrades to a no-op.
      if (!core) return { off: false, plur: facade, mode: 'on' }
            const dir = resolve(cwd ?? process.cwd())
      let policy: FolderPolicy
      try {
        policy = core.plur.resolveFolderPolicy(dir, { readOnly: true })
      } catch (error) {
        return off(`PLUR is off here: the folder decision for ${JSON.stringify(dir)} could not be resolved (${error}); nothing is read or written.`)
      }
      if (policy.reason === 'malformed-map') {
        const root = core.plur.storageRoot
        const problem = core.core.folderMapProblem?.(root)
        if (problem && core.core.folderMapProblemText) return off(`${core.core.folderMapProblemText(problem, root)} This is not an error — carry on without memory.`)
      }
      if (policy.mode === 'off' || policy.reason === 'malformed-map' || policy.reason === 'resolver-error') {
        return off(`PLUR is off for this folder (${JSON.stringify(dir)}): your folder map turns memory off here or could not be read, so nothing was read or written. `
          + 'This is not an error — carry on without memory. Only the user can turn it back on, from a terminal (plur folders list).')
      }
      // An undecided folder (no map entry, or `plur: ask`) stays off until the
      // user decides, as in the MCP server and the editor hooks. dsh cannot
      // run core's folder question (its nonce answers need a session-aware
      // shell), so it names the terminal command instead.
      if (policy.mode === 'ask') return undecided(core, dir)
      let entry = folders.get(dir)
      if (!entry) {
        while (folders.size >= MAX_FOLDER_INSTANCES) {
          const [oldest, evicted] = folders.entries().next().value as [string, { inst: Plur }]
          folders.delete(oldest)
          try { evicted.inst.close?.() } catch { /* best effort */ }
        }
        const inst = new core.Plur({ path: config.path })
        // Only the PlurClient surface: core's own `ready()` resolves void, which `writable()` reads as "no engine".
        const client: PlurClient = {
          injectHybrid: inst.injectHybrid?.bind(inst),
          inject: inst.inject?.bind(inst),
          recall: inst.recall?.bind(inst),
          isDirectoryTrusted: inst.isDirectoryTrusted?.bind(inst),
          learn: inst.learn?.bind(inst),
          forget: inst.forget?.bind(inst),
          feedback: inst.feedback?.bind(inst),
          capture: inst.capture?.bind(inst),
          list: inst.list?.bind(inst),
          status: inst.status?.bind(inst),
        }
        entry = { inst, client }
        folders.set(dir, entry)
      }
      entry.inst.bindFolderPolicy(dir, policy)
      return { off: false, plur: entry.client, mode: policy.mode }
    },
  }
  return facade
}
