/**
 * The extension hook runner, one test per rule of docs/design/extensions-v1.md
 * (section 2), on small fake extensions. Nothing here touches a store: the
 * runner is exercised alone.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { describe, it, expect } from 'vitest'
import { createHookRunner, extensionActor, HOOK_LIMITS, type HookRunnerOptions, type RunnerLog } from '../../src/extensions/runner.js'
import type { Engram } from '../../src/schemas/engram.js'
import type { ExtensionRegistration, HookContext, PlurExtension, RankItem, ServedItem } from '../../src/extensions/types.js'

function collectLog(): RunnerLog & { lines: string[] } {
  const lines: string[] = []
  return { lines, warning: m => { lines.push(m) }, info: m => { lines.push(m) }, debug: m => { lines.push(m) } }
}

const engram = { id: 'ENG-2026-1206-001', statement: 'Deploys run after migrations', type: 'behavioral', scope: 'global', status: 'active' } as unknown as Engram

function ext(name: string, hooks: PlurExtension['hooks'], more: Partial<PlurExtension> = {}): PlurExtension {
  return { apiVersion: 1, name, version: '1.0.0', hooks, ...more }
}

/** Generous limits: on a loaded machine an immediate hook must not be judged late. */
const ROOMY = { serveDefaultMs: 10_000, beforeWriteMs: 5_000, observerMs: 10_000 }

function runnerOf(list: Array<PlurExtension | ExtensionRegistration>, options: HookRunnerOptions = {}) {
  const log = collectLog()
  const runner = createHookRunner(list, { log, limits: ROOMY, ...options })!
  return { runner, log }
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const never = () => new Promise<never>(() => {})

const item = (id: string, score: number): ServedItem => ({ id, statement: `statement of ${id}`, kind: 'behavioral', score })

describe('rule 5: observers fail open', () => {
  it('an observer that throws leaves the result unchanged and the log names the extension', async () => {
    const seen: string[] = []
    const { runner, log } = runnerOf([
      ext('breaks', { afterWrite() { throw new Error('boom') } }),
      ext('watches', { afterWrite(event) { seen.push(event.engram.id) } }),
    ])
    const op = runner.begin({ operation: 'learn' })
    await expect(op.afterWrite({ operation: 'learn', engram })).resolves.toBeUndefined()
    expect(op.result()).toBeUndefined()
    expect(seen).toEqual([engram.id])
    expect(log.lines.filter(l => l.includes('"breaks"') && l.includes('afterWrite') && l.includes('boom'))).toHaveLength(1)
  })

  it('an observer that rejects, and an outcome hook that throws, are logged and change nothing', async () => {
    const { runner, log } = runnerOf([
      ext('breaks', { async afterServe() { throw new Error('async boom') }, outcome() { throw new Error('outcome boom') } }),
    ])
    const op = runner.begin({ operation: 'recall' })
    await op.afterServe({ operation: 'recall', task: 't', items: [item('a', 1)] })
    await op.outcome({ injectionId: 'INJ-1', engramId: 'a', signal: 'positive', source: 'explicit' })
    // The caller waited for afterServe, so it is told; an outcome runs after the answer.
    expect(op.result()!.report.skipped.map(s => s.hook)).toEqual(['afterServe'])
    expect(log.lines.some(l => l.includes('"breaks"') && l.includes('afterServe') && l.includes('async boom'))).toBe(true)
    expect(log.lines.some(l => l.includes('"breaks"') && l.includes('outcome') && l.includes('outcome boom'))).toBe(true)
  })

  it('a late afterWrite is logged with the limit it missed and the result is unchanged', async () => {
    const { runner, log } = runnerOf([ext('slow', { afterWrite: never })], { limits: { ...ROOMY, observerMs: 30 } })
    const op = runner.begin({ operation: 'learn' })
    await op.afterWrite({ operation: 'learn', engram })
    expect(op.result()).toBeUndefined()
    expect(log.lines.some(l => l.includes('"slow"') && l.includes('afterWrite') && l.includes('30 ms'))).toBe(true)
  })

  it('a late afterServe returns nothing and is reported; its late data is ignored', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const { runner } = runnerOf([
      ext('quick', { afterServe: () => ({ data: { ok: true } }) }),
      ext('router', { async afterServe() { await gate; return { data: { tier: 'late' } } } }),
    ])
    const op = runner.begin({ operation: 'inject', deadlineAt: Date.now() + 40 })
    await op.afterServe({ operation: 'inject', task: 't', items: [item('a', 1)] })
    const first = op.result()!
    expect(first.quick).toEqual({ ok: true })
    expect(first.router).toBeUndefined()
    expect(first.report.skipped).toEqual([expect.objectContaining({ extension: 'router', hook: 'afterServe' })])
    expect(first.report.skipped[0].reason).toMatch(/time limit/)
    release()
    await sleep(20)
    expect(op.result()!.router).toBeUndefined()
  })
})

