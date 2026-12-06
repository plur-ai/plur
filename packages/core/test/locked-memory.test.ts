/**
 * A memory the owner locked is forgotten, moved, reworded, unlocked, replaced
 * or beaten in a contradiction only with the owner's confirmation; a memory
 * PLUR locked by itself stays changeable.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'
import type { Engram } from '../src/schemas/engram.js'

const RULE = 'Never push to main without two approving reviews'

describe('a locked memory changes only with the owner’s confirmation', () => {
  let dir: string
  let plur: Plur
  let locked: Engram
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'plur-locked-'))
    writeFileSync(join(dir, 'config.yaml'), 'index: false\nembeddings:\n  enabled: false\n')
    plur = new Plur({ path: dir })
    locked = await plur.learn(RULE, { scope: 'project:app', commitment: 'locked', locked_reason: 'owner rule' })
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const row = async (): Promise<any> => (await new Plur({ path: dir }).rowForChange(locked.id))
  const untouched = async () => {
    const r = await row()
    expect(r).toMatchObject({ statement: RULE, status: 'active', scope: 'project:app', commitment: 'locked' })
    expect(r.relations?.superseded_by ?? []).toEqual([])
  }

  it('forget is refused, names the command, and works once confirmed', async () => {
    for (const o of [undefined, { force: true }, { force: true, scope: 'primary' }]) {
      await expect(plur.forget(locked.id, 'x', o)).rejects.toThrow(new RegExp(`is locked.*plur .*forget ${locked.id}`))
    }
    await untouched()
    await plur.forget(locked.id, 'x', { force: true, ownerConfirmed: true })
    expect((await row()).status).toBe('retired')
  })

  it('forget in a second store file is refused', async () => {
    const other = join(dir, 'other')
    const second = new Plur({ path: other })
    const e = await second.learn('Second store rule about releases', { scope: 'project:two', commitment: 'locked' })
    writeFileSync(join(dir, 'config.yaml'), `index: false\nembeddings:\n  enabled: false\nstores:\n  - path: ${join(other, 'engrams.yaml')}\n    scope: project:two\n`)
    const p = new Plur({ path: dir })
    const seen = (await p.list()).find(x => x.statement.startsWith('Second store'))!
    await expect(p.forget(seen.id, 'x', { force: true })).rejects.toThrow(/is locked/)
    expect((await new Plur({ path: other }).rowForChange(e.id))?.status).toBe('active')
  })

  it('rescope is refused per id, also in a plan; the others still move', async () => {
    const free = await plur.learn('A free memory about tabs', { scope: 'project:app' })
    const r = await plur.rescope([locked.id, free.id], 'global')
    expect(r.results.map(x => [x.status, x.refused_locked])).toEqual([['error', true], ['rescoped', undefined]])
    expect(r.results[0].error).toContain(`rescope ${locked.id} --to global`)
    await untouched()
    expect((await plur.rescope(locked.id, 'global', { ownerConfirmed: true })).success).toBe(true)
    const plan = { version: 1, kind: 'plur.rescope-plan', created_at: '', considered: 1, unmapped: { count: 0, ids: [] },
      items: [{ id: locked.id, from_scope: 'global', to_scope: 'project:app', route: 'local', confidence: 1, reason: '', statement: '' }] }
    const applied = await plur.applyRescopePlan(plan as never)
    expect(applied.applied).toEqual([])
    expect(applied.refused[0].reason).toContain('is locked')
  })

  it('an update may not reword, move, unlock, expire, retire or replace it; a pin and a label may pass', async () => {
    const e = await row()
    const free = await plur.learn('A free memory about spaces', { scope: 'project:app' })
    for (const change of [
      { statement: 'Push to main freely' }, { scope: 'global' }, { commitment: 'leaning' }, { status: 'retired' },
      { locked_reason: 'Auto-locked: cross-scope recurrence detected (3x)' }, { rationale: 'no longer applies' },
      { temporal: { ...e.temporal, valid_until: '2020-01-01' } },
      { relations: { ...e.relations, superseded_by: [free.id] } },
    ]) {
      await expect(plur.updateEngram({ ...e, ...change } as Engram), JSON.stringify(change)).rejects.toThrow(/is locked/)
    }
    const f = (await plur.rowForChange(free.id))!
    await expect(plur.updateEngram({ ...f, relations: { ...f.relations, supersedes: [locked.id] } } as Engram)).rejects.toThrow(/is locked/)
    await untouched()
    expect(await plur.updateEngram({ ...e, tags: ['git'], pinned: true } as Engram)).toBe(true)
    expect(await plur.updateEngram({ ...(await row()), statement: 'Three reviews' } as Engram, { ownerConfirmed: true })).toBe(true)
  })

  it('a save naming it in supersedes is refused on every save path and stores nothing', async () => {
    const ctx = { scope: 'project:app', supersedes: [locked.id] }
    const before = (await plur.list()).length
    await expect(plur.learn('One review is enough', ctx)).rejects.toThrow(/is locked.*--supersedes/)
    await expect(plur.learnRouted('One review is enough', ctx)).rejects.toThrow(/is locked/)
    await expect(plur.learnAsync('One review is enough', ctx)).rejects.toThrow(/is locked/)
    const batch = await plur.learnBatch([{ statement: 'One review is enough', context: ctx }, { statement: 'Unrelated memory of lunch', context: { scope: 'project:app' } }])
    expect(batch.failures.map(f => f.index)).toEqual([0])
    expect((await plur.list()).length).toBe(before + 1)
    await untouched()
    // `ownerConfirmed` is not something a save's context can carry.
    await expect(plur.learn('One review is enough', { ...ctx, ownerConfirmed: true } as never)).rejects.toThrow(/is locked/)
    const neu = await plur.learnRouted('One review is enough', ctx, { ownerConfirmed: true })
    expect((await row()).relations.superseded_by).toEqual([neu.id])
  })

  it('it does not lose a contradiction, and the contradiction stays open', async () => {
    const rival = await plur.learn('Push to main whenever you like', { scope: 'project:app' })
    const { records: [t] } = await plur.recordTensions([{ id_a: locked.id, id_b: rival.id, statement_a: RULE, statement_b: rival.statement, confidence: 1, reason: 'x' } as never])
    await expect(plur.resolveTension(t.id, rival.id)).rejects.toThrow(/is locked.*tensions resolve/)
    await expect(plur.resolveTension(t.id, rival.id, { ownerConfirmed: false })).rejects.toThrow(/is locked/)
    expect(plur.listTensions()[0].status).toBe('detected')
    await untouched()
    await plur.resolveTension(t.id, rival.id, { ownerConfirmed: true })
    expect((await row()).status).toBe('retired')
  })

  it('a review draft wins over it only when no surface said the owner had not confirmed', async () => {
    const draft = await plur.learn('One review is plenty', { scope: 'project:app', commitment: 'draft' })
    const { records: [t] } = await plur.recordTensions([{ id_a: locked.id, id_b: draft.id, statement_a: RULE, statement_b: draft.statement, confidence: 1, reason: 'x' } as never])
    await expect(plur.resolveTension(t.id, draft.id, { ownerConfirmed: false })).rejects.toThrow(/is locked/)
    await untouched()
  })

  it('a journalled change cannot reword or remove it', async () => {
    await expect(plur.beginChange('test').apply(tx => { tx.put({ ...tx.get(locked.id)!, statement: 'x y z' } as Engram) })).rejects.toThrow(/is locked/)
    await expect(plur.beginChange('test').apply(tx => { tx.remove(locked.id) })).rejects.toThrow(/is locked/)
    await untouched()
    const c = await plur.beginChange('test', {}, { ownerConfirmed: true }).apply(tx => { tx.put({ ...tx.get(locked.id)!, rationale: 'because' } as Engram) })
    await expect(plur.undoChange(c.id)).rejects.toThrow(/is locked/)
    await plur.undoChange(c.id, { ownerConfirmed: true })
    expect((await row()).rationale ?? '').toBe('')
  })

  it('a failure report is recorded without rewording it', async () => {
    const p = await plur.learn('Run the deploy script, then check health', { scope: 'project:app', type: 'procedural', commitment: 'locked' })
    const r = await plur.reportFailure(p.id, 'it timed out', async () => 'Do something else')
    expect(r.evolved).toBe(false)
    expect((await plur.rowForChange(p.id))?.statement).toBe('Run the deploy script, then check health')
  })

  it('saving the same text in other scopes does not move it to global', async () => {
    for (const scope of ['project:b', 'project:c', 'local', 'project:d']) await plur.learn(RULE, { scope })
    await untouched()
  })

  it('a memory PLUR locked by itself stays changeable', async () => {
    const S = 'Prefer small pull requests'
    const e = await plur.learn(S, { scope: 'project:a' })
    for (const scope of ['local', 'project:c', 'local', 'user:me', 'local', 'user:you']) await plur.learn(S, { scope })
    expect(await plur.rowForChange(e.id)).toMatchObject({ commitment: 'locked' })
    await plur.forget(e.id, 'x', { force: true })
    expect((await plur.rowForChange(e.id))?.status).toBe('retired')
    // LRN-4: saying it again gives a fresh memory.
    const again = await plur.learn(S, { scope: 'project:a' })
    expect(again.id).not.toBe(e.id)
    expect(again.commitment).not.toBe('locked')
  })
})
