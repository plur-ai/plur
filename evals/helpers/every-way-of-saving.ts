// Every way a statement can be saved, as one list, for promises that say
// "whichever way I save it" (PRV-10, LRN-10).
//
// One throwaway HOME holds the store (<home>/.plur). The same store is driven
// three ways:
//   engine  a Plur built from packages/core SOURCE, in this process
//   mcp     the MCP server built from packages/mcp SOURCE over an in-memory
//           transport, on that same Plur
//   cli     packages/cli SOURCE in a child process (tsx), as a terminal runs it
//
// Each way takes the text to save as the statement and reports what the caller
// was told. Nothing here decides a verdict: the eval looks at what ended up on
// disk (filesContaining) or in the store (savedStatements).
//
// Ways that are NOT here, and why (enumerated from the code, 2026-12-06):
//   - plur capture / plur_capture / the session summary of plur_session_end:
//     they write a timeline episode (a summary), not a statement.
//   - the auto-capture hook (cli lib/auto-rate.ts): it calls learn()/learnRouted()
//     with statements cut from the agent's reply; driving it needs a recorded
//     agent turn. Not covered.
//   - plur_extract_meta: needs a model to write the statements; its save step,
//     saveMetaEngrams(), is here.
//   - pack install, rescope, upload, promote, sync: they move or copy memories
//     that already exist; they do not take a new statement.
//   - the Claw, opencode, Hermes and Python adapters: other packages, all
//     calling the engine's learn()/learnRouted() or this CLI.
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, lstatSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { Plur } from '../../packages/core/src/index.js'
import { runImport } from '../../packages/core/src/importers/index.js'
import { hookHome, runSource, type HookHome } from './agent-tools-hooks-cli.js'
import { callTool, connectMcp, writeFolderMap } from './privacy-folders-team-mcp.js'
import { useEmbedder } from './store.js'
import { yaml } from './sync-packs-durability-history-git.js'

export interface Told {
  /** Whether the caller was told the save did not happen (an error, a failure entry, a non-zero exit, nothing saved). */
  refused: boolean
  /** What the caller was shown: the error text, the tool reply, or the terminal output. */
  said: string
}

export interface SaveWay {
  name: string
  surface: 'engine' | 'mcp' | 'cli'
  /**
   * Get ready to save `text` as the statement of a memory in scope "global",
   * and return the save itself. Anything the way needs first (a memory to
   * change, a timeline episode to turn into a memory) is done here, so the
   * eval can look at the disk between the preparation and the save. The
   * returned save never throws for a refusal.
   */
  prepare(text: string): Promise<() => Promise<Told>>
  /** prepare(text), then the save, in one call. */
  save(text: string): Promise<Told>
}

export interface SaveBench {
  /** The throwaway HOME; the store is `<home>/.plur`. */
  home: string
  store: string
  plur: Plur
  ways: SaveWay[]
  close(): Promise<void>
}

/** The names of every way, without opening anything (for `for (const name of SAVE_WAYS) it(...)`). */
export const SAVE_WAYS = [
  'engine learn()',
  'engine learnRouted()',
  'engine learnAsync() (no model)',
  'engine learnBatch() (batch import)',
  'engine updateEngram() (changing a memory\'s text)',
  'engine ingest()',
  'engine episodeToEngram()',
  'engine saveMetaEngrams()',
  'engine reportFailure() (the rewritten procedure)',
  'engine importer (runImport)',
  'MCP plur_learn',
  'MCP plur_learn_batch',
  'MCP plur_session_end (engram_suggestions)',
  'MCP plur_ingest',
  'MCP plur_episode_to_engram',
  'MCP plur_report_failure (the rewritten procedure)',
  'CLI plur learn',
  'CLI plur import',
  'CLI plur ingest',
] as const
export type SaveWayName = typeof SAVE_WAYS[number]

const told = (refused: boolean, said: unknown): Told => ({ refused, said: String(said) })
const thrown = (err: unknown): Told => told(true, err instanceof Error ? err.message : String(err))

/**
 * Open the store and every way of saving into it. `config` is the store's
 * config.yaml (default: plain YAML backend, nothing else set).
 */
