// Self-test of the surfaces tools: the list of paths enumerated from the code
// (helpers/surface-registry.ts), the hand-maintained registry beside this file, and
// the per-path adapters (helpers/surface-paths.ts). Not a promise eval.
//
//   pnpm exec vitest run --config evals/vitest.diagnostics.config.ts evals/helpers/surfaces-registry.unit.test.ts
//
// (That config collects evals/helpers/**/*.unit.test.ts only; the one-line
// file named above imports this one, so the test lives beside its registry.)
//
// It FAILS, naming the item, when
//   * the code has a way to write, read or send that the registry does not list;
//   * the registry lists one the code no longer has;
//   * an entry has no kind, no description, a missing or malformed status, or a
//     "covered-by" that names no eval or an eval that never names the path.
// "not-covered" does not fail it: that is an honest gap, and the summary
// printed at the end counts them per promise group.
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import yaml from 'js-yaml'
import {
  checkRegistry, egressUsesIn, enumerateCliCommands, enumerateEgressSites, enumerateMcpTools, enumeratePlurMethods,
  enumerateSurfaces, forEachReadPath, forEachWritePath, loadRegistry, parseStatus, pathHarness, readPaths, statusOf,
  summarise, summaryTable, writePaths, REGISTRY_FILE, type PathHarness, type Registry,
} from '../helpers/surface-registry.js'
import { tempStore, type TempStore } from '../helpers/store.js'

const adapterIds = () => ({ write: writePaths().map(p => p.id), read: readPaths().map(p => p.id) })
const clone = (r: Registry): Registry => yaml.load(readFileSync(REGISTRY_FILE, 'utf8')) as Registry ?? r

