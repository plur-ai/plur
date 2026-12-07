/** Recall, list and similarity search show a draft as waiting for review and a replaced memory as replaced, in text and in JSON. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '@plur-ai/core'
import { run as recall } from '../src/commands/recall.js'
import { run as list } from '../src/commands/list.js'
import { run as similar } from '../src/commands/similarity-search.js'

describe('the CLI shows what a memory must be read with', () => {
  let dir: string
  let draft: string, old: string, fix: string
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'plur-cli-marks-'))
    writeFileSync(join(dir, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
    const plur = new Plur({ path: dir, autoDiscover: false })
    draft = (await plur.learn('Greenhouse vents open at dawn', { scope: 'global', commitment: 'draft' })).id
    old = (await plur.learn('Greenhouse lamps go off at nine', { scope: 'global' })).id
    fix = (await plur.learn('Greenhouse lamps go off at ten', { scope: 'global', supersedes: [old] })).id
  })
  afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }) })

  const output = async (run: typeof recall, args: string[], json: boolean): Promise<string> => {
    let text = ''
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((c: string) => { text += c; return true }) as never)
    try { await run(args, { path: dir, json, fast: true } as never) } finally { spy.mockRestore() }
    return text
  }

  for (const [name, run, args] of [['recall', recall, ['greenhouse', '--include-replaced']], ['list', list, ['--include-replaced']], ['similarity-search', similar, ['greenhouse', '--include-replaced']]] as const) {
    it(name, async () => {
      if (run === similar) {
        vi.spyOn(Plur.prototype, 'similaritySearch').mockImplementation(async function (this: Plur, _q, o) {
          return (await this.list({ include_replaced: o?.include_replaced })).map(engram => ({ engram, score: 0.9 }))
        })
      }
      const lines = (await output(run, [...args], false)).split('\n')
      expect(lines.find(l => l.includes('vents'))).toContain('[waiting for review]')
      expect(lines.find(l => l.includes('at nine'))).toContain(`[replaced by ${fix}]`)
      expect(lines.find(l => l.includes('at ten'))).not.toMatch(/waiting for review|replaced/)

      const out = JSON.parse(await output(run, [...args], true))
      const rows = (out.results ?? out.engrams) as Array<Record<string, unknown>>
      const row = (id: string) => rows.find(r => (r.id ?? r.engram_id) === id)!
      expect(row(draft)).toMatchObject({ marks: ['awaiting_review'] })
      expect(row(old)).toMatchObject({ marks: ['replaced'], replaced_by: [fix] })
      expect(row(fix)).not.toHaveProperty('marks')
    })
  }
})
