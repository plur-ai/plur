// SEC-5: Telemetry is off by default, opt-in only, and never transmits memory
// text, queries, file paths or scope names.
//
// Exercises the cross-surface matrix helper (`core`, `mcp`) and fetch stub.
import { afterEach, describe, expect, it } from 'vitest'
import { installFetchStub, type FetchStub } from '../helpers/adversarial.js'
import { openSurface, type MatrixSurface, type SurfaceDriver } from '../helpers/surfaces.js'

const CANARY_TEXT = 'Canary secret phrase zeta-telemetry-9941 must never leave the machine.'

describe('SEC-5 telemetry is off by default and makes zero outbound calls', () => {
  let drv: SurfaceDriver | undefined
  let stub: FetchStub | undefined

  afterEach(async () => {
    stub?.restore(); stub = undefined
    await drv?.cleanup(); drv = undefined
  })

  for (const surface of ['core', 'mcp'] as MatrixSurface[]) {
    it(`makes zero outbound network calls during learn, recall and inject by default (${surface})`, async () => {
      stub = installFetchStub(() => new Response('ok', { status: 200 }))
      drv = await openSurface(surface)

      await drv.learn(CANARY_TEXT, { scope: 'global' })
      const recalled = await drv.recall('zeta-telemetry-9941')
      await drv.inject('check zeta-telemetry-9941')

      expect(
        recalled.texts.join('\n'),
        `precondition: memory was saved and found locally via ${surface}`,
      ).toContain('zeta-telemetry-9941')

      const telemetryCalls = stub.requests.filter(r =>
        !r.url.includes('registry.npmjs.org') && !r.url.includes('127.0.0.1'),
      )
      expect(
        telemetryCalls,
        `expected zero telemetry/outbound network calls by default on ${surface}; saw ${JSON.stringify(telemetryCalls.map(r => r.url))}`,
      ).toHaveLength(0)

      for (const req of stub.requests) {
        const serialized = `${req.url} ${JSON.stringify(req.headers)} ${req.body ?? ''}`
        expect(serialized, 'memory text must never appear in any outbound request').not.toContain('zeta-telemetry-9941')
      }
    })
  }
})
