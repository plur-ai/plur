/**
 * #2001 — OpenCode (v1 plugin): the configured injection budget reaches the
 * inject call, and every rebuilt block carries the pins. The memory block
 * lives in `experimental.chat.system.transform`, which OpenCode runs for
 * EVERY request and does not keep: the previous request's copy of the pins
 * is gone, so each block must hold them.
 */
import { describe, it, expect, vi } from 'vitest'
import { PlurPlugin } from '../src/index.js'
import { folderOn } from './folder-fixture.js'

const fakePlur = () => folderOn({
  injectionBudget: () => 1234,
  injectHybrid: vi.fn().mockResolvedValue({ count: 1, directives: '[ENG-PIN] PINNED-LINE', constraints: '', text: '' }),
}, '/tmp/p')

describe('OpenCode v1: budget and pins (#2001)', () => {
  it('recall passes injection_budget and offers the pins, every turn', async () => {
    const plur = fakePlur()
    const hooks = await PlurPlugin({ directory: '/tmp/p', _plur: plur } as any)
    for (const id of ['msg_1', 'msg_2']) {
      await hooks['chat.message']!({ sessionID: 'ses_1' } as any, { message: { id }, parts: [{ id: `p_${id}`, type: 'text', text: 'hello there' }] } as any)
    }
    expect(plur.injectHybrid).toHaveBeenCalledTimes(2)
    for (const call of plur.injectHybrid.mock.calls) {
      expect(call[1]).toMatchObject({ budget: 1234, include_pinned: true })
    }
  })

  it('every system transform carries the pins', async () => {
    const plur = fakePlur()
    const hooks = await PlurPlugin({ directory: '/tmp/p', _plur: plur } as any)
    await hooks['chat.message']!({ sessionID: 'ses_1' } as any, { message: { id: 'msg_1' }, parts: [] } as any)
    for (let i = 0; i < 3; i++) {
      const out = { system: ['base prompt'] }
      await hooks['experimental.chat.system.transform']!({ sessionID: 'ses_1', model: {} } as any, out as any)
      expect(out.system.join('\n')).toContain('PINNED-LINE')
    }
  })
})
