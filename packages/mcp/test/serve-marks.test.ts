/** plur_recall (both modes), plur_similarity_search and plur_get show a draft as waiting for review and a replaced memory as replaced. */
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
    ['plur_recall keyword', 'plur_recall', { query: 'greenhouse', mode: 'keyword' }],
    ['plur_recall hybrid', 'plur_recall', { query: 'greenhouse' }],
    ['plur_similarity_search', 'plur_similarity_search', { query: 'greenhouse' }],
    ['plur_get', 'plur_get', {}],
  ] as const) {
    it(name, async () => {
      vi.spyOn(plur, 'similaritySearch').mockImplementation(async () => (await plur.list()).map(engram => ({ engram, score: 0.9 })))
      const res = await getToolDefinitions('full').find(t => t.name === tool)!
        .handler(tool === 'plur_get' ? { ids: [draft, old, fix] } : args, plur) as any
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
})
