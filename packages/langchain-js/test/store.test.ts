import { END, START, StateGraph, Annotation, type LangGraphRunnableConfig } from '@langchain/langgraph'
import { Plur } from '@plur-ai/core'
import { describe, expect, it, vi } from 'vitest'
import { PlurStore } from '../src/index.js'
import { tempStore, warnings } from './fixture.js'

const ALICE = ['memories', 'alice']

function open(scope = 'project:app') {
  const { plurPath, plur } = tempStore()
  return { plurPath, plur, store: new PlurStore(scope, { plurPath }) }
}

describe('PlurStore', () => {
  it('puts, gets, replaces and deletes by exact key', async () => {
    const { store, plur } = open()
    await store.put(ALICE, 'drink', { text: 'tea', n: [1, { deep: null }] })
    await store.put(ALICE, 'Drink', { text: 'coffee' })
    expect(await store.get(ALICE, 'drink')).toMatchObject({ namespace: ALICE, key: 'drink', value: { text: 'tea', n: [1, { deep: null }] } })
    expect((await store.get(ALICE, 'drink'))?.createdAt.getTime()).toBeGreaterThan(Date.now() - 2 * 86_400_000)
    await store.put(ALICE, 'drink', { text: 'water' })
    expect((await store.get(ALICE, 'drink'))?.value).toEqual({ text: 'water' })
    expect(await plur.list({ domain: 'langgraph.store' })).toHaveLength(2)
    await store.delete(ALICE, 'drink')
    expect(await store.get(ALICE, 'drink')).toBeNull()
    expect((await store.get(ALICE, 'Drink'))?.value).toEqual({ text: 'coffee' })
    await store.put(ALICE, 'drink', { text: 'water' })
    expect((await store.get(ALICE, 'drink'))?.value).toEqual({ text: 'water' })
  })

  it('keeps awkward keys and values exactly', async () => {
    const { store } = open()
    const key = 'a "quoted" \\ key: {} #0123456789abcdef\nline'
    const value = { text: 'x\u2028y\u0085z "q" } #ff', emoji: '🧠', ['__proto__x']: 1.5, empty: {} }
    await store.put(ALICE, key, value)
    expect((await store.get(ALICE, key))?.value).toEqual(value)
  })

  it('the same item in two namespaces stays two items', async () => {
    const { store } = open()
    await store.put(ALICE, 'k', { v: 1 })
    await store.put(['memories', 'bob'], 'k', { v: 1 })
    await store.put(['memories', 'alice', 'deep'], 'k', { v: 2 })
    expect(await store.search(ALICE)).toMatchObject([{ key: 'k', value: { v: 1 } }])
    expect(await store.listNamespaces()).toEqual([ALICE, ['memories', 'alice', 'deep'], ['memories', 'bob']])
    expect(await store.listNamespaces({ prefix: ['*', 'alice'], maxDepth: 2 })).toEqual([ALICE])
    expect(await store.listNamespaces({ suffix: ['bob'] })).toEqual([['memories', 'bob']])
    expect(await store.listNamespaces({ limit: 1, offset: 1 })).toEqual([['memories', 'alice', 'deep']])
  })

  it('searches by text, filter, limit and offset', async () => {
    const { store } = open()
    await store.put(ALICE, 'a', { text: 'prefers tea', n: 1 })
    await store.put(ALICE, 'b', { text: 'has a red bicycle', n: 2 })
    await store.put(ALICE, 'c', { text: 'lives in Ljubljana', n: 3 })
    const keys = async (o: Parameters<PlurStore['search']>[1]) => (await store.search(ALICE, o)).map(i => i.key)
    const recall = vi.spyOn(Plur.prototype, 'recallHybridWithMeta')
    expect((await keys({ query: 'bicycle' }))[0]).toBe('b')
    expect(recall.mock.calls[0][1]).toMatchObject({ remote: false })
    recall.mockRestore()
    expect(await keys({ filter: { n: 2 } })).toEqual(['b'])
    expect(await keys({ filter: { n: { $gt: 1, $ne: 3 } } })).toEqual(['b'])
    expect(await keys({ filter: { n: { $in: [1, 3] } } })).toEqual(['a', 'c'])
    expect(await keys({ filter: { missing: { $lt: 5 } } })).toEqual([])
    expect(await keys({ limit: 1, offset: 1 })).toEqual(['b'])
    await expect(keys({ filter: { n: { $near: 1 } } })).rejects.toThrow('$near')
  })

  it('runs a batch in order, and two writes of one key at once leave one item', async () => {
    const { store, plur } = open()
    const [, got] = await store.batch([
      { namespace: ALICE, key: 'k', value: { v: 1 } },
      { namespace: ALICE, key: 'k' },
    ])
    expect(got).toMatchObject({ value: { v: 1 } })
    await Promise.all([2, 3, 4].map(v => store.put(ALICE, 'k', { v })))
    expect(await plur.list({ domain: 'langgraph.store' })).toHaveLength(1)
  })

  it('reads an item the Python package wrote, and does not read an edited one', async () => {
    const { store, plur } = open()
    const PYTHON = 'langgraph store item "drink": {"text": "Alice prefers “tea”", "b": [1, 2.5, true, null], "a": {"y": 1, "x": {}}} #b3d7b940561e5209'
    await plur.learn(PYTHON, { scope: 'project:app:memories:alice', domain: 'langgraph.store' })
    await plur.learn(PYTHON.replace('tea', 'gin'), { scope: 'project:app:memories:alice', domain: 'langgraph.store' })
    expect(await store.search(ALICE)).toMatchObject([{ key: 'drink', value: { text: 'Alice prefers “tea”', b: [1, 2.5, true, null], a: { y: 1, x: {} } } }])
  })

  it('refuses a scope, a namespace and a value it cannot keep', async () => {
    const { store } = open()
    for (const scope of ['global', 'project:', 'project:a b', 'group:x/y']) expect(() => new PlurStore(scope)).toThrow('project:my-app')
    await expect(store.put(['a b'], 'k', { v: 1 })).rejects.toThrow('letters, digits')
    await expect(store.search([])).rejects.toThrow('letters, digits')
    await expect(store.put(ALICE, 'k', { v: 1n })).rejects.toThrow()
    await expect(store.put(ALICE, 'k', [1] as never)).rejects.toThrow('plain object')
  })

  it('does not keep a value PLUR takes for a secret, or a namespace on a team server; both are reported', async () => {
    const said = warnings()
    const { store, plur, plurPath } = open()
    await store.put(ALICE, 'key', { v: 'sk-ant-' + 'api03-' + 'a1B2'.repeat(12) })
    expect(await plur.list()).toEqual([])
    expect(said).toEqual([expect.stringContaining('"key"')])
    plur.addStore('', 'project:app:memories:alice', { url: 'http://127.0.0.1:9', token: 'x' } as never)
    const other = new PlurStore('project:app', { plurPath })
    await other.put(ALICE, 'k', { v: 1 })
    expect(await other.get(ALICE, 'k')).toBeNull()
    expect(said.at(-1)).toContain('team server')
  })

  it('where memory is off or PLUR fails it is empty, saves nothing and does not stop a graph', async () => {
    const said = warnings()
    const off = tempStore({ mode: 'off' })
    const broken = tempStore()
    const list = vi.spyOn(Plur.prototype, 'list')
    const State = Annotation.Root({ found: Annotation<unknown> })
    for (const { plurPath } of [off, broken]) {
      if (plurPath === broken.plurPath) list.mockRejectedValue(new Error('disk is gone'))
      const graph = new StateGraph(State)
        .addNode('n', async (_s, config: LangGraphRunnableConfig) => {
          await config.store!.put(ALICE, 'k', { v: 1 })
          return { found: [await config.store!.get(ALICE, 'k'), await config.store!.search(ALICE)] }
        })
        .addEdge(START, 'n').addEdge('n', END)
        .compile({ store: new PlurStore('project:app', { plurPath }) })
      expect((await graph.invoke({})).found).toEqual([null, []])
    }
    list.mockRestore()
    expect(await off.plur.list()).toEqual([])
    expect(await broken.plur.list()).toEqual([])
    expect(said[0]).toContain('memory is off')
    expect(said.slice(1).join()).toContain('disk is gone')
  })
})
