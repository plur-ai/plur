import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Plur } from '@plur-ai/core'
import { plurGraphExtension } from '../src/index.js'

describe('plur-graph extension', () => {
  let home: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'plur-ext-graph-'))
    writeFileSync(join(home, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
  })

  afterEach(() => {
    rmSync(home, { recursive: true, force: true })
  })

  it('registers with Plur and runs stats, anonymised render, and readiness check', async () => {
    const plur = new Plur({
      path: home,
      autoDiscover: false,
      extensions: [{
        extension: plurGraphExtension,
        permissions: ['memory-text', 'operations'],
      }],
    })
    await plur.ready()
    await plur.learn('Secret codename Apollo lives in global store', { scope: 'global', domain: 'secret.ops' })

    const stats = await plur.callExtension('plur-graph', 'stats', {}) as { engrams: number; associations: number }
    expect(stats.engrams).toBe(1)
    expect(stats.associations).toBe(0)

    const outFile = join(home, 'graph-out.html')
    const rendered = await plur.callExtension('plur-graph', 'render', { anonymise: true, out: outFile }) as {
      file: string
      bytes: number
      engrams: number
      anonymised: boolean
    }
    expect(rendered.file).toBe(outFile)
    expect(rendered.bytes).toBeGreaterThan(1000)
    expect(rendered.engrams).toBe(1)
    expect(rendered.anonymised).toBe(true)
    const html = readFileSync(rendered.file, 'utf8')
    expect(html).toContain('<!doctype html>')
    expect(html).not.toContain('Apollo')
    expect(html).not.toContain('secret.ops')

    const checks = await plur.extensionChecks()
    expect(checks.some(c => c.extension === 'plur-graph' && c.check === 'graph-readiness' && c.status === 'ok')).toBe(true)
  })
})
