/**
 * Regression test: a `Plur` instance whose config.yaml sets
 * `embeddings.enabled: false` must keep that setting scoped to itself and
 * never clobber process-global embedding state for other `Plur` instances.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import yaml from 'js-yaml'
import { Plur } from '../src/index.js'
import {
  _setCachedEmbedder,
  embedderStatus,
  isEmbeddingsEnabled,
  resetEmbedder,
  setEmbeddingsEnabled,
} from '../src/embeddings.js'

let tmp: string
const prevEnabled = isEmbeddingsEnabled()

function makeStubEmbedder() {
  const vec = (text: string): Float32Array => {
    const out = new Float32Array(4)
    const lower = text.toLowerCase()
    out[0] = lower.includes('deploy') || lower.includes('release') ? 0.9 : 0.1
    out[1] = lower.includes('database') || lower.includes('postgres') ? 0.9 : 0.1
    out[2] = 0.2
    out[3] = 0.1
    const norm = Math.hypot(out[0], out[1], out[2], out[3])
    for (let i = 0; i < out.length; i++) out[i] /= norm
    return out
  }
  return {
    name: 'stub-isolation',
    dim: 4,
    modelId: 'stub-isolation-v1',
    embed: async (text: string) => vec(text),
    embedBatch: async (texts: string[]) => texts.map(vec),
  }
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'plur-emb-isolation-'))
  setEmbeddingsEnabled(true)
  _setCachedEmbedder(makeStubEmbedder())
})

afterEach(() => {
  resetEmbedder()
  setEmbeddingsEnabled(prevEnabled)
  rmSync(tmp, { recursive: true, force: true })
})

describe('per-instance embeddings.enabled isolation', () => {
  it('one Plur instance with embeddings.enabled: false does not disable embeddings on another instance', async () => {
    const dirDisabled = join(tmp, 'store-disabled')
    const dirEnabled = join(tmp, 'store-enabled')
    mkdirSync(dirDisabled, { recursive: true })
    mkdirSync(dirEnabled, { recursive: true })

    writeFileSync(join(dirDisabled, 'config.yaml'), yaml.dump({ embeddings: { enabled: false } }))
    writeFileSync(join(dirEnabled, 'config.yaml'), yaml.dump({ embeddings: { enabled: true } }))

    const disabledPlur = new Plur({ path: dirDisabled })
    const enabledPlur = new Plur({ path: dirEnabled })

    // Process-global state must remain enabled.
    expect(isEmbeddingsEnabled()).toBe(true)
    expect(embedderStatus().disabled).toBe(false)
    expect(embedderStatus().available).toBe(true)

    // Per-instance embedderStatus reflects each instance's own config.
    expect(disabledPlur.embedderStatus().disabled).toBe(true)
    expect(disabledPlur.embedderStatus().available).toBe(false)
    expect(enabledPlur.embedderStatus().disabled).toBe(false)
    expect(enabledPlur.embedderStatus().available).toBe(true)

    await disabledPlur.learn('Always verify release artifacts before publishing', { type: 'behavioral', scope: 'global' })
    await enabledPlur.learn('Always run database migrations before starting postgres', { type: 'behavioral', scope: 'global' })

    // Disabled instance runs keyword-only (bm25-only) and returns no semantic results.
    const disabledHybrid = await disabledPlur.recallHybridWithMeta('release artifacts')
    expect(disabledHybrid.mode).toBe('bm25-only')
    expect(await disabledPlur.recallSemantic('release artifacts')).toEqual([])

    const disabledInject = await disabledPlur.injectHybrid('release artifacts')
    expect(disabledInject.mode).toBe('bm25-only')

    // Enabled instance continues to run full hybrid & semantic search unaffected.
    const enabledHybrid = await enabledPlur.recallHybridWithMeta('postgres migrations')
    expect(enabledHybrid.mode).toBe('hybrid')
    const enabledSemantic = await enabledPlur.recallSemantic('postgres migrations')
    expect(enabledSemantic.length).toBeGreaterThan(0)

    const enabledInject = await enabledPlur.injectHybrid('postgres migrations')
    expect(enabledInject.mode).toBe('hybrid')
  })

  it('process-global setEmbeddingsEnabled(false) still overrides all instances', () => {
    const dirEnabled = join(tmp, 'store-global-off')
    mkdirSync(dirEnabled, { recursive: true })
    writeFileSync(join(dirEnabled, 'config.yaml'), yaml.dump({ embeddings: { enabled: true } }))

    const instance = new Plur({ path: dirEnabled })
    expect(instance.embedderStatus().disabled).toBe(false)

    setEmbeddingsEnabled(false, 'disabled for test')
    expect(isEmbeddingsEnabled()).toBe(false)
    expect(instance.embedderStatus().disabled).toBe(true)
    expect(instance.embedderStatus().disabledReason).toBe('disabled for test')
  })
})