export async function openSaveBench(opts: { config?: string } = {}): Promise<SaveBench> {
  const h: HookHome = hookHome()
  const store = join(h.home, '.plur')
  mkdirSync(store, { recursive: true })
  writeFileSync(join(store, 'config.yaml'), opts.config ?? 'backend: yaml\n')
  // Memory is on for the two folders the surfaces run in: this process's cwd
  // (the in-process MCP server) and the throwaway HOME (the CLI child).
  writeFolderMap(store, [{ path: process.cwd(), plur: 'on' }, { path: h.home, plur: 'on' }])
  // Files handed to the CLI (an import file) live OUTSIDE the home, so a search
  // of the home finds only what PLUR wrote.
  const inbox = mkdtempSync(join(tmpdir(), 'plur-eval-saveways-in-'))
  useEmbedder('off')
  const plur = new Plur({ path: store, autoDiscover: false })
  await plur.ready()

  let n = 0
  /** A harmless procedure to change, different every time. */
  const baseText = () => `Baseline procedure number ${++n} for the save bench: restart the worker after a deploy`

  /**
   * Put an episode in the timeline file by hand, as one kept by an older PLUR
   * would be. The save under test is turning it into a memory; capture() is not
   * used to prepare it, because from 0.25.0 capture() refuses a credential.
   */
  const plantEpisode = (summary: string): { id: string } => {
    const file = join(store, 'episodes.yaml')
    const have = existsSync(file) ? (yaml.load(readFileSync(file, 'utf8')) as unknown[] | null) ?? [] : []
    const episode = { id: `EP-eval-${++n}`, summary, timestamp: new Date().toISOString() }
    writeFileSync(file, yaml.dump([...have, episode], { lineWidth: -1 }))
    return episode
  }

  // A stand-in for the model that rewrites a failed procedure: an
  // OpenAI-compatible endpoint on 127.0.0.1 that answers with `nextRewrite`.
  let nextRewrite = ''
  let modelServer: Server | undefined
  let modelUrl = ''
  const startModel = async (): Promise<string> => {
    if (modelUrl) return modelUrl
    modelServer = createServer((req, res) => {
      req.on('data', () => {})
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: nextRewrite } }] }))
      })
    })
    await new Promise<void>(resolve => modelServer!.listen(0, '127.0.0.1', resolve))
    modelUrl = `http://127.0.0.1:${(modelServer.address() as { port: number }).port}/v1`
    return modelUrl
  }

  let mcp: { client: any; close(): Promise<void> } | undefined
  const client = async () => (mcp ??= await connectMcp(plur, { profile: 'full' })).client
  const tool = async (name: string, args: Record<string, unknown>, refusedIf?: (json: any) => boolean): Promise<Told> => {
    try {
      const r = await callTool(await client(), name, args)
      const refused = r.raw.isError === true || (r.json === undefined ? false : (refusedIf?.(r.json) ?? false))
      return told(refused, r.text)
    } catch (err) { return thrown(err) }
  }
  const cli = (args: string[], refusedIf?: (out: string) => boolean): Told => {
    const r = runSource('cli', args, { env: h.env, cwd: h.home, timeoutMs: 120_000 })
    const out = `${r.stdout}\n${r.stderr}`
    if (r.status === null) throw new Error(`the CLI did not finish (plur ${args[0]}): ${out.slice(0, 500)}`)
    return told(r.status !== 0 || (refusedIf?.(out) ?? false), out)
  }

  type Prepare = (text: string) => Promise<() => Promise<Told>>
  /** A way with nothing to prepare. */
  const direct = (save: (text: string) => Promise<Told>): Prepare => async text => () => save(text)

  const engine: Record<string, Prepare> = {
    'engine learn()': direct(async text => {
      try { const e = await plur.learn(text, { scope: 'global' }); return told(false, `saved ${e.id}`) } catch (err) { return thrown(err) }
    }),
    'engine learnRouted()': direct(async text => {
      try { const e = await plur.learnRouted(text, { scope: 'global' }); return told(false, `saved ${e.id}`) } catch (err) { return thrown(err) }
    }),
    'engine learnAsync() (no model)': direct(async text => {
      try { const r = await plur.learnAsync(text, { scope: 'global' }); return told(false, `${r.decision} ${r.engram.id}`) } catch (err) { return thrown(err) }
    }),
    'engine learnBatch() (batch import)': direct(async text => {
      try {
        const r = await plur.learnBatch([{ statement: text, context: { scope: 'global' } }])
        return r.failures.length > 0 ? told(true, r.failures.map(f => f.error).join('; ')) : told(false, JSON.stringify(r.stats))
      } catch (err) { return thrown(err) }
    }),
    'engine updateEngram() (changing a memory\'s text)': async text => {
      const base = await plur.learn(baseText(), { scope: 'global' })
      return async () => {
        try {
          const ok = await plur.updateEngram({ ...base, statement: text })
          return told(!ok, ok ? `updated ${base.id}` : 'updateEngram answered false (nothing written)')
        } catch (err) { return thrown(err) }
      }
    },
    'engine ingest()': direct(async text => {
      try {
        const found = await plur.ingest(`Remember: ${text}`, { scope: 'global' })
        return told(found.length === 0, `ingest returned ${found.length} candidate(s)`)
      } catch (err) { return thrown(err) }
    }),
    'engine episodeToEngram()': async text => {
      const episode = plantEpisode(text)
      return async () => {
        try { const e = await plur.episodeToEngram(episode.id, { scope: 'global' }); return told(false, `saved ${e.id}`) } catch (err) { return thrown(err) }
      }
    },
    'engine saveMetaEngrams()': async text => {
      const base = await plur.learn(baseText(), { scope: 'global' })
      const meta = { ...structuredClone(base), id: `META-eval-${++n}`, statement: text, content_hash: undefined } as any
      return async () => {
        try {
          const r = await plur.saveMetaEngrams([meta])
          return told(r.saved === 0, JSON.stringify(r))
        } catch (err) { return thrown(err) }
      }
    },
    'engine reportFailure() (the rewritten procedure)': async text => {
      const base = await plur.learn(baseText(), { scope: 'global', type: 'procedural' })
      return async () => {
        try {
          const r = await plur.reportFailure(base.id, 'the worker did not come back after the restart', async () => text)
          return told(!r.evolved, r.evolved ? `procedure ${base.id} rewritten` : 'the procedure was not rewritten')
        } catch (err) { return thrown(err) }
      }
    },
    'engine importer (runImport)': direct(async text => {
      try {
        const r = await runImport(plur, [{ statement: text, scope: 'global' }], { from: 'generic' })
        return told(r.imported === 0, JSON.stringify({ imported: r.imported, skipped: r.skipped, errors: r.errors, records: r.records.map(x => ({ action: x.action, error: x.error })) }))
      } catch (err) { return thrown(err) }
    }),
  }

  const overMcp: Record<string, Prepare> = {
    'MCP plur_learn': direct(text => tool('plur_learn', { statement: text, scope: 'global' }, j => j.error !== undefined)),
    'MCP plur_learn_batch': direct(text => tool('plur_learn_batch', { engrams: [{ statement: text, scope: 'global' }] },
      j => Array.isArray(j.failures) && j.failures.length > 0)),
    'MCP plur_session_end (engram_suggestions)': direct(text => tool('plur_session_end',
      { summary: 'save bench session', engram_suggestions: [{ statement: text, scope: 'global' }] },
      j => j.engrams_created === 0)),
    'MCP plur_ingest': direct(text => tool('plur_ingest', { content: `Remember: ${text}`, scope: 'global' }, j => j.count === 0)),
    'MCP plur_episode_to_engram': async text => {
      const episode = plantEpisode(text)
      return () => tool('plur_episode_to_engram', { episode_id: episode.id, scope: 'global' }, j => j.error !== undefined)
    },
    'MCP plur_report_failure (the rewritten procedure)': async text => {
      const base = await plur.learn(baseText(), { scope: 'global', type: 'procedural' })
      const url = await startModel()
      return () => {
        nextRewrite = text
        return tool('plur_report_failure', {
          engram_id: base.id, failure_context: 'the worker did not come back after the restart',
          llm_base_url: url, llm_api_key: 'eval-not-a-key',
        }, j => j.evolved !== true)
      }
    },
  }

  const overCli: Record<string, Prepare> = {
    'CLI plur learn': direct(async text => cli(['learn', text, '--scope', 'global'])),
    'CLI plur import': async text => {
      const file = join(inbox, `import-${++n}.json`)
      writeFileSync(file, JSON.stringify([{ statement: text }]))
      return async () => cli(['import', '--from', 'generic', '--file', file, '--scope', 'global', '--json'],
        out => { try { return JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1)).imported === 0 } catch { return true } })
    },
    'CLI plur ingest': direct(async text => cli(['ingest', '--scope', 'global', '--', `Remember: ${text}`], out => /No engram candidates/i.test(out))),
  }

  const all = { ...engine, ...overMcp, ...overCli }
  const ways: SaveWay[] = SAVE_WAYS.map(name => {
    const prepare = all[name]
    if (!prepare) throw new Error(`save bench: no driver for "${name}"`)
    return {
      name, surface: name.startsWith('MCP') ? 'mcp' : name.startsWith('CLI') ? 'cli' : 'engine',
      prepare, save: async text => (await prepare(text))(),
    }
  })

  return {
    home: h.home, store, plur, ways,
    async close() {
      await mcp?.close()
      if (modelServer) await new Promise<void>(resolve => modelServer!.close(() => resolve()))
      try { plur.close() } catch { /* already closed */ }
      rmSync(inbox, { recursive: true, force: true })
      h.cleanup()
    },
  }
}

