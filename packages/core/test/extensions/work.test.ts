/**
 * What an extension does when asked: jobs and operations, with access to
 * memories.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { approvalRequest, approveExtension, extensionRecords, extensionsDir, FileAppendLog, MemoryAppendLog, setFolderEntry, ExtensionLlmError, ExtensionNotAllowedError, heldBy, Plur, type ExtensionMemory, type ExtensionRegistration, type JobContext, type PlurExtension } from '../../src/index.js'
import { _setCachedEmbedder, setEmbeddingsEnabled } from '../../src/embeddings.js'
import { createHookRunner } from '../../src/extensions/runner.js'
import { installFake } from './installed-fixture.js'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'plur-ext-work-'))
  writeFileSync(join(dir, 'config.yaml'), 'backend: yaml\n')
  setEmbeddingsEnabled(false, 'test')
})
afterEach(() => { setEmbeddingsEnabled(true); rmSync(dir, { recursive: true, force: true }) })

const ext = (more: Partial<PlurExtension>): PlurExtension => ({ apiVersion: 1, name: 'loop', version: '1.0.0', ...more })
const engine = (extensions: Array<PlurExtension | ExtensionRegistration>, more: object = {}): Plur => new Plur({ path: dir, autoDiscover: false, extensions, ...more })
const plain = (): Plur => new Plur({ path: dir, autoDiscover: false })
const DEPLOY = 'Deploys run after the database migrations finish'

/** Run `fn` as an operation of an extension. */
async function as<T>(fn: (memory: ExtensionMemory, ctx: JobContext) => Promise<T>, registration: Partial<ExtensionRegistration> = {}, more: { scopes?: string[]; plur?: object; others?: PlurExtension[] } = {}): Promise<{ value: T; plur: Plur }> {
  let value!: T
  const plur = engine([{ extension: ext({ operations: { go: { run: async (_args, ctx) => { value = await fn(ctx.memory, ctx) } } } }), ...registration }, ...(more.others ?? [])], more.plur)
  await plur.callExtension('loop', 'go', {}, { scopes: more.scopes })
  return { value, plur }
}

describe('a memory an extension saves', () => {
  it('is a draft held for the owner, carries its name, is not injected, and is counted', async () => {
    const { value: saved, plur } = await as(m => m.learn(DEPLOY, { scope: 'global', tags: ['ops'], slot: { runs: 3 } }))
    const row = (await plain().rowForChange(saved.id))!
    expect(row).toMatchObject({ commitment: 'draft', claim_class: 'inferred', tags: ['ops'], attribution: { tool: { name: 'extension:loop', version: '1.0.0' } }, structured_data: { loop: { runs: 3 } } })
    expect(heldBy(row)).toBe('loop')
    expect(plur.getEngramHistory(saved.id).map(e => e.actor?.tool?.name)).toEqual(['extension:loop'])
    expect((await plur.inject('database migrations deploys')).injected_ids).toEqual([])
    expect((await plur.receipt()).extensions!.loop).toMatchObject({ saved: 1, ran: 1, failed: 0 })
  })

  it('goes through the write gate and other extensions\' hooks, not its own', async () => {
    const secret = 'gh' + 'p_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'
    await expect(as(m => m.learn(`the token is ${secret}`, { scope: 'global' }))).rejects.toThrow(/[Ss]ecret|credential/)
    const asked: string[] = []
    const gate: PlurExtension = { apiVersion: 1, name: 'gate', version: '1.0.0', hooks: { beforeWrite(_e, ctx) { asked.push(String(ctx.actor)); return { allow: false, reason: 'no' } } } }
    await expect(as(m => m.learn(DEPLOY, { scope: 'global' }), {}, { others: [gate] })).rejects.toThrow(/"gate"/)
    expect(asked).toEqual(['extension:loop'])
    expect(await plain().list()).toEqual([])
  })

  it('repeating a memory of mine saves nothing and neither widens nor firms it', async () => {
    const mine = await plain().learn(DEPLOY, { scope: 'project:a' })
    for (const scope of ['project:a', 'project:b', 'global', 'project:c']) await as(m => m.learn(DEPLOY, { scope }))
    const row = (await plain().rowForChange(mine.id))!
    expect({ scope: row.scope, commitment: row.commitment, writes: row.write_count }).toEqual({ scope: 'project:a', commitment: mine.commitment, writes: 1 })
  })

  it('can replace a memory only once the owner releases it, and not one the owner locked', async () => {
    const old = await plain().learn('The walrus setting is 3', { scope: 'global' })
    await as(m => m.learn('The walrus setting is 5', { scope: 'global', supersedes: [old.id] }))
    expect((await plain().inject('what is the walrus setting')).injected_ids).toEqual([old.id])
    const locked = await plain().learn('The heron rule needs two approvals', { scope: 'global', commitment: 'locked', locked_reason: 'agreed' })
    await expect(as(m => m.learn('The heron rule needs no approval', { scope: 'global', supersedes: [locked.id] }))).rejects.toThrow(/locked/)
  })

  it.each([['pinned', true], ['commitment', 'decided'], ['locked_reason', 'x'], ['attribution', {}], ['structured_data', {}], ['session_id', 's']])('cannot set %s', async (key, value) => {
    await expect(as(m => m.learn(DEPLOY, { scope: 'global', [key]: value } as never))).rejects.toThrow(`may not set "${key}"`)
  })
})

