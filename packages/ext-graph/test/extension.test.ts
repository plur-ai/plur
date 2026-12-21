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

    const rendered = await plur.callExtension('plur-graph', 'render', { anonymise: true }) as {
      file: string
      bytes: number
      engrams: number
      anonymised: boolean
    }
    expect(rendered.file).toContain('plur-graph-')
    expect(rendered.file.endsWith('plur-graph.html')).toBe(true)
    expect(rendered.bytes).toBeGreaterThan(1000)
    expect(rendered.engrams).toBe(1)
    expect(rendered.anonymised).toBe(true)
    const html = readFileSync(rendered.file, 'utf8')
    expect(html).toContain('<!doctype html>')
    expect(html).not.toContain('Apollo')
    expect(html).not.toContain('secret.ops')

    // A-03: arbitrary out path and path-traversal filenames are refused
    await expect(
      plur.callExtension('plur-graph', 'render', { out: join(home, 'evil.html') }),
    ).rejects.toThrow(/arbitrary "out"/)
    await expect(
      plur.callExtension('plur-graph', 'render', { filename: '../evil.html' }),
    ).rejects.toThrow(/invalid filename/)

    const checks = await plur.extensionChecks()
    expect(checks.some(c => c.extension === 'plur-graph' && c.check === 'graph-readiness' && c.status === 'ok')).toBe(true)

    // R3-GE-04: render refuses writing to local disk when ctx.remoteOnly is true
    const remoteOnlyCtx = {
      home,
      remoteOnly: true,
      memory: { list: async () => [], now: () => new Date() },
    } as unknown as Parameters<NonNullable<typeof plurGraphExtension.operations>['render']['run']>[1]
    await expect(
      plurGraphExtension.operations!.render.run({}, remoteOnlyCtx),
    ).rejects.toThrow(/remote-only/)
  })
})
