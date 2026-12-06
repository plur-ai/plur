/** `plur learn --readers` and `--as` on the commands that read. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { run as inject } from '../src/commands/inject.js'
import { run as learn } from '../src/commands/learn.js'
import { run as list } from '../src/commands/list.js'
import { run as recall } from '../src/commands/recall.js'

describe('readers on the command line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'plur-cli-readers-'))
  afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }) })
  const out = async (run: typeof learn, ...args: string[]) => {
    let text = ''
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((c: string) => { text += c; return true }) as never)
    try { await run(args, { path: dir, json: true, fast: true } as never) } finally { spy.mockRestore() }
    return text
  }

  it('a memory for Bob is given to Bob and to a driver, not to Cleo', async () => {
    writeFileSync(join(dir, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
    await out(learn, 'The pickup is at the north gate', '--scope', 'global', '--asserted-by', 'ana', '--readers', 'bob, role:driver')
    await out(learn, 'The pickup is on Monday', '--scope', 'global')
    for (const [run, words] of [[recall, ['pickup']], [list, []], [inject, ['pickup']]] as const) {
      expect(await out(run, ...words, '--as', 'bob')).toContain('north gate')
      expect(await out(run, ...words, '--as', 'dan', '--roles', 'driver')).toContain('north gate')
      const cleo = await out(run, ...words, '--as', 'cleo')
      expect(cleo).toContain('on Monday')
      expect(cleo).not.toContain('north gate')
    }
    expect(JSON.parse(await out(recall, 'north gate', '--as', 'bob')).results[0]).toMatchObject({ author: 'ana', readers: 'ana, bob, role:driver' })
  })
})
