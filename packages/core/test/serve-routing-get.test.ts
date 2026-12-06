/** A forgotten memory is not found by id: its text reaches no caller. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Plur } from '../src/index.js'

const SAID = 'The vault door code is kept in the blue binder'

describe('reading a memory by id goes through the serving rule', () => {
  let dir: string
  let plur: Plur
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-route-get-'))
    writeFileSync(join(dir, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
    plur = new Plur({ path: dir, autoDiscover: false })
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('getByIds leaves a forgotten memory out', async () => {
    const gone = await plur.learn(SAID, { scope: 'global' })
    const kept = await plur.learn('Kettles are descaled monthly', { scope: 'global' })
    await plur.forget(gone.id, 'x', { force: true })
    expect((await plur.getByIds([gone.id, kept.id])).map(e => e.id)).toEqual([kept.id])
  })

  it('getById answers null for a forgotten memory, and the store keeps the row', async () => {
    const gone = await plur.learn(SAID, { scope: 'global' })
    await plur.forget(gone.id, 'x', { force: true })
    expect(await plur.getById(gone.id)).toBeNull()
    expect(readFileSync(join(dir, 'engrams.yaml'), 'utf8')).toContain(gone.id)
  })

  it('the owner can ask core for a forgotten memory explicitly', async () => {
    const gone = await plur.learn(SAID, { scope: 'global' })
    await plur.forget(gone.id, 'x', { force: true })
    expect(await plur.getById(gone.id, { ownerForensic: true })).toMatchObject({ status: 'retired', statement: SAID })
  })

  it('code that changes a row still loads a forgotten one', async () => {
    const gone = await plur.learn(SAID, { scope: 'global' })
    await plur.forget(gone.id, 'x', { force: true })
    expect((await plur.rowForChange(gone.id))?.status).toBe('retired')
  })

  it('a draft, a replaced and an expired memory are still found by id', async () => {
    const draft = await plur.learn('Draft: lunch is at noon', { scope: 'global', commitment: 'draft' })
    const old = await plur.learn('Lunch is at one', { scope: 'global' })
    await plur.learn('Lunch is at two, not one', { scope: 'global', supersedes: [old.id] })
    const expired = await plur.learn('The fair runs this week', { scope: 'global', valid_until: '2020-01-01' } as never)
    const ids = [draft.id, old.id, expired.id]
    expect((await plur.getByIds(ids)).map(e => e.id).sort()).toEqual([...ids].sort())
    for (const id of ids) expect((await plur.getById(id))?.id).toBe(id)
  })

  it('a provenance record of a forgotten memory carries no statement, even when asked for one', async () => {
    const gone = await plur.learn(SAID, { scope: 'global' })
    await plur.forget(gone.id, 'x', { force: true })
    const record = await plur.provenanceFor(gone.id, { includeStatement: true, mode: 'local' })
    expect(record).toBeTruthy()
    expect(JSON.stringify(record)).not.toContain('blue binder')
  })
})
