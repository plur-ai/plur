// Feedback and forget: the store named in the options, read-only stores by bare id, and what a forget says about
// stores it could not reach.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'

const ID = 'ENG-2026-09-01-099'
let dir: string, plur: Plur
let calls: string[]
const realFetch = globalThis.fetch
/** host -> the rows it holds, or 'down'. */
let hosts: Record<string, 'down' | { rows: Record<string, string>; refuseDelete?: boolean }>

const open = (stores: object[]) => {
  writeFileSync(join(dir, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, stores }))
  plur = new Plur({ path: dir, autoDiscover: false })
}
const store = (host: string, scope: string, readonly = false) => ({ url: `https://${host}.example.com/sse`, token: 'tok', scope, shared: true, readonly })
const changes = () => calls.filter(c => !c.startsWith('GET'))

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'plur-store-option-'))
  calls = []
  globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    const method = init?.method ?? 'GET'
    const host = hosts[url.hostname.split('.')[0]]
    calls.push(`${method} ${url.hostname.split('.')[0]}${url.pathname}`)
    if (host === 'down') throw new TypeError('fetch failed')
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    const id = /\/engrams\/([^/]+)/.exec(url.pathname)?.[1]
    if (!id) return json(url.pathname.endsWith('/me') ? { username: 'u', scopes: [] } : { engrams: [], rows: [], total: 0 })
    const scope = host.rows[decodeURIComponent(id)]
    if (!scope) return json({ error: 'not found' }, 404)
    if (method === 'DELETE' && host.refuseDelete) return json({ error: 'forbidden' }, 403)
    return json({ id: ID, scope, status: 'active', data: { id: ID, statement: 'Deploys run on Friday', scope, status: 'active', type: 'behavioral' } })
  }) as never
})
afterEach(() => { plur?.close(); globalThis.fetch = realFetch; rmSync(dir, { recursive: true, force: true }) })

describe('a bare id whose row is inside a read-only store', () => {
  const acts: Array<[string, () => Promise<unknown>]> = [
    ['forget', () => plur.forget(ID, 'x', { force: true })],
    ['feedback', () => plur.feedback(ID, 'positive')],
    ['pin', () => plur.setPinned(ID, true)],
  ]
  const parent = store('one', 'group:acme'), child = store('one', 'group:acme/ops', true)
  for (const [order, stores] of [['parent first', [parent, child]], ['child first', [child, parent]]] as const) {
    it.each(acts)(`%s is refused, ${order}`, async (_, act) => {
      hosts = { one: { rows: { [ID]: 'group:acme/ops' } } }
      open([...stores])
      await expect(act()).rejects.toThrow(/readonly store/)
      expect(changes()).toEqual([])
    })
    it.each(acts)(`%s on the parent's own row works, ${order}`, async (_, act) => {
      hosts = { one: { rows: { [ID]: 'group:acme' } } }
      open([...stores])
      await act()
      expect(changes()).toHaveLength(1)
    })
  }
  it.each(acts)('%s: a read-only store on another server does not count', async (_, act) => {
    hosts = { one: { rows: { [ID]: 'group:acme/ops' } }, two: { rows: {} } }
    open([store('one', 'group:acme'), store('two', 'group:acme/ops', true)])
    await act()
    expect(changes()).toHaveLength(1)
  })
})

