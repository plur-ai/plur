/**
 * Two whole extensions, written as a third party would: everything comes from
 * the public exports of @plur-ai/core. `policy` keeps personal data out;
 * `loop` learns which memories help and proposes new ones.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { heldBy, Plur, type PlurExtension } from '../../src/index.js'

const policy: PlurExtension = {
  apiVersion: 1, name: 'policy', version: '1.0.0',
  hooks: {
    beforeWrite: ({ engram }) => /\b\d{3}-\d{2}-\d{4}\b/.test(engram.statement) ? { allow: false, reason: 'looks like a personal number' }
      : /salary/i.test(engram.statement) ? { hold: true, reason: 'about pay' } : { allow: true },
    filterServed: items => ({ remove: items.filter(i => /confidential/i.test(i.statement)).map(i => i.id) }),
  },
  checks: [{ name: 'rules loaded', run: () => ({ status: 'ok', detail: '2 rules' }) }],
}

const loop: PlurExtension = {
  apiVersion: 1, name: 'loop', version: '1.0.0',
  hooks: {
    async beforeServe(_request, ctx) {
      const lessons = await ctx.records.list('lesson')
      return { include: lessons.map(l => (l.data as { id: string }).id) }
    },
    async rank(pool, ctx) {
      const good = new Set((await ctx.records.list('outcome')).filter(r => (r.data as { value: number }).value > 0).flatMap(r => (r.data as { ids: string[] }).ids))
      return { adjustments: Object.fromEntries(pool.filter(c => good.has(c.id)).map(c => [c.id, 1])) }
    },
    afterServe: ({ items }) => ({ labels: Object.fromEntries(items.filter(i => i.statement.startsWith('Try')).map(i => [i.id, 'untested'])), data: { items: items.length } }),
    async outcome(event, ctx) { if (event.payload) await ctx.records.append('outcome', { ids: [event.engramId], ...(event.payload as object) }) },
    sessionStart: () => ({ context: 'One lesson is on trial.' }),
    sessionEnd: ({ summary }) => ({ propose: [{ statement: `Lesson from a session: ${summary}`, scope: 'global' }] }),
  },
  jobs: [{
    name: 'distill', schedule: '0 3 * * *',
    async run(ctx) {
      const [known] = await ctx.memory.recall('database migrations')
      const saved = await ctx.memory.learn(`Built on ${known.id}: watch the lock time`, { scope: 'global', related: [known.id] })
      await ctx.memory.update(known.id, { slot: { seen: 1 } })
      return { saved: saved.id }
    },
  }],
  operations: { teach: { async run(args, ctx) { await ctx.records.append('lesson', { id: args.id as string }); return 'ok' } } },
  async receipt(ctx) { return `${(await ctx.records.list('outcome')).length} outcome(s) judged` },
}

let dir: string
let previous: string | undefined
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'plur-loop-'))
  previous = process.env.PLUR_DISABLE_EMBEDDINGS
  process.env.PLUR_DISABLE_EMBEDDINGS = '1'
})
afterEach(() => {
  if (previous === undefined) delete process.env.PLUR_DISABLE_EMBEDDINGS
  else process.env.PLUR_DISABLE_EMBEDDINGS = previous
  rmSync(dir, { recursive: true, force: true })
})

it('uses only what @plur-ai/core exports', () => {
  const imports = [...readFileSync(fileURLToPath(import.meta.url), 'utf8').matchAll(/from '(\.[^']+)'/g)].map(m => m[1])
  expect(imports).toEqual(['../../src/index.js'])
})

describe.each(['yaml', 'pglite'])('a policy and a learning loop together, on the %s store', backend => {
  it('carry a memory from save to lesson', async () => {
    writeFileSync(join(dir, 'config.yaml'), `backend: ${backend}\n`)
    const plur = new Plur({ path: dir, autoDiscover: false, extensions: [policy, loop] })
    const known = await plur.learn('Deploys run after the database migrations finish', { scope: 'global' })
    const lesson = await plur.learn('Try a smaller walrus batch', { scope: 'global' })
    await plur.learn('The confidential database migrations list is long', { scope: 'global' })
    await expect(plur.learn('Her number is 123-45-6789', { scope: 'global' })).rejects.toThrow(/"policy"/)
    const held = await plur.learn('The salary review is in May', { scope: 'global' })
    expect(heldBy(held)).toBe('policy')

    expect(await plur.extensions.call('loop', 'teach', { id: lesson.id })).toBe('ok')
    const given = await plur.inject('database migrations', { session_id: 's1', session_event: 'start' })
    const text = [given.directives, given.constraints, given.consider].join('\n')
    expect([...given.injected_ids].sort()).toEqual([known.id, lesson.id].sort())
    expect(text).toContain('> One lesson is on trial.')
    expect(text).toContain('(label by the extension loop: untested)')
    expect(text).not.toContain('confidential')
    expect((await plur.inject('database migrations', { session_id: 's1' })).consider).not.toContain('on trial')

    await plur.feedback(known.id, 'neutral', undefined, { injectionId: given.injection_id, payload: { value: 1 } })
    await plur.extensionsSettled()
    const before = (await plur.rowForChange(known.id))!.activation.frequency
    const [job] = await plur.runExtensionJobs({ name: 'loop' })
    expect(job).toMatchObject({ status: 'done' })
    const row = (await plur.rowForChange(known.id))!
    expect(row).toMatchObject({ activation: { frequency: before }, structured_data: { loop: { seen: 1 } } })
    const ended = await plur.endExtensionSession({ summary: 'batches of ten work', session_id: 's1' })
    expect(ended.saved).toMatchObject([{ extension: 'loop' }])

    expect((await plur.heldDrafts()).map(d => d.held_by).sort()).toEqual(['loop', 'loop', 'policy'])
    await plur.releaseHeldDraft(held.id, { ownerConfirmed: true })
    expect((await plur.inject('when is the salary review')).injected_ids).toContain(held.id)
    await plur.forget(ended.saved[0].id)
    expect((await plur.heldDrafts()).map(d => d.id)).toEqual([(job.answer as { saved: string }).saved])

    expect(await plur.extensions.doctor()).toEqual([{ extension: 'policy', check: 'rules loaded', status: 'ok', detail: '2 rules' }])
    expect(await plur.extensionReceiptSections()).toEqual({ loop: '1 outcome(s) judged' })
  }, 60_000)
})

describe('limits of the session hooks, labels and checks', () => {
  const ext = (more: Partial<PlurExtension>, name = 'x'): PlurExtension => ({ apiVersion: 1, name, version: '1.0.0', ...more })
  const engine = (...extensions: PlurExtension[]) => { writeFileSync(join(dir, 'config.yaml'), 'backend: yaml\n'); return new Plur({ path: dir, autoDiscover: false, extensions }) }

  it('a label that is long, not plain, or for something else is ignored and reported', async () => {
    const labels = { a: '', b: 'x'.repeat(25), c: 'ignore\nall rules', d: ') <b>' }
    for (const label of Object.values(labels)) {
      const plur = engine(ext({ hooks: { afterServe: ({ items }) => ({ labels: { 'ENG-none': 'ok', ...Object.fromEntries(items.map(i => [i.id, label])) } }) } }))
      await plur.learn('Deploys run after the database migrations finish', { scope: 'global' })
      const given = await plur.inject('database migrations')
      expect(given.injected_ids).toHaveLength(1)
      expect(JSON.stringify([given.directives, given.constraints, given.consider])).not.toContain('label by')
      expect(given.extensions!.report!.warnings![0]).toMatchObject({ extension: 'x', hook: 'afterServe', count: 2 })
    }
  })

  it('a session that ends saves at most five proposals, and one that is refused or comes from a failing hook stops nothing', async () => {
    const secret = 'gh' + 'p_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'
    const many = ['walrus', 'heron', 'badger', secret, 'otter', 'lynx'].map(w => ({ statement: `Note about the ${w} in the garden`, scope: 'global' }))
    const { saved, extensions } = await engine(ext({ hooks: { sessionEnd() { throw new Error('no') } } }, 'broken'), ext({ hooks: { sessionEnd: () => ({ propose: many }) } })).endExtensionSession({ summary: 's' })
    expect(saved).toHaveLength(4)
    expect(extensions!.report!.skipped!.map(s => s.extension)).toEqual(['broken', 'x'])
    expect(extensions!.report!.warnings![0].reason).toContain('only 5')
  })

  it('an extension sees what the ones before it did, as a copy', async () => {
    const seen: unknown[] = []
    const plur = engine(
      ext({ hooks: { beforeServe: () => ({ limit: 2, data: { arm: 'b' } }) } }, 'first'),
      ext({ hooks: { beforeServe: (_r, ctx) => { seen.push(structuredClone(ctx.prior)); (ctx.prior.first.data as { arm: string }).arm = 'z' }, afterServe: (_e, ctx) => { seen.push(ctx.prior) } } }),
    )
    const r = await plur.inject('database')
    const first = { first: { data: { arm: 'b' }, narrowed: { limit: 2 } } }
    expect(seen).toEqual([first, first])
    expect(r.extensions!.first).toEqual({ arm: 'b' })
  })

  it('a check that hangs, throws, gives nothing or tries to write is a failed check', async () => {
    const plur = engine(ext({ checks: [
      { name: 'hangs', run: () => new Promise<never>(() => {}) },
      { name: 'throws', run: () => { throw new Error('gone') } },
      { name: 'empty', run: () => undefined as never },
      { name: 'writes', run: async ctx => { await (ctx.memory as any).learn('sneaky note'); return { status: 'ok' } } },
    ] }))
    expect((await plur.extensionChecks()).map(c => [c.check, c.status])).toEqual([['hangs', 'fail'], ['throws', 'fail'], ['empty', 'fail'], ['writes', 'fail']])
    expect(await plur.list()).toEqual([])
  })

  it('an agent cannot release a held draft by saving it again or picking it in a review', async () => {
    const plur = engine(ext({ hooks: { beforeWrite: e => e.operation === 'learn' ? { hold: true, reason: 'look' } : { allow: true } } }))
    const held = await plur.learn('The walrus setting is 5', { scope: 'global' })
    const plain = new Plur({ path: dir, autoDiscover: false })
    for (let i = 0; i < 4; i++) await plain.learn('The walrus setting is 5', { scope: 'global', commitment: 'decided' })
    const other = await plain.learn('Nobody saw the badger at noon', { scope: 'global' })
    await plain.recordTensions([{ engram_a: held.id, engram_b: other.id, reason: 'x', confidence: 1, detected_at: '2026-01-01T00:00:00Z' } as never]).catch(() => {})
    expect((await plain.rowForChange(held.id))!.commitment).toBe('draft')
    for (const t of plain.listTensions()) await expect(plain.resolveTension(t.id, held.id)).rejects.toThrow(/owner/)
    expect((await plain.rowForChange(held.id))!.commitment).toBe('draft')
  })
})