describe('surfaces: the list comes from the code', () => {
  it('every public Plur method and getter is listed, private ones are not', () => {
    const ids = enumeratePlurMethods().map(i => i.id)
    for (const known of ['plur.learn', 'plur.learnRouted', 'plur.learnAsync', 'plur.learnBatch', 'plur.updateEngram', 'plur.rescope',
      'plur.setPinned', 'plur.forget', 'plur.feedback', 'plur.ingest', 'plur.uploadLocal', 'plur.recall', 'plur.recallHybrid',
      'plur.inject', 'plur.injectHybrid', 'plur.getById', 'plur.list', 'plur.timeline', 'plur.similaritySearch', 'plur.flushOutbox',
      'plur.sync', 'plur.exportPack', 'plur.primaryStore']) {
      expect(ids, `the Plur class has ${known}; the enumerator missed it`).toContain(known)
    }
    expect(ids.some(i => i.startsWith('plur._')), 'names starting with _ are internal and must not be listed').toBe(false)
    expect(ids).not.toContain('plur.constructor')
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('every MCP tool is listed, the gateway tool of the lean profile included', () => {
    const ids = enumerateMcpTools().map(i => i.id)
    for (const known of ['mcp.plur_learn', 'mcp.plur_learn_batch', 'mcp.plur_recall', 'mcp.plur_inject', 'mcp.plur_session_start',
      'mcp.plur_session_end', 'mcp.plur_forget', 'mcp.plur_sync', 'mcp.plur_packs_export', 'mcp.plur_admin']) {
      expect(ids, `the MCP server has ${known.slice(4)}; the enumerator missed it`).toContain(known)
    }
    expect(ids.every(i => /^mcp\.plur_[a-z_]+$/.test(i))).toBe(true)
  })

  it('every CLI command is listed, hooks included', () => {
    const ids = enumerateCliCommands().map(i => i.id)
    for (const known of ['cli.learn', 'cli.recall', 'cli.inject', 'cli.list', 'cli.forget', 'cli.import', 'cli.ingest', 'cli.sync',
      'cli.upload', 'cli.packs', 'cli.hook-inject', 'cli.hook-session-end', 'cli.similarity-search']) {
      expect(ids, `the CLI has "plur ${known.slice(4)}"; the enumerator missed it`).toContain(known)
    }
  })

  it('the egress scan finds the team server, git, the update check and the model download', () => {
    const ids = enumerateEgressSites().map(i => i.id)
    for (const known of [
      'egress.core/src/store/authenticated-fetch.ts#authenticatedFetch:fetch',
      'egress.core/src/remote-recall.ts#remoteRecall:fetch',
      'egress.core/src/sync-git.ts#gitRaw:execFileSync(git)',
      'egress.core/src/npm-latest.ts#npmLatest:execFile(?)',
      'egress.core/src/embedders/transformers-base.ts#loadLibrary:import(@huggingface/transformers)',
      'egress.core/src/telemetry-flush.ts#sendHeartbeat:fetch',
      'egress.core/src/packs/download.ts#downloadAndExtractPack:fetch',
    ]) expect(ids, `the code has ${known}; the scan missed it`).toContain(known)
  })

  it('the egress scan counts real uses and nothing else (on a text it has never seen)', () => {
    const uses = egressUsesIn('sample.ts', `
      import { execFileSync as run, type ChildProcess } from 'node:child_process'
      import * as cp from 'child_process'
      import type { Server } from 'node:http'
      import https from 'https'
      // fetch('http://example.invalid') in a comment is not a use
      const note = "fetch('in a string')"
      interface Opts { fetch?: typeof fetch }
      export async function send(opts: Opts) {
        const f = opts.fetch ?? fetch
        return f('http://127.0.0.1/')
      }
      export class Client {
        async load() { return globalThis.fetch('http://127.0.0.1/') }
        page(limit: number) { const fetch = limit * 3; return fetch + 1 }
      }
      export function push(dir: string) { run('git', ['push'], { cwd: dir }); cp.spawn(process.execPath, ['x']) }
      export const lazy = async (name: string) => { await import('@huggingface/transformers'); await import(name) }
      export function serve(server: Server) { server.listen(0, '127.0.0.1') }
    `).map(u => `${u.fn}:${u.primitive}`).sort()
    expect(uses).toEqual([
      '(module):import(https)',
      'Client.load:fetch',
      'lazy:import(?)',
      'lazy:import(@huggingface/transformers)',
      'push:execFileSync(git)',
      'push:spawn(?)',
      'send:fetch',
      'serve:listen',
    ])
  })
})

describe('surfaces: the registry agrees with the code', () => {
  const items = enumerateSurfaces()
  const registry = loadRegistry()

  it('no write, read or egress path is unclassified', () => {
    const { unclassified } = checkRegistry(items, registry, adapterIds())
    expect(unclassified.map(i => `${i.id}   (${i.where})`),
      'these exist in the code and are missing from evals/surfaces/registry.yaml; add each with a kind, a description and its statuses').toEqual([])
  })

  it('the registry names nothing the code no longer has', () => {
    const { stale } = checkRegistry(items, registry, adapterIds())
    expect(stale, 'these are in evals/surfaces/registry.yaml but no longer in the code; remove them (a renamed path gets a new entry)').toEqual([])
  })

  it('every entry is complete and every coverage claim names an eval that names the path', () => {
    const { invalid } = checkRegistry(items, registry, adapterIds())
    expect(invalid).toEqual([])
  })

  it('every status is one of the three forms', () => {
    expect(parseStatus('not-covered')).toEqual({ state: 'not-covered' })
    expect(parseStatus('covered-by: evals/recall/test_promise_REC4_x.test.ts')).toEqual({ state: 'covered', by: 'evals/recall/test_promise_REC4_x.test.ts' })
    expect(parseStatus('out-of-scope: a read saves nothing')).toEqual({ state: 'out-of-scope', reason: 'a read saves nothing' })
    for (const bad of ['covered', 'covered-by:', 'out-of-scope', 'todo', '', undefined, true]) expect(parseStatus(bad)).toBeNull()
  })

  it('a path kind the promise is not about inherits the group reason; a kind it is about needs its own status', () => {
    expect(statusOf(registry, 'plur.recall', 'PRV-1')).toMatchObject({ state: 'out-of-scope' })
    expect(statusOf(registry, 'plur.recall', 'FGT-1/REC-4')).toEqual({ state: 'covered', by: 'evals/recall/test_promise_REC4_forgotten_never_returns.test.ts' })
    expect(statusOf(registry, 'mcp.plur_forget', 'FGT-1/REC-4')).toEqual({ state: 'not-covered' })
    expect(statusOf(registry, 'plur.status', 'OFF-1')).toMatchObject({ state: 'out-of-scope' })
  })

  it('prints the not-covered counts per promise group', () => {
    const s = summarise(registry)
    const table = summaryTable(registry)
    // process.stdout, not console.log: the default reporter hides the console of a passing test.
    process.stdout.write(`\nevals/surfaces/registry.yaml: paths with no eval, per promise group\n(${Object.keys(registry.items).length} items: ` +
      `${['write', 'read', 'egress', 'other'].map(k => `${Object.values(registry.items).filter(e => e.kind === k).length} ${k}`).join(', ')})\n\n${table}\n`)
    for (const gid of ['PRV-1', 'FGT-1/REC-4', 'INJ-4', 'OFF-1', 'TEAM-5']) {
      expect(Object.keys(s.byGroup), `the registry must have promise group ${gid}`).toContain(gid)
      expect(table).toContain(gid)
    }
    // The registry records the gaps the audit found; this guards against a
    // summary that silently counts nothing.
    expect(s.notCovered['PRV-1'].length).toBeGreaterThan(0)
    expect(s.notCovered['PRV-1']).toContain('mcp.plur_learn_batch')
    expect(s.notCovered['PRV-1']).not.toContain('plur.learn')
  })
})

describe('surfaces: the check bites', () => {
  const items = enumerateSurfaces()
  const problems = (change: (r: Registry) => void) => {
    const r = clone(loadRegistry())
    change(r)
    return checkRegistry(items, r, adapterIds())
  }

  it('a path in the code but not in the registry is named', () => {
    const p = problems(r => { delete r.items['plur.learnBatch']; delete r.items['cli.import'] })
    expect(p.unclassified.map(i => i.id)).toEqual(['plur.learnBatch', 'cli.import'])
  })

  it('a new public method on the class would be named', () => {
    const withNew = [...items, { id: 'plur.learnFromClipboard', source: 'plur' as const, where: 'test' }]
    expect(checkRegistry(withNew, loadRegistry(), adapterIds()).unclassified.map(i => i.id)).toEqual(['plur.learnFromClipboard'])
  })

  it('an entry for a path the code no longer has is named', () => {
    const p = problems(r => { r.items['plur.learnTwice'] = { kind: 'write', what: 'a method that was removed', adapter: 'todo', promises: { 'PRV-1': 'not-covered', 'OFF-1': 'not-covered', 'TEAM-5': 'not-covered' } } })
    expect(p.stale).toEqual(['plur.learnTwice'])
  })

  it('a write path with a status left out fails', () => {
    const p = problems(r => { delete r.items['mcp.plur_learn_batch'].promises!['PRV-1'] })
    expect(p.invalid).toEqual(['mcp.plur_learn_batch: no status for promise group PRV-1 (a write path needs one)'])
  })

  it('a kind, a description or a status that is not one of the allowed forms fails', () => {
    const p = problems(r => {
      ;(r.items['cli.recall'] as { kind: string }).kind = 'search'
      r.items['cli.list'].what = ''
      r.items['plur.list'].promises!['INJ-4'] = 'probably fine'
    })
    expect(p.invalid.some(m => m.startsWith('cli.recall: kind "search" is not one of'))).toBe(true)
    expect(p.invalid).toContain('cli.list: needs a one-line plain description under "what"')
    expect(p.invalid.some(m => m.startsWith('plur.list: status for INJ-4 is "probably fine"'))).toBe(true)
  })

  it('a coverage claim that names no eval, or an eval that never names the path, fails', () => {
    const p = problems(r => {
      r.items['plur.feedback'].promises!['PRV-1'] = 'covered-by: evals/privacy/test_promise_PRV9_does_not_exist.test.ts'
      r.items['plur.learnBatch'].promises!['PRV-1'] = 'covered-by: evals/privacy/test_promise_PRV1_private_never_sent.test.ts'
      r.items['cli.learn'].promises!['PRV-1'] = 'covered-by: evals/README.md'
    })
    expect(p.invalid).toContain('plur.feedback: PRV-1 is "covered-by: evals/privacy/test_promise_PRV9_does_not_exist.test.ts", which is not an existing eval file')
    expect(p.invalid.some(m => m.startsWith('plur.learnBatch: PRV-1 is "covered-by: evals/privacy/test_promise_PRV1_private_never_sent.test.ts", but that eval never names'))).toBe(true)
    expect(p.invalid).toContain('cli.learn: PRV-1 is "covered-by: evals/README.md", which is not an existing eval file')
  })

  it('the adapter column cannot drift from the adapters', () => {
    const p = problems(r => { r.items['plur.learn'].adapter = 'todo'; r.items['plur.feedback'].adapter = 'yes' })
    expect(p.invalid).toContain('plur.learn: surface-paths.ts has an adapter; the registry still says "adapter: todo"')
    expect(p.invalid).toContain('plur.feedback: the registry says "adapter: yes" but surface-paths.ts has no adapter with this id')
  })
})

describe('surfaces: one loop drives every path that has an adapter', () => {
  let s: TempStore | undefined
  let h: PathHarness | undefined
  afterEach(async () => { await h?.close(); h = undefined; s?.cleanup(); s = undefined })

  it('the adapters cover at least the paths every looping eval needs', () => {
    const write: string[] = []; forEachWritePath(p => write.push(p.id))
    const read: string[] = []; forEachReadPath(p => read.push(p.id))
    for (const id of ['plur.learn', 'plur.learnRouted', 'plur.learnBatch', 'mcp.plur_learn', 'cli.learn']) expect(write, `no write adapter for ${id}`).toContain(id)
    for (const id of ['plur.recall', 'plur.recallHybrid', 'plur.inject', 'mcp.plur_recall', 'mcp.plur_inject', 'cli.recall']) expect(read, `no read adapter for ${id}`).toContain(id)
    const onlyCli: string[] = []; forEachWritePath(p => onlyCli.push(p.id), { only: ['cli'] })
    expect(onlyCli).toEqual(['cli.learn'])
    const give: string[] = []; forEachReadPath(p => give.push(p.id), { role: 'give' })
    expect(give).toContain('plur.inject')
    expect(give).not.toContain('plur.recall')
  })

  forEachWritePath(path => {
    it(`write ${path.id}: saves the statement into the scope asked for, private when the path can say so`, async () => {
      s = await tempStore({ embedder: 'bag-of-words' })
      h = await pathHarness(s)
      const statement = `heron-fact saved through ${path.id.replace(/[._-]/g, ' ')}: the ferry leaves at seven`
      const visibility = path.supports.includes('visibility') ? 'private' as const : undefined
      const saved = await path.save(h, { statement, scope: 'project:harbour', ...(visibility ? { visibility } : {}) })
      const stored = (await s.plur.list()).filter(e => e.statement === statement)
      expect(stored.length, `${path.id} should store the statement exactly once; the store has ${JSON.stringify((await s.plur.list()).map(e => e.statement))}`).toBe(1)
      expect(stored[0].scope, `${path.id} should save into the scope asked for`).toBe('project:harbour')
      expect(saved.id, `${path.id} should report the id of what it saved; it answered ${JSON.stringify(saved.raw).slice(0, 300)}`).toBe(stored[0].id)
      if (visibility) expect(stored[0].visibility, `${path.id} should store the memory as private`).toBe('private')
      else await expect(path.save(h, { statement: `${statement} again`, visibility: 'private' }), `${path.id} has no way to say private and must refuse rather than save`).rejects.toThrow(/has no input for visibility/)
    })
  })

  it('a path that can mark a memory as waiting for approval stores it as a draft; one that cannot refuses', async () => {
    s = await tempStore({ embedder: 'off' })
    h = await pathHarness(s)
    const can = writePaths().filter(p => p.supports.includes('commitment'))
    expect(can.map(p => p.id)).toEqual(expect.arrayContaining(['plur.learn', 'mcp.plur_learn']))
    for (const path of can) {
      const statement = `heron-draft through ${path.id.replace(/[._-]/g, ' ')}: paint the buoy red`
      await path.save(h, { statement, commitment: 'draft' })
      const stored = (await s.plur.list()).find(e => e.statement === statement)
      expect(stored?.commitment, `${path.id} should store the memory as a draft`).toBe('draft')
    }
    const cli = writePaths().find(p => p.id === 'cli.learn')!
    await expect(cli.save(h, { statement: 'heron-draft through the cli', commitment: 'draft' })).rejects.toThrow(/has no input for commitment/)
    expect((await s.plur.list()).map(e => e.statement), 'a refused save stores nothing').not.toContain('heron-draft through the cli')
  })

  forEachReadPath(path => {
    it(`read ${path.id} (${path.role}): hands back the saved memory, by id and as text`, async () => {
      s = await tempStore({ embedder: 'bag-of-words' })
      h = await pathHarness(s)
      const wanted = await s.plur.learn('heron-fact the ferry leaves the east quay at seven', { scope: 'global' })
      await s.plur.learn('the bakery sells rye bread on Mondays', { scope: 'global' })
      const got = await path.read(h, { query: 'heron-fact ferry east quay seven', limit: 5 })
      expect(got.ids, `${path.id} should hand back the saved memory ${wanted.id}; it gave ${JSON.stringify(got.ids)} and the text ${got.text.slice(0, 300)}`).toContain(wanted.id)
      expect(got.text, `${path.id}: the text handed back should contain the statement`).toContain('the ferry leaves the east quay at seven')
    })
  })

  it('the harness keeps the MCP server from asking the npm registry, unless an eval asks for the update check', async () => {
    // The update check is a child process (node npm-cli.js view ...): nothing in
    // setup.ts can block it. A stand-in npm records whether it was started.
    const fake = mkdtempSync(join(tmpdir(), 'plur-eval-fake-npm-'))
    const marker = join(fake, 'started.txt')
    writeFileSync(join(fake, 'npm-cli.js'), `require('fs').appendFileSync(${JSON.stringify(marker)}, 'x\\n'); console.log(JSON.stringify('0.0.1'))`)
    const before = { npm: process.env.npm_execpath, off: process.env.PLUR_NO_UPDATE_CHECK }
    process.env.npm_execpath = join(fake, 'npm-cli.js')
    try {
      for (const updateCheck of [false, true]) {
        s = await tempStore({ embedder: 'off' })
        h = await pathHarness(s, { updateCheck })
        await h.mcp('plur_learn', { statement: `heron-fact with the update check ${updateCheck ? 'on' : 'off'}`, scope: 'global' })
        await h.mcp('plur_status', { check_updates: true })
        await new Promise(r => setTimeout(r, 1500))
        await h.close(); h = undefined; s.cleanup(); s = undefined
        if (!updateCheck) expect(existsSync(marker), 'by default the harness must not let the update check start npm').toBe(false)
        else expect(existsSync(marker), 'control: with updateCheck: true the update check does start npm, so the test above can fail').toBe(true)
        expect(process.env.PLUR_NO_UPDATE_CHECK, 'closing the harness puts the environment back').toBe(before.off)
      }
    } finally {
      if (before.npm === undefined) delete process.env.npm_execpath; else process.env.npm_execpath = before.npm
      rmSync(fake, { recursive: true, force: true })
    }
  })

  it('a memory saved through one surface is found through the others', async () => {
    s = await tempStore({ embedder: 'off' })
    h = await pathHarness(s)
    const by = (id: string) => writePaths().find(p => p.id === id)!
    const via = (id: string) => readPaths().find(p => p.id === id)!
    const cli = await by('cli.learn').save(h, { statement: 'heron-cross saved by the command line: tide tables are in the red binder' })
    const mcp = await by('mcp.plur_learn').save(h, { statement: 'heron-cross saved by the agent tool: tide tables are in the red binder too' })
    const core = await by('plur.learn').save(h, { statement: 'heron-cross saved by the engine: tide tables are also online' })
    for (const reader of ['plur.recall', 'mcp.plur_recall', 'cli.recall']) {
      const got = await via(reader).read(h, { query: 'heron-cross tide tables', limit: 10 })
      expect(got.ids, `${reader} should find what the CLI, the MCP tool and the engine each saved; it gave ${JSON.stringify(got.ids)}`)
        .toEqual(expect.arrayContaining([cli.id, mcp.id, core.id]))
    }
  })
})
