/**
 * #2001 — MCP: `plur_inject` (both modes) and `plur_session_start` inject
 * with config.yaml `injection_budget` (default 4000) when the caller gives
 * no budget, and an explicit `budget` argument still wins.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Plur } from '@plur-ai/core'
import { getToolDefinitions, _resetSessionTelemetry } from '../src/tools.js'

describe('MCP injection budget (#2001)', () => {
  let plur: Plur
  let dir: string
  const tools = getToolDefinitions('full')
  const call = (name: string, args: Record<string, unknown> = {}) => tools.find(t => t.name === name)!.handler(args, plur)

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'plur-mcp-2001-'))
    writeFileSync(join(dir, 'config.yaml'), 'injection_budget: 1234\nembeddings:\n  enabled: false\nindex: false\n')
    plur = new Plur({ path: dir })
    await plur.learn('The deploy target is the blue cluster', { scope: 'global', type: 'behavioral' })
    _resetSessionTelemetry()
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it('plur_inject (keyword) passes the configured budget', async () => {
    const spy = vi.spyOn(plur, 'inject')
    await call('plur_inject', { task: 'deploy target' })
    expect(spy.mock.calls[0][1]).toMatchObject({ budget: 1234 })
  })

  it('plur_inject (hybrid) passes the configured budget', async () => {
    const spy = vi.spyOn(plur, 'injectHybrid')
    await call('plur_inject', { task: 'deploy target', mode: 'hybrid' })
    expect(spy.mock.calls[0][1]).toMatchObject({ budget: 1234 })
  })

  it('an explicit budget argument wins', async () => {
    const spy = vi.spyOn(plur, 'inject')
    await call('plur_inject', { task: 'deploy target', budget: 500 })
    expect(spy.mock.calls[0][1]).toMatchObject({ budget: 500 })
  })

  it('plur_session_start passes the configured budget', async () => {
    const hybrid = vi.spyOn(plur, 'injectHybrid')
    const keyword = vi.spyOn(plur, 'inject')
    await call('plur_session_start', { task: 'deploy target' })
    const calls = [...hybrid.mock.calls, ...keyword.mock.calls]
    expect(calls.length).toBeGreaterThan(0)
    for (const c of calls) expect(c[1]).toMatchObject({ budget: 1234 })
  })

  it('the tool schema no longer advertises a 2000 default', () => {
    const inject = tools.find(t => t.name === 'plur_inject')!
    expect(JSON.stringify(inject.inputSchema)).not.toContain('2000')
  })
})
