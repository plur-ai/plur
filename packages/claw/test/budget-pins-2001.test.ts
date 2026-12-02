/**
 * #2001 — OpenClaw: the configured injection budget (config.yaml
 * `injection_budget`, default 4000) reaches both inject calls, with no
 * hard-coded 2000. `assemble()` rebuilds the memory block for every prompt
 * build and keeps nothing from the previous one, so every block offers the
 * pins.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { PlurContextEngine } from '../src/context-engine.js'
import plugin from '../src/index.js'
import { buildLargeFixture, writeFixtureStore, LARGE_QUERY } from '../../core/test/helpers/injection-fixture.js'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
function store(config: string): string {
  const d = mkdtempSync(join(tmpdir(), 'plur-claw-2001-'))
  dirs.push(d)
  writeFileSync(join(d, 'config.yaml'), config)
  return d
}

describe('OpenClaw: budget and pins (#2001)', () => {
  it('assemble() injects with config.yaml injection_budget and offers the pins on every call', async () => {
    const engine = new PlurContextEngine({ path: store('injection_budget: 1234\nembeddings:\n  enabled: false\n') })
    const spy = vi.spyOn(engine.plur, 'injectHybrid')
    for (const text of ['first question about deploys', 'second question about deploys']) {
      await engine.assemble({ sessionId: 's1', messages: [{ role: 'user', content: text }] as never })
    }
    expect(spy).toHaveBeenCalledTimes(2)
    for (const call of spy.mock.calls) expect(call[1]).toMatchObject({ budget: 1234, include_pinned: true })
  })

  it('an explicit engine option still wins', async () => {
    const engine = new PlurContextEngine({ path: store('injection_budget: 1234\n'), injection_budget: 999 })
    const spy = vi.spyOn(engine.plur, 'injectHybrid')
    await engine.assemble({ sessionId: 's1', messages: [{ role: 'user', content: 'deploy question' }] as never })
    expect(spy.mock.calls[0][1]).toMatchObject({ budget: 999 })
  })

  it('before_prompt_build uses the configured budget', async () => {
    const d = mkdtempSync(join(tmpdir(), 'plur-claw-2001-hook-'))
    dirs.push(d)
    writeFixtureStore(d, buildLargeFixture(300).engrams, 'injection_budget: 300\nembeddings:\n  enabled: false\nindex: false\n')
    const handlers: Record<string, Array<(e: any, c: any) => any>> = {}
    const api = {
      pluginConfig: { path: d },
      config: { agents: { defaults: { workspace: join(d, 'ws') } } },
      logger: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
      registerContextEngine: () => {},
      on: (event: string, h: (e: any, c: any) => any) => { (handlers[event] ??= []).push(h) },
      registerCommand: () => {}, registerCli: () => {}, registerService: () => {},
    }
    plugin.register(api as any)
    const [out] = await Promise.all((handlers.before_prompt_build ?? []).map(h => h({ prompt: LARGE_QUERY }, {})))
    const text = String(out?.prependContext ?? '')
    expect(text).toContain('plur-memory')
    // 300 tokens hold about six 50-token fixture engrams; 2000 held forty.
    expect((text.match(/Pinned situational rule \d+|Vendor export rule \d+/g) ?? []).length).toBeLessThanOrEqual(8)
  })
})