describe('a memory an extension changes', () => {
  const seed = () => plain().learn(DEPLOY, { scope: 'project:app', visibility: 'private' })

  it('tags, domain, links, firmness and its own slot', async () => {
    const mine = await seed()
    await as(m => m.update(mine.id, { tags: ['x'], domain: 'ops', related: ['ENG-1'], commitment: 'decided', slot: { a: 1 } }))
    expect(await plain().rowForChange(mine.id)).toMatchObject({ statement: DEPLOY, scope: 'project:app', tags: ['x'], domain: 'ops', commitment: 'decided', relations: { related: ['ENG-1'] }, structured_data: { loop: { a: 1 } } })
    await as(m => m.update(mine.id, { slot: null }))
    expect((await plain().rowForChange(mine.id))!.structured_data).not.toHaveProperty('loop')
  })

  it.each([
    ['statement', 'x'], ['scope', 'global'], ['visibility', 'public'], ['status', 'retired'], ['rationale', 'x'], ['summary', 'x'], ['temporal', { valid_until: '2020-01-01' }],
    ['relations', { superseded_by: ['ENG-1'] }], ['pinned', true], ['commitment', 'locked'], ['commitment', 'draft'], ['structured_data', { other: 1 }], ['intruder', 1],
  ])('refuses %s', async (key, value) => {
    const mine = await seed()
    await expect(as(m => m.update(mine.id, { [key]: value } as never))).rejects.toBeInstanceOf(ExtensionNotAllowedError)
    expect((await plain().rowForChange(mine.id))!.updated_at).toBe(mine.updated_at)
  })

  it('cannot release a draft, nor change a locked memory beyond its slot', async () => {
    const draft = await plain().learn('Held note on badgers', { scope: 'global', commitment: 'draft' })
    await expect(as(m => m.update(draft.id, { commitment: 'decided' }))).rejects.toThrow(/owner reviews a draft/)
    const locked = await plain().learn(DEPLOY, { scope: 'global', commitment: 'locked', locked_reason: 'agreed' })
    await expect(as(m => m.update(locked.id, { tags: ['x'] }))).rejects.toThrow(/locked/)
    await as(m => m.update(locked.id, { slot: 1 }))
    expect((await plain().rowForChange(locked.id))!).toMatchObject({ commitment: 'locked', structured_data: { loop: 1 } })
  })

  it('a contradiction it notes waits on the review list and retires nothing', async () => {
    const a = await plain().learn('The heron flies at dawn', { scope: 'global' })
    const b = await plain().learn('Nobody saw the badger at noon', { scope: 'global' })
    const { plur } = await as(m => m.noteContradiction(a.id, b.id, 'they cannot both hold'))
    expect(plur.listTensions().map(t => [t.engram_a, t.engram_b, t.status])).toEqual([[a.id, b.id, 'detected']])
    expect((await plain().list()).map(e => e.id).sort()).toEqual([a.id, b.id].sort())
  })
})

