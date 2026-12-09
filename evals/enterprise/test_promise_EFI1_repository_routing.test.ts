import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { enterpriseFixture } from '../helpers/enterprise-install.js'
import plugin from '../../packages/opencode/src/index.js'

let f: Awaited<ReturnType<typeof enterpriseFixture>> | undefined
afterEach(async () => { await f?.close(); vi.unstubAllEnvs() })
it('EFI-1 an unrelated repository keeps recall and saves local, with an authorized repository as control', async () => {
  f = await enterpriseFixture()
  vi.stubEnv('HOME', f.home)
  vi.stubEnv('PLUR_PATH', f.store)
  vi.stubEnv('PLUR_REMOTE_RECALL', 'on')
  vi.stubEnv('PLUR_DISABLE_EMBEDDINGS', '1')
  vi.stubEnv('PLUR_AUTO_DISCOVER', '0')
  for (const mapped of [true, false]) {
    writeFileSync(join(f.store, 'config.yaml'), JSON.stringify({
      index: false,
      embeddings: { enabled: false },
      auto_learn: true,
      stores: [{ ...f.entry, discovery: { ...f.entry.discovery,
        project_paths: { [f.scope]: mapped ? 'team/app' : 'team/another' } } }],
    }), { mode: 0o600 })
    const recallBefore = f.stub.recallCalls
    const appendBefore = f.stub.appendCalls
    const localBefore = (await f.open().list()).length
    const sessionID = `fixture-${mapped}`
    const hooks = new Map<string, (request: any) => Promise<void>>()
    const storage = new Map<string, unknown>()
    const ctx = {
      location: { directory: f.repo },
      session: {
        hook: async (name: string, cb: (request: any) => Promise<void>) => {
          hooks.set(name, cb)
          return { dispose: async () => { hooks.delete(name) } }
        },
        get: async () => ({ id: sessionID, location: { directory: f.repo } }),
        context: async () => [{
          id: `message-${mapped}`,
          type: 'user',
          text: `No, always run release checks for the ${mapped ? 'mapped' : 'unrelated'} repository, not manually.`,
        }],
      },
      storage: {
        get: async (key: string) => storage.get(key),
        set: async (key: string, value: unknown) => { storage.set(key, structuredClone(value)) },
        remove: async (key: string) => { storage.delete(key) },
      },
      event: {
        subscribe: ({ signal }: { signal: AbortSignal }) => (async function* () {
          await new Promise<void>(resolve => { signal.addEventListener('abort', () => resolve(), { once: true }) })
        })(),
      },
    }
    const dispose = await plugin.setup(ctx as any)
    try {
      await hooks.get('context')!({ sessionID, system: [], messages: [], tools: {} })
    } finally {
      if (typeof dispose === 'function') await dispose()
    }
    expect(f.stub.recallCalls - recallBefore, 'Only the authorized repository may ask the server for memories').toBe(mapped ? 1 : 0)
    expect(f.stub.appendCalls - appendBefore, 'An unrelated repository must retain its unscoped save locally').toBe(mapped ? 1 : 0)
    const localAfter = (await f.open().list()).length
    expect(localAfter - localBefore, 'An unrelated repository must retain its unscoped save locally').toBe(mapped ? 0 : 1)
  }
  expect(f.stub.appendCalls, 'The positive control must save once; the unrelated repository must not send').toBe(1)
})
