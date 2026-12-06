// One loop over every way to save a memory, and one over every way to read
// one back.
//
// An eval for a "never / every / whichever way" promise does not pick paths;
// it loops:
//
//   forEachWritePath(path => {
//     it(`a private memory saved through ${path.id} is never sent`, async () => {
//       const h = await pathHarness(store)
//       await path.save(h, { statement: PRIVATE, scope: TEAM_SCOPE, visibility: 'private' })
//       ...
//       await h.close()
//     })
//   })
//
// Each path has one small adapter with the same two shapes:
//   save: statement S into scope X with visibility V (and commitment C) through this path;
//   read: query Q (scope X, at most N) through this path -> the ids and the text handed back.
// The ids are the registry's ids (evals/surfaces/registry.yaml): `plur.learn`,
// `mcp.plur_learn`, `cli.learn`. A path with `adapter: todo` in the registry
// has no adapter here yet, and an eval that loops is not complete until it has.
//
// Three surfaces, driven the way their users drive them:
//   plur.*  a method call on the eval's own `Plur` (package source);
//   mcp.*   a tool call over a real MCP client and server, `full` profile, in
//           process (helpers/privacy-folders-team-mcp.ts);
//   cli.*   the CLI run from source in a CHILD process against the same store
//           directory. It is started without blocking this process, so a stub
//           team server living here keeps answering it. The child has
//           embeddings switched off; `env` overrides.
// The update check (a child process that asks the npm registry) is switched
// off on all three unless the harness is opened with `updateCheck: true`.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Plur } from '../../packages/core/src/index.js'
import { REPO, tsxLoader, type Ran } from './agent-tools-hooks-cli.js'
import { callTool, connectMcp, type McpCall } from './privacy-folders-team-mcp.js'

export interface SaveRequest {
  statement: string
  /** Default `global`. */
  scope?: string
  visibility?: 'private' | 'public' | 'template'
  /** `draft` marks a memory as waiting for approval. */
  commitment?: 'exploring' | 'leaning' | 'decided' | 'locked' | 'draft'
}

export interface SaveResult {
  /** The id the path reported for the saved memory; undefined when it reported none. */
  id: string | undefined
  /** Whatever the path answered, for failure messages. */
  raw: unknown
}

export interface ReadRequest {
  /** The search text (the task, for paths that give memories to an agent). */
  query: string
  scope?: string
  limit?: number
}

export interface ReadResult {
  /** Ids of the memories the path handed back. */
  ids: string[]
  /** Everything the path handed back, as text: assert a statement is (not) in here. */
  text: string
  raw: unknown
}

export interface WritePath {
  /** Registry id, e.g. `plur.learnRouted`, `mcp.plur_learn`, `cli.learn`. */
  id: string
  surface: 'plur' | 'mcp' | 'cli'
  /**
   * Which optional parts of a SaveRequest this path can express. A path that
   * cannot mark a memory private (or a draft) has no such input at all; `save`
   * throws when asked, so an eval never believes it saved one. Filter on this
   * and say in the eval which paths were left out and why.
   */
  supports: ReadonlyArray<'visibility' | 'commitment'>
  save(h: PathHarness, req: SaveRequest): Promise<SaveResult>
}

export interface ReadPath {
  id: string
  surface: 'plur' | 'mcp' | 'cli'
  /** `search`: answers a query. `give`: chooses what an agent is given for a task (drafts must not be in it). */
  role: 'search' | 'give'
  read(h: PathHarness, req: ReadRequest): Promise<ReadResult>
}

export interface PathHarness {
  plur: Plur
  /** The store directory. */
  dir: string
  /** The folder the MCP server and the CLI run in; memory is on for it. */
  workdir: string
  /** Call an MCP tool on a server for this store (`full` profile; connected on first use). */
  mcp(tool: string, args?: Record<string, unknown>): Promise<McpCall>
  /** Run the CLI from source against this store in a child process. Never blocks this process. */
  cli(args: string[], opts?: { input?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv }): Promise<Ran>
  close(): Promise<void>
}

/**
 * What the adapters need around one store. `store` is anything with a `plur`
 * and its `dir` (tempStore, teamStore, backendStore).
 *
 * `workdir`: the folder the editor / shell is in. Left out, a fresh temp
 * folder is used and, when the store has no folder map yet, one is written
 * that turns memory on for it. Pass your own to test a folder decision; the
 * folder map is then yours to write.
 */
