import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pluginManifestV1Schema } from '@paperclipai/shared'
import { describe, expect, it } from 'vitest'
import manifest from '../src/manifest.js'

describe('manifest', () => {
  it("passes Paperclip's own validation", () => {
    expect(pluginManifestV1Schema.safeParse(manifest).error?.issues ?? []).toEqual([])
  })
  it('asks for nothing beyond providing a connector', () => {
    expect(manifest.capabilities).toEqual(['connectors.provide'])
  })
  it('has the version of package.json', () => {
    expect(manifest.version).toBe(JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')).version)
  })
  it('marks forgetting as destructive and recalling as read', () => {
    const tools = manifest.apps![0]!.methods[0]!.tools as { list: Array<{ name: string; risk: string }> }
    expect(Object.fromEntries(tools.list.map(t => [t.name, t.risk]))).toEqual({
      plur_recall: 'read', plur_learn: 'write', plur_feedback: 'write', plur_forget: 'destructive',
    })
  })
})
