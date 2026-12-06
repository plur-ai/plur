/** PRV-12: once a request names an agent, other agents' memories, and those of people it does not act for, are not given to it. */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'
import type { Requester } from '../src/serve-rule.js'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const open = (config = '', opts: { requester?: Requester; dir?: string } = {}): Plur => {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), 'plur-agents-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'config.yaml'), `embeddings:\n  enabled: false\nindex: false\n${config}`)
  return new Plur({ path: dir, autoDiscover: false, ...(opts.requester ? { requester: opts.requester } : {}) })
}
const Q = 'deploy the billing service'
async function seed(plur: Plur) {
  const save = async (scope: string, word: string, extra = {}) => (await plur.learn(`Deploy the billing service ${word}`, { scope, ...extra })).id
  return {
    alpha: await save('agent:alpha', 'slowly'), alphaPin: await save('agent:alpha:notes', 'carefully', { pinned: true }),
    beta: await save('agent:beta', 'quickly'), all: await save('global', 'twice'),
    ana: await save('user:ana', 'on Mondays'), bob: await save('user:bob', 'on Tuesdays'),
  }
}
const reads = (p: Plur, o: { scope?: string; requester?: Requester; session?: string }) => Promise.all([
  p.recall(Q, o).then(r => r.map(e => e.id)), p.recallHybrid(Q, o).then(r => r.map(e => e.id)), p.list(o).then(r => r.map(e => e.id)),
  p.inject(Q, { ...o, dial_session: o.session, mode: 'unified' }).then(r => r.injected_ids), p.inject(Q, { ...o, dial_session: o.session, mode: 'legacy' }).then(r => r.injected_ids),
])

describe('agent isolation', () => {
  it('a request that names no agent reads as before', async () => {
    const plur = open(); const m = await seed(plur)
    for (const ids of await reads(plur, {})) expect(ids).toEqual(expect.arrayContaining([m.alpha, m.beta, m.all]))
  })

  it('an agent named by its scope, by the request or by its session gets its own memories and no other agent\'s', async () => {
    const plur = open(); const m = await seed(plur)
    plur.setSessionScope('agent:beta', { session: 's1' })
    for (const how of [{ scope: 'agent:beta' }, { scope: 'agent:beta:today' }, { requester: { agent: 'beta' } }, { session: 's1' }]) {
      for (const ids of await reads(plur, how)) {
        expect(ids, JSON.stringify(how)).toContain(m.beta)
        expect(ids, JSON.stringify(how)).toContain(m.all)
        expect(ids, JSON.stringify(how)).not.toContain(m.alpha)
        expect(ids, JSON.stringify(how)).not.toContain(m.alphaPin)
      }
    }
  })

  it('what the surface says about who is asking wins over a scope in the request', async () => {
    const writer = open(); const m = await seed(writer)
    const beta = open('', { dir: writer.getStorageRoot(), requester: { agent: 'agent:beta' } })
    expect((await beta.list({ scope: 'agent:alpha' })).map(e => e.id)).not.toContain(m.alpha)
    expect(await beta.getById(m.alpha)).toBeNull()
    expect((await beta.getByIds([m.alpha, m.beta])).map(e => e.id)).toEqual([m.beta])
    expect((await beta.listPinned()).map(e => e.id)).toEqual([])
    expect(JSON.stringify(await beta.receipt())).not.toContain('slowly')
  })

  it('another person\'s memories are closed too, once it is known whom the agent acts for', async () => {
    const plur = open('provenance:\n  identity: ana\n'); const m = await seed(plur)
    const ids = (await plur.list({ scope: 'agent:beta' })).map(e => e.id)
    expect(ids).toContain(m.ana)
    expect(ids).not.toContain(m.bob)
    const unknown = open(); const n = await seed(unknown)
    expect((await unknown.list({ scope: 'agent:beta' })).map(e => e.id)).toEqual(expect.arrayContaining([n.ana, n.bob]))
  })

  it('the owner can open one agent\'s memories to all', async () => {
    const plur = open('shared_agents:\n  - alpha\n'); const m = await seed(plur)
    for (const ids of await reads(plur, { scope: 'agent:beta' })) expect(ids).toContain(m.alpha)
  })
})
