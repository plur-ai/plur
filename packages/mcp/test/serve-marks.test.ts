/** plur_recall (both modes), plur_similarity_search and plur_get show a draft as waiting for review and a replaced memory, when asked for, as replaced. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '@plur-ai/core'
import { getToolDefinitions } from '../src/tools.js'

describe('the tools show what a memory must be read with', () => {
  let dir: string
  let plur: Plur
  let draft: string, old: string, fix: string
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'plur-mcp-marks-'))
    writeFileSync(join(dir, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
    plur = new Plur({ path: dir, autoDiscover: false })
    draft = (await plur.learn('Greenhouse vents open at dawn', { scope: 'global', commitment: 'draft' })).id
    old = (await plur.learn('Greenhouse lamps go off at nine', { scope: 'global' })).id
    fix = (await plur.learn('Greenhouse lamps go off at ten', { scope: 'global', supersedes: [old] })).id
  })
  afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }) })

  for (const [name, tool, args] of [
    ['plur_recall keyword', 'plur_recall', { query: 'greenhouse', mode: 'keyword', include_replaced: true }],
    ['plur_recall hybrid', 'plur_recall', { query: 'greenhouse', include_replaced: true }],
    ['plur_similarity_search', 'plur_similarity_search', { query: 'greenhouse', include_replaced: true }],
    ['plur_get', 'plur_get', { include_replaced: true }],
  ] as const) {
    it(name, async () => {
      vi.spyOn(plur, 'similaritySearch').mockImplementation(async (_q, o) => (await plur.list({ include_replaced: o?.include_replaced })).map(engram => ({ engram, score: 0.9 })))
      const res = await getToolDefinitions('full').find(t => t.name === tool)!
        .handler(tool === 'plur_get' ? { ...args, ids: [draft, old, fix] } : args, plur) as any
      const row = (id: string) => (res.results ?? res.engrams).find((r: any) => (r.id ?? r.engram_id) === id)
      expect(row(draft)).toMatchObject({ marks: ['awaiting_review'] })
      expect(row(old)).toMatchObject({ marks: ['replaced'], replaced_by: [fix] })
      expect(row(fix)).not.toHaveProperty('marks')
      if (tool === 'plur_get') return
      expect(row(draft).statement).toContain('[waiting for review]')
      expect(row(old).statement).toContain(`[replaced by ${fix}]`)
      expect(row(fix).statement).toBe('Greenhouse lamps go off at ten')
    })
  }

  it('without being asked, plur_recall gives the correction only, and plur_get names it', async () => {
    const tool = (name: string) => getToolDefinitions('full').find(t => t.name === name)!
    const found = await tool('plur_recall').handler({ query: 'greenhouse lamps', mode: 'keyword' }, plur) as any
    expect(found.results.map((r: any) => r.id)).toContain(fix)
    expect(found.results.map((r: any) => r.id)).not.toContain(old)
    const got = await tool('plur_get').handler({ ids: [old, 'ENG-2020-01-01-001'] }, plur) as any
    expect(got).toMatchObject({ engrams: [], not_found: ['ENG-2020-01-01-001'], replaced: [{ id: old, replaced_by: [fix] }] })
  })
})