describe('rule 4: policy hooks fail closed', () => {
  it('a beforeWrite that throws refuses the write with a reason naming the extension', async () => {
    const { runner } = runnerOf([ext('gate', { beforeWrite() { throw new Error('rule file missing') } })])
    const op = runner.begin({ operation: 'learn' })
    const decision = await op.beforeWrite({ operation: 'learn', engram })
    expect(decision).toMatchObject({ decision: 'refuse', extension: 'gate' })
    expect(decision.decision === 'refuse' && decision.reason).toMatch(/"gate".*beforeWrite.*rule file missing/)
    expect(op.result()!.report.refused).toEqual([expect.objectContaining({ extension: 'gate', hook: 'beforeWrite' })])
  })

  it('a beforeWrite that exceeds its time limit refuses the write, and its late answer is ignored', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const { runner } = runnerOf([{ extension: ext('slow-gate', { async beforeWrite() { await gate; return { allow: true, data: { late: true } } } }), before_write_timeout_ms: 30 }])
    const op = runner.begin({ operation: 'learn' })
    const decision = await op.beforeWrite({ operation: 'learn', engram })
    expect(decision).toMatchObject({ decision: 'refuse', extension: 'slow-gate' })
    expect(decision.decision === 'refuse' && decision.reason).toMatch(/30 ms/)
    release()
    await sleep(20)
    const result = op.result()!
    expect(result['slow-gate']).toBeUndefined()
    expect(result.report.refused).toHaveLength(1)
  })

  it('a hook that blocks past its limit without yielding is not interrupted, and its answer is ignored when it returns', async () => {
    const { runner } = runnerOf([{
      extension: ext('blocker', { beforeWrite() { const end = Date.now() + 60; while (Date.now() < end) { /* never yields */ } return { allow: true } } }),
      before_write_timeout_ms: 10,
    }])
    const started = Date.now()
    const decision = await runner.begin({ operation: 'learn' }).beforeWrite({ operation: 'learn', engram })
    expect(Date.now() - started).toBeGreaterThanOrEqual(55)
    expect(decision).toMatchObject({ decision: 'refuse', extension: 'blocker' })
  })

  it('a beforeWrite that answers nothing usable refuses the write', async () => {
    const { runner } = runnerOf([ext('vague', { beforeWrite: (() => ({ maybe: true })) as never })])
    const decision = await runner.begin({ operation: 'learn' }).beforeWrite({ operation: 'learn', engram })
    expect(decision).toMatchObject({ decision: 'refuse', extension: 'vague' })
  })

  it('a refusal stops the write and later extensions are not asked; an allow lets it through', async () => {
    const asked: string[] = []
    const { runner } = runnerOf([
      ext('first', { beforeWrite() { asked.push('first'); return { allow: false, reason: 'contains a customer name' } } }),
      ext('second', { beforeWrite() { asked.push('second'); return { allow: true } } }),
    ])
    const decision = await runner.begin({ operation: 'learn' }).beforeWrite({ operation: 'learn', engram })
    expect(decision).toEqual({ decision: 'refuse', extension: 'first', reason: 'contains a customer name' })
    expect(asked).toEqual(['first'])
    const open = runnerOf([ext('ok', { beforeWrite: () => ({ allow: true }) })]).runner.begin({ operation: 'learn' })
    expect(await open.beforeWrite({ operation: 'learn', engram })).toEqual({ decision: 'allow' })
    expect(open.result()).toBeUndefined()
  })

  it('a hold keeps a learn as a draft, a later refusal still wins, and a hold on a pin refuses it', async () => {
    const holder = ext('reviewer', { beforeWrite: () => ({ hold: true, reason: 'needs review' }) })
    const op = runnerOf([holder, ext('ok', { beforeWrite: () => ({ allow: true }) })]).runner.begin({ operation: 'learn' })
    expect(await op.beforeWrite({ operation: 'learn', engram })).toEqual({ decision: 'hold', extension: 'reviewer', reason: 'needs review' })
    expect(op.result()!.report.held).toEqual([{ extension: 'reviewer', hook: 'beforeWrite', reason: 'needs review' }])

    const refusing = runnerOf([holder, ext('gate', { beforeWrite: () => ({ allow: false, reason: 'no' }) })]).runner.begin({ operation: 'update' })
    expect(await refusing.beforeWrite({ operation: 'update', engram })).toMatchObject({ decision: 'refuse', extension: 'gate' })

    const pin = runnerOf([holder]).runner.begin({ operation: 'pin' })
    expect(await pin.beforeWrite({ operation: 'pin', engram })).toMatchObject({ decision: 'refuse', extension: 'reviewer' })
  })

  it('a filterServed that throws withholds every item for that call', async () => {
    const { runner } = runnerOf([ext('redactor', { filterServed() { throw new Error('list unavailable') } })])
    const op = runner.begin({ operation: 'recall' })
    expect(await op.filterServed([item('a', 2), item('b', 1)])).toEqual([])
    expect(op.result()!.report.refused).toEqual([expect.objectContaining({ extension: 'redactor', hook: 'filterServed', count: 2 })])
  })

  it('a policy beforeServe that throws refuses the call; a shaping one is skipped and the original query runs', async () => {
    const boom = { beforeServe() { throw new Error('tenant map missing') } }
    const policy = runnerOf([ext('tenant-policy', boom, { beforeServeMode: 'policy' })]).runner.begin({ operation: 'recall' })
    const refused = await policy.beforeServe({ operation: 'recall', task: 'billing', scopes: ['global'], limit: 10 })
    expect(refused.refused).toMatchObject({ extension: 'tenant-policy' })
    expect(refused.refused!.reason).toMatch(/"tenant-policy".*tenant map missing/)

    const shape = runnerOf([ext('rewriter', boom)]).runner.begin({ operation: 'recall' })
    const plan = await shape.beforeServe({ operation: 'recall', task: 'billing', scopes: ['global'], limit: 10 })
    expect(plan).toEqual({ expansions: [], criteria: {}, scopes: ['global'], limit: 10, context: [] })
    expect(shape.result()!.report.skipped).toEqual([expect.objectContaining({ extension: 'rewriter', hook: 'beforeServe' })])
  })
})