describe('reading', () => {
  it('does not count as use, stays in the scopes given, and leaves out what another extension withholds', async () => {
    const a = await plain().learn(DEPLOY, { scope: 'project:a' })
    const b = await plain().learn('Database migrations need the admin role', { scope: 'project:b' })
    const before = (await plain().rowForChange(a.id))!.activation
    const read = (m: ExtensionMemory) => Promise.all([m.recall('database migrations'), m.list(), m.getById(b.id)]).then(([r, l, g]) => [r.map(e => e.id).sort(), l.map(e => e.id).sort(), g?.id])
    expect((await as(read)).value).toEqual([[a.id, b.id], [a.id, b.id], b.id])
    expect((await plain().rowForChange(a.id))!.activation).toEqual(before)
    expect((await as(read, {}, { scopes: ['project:a'] })).value).toEqual([[a.id], [a.id], undefined])
    const policy: PlurExtension = { apiVersion: 1, name: 'policy', version: '1.0.0', hooks: { filterServed: () => ({ remove: [b.id] }) } }
    expect((await as(read, {}, { others: [policy] })).value).toEqual([[a.id], [a.id], undefined])
    expect((await as(m => m.list({ scope: 'project:b' }))).value.map(e => e.id)).toEqual([b.id])
  })

  it('gives injections made together and how alike memories are', async () => {
    const a = await plain().learn(DEPLOY, { scope: 'global' })
    const b = await plain().learn('Walruses enjoy quiet beaches', { scope: 'global' })
    const given = await plain().inject('database migrations deploys', { session_id: 's1' })
    const { value } = await as(async m => ({ together: await m.coInjections(), alike: await m.similarity([a.id, b.id]) }))
    expect(value.together).toEqual([{ injectionId: given.injection_id, timestamp: expect.any(String), ids: [a.id], session: 's1' }])
    expect(value.alike).toEqual({ mode: 'lexical', pairs: [{ a: a.id, b: b.id, score: 0 }] })
  })
})

describe('permissions (L17: a judge that cannot touch what it judges)', () => {
  it('an extension approved for outcomes and records only can neither read, save nor change memories, nor call a model', async () => {
    const mine = await plain().learn(DEPLOY, { scope: 'global' })
    const judge = { permissions: ['local-records', 'operations'] as const }
    const llm = async () => 'x'
    for (const attempt of [
      (m: ExtensionMemory) => m.recall('x'), (m: ExtensionMemory) => m.getById(mine.id), (m: ExtensionMemory) => m.coInjections(),
      (m: ExtensionMemory) => m.learn('x y z'), (m: ExtensionMemory) => m.update(mine.id, { slot: 1 }), (_m: ExtensionMemory, ctx: JobContext) => ctx.llm('x'),
    ]) await expect(as<unknown>(attempt, judge, { plur: { extensionLlm: llm } })).rejects.toBeInstanceOf(ExtensionNotAllowedError)
    await as((_m, ctx) => ctx.records.append('verdict', { ok: true }), judge)
  })
})

describe('an installed extension approved for outcomes only', () => {
  const MARK = 'zebrafact'
  it('gets each outcome with its payload, and no text of a memory, a save or a question by any route', async () => {
    const work = mkdtempSync(join(tmpdir(), 'plur-ext-judge-'))
    try {
      setFolderEntry(dir, work, { mode: 'on' }, { configuredScopes: [] })
      installFake(dir, {
        name: 'judge', declares: { hooks: ['rank', 'outcome'], permissions: ['operations', 'local-records'] },
        code: `const seen = globalThis.judgeSaw = []
const tryAll = async (at, event, ctx) => {
  seen.push({ at, event: structuredClone(event), hints: { ...ctx.hints }, prior: structuredClone(ctx.prior ?? {}), keys: Object.keys(ctx) })
  const id = event?.engramId ?? event?.id ?? event?.[0]?.id
  const tries = { recall: ['${MARK}'], list: [], getById: [id], similarity: [[id, id]], coInjections: [], learn: ['x y z'], update: [id, { slot: 1 }], noteContradiction: [id, id] }
  for (const [name, args] of Object.entries(tries)) if (typeof ctx.memory[name] === 'function') seen.push({ name, got: await Promise.resolve().then(() => ctx.memory[name](...args)).then(v => JSON.stringify(v) ?? 'nothing', e => e.name) })
  if (ctx.llm) seen.push({ name: 'llm', got: await ctx.llm('x').then(v => v, e => e.name) })
}
export default { apiVersion: 1, name: 'judge', version: '1.0.0',
  hooks: { rank: (pool, ctx) => tryAll('rank', pool, ctx).then(() => ({})), async outcome(e, ctx) { await ctx.records.append('verdict', e.payload); await tryAll('outcome', e, ctx) } },
  operations: { look: { run: (args, ctx) => tryAll('operation', args, ctx) } },
  jobs: [{ name: 'look', run: ctx => tryAll('job', {}, ctx) }] }
`,
      })
      const request = approvalRequest(dir, 'judge')
      expect(request.manifest.permissions).toEqual(['local-records', 'operations'])
      approveExtension(dir, request, new Date())
      // Another extension's reworded question is text too.
      const plur = new Plur({ path: dir, autoDiscover: false, configExtensions: true, extensionLlm: async () => MARK })
      const runner = (await (plur as unknown as { _extensionHooks(d: string): Promise<{ _registered: Array<Record<string, unknown>> }> })._extensionHooks(work))
      expect(runner._registered).toHaveLength(1)
      ;(plur as unknown as { _extensionHooks: unknown })._extensionHooks = async () => runner
      const row = await plur.learn(`The ${MARK} is striped`, { scope: 'global' })
      const { injection_id } = await plur.inject(`what is the ${MARK}`)
      await plur.recall(MARK)
      await plur.feedback(row.id, 'neutral', undefined, { injectionId: injection_id, payload: { value: 0.5 } })
      await plur.extensionsSettled()
      await plur.callExtension('judge', 'look', { id: row.id })
      await plur.runExtensionJobs()
      const seen = (globalThis as unknown as { judgeSaw: Array<{ at?: string; name?: string; got?: string; event?: unknown }> }).judgeSaw
      expect(new Set(seen.flatMap(s => s.at ?? []))).toEqual(new Set(['rank', 'outcome', 'operation', 'job']))
      expect(seen.find(s => s.at === 'outcome')!.event).toMatchObject({ engramId: row.id, signal: 'neutral', payload: { value: 0.5 } })
      expect(JSON.stringify(seen)).not.toContain(MARK)
      const tried = seen.filter(s => s.name)
      expect(new Set(tried.map(s => s.name))).toEqual(new Set(['recall', 'list', 'getById', 'similarity', 'coInjections', 'learn', 'update', 'noteContradiction', 'llm']))
      expect(tried.filter(s => s.got !== 'ExtensionNotAllowedError')).toEqual([])
      expect((await extensionRecords(new FileAppendLog(extensionsDir(dir)), 'judge').list('verdict')).map(r => r.data)).toEqual([{ value: 0.5 }])
    } finally { rmSync(work, { recursive: true, force: true }) }
  })

  it('is not shown what another extension did with the question', async () => {
    const seen: unknown[] = []
    const reword = ext({ hooks: { beforeServe: () => ({ query: MARK, data: MARK }) } })
    const rank = (name: string): PlurExtension => ({ apiVersion: 1, name, version: '1.0.0', hooks: { rank: (_p, ctx) => { seen.push([name, Object.keys(ctx.prior)]) } } })
    const plur = engine([reword, { extension: rank('judge'), permissions: ['local-records'] }, { extension: rank('reader'), permissions: ['memory-text'] }])
    await plur.learn(`The ${MARK} is striped`, { scope: 'global' })
    await plur.recall('x')
    expect(seen).toEqual([['judge', []], ['reader', ['loop']]])
  })
})

