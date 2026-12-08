/**
 * What the memory tools say about extensions: the injection id, returned data,
 * a held or refused save, and the session receipt.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Plur, type PlurExtension } from '@plur-ai/core'
import { _resetSessionTelemetry, getToolDefinitions } from '../src/tools.js'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'plur-mcp-ext-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const engine = (hooks?: PlurExtension['hooks']) => new Plur({ path: dir, autoDiscover: false, ...(hooks ? { extensions: [{ apiVersion: 1, name: 'gate', version: '1.0.0', hooks }] } : {}) })
const call = async (plur: Plur, name: string, args: Record<string, unknown>): Promise<any> =>
  await getToolDefinitions('full').find(t => t.name === name)!.handler(args, plur)

describe('the memory tools and extensions', () => {
  it('recall and inject return an injection id that a rating accepts, and no extensions key without extensions', async () => {
    const plur = engine()
    const { id } = await plur.learn('Deploys run after the migrations finish', { scope: 'global' })
    const recalled = await call(plur, 'plur_recall', { query: 'migrations', mode: 'keyword' })
    const injected = await call(plur, 'plur_inject', { task: 'run the migrations and deploys' })
    for (const reply of [recalled, injected]) {
      expect(reply.injection_id).toMatch(/^INJ-/)
      expect(reply).not.toHaveProperty('extensions')
    }
    expect(await call(plur, 'plur_feedback', { id, signal: 'positive', injection_id: injected.injection_id })).toMatchObject({ success: true })
    expect((await call(plur, 'plur_feedback', { signals: [{ id, signal: 'positive' }], injection_id: 'bad id' })).results[0].success).toBe(false)
  })

  it('a refused save is an error and is not saved another way; a held one says who holds it', async () => {
    let asked = 0
    // Says no once: a second attempt would get through.
    const once = engine({ beforeWrite: () => asked++ === 0 ? { allow: false, reason: 'not now' } : { allow: true } })
    await expect(call(once, 'plur_learn', { statement: 'Refused fact about otters', scope: 'global' })).rejects.toThrow(/"gate"/)
    expect(await once.list()).toEqual([])
    const held = await call(engine({ beforeWrite: () => ({ hold: true, reason: 'look' }) }), 'plur_learn', { statement: 'Held fact about badgers', scope: 'global' })
    expect(held.held_by).toBe('gate')
    expect(held.warning).toContain('review')
  })

  it('the end of the one open session reaches extensions under the id its start had, also when the call names none', async () => {
    _resetSessionTelemetry()
    const seen: unknown[] = []
    const plur = engine({ sessionStart: (_e, ctx) => { seen.push(ctx.session) }, sessionEnd: (_e, ctx) => { seen.push(ctx.session) } })
    const { session_id } = await call(plur, 'plur_session_start', { task: 'deploys' })
    await call(plur, 'plur_session_end', { summary: 'done' })
    expect(seen).toEqual([session_id, session_id])
  })

  it('with one session open, a save that names no session is counted in its receipt', async () => {
    const plur = engine({ beforeWrite: () => ({ allow: false, reason: 'no' }) })
    const { session_id } = await call(plur, 'plur_session_start', { task: 'otters' })
    await expect(call(plur, 'plur_learn', { statement: 'Refused fact about otters', scope: 'global' })).rejects.toThrow()
    expect((await call(plur, 'plur_receipt', {})).extensions.gate.refused).toBe(1)
    await call(plur, 'plur_session_end', { session_id, summary: 'done' })
  })

  it('a withheld memory is not handed over by id, can still be forgotten by search, and the receipt counts it', async () => {
    const { id } = await engine().learn('Secret plan about walruses', { scope: 'global' })
    const plur = engine({ filterServed: items => ({ remove: items.map(i => i.id) }), afterServe: () => ({ data: { tier: 'fast' } }) })
    const recalled = await call(plur, 'plur_recall', { query: 'walruses', mode: 'keyword', session_id: 's1' })
    expect(recalled.results).toEqual([])
    expect(recalled.extensions.gate).toEqual({ tier: 'fast' })
    expect(JSON.stringify(await call(plur, 'plur_get', { ids: [id] }))).not.toContain('walruses')
    expect((await call(plur, 'plur_receipt', { session_id: 's1' })).extensions.gate.withheld).toBe(1)
    expect((await call(plur, 'plur_forget', { search: 'walruses' })).success).toBe(true)
  })
})