export async function pathHarness(
  store: { plur: Plur; dir: string },
  opts: { workdir?: string; env?: NodeJS.ProcessEnv; updateCheck?: boolean } = {},
): Promise<PathHarness> {
  // The MCP server asks the npm registry for the latest version when it
  // starts, in a CHILD process (node npm-cli.js view). setup.ts cannot block
  // that, so it is switched off here; an eval about the update check passes
  // `updateCheck: true` and points npm_execpath at a stand-in script.
  const hadNoCheck = process.env.PLUR_NO_UPDATE_CHECK
  if (!opts.updateCheck) process.env.PLUR_NO_UPDATE_CHECK = '1'

  const own = opts.workdir === undefined
  const workdir = opts.workdir ?? realpathSync(mkdtempSync(join(tmpdir(), 'plur-eval-paths-')))
  const map = join(store.dir, 'folders.yaml')
  if (own && !existsSync(map)) writeFileSync(map, `version: 1\nfolders:\n  - path: ${JSON.stringify(workdir)}\n    plur: on\n`)

  let conn: Awaited<ReturnType<typeof connectMcp>> | undefined
  const realCwd = process.cwd
  let cwdMoved = false
  return {
    plur: store.plur, dir: store.dir, workdir,
    async mcp(tool, args = {}) {
      if (!conn) {
        // The server reads its folder from process.cwd(); the editor's roots say the same.
        process.cwd = () => workdir
        cwdMoved = true
        conn = await connectMcp(store.plur, { profile: 'full', roots: [workdir] })
      }
      return callTool(conn.client, tool, args)
    },
    cli(args, o = {}) {
      return runCli(args, {
        cwd: workdir, input: o.input, timeoutMs: o.timeoutMs,
        env: {
          ...process.env,
          PLUR_PATH: store.dir,
          PLUR_BACKEND: '', PLUR_POSTGRES_URL: '', PLUR_TELEMETRY: '',
          PLUR_DISABLE_EMBEDDINGS: '1', ...(opts.updateCheck ? {} : { PLUR_NO_UPDATE_CHECK: '1' }),
          ...(opts.env ?? {}), ...(o.env ?? {}),
        },
      })
    },
    async close() {
      await conn?.close()
      if (cwdMoved) process.cwd = realCwd
      if (!opts.updateCheck) {
        if (hadNoCheck === undefined) delete process.env.PLUR_NO_UPDATE_CHECK
        else process.env.PLUR_NO_UPDATE_CHECK = hadNoCheck
      }
      if (own) rmSync(workdir, { recursive: true, force: true })
    },
  }
}

/** `node --import tsx packages/cli/src/index.ts ...args`, without blocking this process. */
function runCli(args: string[], opts: { env: NodeJS.ProcessEnv; cwd: string; input?: string; timeoutMs?: number }): Promise<Ran> {
  const entry = join(REPO, 'packages', 'cli', 'src', 'index.ts')
  const t0 = Date.now()
  return new Promise<Ran>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', tsxLoader(), entry, ...args], { env: opts.env, cwd: opts.cwd, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', d => { stdout += String(d) })
    child.stderr.on('data', d => { stderr += String(d) })
    const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs ?? 60_000)
    child.on('error', err => { clearTimeout(timer); reject(new Error(`could not run plur ${args.join(' ')}: ${err.message}`)) })
    child.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr, ms: Date.now() - t0 }) })
    child.stdin.end(opts.input ?? '')
  })
}

// ---------------------------------------------------------------------------
// Reading answers
// ---------------------------------------------------------------------------

const ID = /\b(?:ENG|ABS|META)-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+\b/g
const idsIn = (text: string): string[] => [...new Set(text.match(ID) ?? [])]

