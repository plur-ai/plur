/**
 * #1894 (inject part): `plur_inject` takes a `mode` argument, and
 * `plur_inject_hybrid` is a deprecated alias for `plur_inject` with
 * `mode: 'hybrid'`: it logs the deprecation and replies exactly as
 * `plur_inject` does in that mode.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Plur } from '@plur-ai/core'
import { getToolDefinitions } from '../src/tools.js'

const TASK = 'deploy the billing service'

describe('plur_inject mode and the plur_inject_hybrid alias (#1894)', () => {
  let plur: Plur
  let dir: string
  const tools = getToolDefinitions('full')
  const call = async (name: string, args: Record<string, unknown>) =>
    tools.find(t => t.name === name)!.handler(args, plur) as Promise<Record<string, unknown>>

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'plur-inject-mode-'))
    plur = new Plur({ path: dir })
    await plur.learn('Deploy billing with blue-green rollouts and a smoke test', { scope: 'global' })
    await plur.learn('Never deploy billing on Fridays without a rollback plan', { scope: 'global' })
    await plur.learn('The office kitchen closes at six', { scope: 'global' })
  })
  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  })

  it('declares mode on plur_inject, keyword by default', () => {
    const schema = tools.find(t => t.name === 'plur_inject')!.inputSchema as unknown as { properties: Record<string, { enum?: string[] }> }
    expect(schema.properties.mode.enum).toEqual(['keyword', 'hybrid'])
  })

  it('without mode, plur_inject runs the keyword injection (no hybrid fields)', async () => {
    const res = await call('plur_inject', { task: TASK })
    expect(res.injected_ids).toBeInstanceOf(Array)
    expect(res).not.toHaveProperty('mode')
    expect(res).not.toHaveProperty('remote')
  })

  it('mode "hybrid" runs the hybrid injection and reports its mode', async () => {
    const res = await call('plur_inject', { task: TASK, mode: 'hybrid' })
    expect(['hybrid', 'hybrid-degraded']).toContain(res.mode)
  })

  it('plur_inject_hybrid logs a deprecation and replies as plur_inject with mode "hybrid"', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const viaAlias = await call('plur_inject_hybrid', { task: TASK, budget: 1500 })
    const logged = errors.mock.calls.map(c => c.join(' ')).join('\n')
    expect(logged).toMatch(/plur_inject_hybrid is deprecated/)
    expect(logged).toMatch(/plur_inject with mode: "hybrid"/)
    errors.mockClear()
    const viaMode = await call('plur_inject', { task: TASK, budget: 1500, mode: 'hybrid' })
    expect(errors.mock.calls.map(c => c.join(' ')).join('\n')).not.toMatch(/deprecated/)
    // Each injection has its own id.
    expect({ ...viaAlias, injection_id: '' }).toEqual({ ...viaMode, injection_id: '' })
    expect((viaAlias.injected_ids as string[]).length).toBeGreaterThan(0)
  })

  it('the alias is marked deprecated in its description', () => {
    const alias = tools.find(t => t.name === 'plur_inject_hybrid')!
    expect(alias.description).toMatch(/^\[Deprecated since 0\.24\.1/)
  })
})