it('no method that takes a memory or its id changes a row of a read-only store by bare id', async () => {
  const row = { id: ID, statement: 'Deploys run on Friday', scope: 'group:acme/ops', status: 'active', type: 'procedural', activation: { retrieval_strength: 0.7, storage_strength: 1, frequency: 0, last_accessed: '2026-09-01' } }
  const first: Record<string, unknown> = { id: ID, ids: [ID], idOrIds: ID, engramId: ID, engram_id: ID, updated: row, engram: row, engrams: [row] }
  const llm = async () => 'Deploys run on Monday'
  /** Arguments after the first, for methods that need more than nothing. */
  const more: Record<string, unknown[][]> = {
    forget: [[{ force: true }], ['why', { force: true }]], feedback: [['positive'], ['negative', { source: 'explicit' }]],
    setPinned: [[true], [false]], setPinnedAsync: [[true], [false]], setPinPriority: [[90]], rescope: [['global'], ['group:acme']],
    reportFailure: [['it failed', llm]], releaseHeldDraft: [[{ ownerConfirmed: true }]],
    updateEngram: [[], [{ ownerConfirmed: true }]], uploadLocal: [[{ includePrivate: true }]],
  }
  const walked: string[] = []
  // The engine's methods as written: on the class itself they are wrapped.
  const folder = join(__dirname, '..', 'src', 'plur')
  const sources: Record<string, string> = {}
  for (const file of readdirSync(folder).filter(f => f.endsWith('.ts'))) {
    for (const [name, group] of Object.entries(await import(join(folder, file)))) {
      if (!name.endsWith('Methods')) continue
      for (const [key, d] of Object.entries(Object.getOwnPropertyDescriptors(group as object))) if (typeof d.value === 'function' && !key.startsWith('_')) sources[key] = String(d.value)
    }
  }
  for (const stores of [[store('one', 'group:acme'), store('one', 'group:acme/ops', true)], [store('one', 'group:acme/ops', true), store('one', 'group:acme')]]) {
    hosts = { one: { rows: { [ID]: 'group:acme/ops' } } }
    open(stores)
    for (const [name, source] of Object.entries(sources)) {
      const fn = (plur as any)[name]
      const param = /^(?:async\s+)?[\w$]+\s*\(\s*([\w$]+)/.exec(source)?.[1] ?? ''
      if (!(param in first)) continue
      walked.push(name)
      for (const rest of more[name] ?? [[]]) {
        const changed = (): string[] => changes().filter(c => /\/engrams\//.test(c))
        for (const extra of param === 'updated' ? [{}, { pinned: true }, { status: 'retired' }, { statement: 'Other words' }] : [null]) {
          const arg = extra ? { ...row, ...extra } : first[param]
          try { await fn.call(plur, arg, ...rest) } catch { /* refused is fine */ }
          expect(changed(), `${name}(${JSON.stringify(rest)})`).toEqual([])
        }
      }
    }
    plur.close()
  }
  expect(walked).toEqual(expect.arrayContaining(['forget', 'feedback', 'setPinned', 'updateEngram', 'reportFailure', 'rescope', 'setPinPriority', 'uploadLocal']))
}, 60_000)

describe('forget and stores it could not reach', () => {
  it('a refusal by the store that holds it comes first', async () => {
    hosts = { one: 'down', two: { rows: { [ID]: 'group:b' }, refuseDelete: true } }
    open([store('one', 'group:a'), store('two', 'group:b')])
    await expect(plur.forget(ID)).rejects.toThrow(/exists in group:b but the server refused to retire it/)
  })
  it('a success names every store that did not answer', async () => {
    hosts = { one: 'down', two: 'down', three: { rows: { [ID]: 'group:c' } } }
    open([store('one', 'group:a'), store('two', 'group:b'), store('three', 'group:c')])
    const { warnings } = await plur.forget(ID)
    expect(warnings.join(' ')).toMatch(/group:a.*group:b/)
  })
})

describe('the store as an option', () => {
  beforeEach(() => { hosts = { one: { rows: { [ID]: 'group:acme' } } }; open([store('one', 'group:acme')]) })
  it.each(['store', 'scope'])('feedback and forget take { %s }', async key => {
    await plur.feedback(ID, 'positive', { [key]: 'group:acme', source: 'explicit' })
    await plur.forget(ID, { [key]: 'group:acme', reason: 'moved', force: true })
    expect(changes()).toHaveLength(2)
    await expect(plur.feedback(ID, 'positive', { [key]: 'primary' })).rejects.toThrow(/not found in primary store/)
  })
  it('the positional form still works, and two different stores are refused', async () => {
    await plur.feedback(ID, 'positive', 'group:acme')
    await plur.forget(ID, 'moved', { scope: 'group:acme' })
    expect(changes()).toHaveLength(2)
    await expect(plur.feedback(ID, 'positive', { store: 'primary', scope: 'group:acme' })).rejects.toThrow(/store and scope/)
    await expect(plur.forget(ID, { store: 'primary', scope: 'group:acme' })).rejects.toThrow(/store and scope/)
    await expect(plur.feedback(ID, 'positive', { store: ' ' })).rejects.toThrow(/non-empty/)
    expect(changes()).toHaveLength(2)
  })
})
