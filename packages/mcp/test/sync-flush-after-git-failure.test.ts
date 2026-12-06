/**
 * #1281: `plur_sync` sends the queued team writes even when the git step
 * fails, and says both: the git error, and what became of the queue.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '@plur-ai/core'
import { getToolDefinitions } from '../src/tools.js'

let dir: string, plur: Plur
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'plur-mcp-sync-git-')); plur = new Plur({ path: dir, autoDiscover: false }) })
afterEach(() => { plur.close(); rmSync(dir, { recursive: true, force: true }) })
const sync = () => getToolDefinitions('full').find(t => t.name === 'plur_sync')!.handler({}, plur)

it('flushes, then reports the git failure and the delivery', async () => {
  vi.spyOn(plur, 'sync').mockRejectedValue(new Error('Please tell me who you are'))
  const flush = vi.spyOn(plur, 'flushOutbox').mockResolvedValue({ flushed: 2, failed: 0, deferred: 0, held: 0, skipped: 0, expired_warnings: [] })
  await expect(sync()).rejects.toThrow(/Please tell me who you are[\s\S]*2 queued team write\(s\) were delivered/)
  expect(flush).toHaveBeenCalledTimes(1)
})

it('a failed flush after a failed git step hides neither', async () => {
  vi.spyOn(plur, 'sync').mockRejectedValue(new Error('git broke'))
  vi.spyOn(plur, 'flushOutbox').mockRejectedValue(new Error('flush broke'))
  await expect(sync()).rejects.toThrow(/git broke[\s\S]*flush broke/)
})