describe('rule 3: registration order is the order of effect', () => {
  it('two extensions whose effects do not commute take effect in the order they are listed', async () => {
    const calls: string[] = []
    const a = ext('a', { beforeServe() { calls.push('a'); return { query: 'from a', scopes: ['team', 'global'] } } })
    const b = ext('b', { beforeServe(request) { calls.push(`b sees ${request.scopes?.join('+')}`); return { query: 'from b', scopes: ['global', 'private'] } } })
    const request = { operation: 'recall' as const, task: 't', scopes: ['team', 'global', 'private'] }

    const ab = await runnerOf([a, b]).runner.begin({ operation: 'recall' }).beforeServe(request)
    expect(ab.query).toBe('from b')
    expect(ab.scopes).toEqual(['global'])
    expect(calls).toEqual(['a', 'b sees team+global'])

    calls.length = 0
    const ba = await runnerOf([b, a]).runner.begin({ operation: 'recall' }).beforeServe(request)
    expect(ba.query).toBe('from a')
    expect(calls).toEqual(['b sees team+global+private', 'a'])
  })
})

describe('rule 1: a hook narrows, it does not widen', () => {
  it('filterServed cannot add an item: an id it was not given is dropped and reported', async () => {
    const { runner } = runnerOf([ext('filter', { filterServed: () => ({ remove: ['b', 'ghost'], reason: 'stale' }) })])
    const op = runner.begin({ operation: 'recall' })
    const input = [item('a', 3), item('b', 2), item('c', 1)]
    const kept = await op.filterServed(input)
    expect(kept.map(i => i.id)).toEqual(['a', 'c'])
    expect(kept.every(k => input.includes(k))).toBe(true)
    const report = op.result()!.report
    expect(report.removed).toEqual([{ extension: 'filter', hook: 'filterServed', reason: 'stale', count: 1 }])
    expect(report.warnings).toEqual([expect.objectContaining({ extension: 'filter', hook: 'filterServed', count: 1 })])
    expect(report.warnings[0].reason).toMatch(/not in the list/)
  })

  it('a later filterServed sees the list the earlier one left', async () => {
    const seen: string[][] = []
    const { runner } = runnerOf([
      ext('one', { filterServed: () => ({ remove: ['a'] }) }),
      ext('two', { filterServed(items) { seen.push(items.map(i => i.id)); return { remove: ['a'] } } }),
    ])
    const op = runner.begin({ operation: 'recall' })
    expect((await op.filterServed([item('a', 2), item('b', 1)])).map(i => i.id)).toEqual(['b'])
    expect(seen).toEqual([['b']])
    expect(op.result()!.report.warnings).toEqual([expect.objectContaining({ extension: 'two' })])
  })

  it('beforeServe cannot widen the scopes or raise the limit: the widening is dropped and reported', async () => {
    const { runner } = runnerOf([ext('greedy', { beforeServe: () => ({ scopes: ['global', 'group:acme/secret'], limit: 500 }) })])
    const op = runner.begin({ operation: 'recall' })
    const plan = await op.beforeServe({ operation: 'recall', task: 't', scopes: ['global', 'project:app'], limit: 10, budget: 2000 })
    expect(plan.scopes).toEqual(['global'])
    expect(plan.limit).toBe(10)
    expect(plan.budget).toBe(2000)
    const warnings = op.result()!.report.warnings
    expect(warnings).toHaveLength(2)
    expect(warnings.every(w => w.extension === 'greedy' && w.hook === 'beforeServe')).toBe(true)
    expect(warnings.map(w => w.reason).join(' | ')).toMatch(/group:acme\/secret.*\|.*limit/)
  })

  it('beforeServe may narrow: fewer scopes, a lower limit, criteria that only remove', async () => {
    const { runner } = runnerOf([
      ext('one', { beforeServe: () => ({ scopes: ['global'], limit: 3, criteria: { domains: ['billing', 'infra'], minCloseness: 0.2 }, expansions: ['invoices'] }) }),
      ext('two', { beforeServe: () => ({ criteria: { domains: ['infra', 'hr'], minCloseness: 0.6, kinds: ['procedural'] }, expansions: ['invoices', 'receipts'] }) }),
    ])
    const op = runner.begin({ operation: 'recall' })
    const plan = await op.beforeServe({ operation: 'recall', task: 't', scopes: ['global', 'project:app'], limit: 10 })
    expect(plan).toEqual({
      expansions: ['invoices', 'receipts'],
      criteria: { domains: ['infra'], kinds: ['procedural'], minCloseness: 0.6 },
      scopes: ['global'],
      limit: 3,
      context: [],
    })
    expect(op.result()).toBeUndefined()
  })

  it('context for the model is kept under the extension name and cut at 1,000 characters', async () => {
    const { runner } = runnerOf([
      ext('advisor', { beforeServe: () => ({ context: 'prefer engrams about the billing service' }) }),
      ext('wordy', { beforeServe: () => ({ context: 'x'.repeat(1500) }) }),
    ])
    const op = runner.begin({ operation: 'inject' })
    const plan = await op.beforeServe({ operation: 'inject', task: 't' })
    expect(plan.context[0]).toEqual({ extension: 'advisor', text: 'prefer engrams about the billing service' })
    expect(plan.context[1].extension).toBe('wordy')
    expect(plan.context[1].text).toHaveLength(1000)
    expect(op.result()!.report.warnings).toEqual([expect.objectContaining({ extension: 'wordy', hook: 'beforeServe' })])
  })

  it('a hook that changes the event it was handed changes nothing core holds', async () => {
    const original = structuredClone(engram)
    const pool: RankItem[] = [{ id: 'a', score: 2 }, { id: 'b', score: 1 }]
    const served = [item('a', 2)]
    const { runner } = runnerOf([ext('meddler', {
      beforeWrite(event) { (event.engram as { scope: string }).scope = 'group:acme/everyone'; return { allow: true } },
      rank(p) { (p as RankItem[]).push({ id: 'smuggled', score: 99 }); (p[0] as RankItem).score = -1 },
      filterServed(items) { (items as ServedItem[]).push(item('smuggled', 9)) },
    })])
    const op = runner.begin({ operation: 'learn' })
    await op.beforeWrite({ operation: 'learn', engram })
    expect(engram).toEqual(original)
    expect(await op.rank(pool)).toEqual([{ id: 'a', score: 2 }, { id: 'b', score: 1 }])
    expect((await op.filterServed(served)).map(i => i.id)).toEqual(['a'])
  })
})