/** One way of a bench, by name. */
export function way(bench: SaveBench, name: SaveWayName): SaveWay {
  const w = bench.ways.find(x => x.name === name)
  if (!w) throw new Error(`save bench: unknown way "${name}"`)
  return w
}

/**
 * Every file under `root` whose bytes contain `needle`, as paths relative to
 * `root`. Reads every regular file whole, whatever its name: the store file,
 * history, the timeline, logs, indexes, the outbox, session state.
 */
export function filesContaining(root: string, needle: string): string[] {
  const hits: string[] = []
  const want = Buffer.from(needle, 'utf8')
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (lstatSync(p).isSymbolicLink()) continue
      if (statSync(p).isDirectory()) { walk(p); continue }
      if (readFileSync(p).includes(want)) hits.push(relative(root, p))
    }
  }
  walk(root)
  return hits.sort()
}

/**
 * The statements of every memory in the store, read by a FRESH engine opened
 * on the same directory, so a save made by another process (the CLI) and
 * anything cached in the bench's own engine cannot hide or invent a memory.
 */
export async function savedStatements(store: string): Promise<string[]> {
  const fresh = new Plur({ path: store, autoDiscover: false })
  await fresh.ready()
  try { return (await fresh.list()).map(e => e.statement) } finally { try { fresh.close() } catch { /* nothing to close */ } }
}
