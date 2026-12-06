/**
 * What an extension does when asked: jobs and operations, with access to
 * memories (design L3 to L5, L7, L8, section 9).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ExtensionLlmError, ExtensionNotAllowedError, heldBy, Plur, type ExtensionMemory, type ExtensionRegistration, type JobContext, type PlurExtension } from '../../src/index.js'
import { setEmbeddingsEnabled } from '../../src/embeddings.js'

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