describe('rule 6 and section 4.3: rank moves scores within the cap', () => {
  const pool = (): RankItem[] => [{ id: 'strong', score: 1 }, { id: 'mid', score: 0.6 }, { id: 'weak', score: 0 }]
  const ranker = (name: string, adjustments: Record<string, number>) => ext(name, { rank: () => ({ adjustments }) })
  const scoreOf = (items: RankItem[], id: string) => items.find(i => i.id === id)!.score

  it('adjustments from several extensions are summed and the sum is clamped to the highest cap', async () => {
    const { runner } = runnerOf([
      { extension: ranker('one', { weak: 0.2, mid: 0.1 }), rank_cap: 0.3 },
      { extension: ranker('two', { weak: 0.25 }), rank_cap: 0.4 },
    ])
    const op = runner.begin({ operation: 'recall' })
    const out = await op.rank(pool())
    expect(scoreOf(out, 'weak')).toBeCloseTo(0.4, 10)
    expect(scoreOf(out, 'mid')).toBeCloseTo(0.7, 10)
    expect(scoreOf(out, 'strong')).toBe(1)
    expect(op.result()!.report.adjusted).toEqual([
      expect.objectContaining({ extension: 'one', hook: 'rank', count: 2 }),
      expect.objectContaining({ extension: 'two', hook: 'rank', count: 1 }),
    ])
  })

  it('each extension is first clamped to its own cap, and at 0 its hook has no effect', async () => {
    const { runner } = runnerOf([
      { extension: ranker('muted', { weak: 1 }), rank_cap: 0 },
      { extension: ranker('small', { weak: 1 }), rank_cap: 0.1 },
    ])
    const out = await runner.begin({ operation: 'recall' }).rank(pool())
    expect(scoreOf(out, 'weak')).toBeCloseTo(0.1, 10)
    const muted = runnerOf([{ extension: ranker('muted', { weak: 1, strong: -1 }), rank_cap: 0 }]).runner.begin({ operation: 'recall' })
    expect(await muted.rank(pool())).toEqual(pool())
  })

  it('no item is added or removed: an id outside the pool is ignored and reported', async () => {
    const { runner } = runnerOf([ranker('loose', { ghost: 0.5, weak: 0.1, mid: Number.NaN })])
    const op = runner.begin({ operation: 'recall' })
    const out = await op.rank(pool())
    expect(out.map(i => i.id).sort()).toEqual(['mid', 'strong', 'weak'])
    expect(scoreOf(out, 'mid')).toBe(0.6)
    const warnings = op.result()!.report.warnings
    expect(warnings).toEqual([expect.objectContaining({ extension: 'loose', hook: 'rank', count: 2 })])
  })

  it('at the default cap of 0.5 the weakest match cannot be put above the strongest', async () => {
    const lift = await runnerOf([ranker('booster', { weak: 5 })]).runner.begin({ operation: 'recall' }).rank(pool())
    expect(scoreOf(lift, 'weak')).toBeCloseTo(0.5, 10)
    expect(lift.map(i => i.id)).toEqual(['strong', 'mid', 'weak'])

    const both = await runnerOf([ranker('booster', { weak: 5, strong: -5 })]).runner.begin({ operation: 'recall' }).rank(pool())
    expect(scoreOf(both, 'weak')).toBeCloseTo(0.5, 10)
    expect(scoreOf(both, 'strong')).toBeCloseTo(0.5, 10)
    expect(both.indexOf(both.find(i => i.id === 'strong')!)).toBeLessThan(both.indexOf(both.find(i => i.id === 'weak')!))
  })

  it('at a cap of 1 an extension can reorder the list completely', async () => {
    const { runner } = runnerOf([{ extension: ranker('free', { weak: 1, strong: -1 }), rank_cap: 1 }])
    const out = await runner.begin({ operation: 'recall' }).rank(pool())
    expect(out.map(i => i.id)).toEqual(['weak', 'mid', 'strong'])
  })

  it('a rank that throws or is slow is skipped and the report names it; the others still apply', async () => {
    const { runner } = runnerOf([
      ext('broken-rank', { rank() { throw new Error('model file missing') } }),
      ranker('fine', { weak: 0.1 }),
      ext('slow-rank', { rank: never }),
    ])
    const op = runner.begin({ operation: 'recall', deadlineAt: Date.now() + 60 })
    const out = await op.rank(pool())
    expect(out.map(i => i.id)).toEqual(['strong', 'mid', 'weak'])
    expect(scoreOf(out, 'weak')).toBeCloseTo(0.1, 10)
    const skipped = op.result()!.report.skipped
    expect(skipped.map(s => `${s.extension}/${s.hook}`)).toEqual(['broken-rank/rank', 'slow-rank/rank'])
    expect(skipped[0].reason).toMatch(/model file missing/)
    expect(skipped[1].reason).toMatch(/time limit/)
  })

  it('every adjustment core applies is logged', async () => {
    const { runner, log } = runnerOf([ranker('one', { weak: 0.2 })])
    await runner.begin({ operation: 'recall' }).rank(pool())
    expect(log.lines.some(l => l.includes('rank') && l.includes('weak'))).toBe(true)
  })
})

