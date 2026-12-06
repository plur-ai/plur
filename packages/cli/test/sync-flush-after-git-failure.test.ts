/**
 * #1281: `plur sync` sends the queued team writes even when the git step
 * fails, and says both: the git error, and what became of the queue.
 */
import { expect, it, vi } from 'vitest'

const mockPlur = {
  sync: vi.fn(async () => { throw new Error('Please tell me who you are') }),
  flushOutbox: vi.fn(async () => ({ flushed: 2, failed: 0, deferred: 0, held: 0, skipped: 0, expired_warnings: [] as string[] })),
  outboxCount: vi.fn(async () => 1),
}
vi.mock('../src/plur.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/plur.js')>()
  return { ...mod, createPlur: () => mockPlur as never }
})
import { run } from '../src/commands/sync.js'

it('flushes, then fails with the git error and the delivery', async () => {
  await expect(run([], { json: true })).rejects.toThrow(/Please tell me who you are[\s\S]*2 queued team write\(s\) were delivered, 1 still queued/)
  expect(mockPlur.flushOutbox).toHaveBeenCalledTimes(1)
})
