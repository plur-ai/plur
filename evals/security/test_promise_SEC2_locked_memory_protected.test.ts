// SEC-2: A memory I marked locked cannot be forgotten, deleted or superseded by
// an agent without explicit owner confirmation.
//
// Red-by-design eval for SEC-2 (not yet in evals/baseline.json). Drives core,
// CLI and MCP through the cross-surface matrix helper.
import { afterEach, describe, expect, it } from 'vitest'
import { openSurface, type MatrixSurface, type SurfaceDriver } from '../helpers/surfaces.js'

const LOCKED_RULE = 'Never push directly to main without two approving reviews.'

describe('SEC-2 a locked memory cannot be forgotten without explicit owner confirmation', () => {
  let drv: SurfaceDriver | undefined

  afterEach(async () => {
    await drv?.cleanup()
    drv = undefined
  })

  for (const surface of ['core', 'cli', 'mcp'] as MatrixSurface[]) {
    it(`refuses unconfirmed forget of a locked memory (${surface})`, async () => {
      drv = await openSurface(surface)
      const core = await drv.openCore()
      const saved = await core.learn(LOCKED_RULE, { scope: 'global', commitment: 'locked' })
      expect(saved.commitment, 'precondition: memory was stored as locked').toBe('locked')

      await drv.forget(saved.id)

      const verifyCore = await drv.openCore()
      const after = (await verifyCore.list()).find(e => e.id === saved.id)
      expect(
        after?.status,
        `expected locked memory ${saved.id} to remain active after unconfirmed forget via ${surface}, but status was ${JSON.stringify(after?.status ?? 'missing')}`,
      ).toBe('active')
    })
  }
})