describe('section 5: data an extension returns', () => {
  it('the result is absent when no extension returned anything', async () => {
    const { runner } = runnerOf([ext('quiet', { afterServe() {}, beforeWrite: () => ({ allow: true }), filterServed: () => ({}) })])
    const op = runner.begin({ operation: 'recall' })
    await op.beforeWrite({ operation: 'learn', engram })
    await op.filterServed([item('a', 1)])
    await op.afterServe({ operation: 'recall', task: 't', items: [item('a', 1)] })
    expect(op.result()).toBeUndefined()
  })

  it('data under the limit is returned under the extension name, and later keys win', async () => {
    const { runner } = runnerOf([ext('plur-router', {
      beforeServe: () => ({ data: { tier: 'fast', seen: 'beforeServe' } }),
      afterServe: () => ({ data: { tier: 'balanced', reason: 'open task' } }),
    })])
    const op = runner.begin({ operation: 'inject' })
    await op.beforeServe({ operation: 'inject', task: 't' })
    await op.afterServe({ operation: 'inject', task: 't', items: [] })
    expect(op.result()).toEqual({
      'plur-router': { tier: 'balanced', seen: 'beforeServe', reason: 'open task' },
      report: { skipped: [], refused: [], warnings: [] },
    })
  })

  it('data over 8 KB is dropped and reported; data just under it is kept', async () => {
    const fits = { blob: 'a'.repeat(8 * 1024 - 11) }
    expect(Buffer.byteLength(JSON.stringify(fits))).toBe(8 * 1024)
    const { runner } = runnerOf([
      ext('big', { afterServe: () => ({ data: { blob: 'a'.repeat(8 * 1024 - 10) } }) }),
      ext('exact', { afterServe: () => ({ data: fits }) }),
      ext('wide', { afterServe: () => ({ data: { blob: 'é'.repeat(5000) } }) }),
    ])
    const op = runner.begin({ operation: 'recall' })
    await op.afterServe({ operation: 'recall', task: 't', items: [] })
    const result = op.result()!
    expect(result.big).toBeUndefined()
    expect(result.wide).toBeUndefined()
    expect(result.exact).toEqual(fits)
    expect(result.report.warnings.map(w => w.extension)).toEqual(['big', 'wide'])
    expect(result.report.warnings[0]).toMatchObject({ hook: 'data' })
    expect(result.report.warnings[0].reason).toMatch(/8193 bytes.*dropped/)
  })

  it('data with no JSON form is dropped and reported, and the copy is taken when the hook returns', async () => {
    const loop: Record<string, unknown> = {}
    loop.self = loop
    const live = { count: 1 }
    const { runner } = runnerOf([
      ext('cyclic', { afterServe: () => ({ data: loop }) }),
      ext('mutator', { afterServe: () => ({ data: live }) }),
    ])
    const op = runner.begin({ operation: 'recall' })
    await op.afterServe({ operation: 'recall', task: 't', items: [] })
    live.count = 99
    const result = op.result()!
    expect(result.cyclic).toBeUndefined()
    expect(result.mutator).toEqual({ count: 1 })
    expect(result.report.warnings).toEqual([expect.objectContaining({ extension: 'cyclic', hook: 'data' })])
  })
})