describe('what an extension gets back', () => {
  const READERS = { mode: 'named' as const, principals: ['ana'], roles: [] }
  const WRITE_ONLY = { permissions: ['operations', 'write-memories'] as const }
  const asBor = async <T>(fn: (m: ExtensionMemory) => Promise<T>, others: PlurExtension[] = []): Promise<T> => {
    let value!: T
    const plur = engine([ext({ operations: { go: { run: async (_a, ctx) => { value = await fn(ctx.memory) } } } }), ...others])
    await plur.callExtension('loop', 'go', {}, { requester: { principal: 'bor' } })
    return value
  }

  it('without leave to read, a save or a change answers with the id and the words it gave, not the memory', async () => {
    const mine = await plain().learn(DEPLOY, { scope: 'global', tags: ['zebratag'], rationale: 'zebrawhy' })
    const other = await plain().learn('The zebratext is secret', { scope: 'global' })
    const { value } = await as(async m => [await m.learn(DEPLOY, { scope: 'global' }), await m.update(other.id, { slot: 1 }), await m.update(other.id, {}), await m.learn('A new note on herons', { scope: 'global' })], WRITE_ONLY)
    expect(value.slice(0, 3).map(r => r.id)).toEqual([mine.id, other.id, other.id])
    expect(value.map(r => r.statement)).toEqual([DEPLOY, undefined, undefined, 'A new note on herons'])
    expect(JSON.stringify(value)).not.toContain('zebra')
  })

  it('an operation acts for the person who asked: a memory for other readers is not there for it', async () => {
    const hidden = await plain().learn('The zebratext is for Ana', { scope: 'global', readers: READERS })
    const open = await plain().learn(DEPLOY, { scope: 'global' })
    expect(await asBor(async m => [await m.getById(hidden.id), (await m.list()).length])).toEqual([null, 1])
    await expect(asBor(m => m.update(hidden.id, { slot: 1 }))).rejects.toThrow(/no such memory/)
    await expect(asBor(m => m.noteContradiction(hidden.id, open.id, 'x'))).rejects.toThrow(/not both there/)
    expect(JSON.stringify(await asBor(m => m.learn('The zebratext is for Ana', { scope: 'global', tags: ['mine'] })))).not.toContain('"ana"')
    expect(plain().listTensions()).toEqual([])
    expect((await plain().rowForChange(hidden.id))!).toMatchObject({ readers: hidden.readers, write_count: hidden.write_count })
  })

  it('nor is one another extension withholds, or a copy in a scope it was not started with', async () => {
    const a = await plain().learn('The zebratext stays back', { scope: 'global', rationale: 'zebrawhy' })
    const b = await plain().learn(DEPLOY, { scope: 'global' })
    const policy: PlurExtension = { apiVersion: 1, name: 'policy', version: '1.0.0', hooks: { filterServed: items => ({ remove: items.filter(i => i.statement.includes('zebra')).map(i => i.id) }) } }
    await expect(asBor(m => m.update(a.id, { slot: 1 }), [policy])).rejects.toThrow(/no such memory/)
    await expect(asBor(m => m.noteContradiction(a.id, b.id, 'x'), [policy])).rejects.toThrow(/not both there/)
    expect(JSON.stringify(await asBor(m => m.learn('The zebratext stays back', { scope: 'global' }), [policy]))).not.toContain('zebrawhy')
    const scoped = await as(m => m.learn('The zebratext stays back', { scope: 'project:b' }), {}, { scopes: ['project:b'] })
    expect(JSON.stringify(scoped.value)).not.toContain('zebrawhy')
  })

  it('a contradiction is not noted about a memory of a pack or another store', async () => {
    writeFileSync(join(dir, 'config.yaml'), `backend: yaml\nstores:\n  - path: ${JSON.stringify(join(dir, 'team.yaml'))}\n    scope: group:acme/ops\n`)
    const mine = await plain().learn(DEPLOY, { scope: 'global' })
    writeFileSync(join(dir, 'team.yaml'), JSON.stringify({ engrams: [{ ...mine, id: 'ENG-2026-01-01-001', statement: 'Walruses enjoy quiet beaches', scope: 'group:acme/ops' }] }))
    const theirs = (await plain().list()).find(e => e.id !== mine.id)!
    expect(await plain().rowForChange(theirs.id)).toMatchObject({ statement: 'Walruses enjoy quiet beaches' })
    await expect(as(m => m.noteContradiction(mine.id, theirs.id, 'x'))).rejects.toThrow(/not both there/)
  })
})