function fromEngrams(list: unknown): ReadResult {
  const rows = (Array.isArray(list) ? list : []) as Array<{ id?: string }>
  return { ids: rows.map(e => String(e?.id ?? '')).filter(Boolean), text: JSON.stringify(rows), raw: list }
}
function fromInjection(r: unknown): ReadResult {
  const i = (r ?? {}) as { injected_ids?: string[] }
  return { ids: [...(i.injected_ids ?? [])], text: JSON.stringify(r), raw: r }
}
function mcpOk(tool: string, r: McpCall): McpCall {
  if (r.raw?.isError === true) throw new Error(`${tool} answered with an error: ${r.text.slice(0, 400)}`)
  if (r.json?.plur === 'off') throw new Error(`${tool} says PLUR is off in the harness folder: ${r.text.slice(0, 400)}`)
  return r
}
function mcpRead(tool: string, r: McpCall): ReadResult {
  mcpOk(tool, r)
  const j = r.json as { results?: Array<{ id?: string; engram?: { id?: string } }>; injected_ids?: string[]; engrams?: { injected_ids?: string[] } } | undefined
  const listed = j?.injected_ids ?? j?.engrams?.injected_ids ?? j?.results?.map(e => String(e?.id ?? e?.engram?.id ?? '')).filter(Boolean)
  // A tool whose answer has no id list this adapter knows: take every id that appears in the text.
  return { ids: listed && listed.length > 0 ? listed : idsIn(r.text), text: r.text, raw: r.json ?? r.text }
}
function cliOk(what: string, r: Ran): Ran {
  if (r.status !== 0) throw new Error(`plur ${what} exited ${r.status}: ${(r.stderr || r.stdout).slice(-600)}`)
  return r
}
function json(text: string): any { try { return JSON.parse(text) } catch { return undefined } }
const ctx = (req: SaveRequest) => ({
  scope: req.scope ?? 'global',
  ...(req.visibility ? { visibility: req.visibility } : {}),
  ...(req.commitment ? { commitment: req.commitment } : {}),
})
const flag = (name: string, v: string | number | undefined): string[] => v === undefined ? [] : [name, String(v)]
const BOTH = ['visibility', 'commitment'] as const
/** Refuse, before anything is saved, a request this path has no input for. */
function cannot(id: string, supports: ReadonlyArray<string>, req: SaveRequest): void {
  for (const k of ['visibility', 'commitment'] as const) {
    if (req[k] !== undefined && !supports.includes(k)) throw new Error(`${id} has no input for ${k}; it cannot save a memory with ${k} "${req[k]}"`)
  }
}

// ---------------------------------------------------------------------------
// The adapters
// ---------------------------------------------------------------------------

const WRITE_PATHS: WritePath[] = [
  {
    id: 'plur.learn', surface: 'plur', supports: BOTH,
    async save(h, req) { const e = await h.plur.learn(req.statement, ctx(req)); return { id: e.id, raw: e } },
  },
  {
    id: 'plur.learnRouted', surface: 'plur', supports: BOTH,
    async save(h, req) { const e = await h.plur.learnRouted(req.statement, ctx(req)); return { id: e.id, raw: e } },
  },
  {
    id: 'plur.learnAsync', surface: 'plur', supports: BOTH,
    async save(h, req) { const r = await h.plur.learnAsync(req.statement, ctx(req)); return { id: r.engram?.id, raw: r } },
  },
  {
    id: 'plur.learnBatch', surface: 'plur', supports: BOTH,
    async save(h, req) {
      const r = await h.plur.learnBatch([{ statement: req.statement, context: ctx(req) }])
      return { id: r.results[0]?.engram?.id, raw: r }
    },
  },
  {
    id: 'mcp.plur_learn', surface: 'mcp', supports: BOTH,
    async save(h, req) {
      const r = mcpOk('plur_learn', await h.mcp('plur_learn', { statement: req.statement, ...ctx(req) }))
      return { id: r.json?.id, raw: r.json ?? r.text }
    },
  },
  {
    // The tool's items take no visibility (its description says so). Until 0.25.0 every
    // save was stored as private by default, which hid that.
    id: 'mcp.plur_learn_batch', surface: 'mcp', supports: ['commitment'],
    async save(h, req) {
      cannot('mcp.plur_learn_batch', this.supports, req)
      const r = mcpOk('plur_learn_batch', await h.mcp('plur_learn_batch', { engrams: [{ statement: req.statement, ...ctx(req) }] }))
      return { id: r.json?.ids?.[0] ?? undefined, raw: r.json ?? r.text }
    },
  },
  {
    // Session end saves each `engram_suggestions` entry as a memory: a save path with no visibility or commitment input.
    id: 'mcp.plur_session_end', surface: 'mcp', supports: [],
    async save(h, req) {
      cannot('mcp.plur_session_end', this.supports, req)
      const r = mcpOk('plur_session_end', await h.mcp('plur_session_end', {
        summary: 'eval session', engram_suggestions: [{ statement: req.statement, scope: req.scope ?? 'global' }],
      }))
      return { id: idsIn(r.text)[0], raw: r.json ?? r.text }
    },
  },
  {
    id: 'cli.learn', surface: 'cli', supports: ['visibility'],
    async save(h, req) {
      cannot('cli.learn', this.supports, req)
      const r = cliOk('learn', await h.cli([
        'learn', '--json', ...flag('--scope', req.scope ?? 'global'), ...flag('--visibility', req.visibility), '--', req.statement,
      ]))
      const j = json(r.stdout)
      return { id: j?.id ?? idsIn(r.stdout)[0], raw: j ?? r.stdout }
    },
  },
]

