/**
 * #2001 — OpenCode v2: the configured injection budget reaches the inject
 * call and the pins are offered on every recall (the block is rebuilt for
 * every request). The host fake is the one v2-lifecycle.test.ts uses.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const fake = vi.hoisted(() => ({ instances: [] as any[], policy: new Map<string, any>() }))
vi.mock('@plur-ai/core', async original => {
  const actual = await original<typeof import('@plur-ai/core')>()
  return { ...actual,
    Plur: vi.fn(function(this: any, options: any) {
      this.options = options
      this.storageRoot = process.env.PLUR_PATH
      this.config = { auto_learn: true }
      this.resolveFolderPolicy = vi.fn((dir: string) => fake.policy.get(dir) ?? { mode: 'on', source: 'map', scope: 'local', remoteAllowed: false })
      this.bindFolderPolicy = vi.fn()
      this.bindFolderUnresolved = vi.fn()
      this.isDirectoryTrusted = () => false
      this.injectionBudget = () => 4321
      this.injectHybrid = vi.fn(async () => ({ marker: options.cwd }))
      this.learnRouted = vi.fn(async () => ({}))
      this.endFolderNonceSession = vi.fn()
      this.close = vi.fn()
      fake.instances.push(this)
    }),
    renderMemoryBlock: ({ injection }: any) => `memory:${injection.marker}`,
    skippedStoreNotice: () => '',
    semanticSearchNotice: () => null,
  }
})
const { default: definition } = await import('../src/index.js')
const tick = async () => { for (let i=0;i<20;i++) await new Promise(r => setTimeout(r, 0)) }
const user = (id: string, text = 'No, the API uses snake_case not camelCase.') => ({ id, type: 'user', text })
const report = '---\n🧠 I learned:\n- Tests must run before merging.'
const closers: Array<() => Promise<void>> = []
function host(storage = new Map<string, any>()) {
  const hooks = new Map<string, any>()
  const locations = new Map([['s1', '/project/one'], ['s2', '/project/two']])
  const history = new Map<string, any[]>([['s1', [user('u1')]], ['s2', [user('u2')]]])
  const queue: any[] = []; let wake: (() => void) | undefined
  const ctx = {
    location: { directory: '/wrong/plugin-load-folder' },
    session: {
      hook: vi.fn(async (name: string, cb: any) => { hooks.set(name, cb); return { dispose: async () => { hooks.delete(name) } } }),
      get: vi.fn(async ({ sessionID }: any) => ({ id: sessionID, location: { directory: locations.get(sessionID) } })),
      context: vi.fn(async ({ sessionID }: any) => history.get(sessionID) ?? []),
    },
    storage: {
      get: vi.fn(async (key: string) => storage.get(key)),
      set: vi.fn(async (key: string, value: any) => { storage.set(key, structuredClone(value)) }),
      remove: vi.fn(async (key: string) => { storage.delete(key) }),
    },
    event: { subscribe: ({ signal }: any) => (async function* () {
      signal.addEventListener('abort', () => wake?.(), { once: true })
      while (!signal.aborted) {
        if (!queue.length) await new Promise<void>(r => { wake = r })
        while (queue.length && !signal.aborted) yield queue.shift()
      }
    })() },
  }
  return { ctx, hooks, history, locations, storage,
    async start() {
      const close = await (definition as any).setup(ctx)
      closers.push(close); return close as () => Promise<void>
    },
    async context(id = 's1', kind = 'context') {
      const request = { sessionID: id, system: [], messages: [], tools: {} }
      await hooks.get(kind)(request); return request
    },
    async event(type: string, data: any) { queue.push({ type, data }); wake?.(); await tick() },
  }
}
let fixtureRoot: string
beforeEach(() => {
  fake.instances.length = 0
  fake.policy.clear()
  fixtureRoot = mkdtempSync(join(tmpdir(), 'plur-v2-2001-'))
  for (const name of ['home', 'store']) mkdirSync(join(fixtureRoot, name))
  vi.stubEnv('HOME', join(fixtureRoot, 'home'))
  vi.stubEnv('PLUR_PATH', join(fixtureRoot, 'store'))
})
afterEach(async () => {
  try { for (const close of closers.splice(0)) await close() }
  finally { vi.unstubAllEnvs(); rmSync(fixtureRoot, { recursive: true, force: true }) }
})

describe('OpenCode v2: budget and pins (#2001)', () => {
  // The v2 context hook rebuilds request.system for every request; nothing of
  // the previous block stays, so each recall offers the pins.
  it('recall passes injection_budget and offers the pins', async () => {
    const h = host(); await h.start()
    const first = await h.context()
    await tick()
    expect(first.system).toEqual([{ type: 'text', text: 'memory:/project/one' }])
    const call = fake.instances[0].injectHybrid.mock.calls[0]
    expect(call[1]).toMatchObject({ budget: 4321, include_pinned: true })
  })
})