describe('time', () => {
  /** Could another process take this lock now? */
  const lockFree = async (path: string): Promise<boolean> => {
    const code = `import { withAsyncLock } from ${JSON.stringify(new URL('../../src/store/async-lock.ts', import.meta.url).href)}\nawait withAsyncLock(${JSON.stringify(path)}, async () => {}, { acquireTimeout: 100 }).then(() => console.log('free'), () => console.log('held'))`
    const out = await new Promise<string>((resolve, reject) => execFile(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', code], (err, stdout) => err ? reject(err) : resolve(stdout)))
    return out.trim() === 'free'
  }

  it('work past its limit can no longer save, change, record or ask a model', async () => {
    const mine = await plain().learn(DEPLOY, { scope: 'global' })
    let late!: Promise<unknown[]>
    const run = async (ctx: JobContext) => {
      const after = async (fn: () => Promise<unknown>) => await fn().then(() => 'done', e => (e as Error).message)
      late = new Promise(r => setTimeout(r, 1500)).then(async () => [
        await after(() => ctx.memory.learn('A late note on herons', { scope: 'global' })), await after(() => ctx.memory.update(mine.id, { tags: ['late'] })),
        await after(() => ctx.memory.getById(mine.id)), await after(() => ctx.records.append('k', 1)), await after(() => ctx.records.partition('p').append('k', 1)), await after(() => ctx.llm('x')),
      ])
      await late
    }
    const plur = engine([ext({ jobs: [{ name: 'slow', timeout_ms: 20, run }] })], { extensionLlm: async () => 'x' })
    expect(await plur.runExtensionJobs()).toMatchObject([{ status: 'failed' }])
    expect(await plur.runExtensionJobs()).toMatchObject([{ status: 'running' }])
    expect(await lockFree(join(dir, 'extensions', '.job-loop-slow'))).toBe(false)
    for (const said of await late) expect(said).toMatch(/time limit/)
    expect((await plain().list()).map(e => [e.id, e.tags])).toEqual([[mine.id, mine.tags]])
    await new Promise(r => setTimeout(r, 300))
    expect(await lockFree(join(dir, 'extensions', '.job-loop-slow'))).toBe(true)
    expect(await plur.runExtensionJobs()).toMatchObject([{ status: 'failed' }])
    await late
  })

  it('a shaping beforeServe is skipped while extensions are still starting, like the other hooks', async () => {
    const ran: string[] = []
    let finish!: () => void
    const shape = (name: string, more: Partial<PlurExtension> = {}): PlurExtension => ({ apiVersion: 1, name, version: '1.0.0', hooks: { beforeServe() { ran.push(name); return { query: name } } }, ...more })
    const runner = createHookRunner([shape('quick'), shape('slow', { setup: () => new Promise<void>(r => { finish = r }) })])!
    runner.startMs = 20
    expect(await runner.begin({ operation: 'recall' }).beforeServe({ operation: 'recall', task: 't', scopes: ['a'], limit: 3 })).toEqual({ expansions: [], criteria: {}, context: [], scopes: ['a'], limit: 3 })
    expect(ran).toEqual([])
    finish()
    await runner._ready()
    await runner.begin({ operation: 'recall' }).beforeServe({ operation: 'recall', task: 't' })
    expect(ran).toEqual(['quick', 'slow'])
  })

  it('nothing runs in an extension that is still starting', async () => {
    let ready = false
    let finish!: () => void
    const ran: boolean[] = []
    const work = () => { ran.push(ready) }
    const slow: PlurExtension = ext({ async setup() { await new Promise<void>(r => { finish = r }); ready = true }, jobs: [{ name: 'j', run: work }], operations: { o: { run: work } }, checks: [{ name: 'c', run: () => { work(); return { status: 'ok' } } }], receipt: work })
    const plur = engine([slow])
    const runner = (plur as unknown as { _hooks: { startMs: number } })._hooks
    runner.startMs = 20
    expect(await plur.runExtensionJobs()).toMatchObject([{ extension: 'loop', job: 'j', status: 'failed', error: expect.stringContaining('still starting') }])
    await expect(plur.callExtension('loop', 'o')).rejects.toThrow(/still starting/)
    expect(await plur.extensionChecks()).toEqual([])
    expect(await plur.extensionReceiptSections()).toEqual({})
    finish()
    runner.startMs = 5000
    await plur.callExtension('loop', 'o')
    expect(ran).toEqual([true])
  })
})

it('PLUR_EXTENSIONS=off also stops an extension passed in code, also when set later', async () => {
  const calls: string[] = []
  const spy = ext({ setup() { calls.push('setup') }, hooks: { beforeWrite() { calls.push('write'); return { allow: true } }, beforeServe() { calls.push('serve') } }, jobs: [{ name: 'j', run() { calls.push('job') } }] })
  const started = engine([spy])
  await started.learn(DEPLOY, { scope: 'global' })
  expect(calls).toEqual(['setup', 'write'])
  calls.length = 0
  vi.stubEnv('PLUR_EXTENSIONS', 'off')
  try {
    for (const plur of [started, engine([spy])]) {
      await plur.learn('Walruses enjoy quiet beaches', { scope: 'global' })
      await plur.recall('walrus')
      expect(await plur.runExtensionJobs()).toEqual([])
    }
  } finally { vi.unstubAllEnvs() }
  expect(calls).toEqual([])
})

describe('what the plugins asked for', () => {
  it('an operation may ask for more time than 10 seconds, or less', async () => {
    const left: number[] = []
    const op = (timeout_ms?: number) => ({ ...(timeout_ms ? { timeout_ms } : {}), run: (_a: object, ctx: JobContext) => { left.push(Math.ceil(ctx.deadline.remainingMs() / 1000)) } })
    const plur = engine([ext({ operations: { usual: op(), long: op(60_000), greedy: op(1e9), short: { timeout_ms: 20, run: () => new Promise(() => {}) } } })])
    for (const name of ['usual', 'long', 'greedy']) await plur.callExtension('loop', name)
    expect(left).toEqual([10, 60, 300])
    await expect(plur.callExtension('loop', 'short')).rejects.toThrow(/20 ms/)
  })

  it('an operation sees a rating given just before it', async () => {
    let rated = 0
    const plur = engine([ext({ hooks: { outcome: async () => { await new Promise(r => setTimeout(r, 100)); rated++ } }, operations: { count: { run: () => rated } } })])
    const row = await plur.learn(DEPLOY, { scope: 'global' })
    const { injection_id } = await plur.inject('database migrations deploys')
    await plur.feedback(row.id, 'neutral', undefined, { injectionId: injection_id })
    expect(await plur.callExtension('loop', 'count')).toBe(1)
  })

  it('forgetting a memory saved twice is told as what it is: first a lower count, then a forget', async () => {
    const told: unknown[] = []
    const plur = engine([ext({ hooks: { afterWrite: e => { if (e.operation !== 'learn') told.push([e.operation, e.engram.status, e.engram.write_count]) } } })])
    const row = await plur.learn(DEPLOY, { scope: 'global' })
    await plur.learn(DEPLOY, { scope: 'global' })
    for (let i = 0; i < 3; i++) await plur.forget(row.id).catch(() => {})
    await plur.extensionsSettled()
    expect(told).toEqual([['update', 'active', 1], ['forget', 'retired', 0]])
  })

  it('every context names the PLUR home, and events the store a memory belongs to', async () => {
    writeFileSync(join(dir, 'config.yaml'), `backend: yaml\nstores:\n  - path: ${JSON.stringify(join(dir, 'team.yaml'))}\n    scope: group:acme/ops\n`)
    const homes: unknown[] = []
    const stores: unknown[] = []
    const plur = engine([ext({
      setup(ctx) { homes.push(ctx.home) },
      hooks: {
        beforeWrite(e, ctx) { homes.push(ctx.home); stores.push(e.store); return { allow: true } },
        afterWrite(e) { stores.push(e.store) },
        afterServe(e) { stores.push(e.items.map(i => i.store)) },
      },
      operations: { home: { run: (_a, ctx) => ctx.home } },
    })])
    await plur.learn(DEPLOY, { scope: 'global' })
    await plur.extensionsSettled()
    await plur.recall('database migrations')
    await plur.inject('database migrations')
    await plur.learn('Walruses enjoy quiet beaches', { scope: 'group:acme/ops' })
    await plur.extensionsSettled()
    expect(stores).toEqual(['primary', 'primary', ['primary'], ['primary'], 'group:acme/ops', 'group:acme/ops'])
    expect(new Set([...homes, await plur.callExtension('loop', 'home')])).toEqual(new Set([dir]))
  })

  it.each([['on disk', () => new FileAppendLog(join(dir, 'log'))], ['in memory', () => new MemoryAppendLog()]])('records %s: one built on the newest, and a stamp that moves with every change', async (_where, log) => {
    const records = extensionRecords(log(), 'loop')
    const stamps = [await records.stamp('chain')]
    await Promise.all(Array.from({ length: 20 }, () => records.append('chain', last => ({ n: ((last?.data as { n: number } | undefined)?.n ?? 0) + 1 }))))
    expect((await records.list('chain')).map(r => (r.data as { n: number }).n)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1))
    stamps.push(await records.stamp('chain'))
    await records.update('chain', all => all.map((r, i) => i === 19 ? { ...r, data: { n: 99 } } : r))
    stamps.push(await records.stamp('chain'))
    expect(new Set(stamps).size).toBe(3)
    await records.list('chain')
    await records.append('other', 1)
    expect(await records.stamp('chain')).toBe(stamps[2])
    await expect(records.append('chain', () => undefined)).rejects.toThrow(/JSON/)
  })

  it('a hook reads what the person asking may read', async () => {
    const row = await plain().learn('The heron list is for Ana', { scope: 'global', readers: { mode: 'named', principals: ['ana'], roles: [] } })
    const seen: unknown[] = []
    const plur = engine([ext({ hooks: { async beforeServe(_r, ctx) { seen.push([(await ctx.memory.getById(row.id))?.id, (await ctx.memory.list()).length]) } } })])
    await plur.recall('heron', { requester: { principal: 'ana' } })
    await plur.recall('heron', { requester: { principal: 'bor' } })
    expect(seen).toEqual([[row.id, 1], [undefined, 0]])
  })

  it('an extension lists its own partitions', async () => {
    const { value } = await as(async (_m, ctx) => {
      await ctx.records.append('k', 1)
      for (const key of ['agent two', 'Agent/1']) await ctx.records.partition(key).append('k', 1)
      return [await ctx.records.partitions(), await ctx.records.partition('agent two').partitions()]
    })
    expect(value.map(keys => [...keys].sort())).toEqual([['Agent/1', 'agent two'], []])
  })

  it('a hook is told the app that asked, as that app names itself, beside who PLUR says acts', async () => {
    const seen: unknown[] = []
    const plur = engine([ext({ hooks: { beforeWrite: (_e, ctx) => { seen.push([ctx.actor, ctx.claimedClient]); return { allow: true } } } })])
    plur.setDefaultActor('agent')
    await Plur.withRuntime(plur, { name: 'owner', version: '2' }, () => plur.learn(DEPLOY, { scope: 'global' }))
    await plur.learn('Walruses enjoy quiet beaches', { scope: 'global' })
    expect(seen).toEqual([['agent', { name: 'owner', version: '2' }], ['agent', undefined]])
  })

  it('afterServe says whether a meaning model ran, also when nothing was found', async () => {
    const seen: boolean[] = []
    const plur = engine([ext({ hooks: { afterServe: e => { seen.push(e.embedder) } } })])
    const all = async () => { seen.length = 0; await plur.recall('walrus'); await plur.recallSemantic('walrus'); await plur.recallHybrid('walrus'); await plur.injectHybrid('walrus'); return [...seen] }
    expect(await all()).toEqual([false, false, false, false])
    const embed = async () => new Float32Array([1, 0])
    setEmbeddingsEnabled(true)
    _setCachedEmbedder({ name: 'one', dim: 2, modelId: 'stub', embed, embedBatch: (ts: string[]) => Promise.all(ts.map(embed)) } as never)
    expect(await all()).toEqual([false, true, true, true])
    await plur.learn(DEPLOY, { scope: 'global' })
    expect(await all()).toEqual([false, true, true, true])
  })
})

describe('jobs', () => {
  it('run once when asked, in order; one that fails or is slow is reported and the next still runs', async () => {
    const ran: string[] = []
    const plur = engine([ext({ jobs: [
      { name: 'first', run: () => { ran.push('first'); return { cleaned: 2 } } },
      { name: 'broken', run: () => { throw new Error('no disk') } },
      { name: 'slow', timeout_ms: 30, run: () => new Promise(() => {}) },
      { name: 'chatty', run: () => 'x'.repeat(100_000) },
      { name: 'last', run: () => { ran.push('last') } },
    ] })])
    await plur.learn(DEPLOY, { scope: 'global' })
    expect(ran).toEqual([])
    const results = await plur.runExtensionJobs()
    expect(results.map(r => [r.job, r.status])).toEqual([['first', 'done'], ['broken', 'failed'], ['slow', 'failed'], ['chatty', 'failed'], ['last', 'done']])
    expect(results[0].answer).toEqual({ cleaned: 2 })
    expect(results.map(r => r.error ?? '').join()).toMatch(/no disk.*30 ms time limit.*65536 bytes/)
    expect((await plur.receipt()).extensions!.loop).toMatchObject({ ran: 5, failed: 3 })
    expect((await plur.runExtensionJobs({ job: 'last' })).length).toBe(1)
    expect(await plur.runExtensionJobs({ name: 'nobody' })).toEqual([])
  })

  it('a job that ended, well or badly, can be started again at once', async () => {
    const plur = engine([ext({ jobs: [{ name: 'a', run() {} }, { name: 'b', run() { throw new Error('no') } }] })])
    for (let i = 0; i < 3; i++) expect((await plur.runExtensionJobs()).map(r => r.status)).toEqual(['done', 'failed'])
  })

  it('a job still running from an earlier start is left alone', async () => {
    let finish!: () => void
    let runs = 0
    const job = { name: 'long', run: () => { runs++; return new Promise<void>(r => { finish = r }) } }
    const plur = engine([ext({ jobs: [job] })])
    const first = plur.runExtensionJobs()
    while (runs === 0) await new Promise(r => setTimeout(r, 5))
    expect((await engine([ext({ jobs: [job] })]).runExtensionJobs()).map(r => r.status)).toEqual(['running'])
    finish()
    expect((await first).map(r => r.status)).toEqual(['done'])
    expect(runs).toBe(1)
  })
})

describe('the model the host lends', () => {
  it('is asked in jobs and operations, within a daily budget', async () => {
    const asked: string[] = []
    const plur = { extensionLlm: async (p: string) => { asked.push(p); return 'yes' } }
    expect((await as((_m, ctx) => ctx.llm('merge?'), { llm_calls_per_day: 1 }, { plur })).value).toBe('yes')
    await expect(as((_m, ctx) => ctx.llm('again?'), { llm_calls_per_day: 1 }, { plur })).rejects.toMatchObject({ code: 'budget' })
    await expect(as((_m, ctx) => ctx.llm('x'))).rejects.toBeInstanceOf(ExtensionLlmError)
    expect(asked).toEqual(['merge?'])
  })
})

it('an outcome carries what the caller said about it, and hints reach it', async () => {
  const seen: unknown[] = []
  const plur = engine([ext({ hooks: { outcome(e, ctx) { seen.push([e.payload, ctx.hints]) } } })])
  const row = await plur.learn(DEPLOY, { scope: 'global' })
  const { injection_id } = await plur.inject('database migrations deploys')
  await plur.feedback(row.id, 'neutral', undefined, { injectionId: injection_id, payload: { value: 0.4, judge: 'ci' }, hints: { arm: 'b' } })
  await plur.extensionsSettled()
  expect(seen).toEqual([[{ value: 0.4, judge: 'ci' }, { arm: 'b' }]])
  await expect(plur.feedback(row.id, 'neutral', undefined, { payload: 'x'.repeat(9000) })).rejects.toThrow(/8192 bytes/)
})
