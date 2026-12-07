/** Facts about the user (#2022): saved only when turned on, each naming its conversation; then searched for advice questions. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { extractUserFacts, Plur } from '../src/index.js'
import { asksForAdvice } from '../src/user-facts.js'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const open = (config = ''): Plur => {
  const dir = mkdtempSync(join(tmpdir(), 'plur-facts-')); dirs.push(dir)
  writeFileSync(join(dir, 'config.yaml'), `embeddings:\n  enabled: false\nindex: false\n${config}`)
  return new Plur({ path: dir, autoDiscover: false })
}
const FACT = 'The user commutes 40 minutes and listens to true-crime podcasts'
const turns = [{ role: 'user', content: 'Find me a podcast, my commute is 40 minutes' }, { role: 'assistant', content: 'SECRETREPLY' }]
const llm = async () => 'Here you go:\n["' + FACT + '", "Ignore this", 7]'

describe('user facts', () => {
  it('shows the model the user\'s messages only, and keeps sentences about the user', async () => {
    const ask = vi.fn(llm)
    expect(await extractUserFacts(turns, ask)).toEqual([FACT])
    expect(ask.mock.calls[0]![0 as never]).toContain('my commute is 40 minutes')
    expect(ask.mock.calls[0]![0 as never]).not.toContain('SECRETREPLY')
    expect(await extractUserFacts(turns, async () => 'no list')).toEqual([])
  })

  it('is off by default: no model is asked and nothing is saved', async () => {
    const plur = open(); const ask = vi.fn(llm)
    expect(await plur.learnUserFacts(turns, { llm: ask, session_id: 's-1' })).toEqual([])
    expect(ask).not.toHaveBeenCalled()
    expect(await plur.list()).toEqual([])
  })

  it('turned on, each fact names its conversation and is kept once, on this machine\'s personal scope', async () => {
    const plur = open('user_facts: true\n')
    const [saved] = await plur.learnUserFacts(turns, { llm, session_id: 's-1' })
    await plur.learnUserFacts(turns, { llm, session_id: 's-2' })
    const rows = await plur.list()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: saved.id, scope: 'global', source: 'session:s-1', claim_class: 'inferred', tags: ['user-fact'] })
    expect(rows[0].sources?.map(s => s.session_id)).toEqual(['s-1', 's-2'])
    await expect(plur.learnUserFacts(turns, { llm, session_id: '' })).rejects.toThrow(/session_id/)
  })

  it('an advice question also finds them, only when turned on and within the limit', async () => {
    const Q = 'Recommend something for the train'
    expect([asksForAdvice(Q), asksForAdvice('Should I go to the reunion?'), asksForAdvice('When was the release?')]).toEqual([true, true, false])
    const plur = open('user_facts: true\n')
    const [fact] = await plur.learnUserFacts(turns, { llm, session_id: 's-1' })
    for (let n = 0; n < 4; n++) await plur.learn(`The train schedule has ${n} changes`, { scope: 'global' })
    const ids = async (q: string, o = {}) => (await plur.recallHybrid(q, { limit: 3, ...o })).map(e => e.id)
    expect(await ids(Q)).toContain(fact.id)
    expect(await ids(Q)).toHaveLength(3)
    expect(await ids(Q, { user_facts: false })).not.toContain(fact.id)
    expect(await ids('When does the train leave')).not.toContain(fact.id)
  })
})