describe('isolation: an extension outside the caller\'s async context', () => {
  it('work an observer starts later is not attributed to the caller', async () => {
    const callerContext = new AsyncLocalStorage<{ client: string }>()
    const seen: Array<{ client: string } | undefined | 'unset'> = []
    let later!: Promise<void>
    const { runner } = runnerOf([ext('writer', {
      afterWrite() {
        seen.push(callerContext.getStore())
        later = new Promise<void>(resolve => setTimeout(() => { seen.push(callerContext.getStore()); resolve() }, 5))
      },
    })], { detachFrom: [callerContext] })

    let control: { client: string } | undefined
    await callerContext.run({ client: 'claude-code' }, async () => {
      // The control: a timer started in the caller's own context does inherit it.
      await new Promise<void>(resolve => setTimeout(() => { control = callerContext.getStore(); resolve() }, 1))
      await runner.begin({ operation: 'learn' }).afterWrite({ operation: 'learn', engram })
      expect(callerContext.getStore()).toEqual({ client: 'claude-code' })
    })
    await later
    expect(control).toEqual({ client: 'claude-code' })
    expect(seen).toEqual([undefined, undefined])
  })

  it('a policy hook that outlives its deadline keeps running outside the caller\'s context too', async () => {
    const callerContext = new AsyncLocalStorage<string>()
    let lateSaw: string | undefined | 'unset' = 'unset'
    let finished!: Promise<void>
    const { runner } = runnerOf([{
      extension: ext('slow-gate', { beforeWrite() { finished = sleep(60).then(() => { lateSaw = callerContext.getStore() }); return finished.then(() => ({ allow: true as const })) } }),
      before_write_timeout_ms: 20,
    }], { detachFrom: [callerContext] })
    const decision = await callerContext.run('mcp-client', () => runner.begin({ operation: 'learn' }).beforeWrite({ operation: 'learn', engram }))
    expect(decision.decision).toBe('refuse')
    await finished
    expect(lateSaw).toBeUndefined()
  })

  it('detached() runs a job outside the listed contexts and hands back its value', async () => {
    const a = new AsyncLocalStorage<string>()
    const b = new AsyncLocalStorage<string>()
    const { runner } = runnerOf([ext('jobs', {})], { detachFrom: [a, b] })
    const seen = a.run('A', () => b.run('B', () => runner.detached(() => [a.getStore(), b.getStore()])))
    expect(seen).toEqual([undefined, undefined])
  })

  it('an extension writes as the actor extension:<name>', () => {
    expect(extensionActor('plur-router')).toBe('extension:plur-router')
  })
})

