import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Plur } from '@plur-ai/core'
import plurImportersExtension from '../src/index.js'

describe('plur-importers first-party extension', () => {
  let root: string

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'plur-ext-importers-')))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('lists sources, previews, and imports Mem0 JSON via apiVersion 1 operations', async () => {
    const plur = new Plur({
      path: root,
      autoDiscover: false,
      configExtensions: false,
      extensions: [{ extension: plurImportersExtension }],
    })
    await plur.ready()

    const sources = await plur.callExtension('plur-importers', 'sources', {}) as {
      sources: Array<{ name: string; implemented: boolean }>
    }
    expect(sources.sources.filter(s => s.implemented).map(s => s.name)).toEqual(['generic', 'gp-engram', 'mem0'])

    const content = JSON.stringify({
      results: [
        { id: 'm1', memory: 'Always run migrations before deploying API containers', categories: ['deploy'] },
      ],
    })
    const preview = await plur.callExtension('plur-importers', 'preview', { from: 'mem0', content }) as {
      total: number
      sample: Array<{ statement: string }>
    }
    expect(preview.total).toBe(1)
    expect(preview.sample[0].statement).toContain('migrations')

    const imported = await plur.callExtension('plur-importers', 'import', { from: 'mem0', content, scope: 'global' }) as {
      saved: number
      errors: number
      ids: string[]
    }
    expect(imported.saved).toBe(1)
    expect(imported.errors).toBe(0)
    expect(imported.ids).toHaveLength(1)

    const stored = await plur.getById(imported.ids[0])
    expect(stored?.statement).toContain('migrations')

    // A-03: arbitrary local file reads via extension operations are refused without inline content
    await expect(
      plur.callExtension('plur-importers', 'preview', { from: 'generic', file: '/etc/passwd' }),
    ).rejects.toThrow(/inline "content"/)
    await expect(
      plur.callExtension('plur-importers', 'import', { from: 'generic', file: '/etc/passwd' }),
    ).rejects.toThrow(/inline "content"/)

    // ADV-05: gp-engram SQLite source and >2 MiB inline content are refused via extension operations
    await expect(
      plur.callExtension('plur-importers', 'preview', { from: 'gp-engram', content: 'x', file: '/tmp/foo.db' }),
    ).rejects.toThrow(/only available via the CLI/)
    await expect(
      plur.callExtension('plur-importers', 'preview', { from: 'generic', content: 'x'.repeat(2 * 1024 * 1024 + 1) }),
    ).rejects.toThrow(/limit is/)
  })
})
