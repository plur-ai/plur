/** `plur recall --tags a,b`: only memories with one of the tags, and the limit counts those. */
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '@plur-ai/core'
import { FLAGS, run } from '../src/commands/recall.js'

const dir = mkdtempSync(join(tmpdir(), 'plur-cli-tags-'))
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }) })
it('filters by tag', async () => {
  writeFileSync(join(dir, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
  const plur = new Plur({ path: dir, autoDiscover: false })
  for (let n = 0; n < 4; n++) await plur.learn(`Harbour harbour harbour crane ${'abcd'[n]}`, { scope: 'global' })
  const tagged = [await plur.learn('The harbour opens at six', { scope: 'global', tags: ['Times'] }), await plur.learn('The harbour master is Ana', { scope: 'global', tags: ['people'] })]
  await plur.learn('The harbour cat is Tom', { scope: 'global', tags: ['cats'] })
  expect(FLAGS).toContain('--tags')
  for (const fast of [true, false]) {
    let text = ''
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((c: string) => { text += c; return true }) as never)
    try { await run(['harbour', '--tags', 'times, people', '--limit', '2'], { path: dir, json: true, fast } as never) } finally { spy.mockRestore() }
    expect(JSON.parse(text).results.map((r: any) => r.id).sort()).toEqual(tagged.map(e => e.id).sort())
  }
})