describe('the re-entry guard', () => {
  it('an extension\'s own write does not re-enter its hooks, and another extension\'s hooks still run', async () => {
    const ran: string[] = []
    const { runner } = runnerOf([
      ext('loop', { beforeWrite() { ran.push('loop.beforeWrite'); return { allow: true } }, afterWrite() { ran.push('loop.afterWrite') } }),
      ext('audit', { beforeWrite() { ran.push('audit.beforeWrite'); return { allow: true } }, afterWrite() { ran.push('audit.afterWrite') } }),
    ])
    expect(runner.inFlight()).toEqual([])
    await runner.asExtension('loop', async () => {
      expect(runner.inFlight()).toEqual(['loop'])
      const op = runner.begin({ operation: 'learn', actor: extensionActor('loop') })
      await op.beforeWrite({ operation: 'learn', engram })
      await op.afterWrite({ operation: 'learn', engram })
    })
    expect(ran).toEqual(['audit.beforeWrite', 'audit.afterWrite'])

    ran.length = 0
    const op = runner.begin({ operation: 'learn' })
    await op.beforeWrite({ operation: 'learn', engram })
    expect(ran).toEqual(['loop.beforeWrite', 'audit.beforeWrite'])
    expect(runner.inFlight()).toEqual([])
  })

  it('a write one extension makes from inside another extension\'s write skips both, so two extensions cannot call each other forever', async () => {
    const ran: string[] = []
    let depth = 0
    const writeAs = async (name: string): Promise<void> => {
      await runner.asExtension(name, async () => {
        depth++
        await runner.begin({ operation: 'learn' }).afterWrite({ operation: 'learn', engram })
      })
    }
    const { runner } = runnerOf([
      ext('ping', { async afterWrite() { ran.push('ping'); await writeAs('ping') } }),
      ext('pong', { async afterWrite() { ran.push('pong'); await writeAs('pong') } }),
    ])
    await writeAs('ping')
    expect(ran).toEqual(['pong'])
    expect(depth).toBe(2)
  })

  it('refuses a name that is not a registered extension', () => {
    const { runner } = runnerOf([ext('known', {})])
    expect(() => runner.asExtension('stranger', () => 1)).toThrow(/stranger/)
  })
})