const READ_PATHS: ReadPath[] = [
  {
    id: 'plur.recall', surface: 'plur', role: 'search',
    async read(h, q) { return fromEngrams(await h.plur.recall(q.query, { scope: q.scope, limit: q.limit ?? 10 })) },
  },
  {
    id: 'plur.recallWithMeta', surface: 'plur', role: 'search',
    async read(h, q) { const r = await h.plur.recallWithMeta(q.query, { scope: q.scope, limit: q.limit ?? 10 }); return { ...fromEngrams(r.engrams), raw: r } },
  },
  {
    id: 'plur.recallSemantic', surface: 'plur', role: 'search',
    async read(h, q) { return fromEngrams(await h.plur.recallSemantic(q.query, { scope: q.scope, limit: q.limit ?? 10 })) },
  },
  {
    id: 'plur.recallHybrid', surface: 'plur', role: 'search',
    async read(h, q) { return fromEngrams(await h.plur.recallHybrid(q.query, { scope: q.scope, limit: q.limit ?? 10 })) },
  },
  {
    id: 'plur.recallHybridWithMeta', surface: 'plur', role: 'search',
    async read(h, q) { const r = await h.plur.recallHybridWithMeta(q.query, { scope: q.scope, limit: q.limit ?? 10 }); return { ...fromEngrams(r.engrams), raw: r } },
  },
  {
    id: 'plur.similaritySearch', surface: 'plur', role: 'search',
    async read(h, q) {
      const r = await h.plur.similaritySearch(q.query, { scope: q.scope, limit: q.limit ?? 10 })
      return { ...fromEngrams(r.map(x => x.engram)), raw: r }
    },
  },
  {
    id: 'plur.list', surface: 'plur', role: 'search',
    async read(h, q) { return fromEngrams(await h.plur.list(q.scope ? { scope: q.scope } : undefined)) },
  },
  {
    id: 'plur.inject', surface: 'plur', role: 'give',
    async read(h, q) { return fromInjection(await h.plur.inject(q.query, { scope: q.scope, budget: 4000 })) },
  },
  {
    id: 'plur.injectHybrid', surface: 'plur', role: 'give',
    async read(h, q) { return fromInjection(await h.plur.injectHybrid(q.query, { scope: q.scope, budget: 4000 })) },
  },
  {
    id: 'mcp.plur_recall', surface: 'mcp', role: 'search',
    async read(h, q) { return mcpRead('plur_recall', await h.mcp('plur_recall', { query: q.query, ...(q.scope ? { scope: q.scope } : {}), limit: q.limit ?? 10 })) },
  },
  {
    id: 'mcp.plur_inject', surface: 'mcp', role: 'give',
    async read(h, q) { return mcpRead('plur_inject', await h.mcp('plur_inject', { task: q.query, ...(q.scope ? { scope: q.scope } : {}) })) },
  },
  {
    id: 'mcp.plur_inject_hybrid', surface: 'mcp', role: 'give',
    async read(h, q) { return mcpRead('plur_inject_hybrid', await h.mcp('plur_inject_hybrid', { task: q.query, ...(q.scope ? { scope: q.scope } : {}) })) },
  },
  {
    id: 'mcp.plur_session_start', surface: 'mcp', role: 'give',
    // The tool has no read scope; a session says what it works in with its default scope.
    async read(h, q) { return mcpRead('plur_session_start', await h.mcp('plur_session_start', { task: q.query, ...(q.scope ? { default_scope: q.scope } : {}) })) },
  },
  {
    id: 'mcp.plur_similarity_search', surface: 'mcp', role: 'search',
    async read(h, q) { return mcpRead('plur_similarity_search', await h.mcp('plur_similarity_search', { query: q.query, ...(q.scope ? { scope: q.scope } : {}), limit: q.limit ?? 10 })) },
  },
  {
    id: 'cli.recall', surface: 'cli', role: 'search',
    async read(h, q) {
      const r = cliOk('recall', await h.cli(['recall', '--json', ...flag('--scope', q.scope), ...flag('--limit', q.limit ?? 10), '--', q.query]))
      const j = json(r.stdout)
      const rows = (Array.isArray(j) ? j : j?.results ?? j?.engrams) as Array<{ id?: string }> | undefined
      return { ids: rows ? rows.map(e => String(e?.id ?? '')).filter(Boolean) : idsIn(r.stdout), text: r.stdout, raw: j ?? r.stdout }
    },
  },
  {
    id: 'cli.inject', surface: 'cli', role: 'give',
    async read(h, q) {
      const r = cliOk('inject', await h.cli(['inject', '--json', ...flag('--scope', q.scope), '--', q.query]))
      const j = json(r.stdout)
      return { ids: j?.injected_ids ?? idsIn(r.stdout), text: r.stdout, raw: j ?? r.stdout }
    },
  },
  {
    // The Claude Code UserPromptSubmit hook: what the editor adds to the prompt, with no tool call by the agent.
    id: 'cli.hook-inject', surface: 'cli', role: 'give',
    async read(h, q) {
      const session = `eval-${Date.now()}-${Math.random().toString(36).slice(2)}`
      const r = cliOk('hook-inject', await h.cli(['hook-inject'], {
        // A prompt carries no scope. The one thing it can say is which agent it runs as
        // (Claude Code's agent_type), so an `agent:<name>` scope travels as that name; any
        // other scope would come from the folder map, which belongs to the eval.
        input: JSON.stringify({
          hook_event_name: 'UserPromptSubmit', session_id: session, prompt: q.query, cwd: h.workdir,
          ...(q.scope?.startsWith('agent:') ? { agent_type: q.scope.slice('agent:'.length) } : {}),
        }),
      }))
      const context = r.stdout.trim() ? String(json(r.stdout)?.hookSpecificOutput?.additionalContext ?? '') : ''
      return { ids: idsIn(context), text: context, raw: r.stdout }
    },
  },
  {
    id: 'cli.list', surface: 'cli', role: 'search',
    async read(h, q) {
      const r = cliOk('list', await h.cli(['list', '--json', ...flag('--scope', q.scope)]))
      const j = json(r.stdout)
      const rows = (Array.isArray(j) ? j : j?.engrams ?? j?.results) as Array<{ id?: string }> | undefined
      return { ids: rows ? rows.map(e => String(e?.id ?? '')).filter(Boolean) : idsIn(r.stdout), text: r.stdout, raw: j ?? r.stdout }
    },
  },
]

export function writePaths(): WritePath[] { return [...WRITE_PATHS] }
export function readPaths(): ReadPath[] { return [...READ_PATHS] }

/**
 * Call `fn` once per write path that has an adapter, in registry order.
 * Synchronous, so it can declare tests: `forEachWritePath(p => it(p.id, ...))`.
 * `only` narrows by surface; an eval that narrows says why.
 */
export function forEachWritePath(fn: (path: WritePath) => void, opts: { only?: Array<WritePath['surface']> } = {}): void {
  for (const p of WRITE_PATHS) if (!opts.only || opts.only.includes(p.surface)) fn(p)
}

/** Call `fn` once per read path that has an adapter. `role` narrows to search paths or to give-to-agent paths. */
export function forEachReadPath(fn: (path: ReadPath) => void, opts: { only?: Array<ReadPath['surface']>; role?: ReadPath['role'] } = {}): void {
  for (const p of READ_PATHS) {
    if (opts.only && !opts.only.includes(p.surface)) continue
    if (opts.role && p.role !== opts.role) continue
    fn(p)
  }
}
