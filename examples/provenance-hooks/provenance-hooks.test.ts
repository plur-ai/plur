import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Plur } from '../../packages/core/src/index.js'
import { provenanceHooksExample } from './index.js'

describe('example: provenance-hooks (#1962)', () => {
  let home: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'plur-ex-prov-'))
    writeFileSync(join(home, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
  })

  afterEach(() => {
    rmSync(home, { recursive: true, force: true })
  })

  it('records hash-chained receipts on afterWrite and verifies intact chain', async () => {
    const plur = new Plur({
      path: home,
      autoDiscover: false,
      extensions: [{
        extension: provenanceHooksExample,
        permissions: ['memory-text', 'operations'],
      }],
    })
    await plur.ready()

    await plur.learn('Always verify database backups before running migrations', { scope: 'global' })
    await plur.learn('Pin container base image digests in CI', { scope: 'global' })

    const verified = await plur.callExtension('example-provenance-hooks', 'verify', {}) as {
      ok: boolean
      entries: number
    }
    expect(verified).toEqual({ ok: true, entries: 2 })

    const checks = await plur.extensionChecks()
    expect(checks.some(c => c.extension === 'example-provenance-hooks' && c.check === 'provenance-chain' && c.status === 'ok')).toBe(true)
  })
})
