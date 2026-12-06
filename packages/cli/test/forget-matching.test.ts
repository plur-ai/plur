/** `plur forget --matching`, `--suppressions` and `--lift`. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '@plur-ai/core'
import { run } from '../src/commands/forget.js'

describe('plur forget by content', () => {
  const dir = mkdtempSync(join(tmpdir(), 'plur-cli-forget-content-'))
  afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }) })
  const out = async (...args: string[]) => {
    let text = ''
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((c: string) => { text += c; return true }) as never)
    try { await run(args, { path: dir, json: true } as never) } finally { spy.mockRestore() }
    return JSON.parse(text)
  }

  it('lists first, forgets the exact matches with --all, and lifts only at a terminal', async () => {
    writeFileSync(join(dir, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
    const plur = new Plur({ path: dir, autoDiscover: false })
    const a = await plur.learn('The pickup code is 84417', { scope: 'global' })
    expect(await out('--matching', '84417')).toMatchObject({ dry_run: true, matches: [{ id: a.id }] })
    const done = await out('--matching', '84417', '--all')
    expect(done).toMatchObject({ success: true, forgotten: [a.id] })
    expect(await out('--suppressions')).toMatchObject({ count: 1, suppressions: [{ id: done.suppression, status: 'active' }] })
    vi.spyOn(process, 'exit').mockImplementation(((c: number) => { throw new Error(`exit ${c}`) }) as never)
    vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never)
    await expect(out('--lift', done.suppression)).rejects.toThrow('exit 1')
    expect(plur.suppressions()[0].status).toBe('active')
    // A common word is the owner's to confirm, at a terminal; there is none here.
    const b = await plur.learn('Walk with the dog', { scope: 'global' })
    await expect(out('--matching', 'with', '--all')).rejects.toThrow('exit 1')
    expect((await plur.getById(b.id))?.status).toBe('active')
    expect(plur.suppressions()).toHaveLength(1)
  })
})