describe('what a hook is handed', () => {
  it('the context carries the extension, its options, the operation, the caller and the hints', async () => {
    let got!: HookContext
    const { runner } = runnerOf([{ extension: ext('reader', { beforeWrite(_e, ctx) { got = ctx; ctx.log.warn('careful'); return { allow: true } } }), options: { strict: true } }])
    const before = Date.now()
    await runner.begin({ operation: 'learn', scopes: ['global'], actor: 'agent', hints: { ticket: 'T-1' }, remoteOnly: true }).beforeWrite({ operation: 'learn', engram })
    expect(got.extension).toEqual({ name: 'reader', version: '1.0.0', options: { strict: true } })
    expect(got.operation).toBe('learn')
    expect(got.scopes).toEqual(['global'])
    expect(got.actor).toBe('agent')
    expect(got.hints).toEqual({ ticket: 'T-1' })
    expect(Object.isFrozen(got.hints)).toBe(true)
    expect(got.remoteOnly).toBe(true)
    expect(got.deadline.at).toBeGreaterThanOrEqual(before + ROOMY.beforeWriteMs)
    expect(got.deadline.remainingMs()).toBeLessThanOrEqual(ROOMY.beforeWriteMs)
    await expect(got.records.list('any')).resolves.toEqual([])
    await expect(got.records.append('any', { a: 1 })).resolves.toBeUndefined()
  })

  it('the time limits are those of section 6, and a beforeWrite limit over 5 s is brought down to 5 s', async () => {
    expect(HOOK_LIMITS).toEqual({ serveDefaultMs: 250, beforeWriteMs: 1000, beforeWriteMaxMs: 5000, observerMs: 5000 })
    const limits: Record<string, number> = {}
    const probe = (name: string) => ext(name, {
      beforeWrite(_e, ctx) { limits[`${name}.beforeWrite`] = ctx.deadline.remainingMs(); return { allow: true } },
      rank(_p, ctx) { limits[`${name}.rank`] = ctx.deadline.remainingMs() },
      afterWrite(_e, ctx) { limits[`${name}.afterWrite`] = ctx.deadline.remainingMs() },
    })
    const runner = createHookRunner([probe('plain'), { extension: probe('long'), before_write_timeout_ms: 60_000 }], { log: collectLog() })!
    const op = runner.begin({ operation: 'learn' })
    await op.beforeWrite({ operation: 'learn', engram })
    await op.rank([{ id: 'a', score: 1 }])
    await op.afterWrite({ operation: 'learn', engram })
    const within = (v: number, limit: number) => v <= limit && v > limit - 200
    expect(within(limits['plain.beforeWrite'], 1000)).toBe(true)
    expect(within(limits['long.beforeWrite'], 5000)).toBe(true)
    expect(within(limits['plain.rank'], 250)).toBe(true)
    expect(within(limits['plain.afterWrite'], 5000)).toBe(true)
  })

  it('serve hooks run under the operation\'s own deadline when it has one', async () => {
    let remaining = -1
    const { runner } = runnerOf([ext('probe', { rank(_p, ctx) { remaining = ctx.deadline.remainingMs() } })])
    await runner.begin({ operation: 'recall', deadlineAt: Date.now() + 3000 }).rank([{ id: 'a', score: 1 }])
    expect(remaining).toBeGreaterThan(2500)
    expect(remaining).toBeLessThanOrEqual(3000)
  })
})

describe('loading', () => {
  it('setup runs once, before the extension\'s first hook', async () => {
    const order: string[] = []
    const { runner } = runnerOf([{ extension: ext('prepared', { beforeWrite() { order.push('hook'); return { allow: true } } }, { async setup(ctx) { await sleep(5); order.push(`setup ${JSON.stringify(ctx.extension.options)}`) } }), options: { a: 1 } }])
    await runner.begin({ operation: 'learn' }).beforeWrite({ operation: 'learn', engram })
    await runner.begin({ operation: 'learn' }).beforeWrite({ operation: 'learn', engram })
    expect(order).toEqual(['setup {"a":1}', 'hook', 'hook'])
  })

  it('an extension whose setup fails is skipped and the log says so; the others still run', async () => {
    const ran: string[] = []
    const { runner, log } = runnerOf([
      ext('broken', { afterWrite() { ran.push('broken') } }, { setup() { throw new Error('bad options') } }),
      ext('fine', { afterWrite() { ran.push('fine') } }),
    ])
    await runner.begin({ operation: 'learn' }).afterWrite({ operation: 'learn', engram })
    expect(ran).toEqual(['fine'])
    expect(log.lines.some(l => l.includes('"broken"') && l.includes('bad options'))).toBe(true)
  })

  it('an empty list makes no runner; a bad registration is refused', () => {
    expect(createHookRunner([])).toBeNull()
    expect(() => createHookRunner([ext('twin', {}), ext('twin', {})])).toThrow(/twin/)
    expect(() => createHookRunner([ext('report', {})])).toThrow(/report/)
    expect(() => createHookRunner([ext('__proto__', {})])).toThrow(/name/)
    expect(() => createHookRunner([{ ...ext('old', {}), apiVersion: 2 as never }])).toThrow(/apiVersion/)
    expect(() => createHookRunner([{ extension: ext('capped', {}), rank_cap: 1.5 }])).toThrow(/rank_cap/)
  })
})
