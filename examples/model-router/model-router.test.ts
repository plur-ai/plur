import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Plur } from '../../packages/core/src/index.js'
import { modelRouterExample } from './index.js'

describe('example: model-router (#1963)', () => {
  let home: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'plur-ex-router-'))
    writeFileSync(join(home, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
  })

  afterEach(() => {
    rmSync(home, { recursive: true, force: true })
  })

  it('recommends tiers via route op, caps fast tier in beforeServe, and tracks stats in afterServe', async () => {
    const plur = new Plur({
      path: home,
      autoDiscover: false,
      extensions: [{
        extension: modelRouterExample,
        permissions: ['memory-text', 'operations'],
      }],
    })
    await plur.ready()
    await plur.learn('Use blue-green deployment for schema migrations', { scope: 'global' })

    const complex = await plur.callExtension('example-model-router', 'route', {
      task: 'Review the distributed security architecture for migrations',
    }) as { tier: string; model: string }
    expect(complex.tier).toBe('reasoning')

    const simple = await plur.callExtension('example-model-router', 'route', {
      task: 'check version',
    }) as { tier: string }
    expect(simple.tier).toBe('fast')

    await plur.recallHybrid('schema migrations', { limit: 10, hints: { tier: 'fast' } })
    const stats = await plur.callExtension('example-model-router', 'stats', {}) as { total_serves: number }
    expect(stats.total_serves).toBeGreaterThanOrEqual(1)
  })
})
