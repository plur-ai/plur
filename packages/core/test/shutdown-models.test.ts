// shutdownModels releases both model kinds (#1014), and PLUR_MODEL_THREADS reaches the runtime (#904).
import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'child_process'
import { join } from 'path'

const disposed: string[] = []
const options: Array<{ session_options?: unknown }> = []
const model = (name: string) => Object.assign(async () => ({ logits: { data: new Float32Array([1]), dims: [1, 1] } }), { dispose: async () => { disposed.push(name) } })
const load = (name: string) => ({ from_pretrained: async (_id: string, o: { session_options?: unknown }) => { options.push(o); return model(name) } })

vi.mock('../src/embedders/transformers-base.js', async importOriginal => {
  const real = await importOriginal<typeof import('../src/embedders/transformers-base.js')>()
  return {
    ...real,
    importTransformers: async () => ({ AutoTokenizer: { from_pretrained: async () => async () => ({}) }, AutoModelForSequenceClassification: load('reranker') }),
    verifyPinnedModel: async () => async () => {},
    refuseMissingModelOffline: async () => {},
    resolveLoadCacheDir: async () => null,
  }
})

const { makeTransformersCrossEncoder } = await import('../src/rerankers/transformers-cross-encoder.js')
const { modelSessionOptions } = await import('../src/embedders/session-options.js')
const { shutdownModels } = await import('../src/shutdown-models.js')

afterEach(() => { vi.unstubAllEnvs(); disposed.length = 0; options.length = 0 })

describe('shutdownModels', () => {
  it('releases a loaded reranker, which loads again when it is next used', async () => {
    const reranker = makeTransformersCrossEncoder('test', 'test/model')
    await reranker.score('q', 'd')
    await shutdownModels()
    expect(disposed).toEqual(['reranker'])
    await reranker.score('q', 'd')
    expect(options).toHaveLength(2)
    await shutdownModels()
  })

  it('does nothing when no model was loaded', async () => {
    await expect(shutdownModels()).resolves.toBeUndefined()
  })
})

it('PLUR_MODEL_THREADS sets the runtime\'s threads; unset or not a number, the runtime decides', async () => {
  expect(modelSessionOptions({ PLUR_MODEL_THREADS: '1' })).toEqual({ session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 } })
  for (const v of [undefined, '', '0', 'x']) expect(modelSessionOptions({ PLUR_MODEL_THREADS: v })).toEqual({})
  vi.stubEnv('PLUR_MODEL_THREADS', '1')
  await makeTransformersCrossEncoder('threads', 'test/threads').score('q', 'd')
  expect(options[0].session_options).toEqual({ intraOpNumThreads: 1, interOpNumThreads: 1 })
  await shutdownModels()
})

// The reproduction of #904: needs a Mac and a downloaded model. Run it with PLUR_TEST_MODEL_EXIT=1.
it.skipIf(process.platform !== 'darwin' || process.env.PLUR_TEST_MODEL_EXIT !== '1')('a process that used a model with one thread exits without an abort', () => {
  const script = `import('${join(__dirname, '..', 'dist', 'index.js')}').then(async ({ embed }) => { await embed('hello'); process.exit(0) })`
  const r = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, PLUR_MODEL_THREADS: '1' }, encoding: 'utf8', timeout: 120_000 })
  expect(r.status, r.stderr).toBe(0)
  expect(r.stderr).not.toContain('libc++abi')
}, 130_000)
