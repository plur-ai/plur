import { describe, it, expect, vi } from 'vitest'
import * as entry from '../src/index.js'

// V2 >=2.0.23 selects default.setup.
describe('plugin entry module', () => {
  it('provides the native V2 plugin definition', () => {
    expect(entry.default).toEqual({ id: 'plur', setup: entry.setupV2 })
    expect(typeof entry.setupV2).toBe('function')
    expect(Object.keys(entry).sort()).toEqual(['default', 'setupV2'])
  })

  it('returns a quiet no-op cleanup when native session hooks are absent', async () => {
    const old = process.env.PLUR_DEBUG
    process.env.PLUR_DEBUG = '1'
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const dispose = await entry.default.setup({ location: {} } as any)
      if (typeof dispose === 'function') await dispose()
      expect(log).not.toHaveBeenCalled()
    } finally {
      log.mockRestore()
      if (old === undefined) delete process.env.PLUR_DEBUG
      else process.env.PLUR_DEBUG = old
    }
  })
})
