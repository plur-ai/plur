/** `plur outbox --dismiss`: asks the owner at their terminal, shows the server and the text, and does nothing without a yes. */
import { afterEach, expect, it, vi } from 'vitest'
import { dismissRemoval } from '../src/commands/outbox.js'

const plur = {
  pendingRemoval: vi.fn(async () => ({ scope: 'group:test', server: 'https://team.example.com', rows: [{ id: 'ENG-SRV-001', statement: 'A shared fact' }] })),
  dismissRemoval: vi.fn(async () => ['ENG-SRV-001']),
}
afterEach(() => { vi.restoreAllMocks(); plur.dismissRemoval.mockClear() })
const run = async (io: Record<string, unknown>) => {
  vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exited') }) as never)
  for (const s of [process.stdout, process.stderr]) vi.spyOn(s, 'write').mockReturnValue(true)
  return dismissRemoval(plur as never, 'ENG-1', { json: true } as never, io as never)
}

it('a yes at the owner\'s terminal dismisses it', async () => {
  const ask = vi.fn(async (_q: string) => 'yes')
  await run({ stdinIsTTY: true, stdoutIsTTY: true, stderrIsTTY: true, env: {}, ask })
  expect(ask.mock.calls[0][0]).toMatch(/https:\/\/team\.example\.com[\s\S]*A shared fact/)
  expect(plur.dismissRemoval).toHaveBeenCalledWith('ENG-1', { ownerConfirmed: true })
})
it('no terminal, or no yes: nothing changes', async () => {
  const ask = vi.fn(async () => 'yes')
  await expect(run({ stdinIsTTY: false, stdoutIsTTY: false, stderrIsTTY: false, env: {}, ask })).rejects.toThrow('exited')
  expect(ask).not.toHaveBeenCalled()
  await expect(run({ stdinIsTTY: true, stdoutIsTTY: true, stderrIsTTY: true, env: {}, ask: async () => 'no' })).rejects.toThrow('exited')
  expect(plur.dismissRemoval).not.toHaveBeenCalled()
})
