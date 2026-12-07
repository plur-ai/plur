/**
 * plur_get — fetch engrams by id (#1892).
 *
 * An agent that holds an id (from a receipt, a tension, a feedback prompt or a
 * log) had to search for it. These tests hold the contract of the read-only
 * lookup: a known id returns the whole engram, an unknown id comes back in a
 * not-found list rather than as an error, and the tool sits behind the folder
 * gate like every other tool that returns engram text.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Plur } from '@plur-ai/core'
import { getToolDefinitions, CURSOR_CORE_TOOL_NAMES } from '../src/tools.js'
import { FOLDER_GATED_TOOLS } from '../src/folder-gate.js'

describe('plur_get (#1892)', () => {
  let plur: Plur
  let dir: string

  const tool = () => {
    const t = getToolDefinitions('full').find(d => d.name === 'plur_get')
    if (!t) throw new Error('plur_get is not registered')
    return t
  }
  const call = async (args: Record<string, unknown>) => tool().handler(args, plur) as Promise<any>
  const callViaAdmin = async (args: Record<string, unknown>) => {
    const admin = getToolDefinitions('lean').find(t => t.name === 'plur_admin')!
    return admin.handler({ action: 'plur_get', args }, plur) as Promise<any>
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-get-tool-'))
    plur = new Plur({ path: dir })
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('is registered, read-only and idempotent', () => {
    const t = tool()
    expect(t.annotations?.readOnlyHint).toBe(true)
    expect(t.annotations?.idempotentHint).toBe(true)
    expect(t.annotations?.destructiveHint).not.toBe(true)
    expect(t.inputSchema.required).toEqual(['ids'])
  })

  it('lives behind plur_admin in the lean profile, so the lean tool count is unchanged', () => {
    expect(CURSOR_CORE_TOOL_NAMES.has('plur_get')).toBe(false)
    expect(getToolDefinitions('lean').map(t => t.name)).not.toContain('plur_get')
  })

  it('returns the full engram for a known id, with scope, status and provenance', async () => {
    const e = await plur.learn('staging deploys use docker compose', { scope: 'project:acme', domain: 'dev/deploy', source: 'get-tool-test' })
    const res = await call({ ids: [e.id] })
    expect(res._isError).toBeUndefined()
    expect(res.not_found).toEqual([])
    expect(res.count).toBe(1)
    const got = res.engrams[0]
    expect(got.id).toBe(e.id)
    expect(got.statement).toBe('staging deploys use docker compose')
    expect(got.scope).toBe('project:acme')
    expect(got.status).toBe('active')
    expect(got.domain).toBe('dev/deploy')
    expect(got.provenance?.origin).toBe('get-tool-test')
    expect(got).toHaveProperty('attribution')
    // Loader-internal markers never leak into the reply.
    expect(Object.keys(got).filter(k => k.startsWith('_'))).toEqual([])
  })

  it('answers an unknown id with a not-found list, not an error', async () => {
    const res = await call({ ids: ['ENG-2099-01-01-999'] })
    expect(res._isError).toBeUndefined()
    expect(res.success).not.toBe(false)
    expect(res.engrams).toEqual([])
    expect(res.count).toBe(0)
    expect(res.not_found).toEqual(['ENG-2099-01-01-999'])
    expect(String(res.message)).toMatch(/not found/i)
  })

  it('splits a mixed request into found and not found, in the order asked', async () => {
    const a = await plur.learn('alpha fact for get', { scope: 'global' })
    const b = await plur.learn('beta fact for get', { scope: 'global' })
    const res = await call({ ids: [b.id, 'ENG-2099-01-01-998', a.id, b.id] })
    expect(res.engrams.map((x: any) => x.id)).toEqual([b.id, a.id])
    expect(res.not_found).toEqual(['ENG-2099-01-01-998'])
  })

  it('a forgotten engram is listed under not_found and none of its text is returned', async () => {
    const e = await plur.learn('old rule that was forgotten', { scope: 'global' })
    await plur.forget(e.id)
    const res = await call({ ids: [e.id] })
    expect(res.engrams).toEqual([])
    expect(res.not_found).toEqual([e.id])
    expect(JSON.stringify(res)).not.toContain('old rule')
  })

  it('works through plur_admin the same way', async () => {
    const e = await plur.learn('reachable through admin', { scope: 'global' })
    const res = await callViaAdmin({ ids: [e.id, 'ENG-2099-01-01-997'] })
    expect(res.engrams.map((x: any) => x.id)).toEqual([e.id])
    expect(res.not_found).toEqual(['ENG-2099-01-01-997'])
  })

  it('rejects an empty id list at validation', async () => {
    const admin = getToolDefinitions('lean').find(t => t.name === 'plur_admin')!
    const res = await admin.handler({ action: 'plur_get', args: { ids: [] } }, plur) as any
    expect(res._isError).toBe(true)
  })

  it('is folder-gated, since it returns engram text', () => {
    expect(FOLDER_GATED_TOOLS.has('plur_get')).toBe(true)
  })

  it('documents remote-store ids in its description', () => {
    expect(tool().description).toMatch(/remote|team store/i)
  })

  it('is listed in the README tool table', () => {
    const readme = readFileSync(join(__dirname, '..', '..', '..', 'README.md'), 'utf8')
    expect(readme).toMatch(/^\| `plur_get` \|/m)
  })
})
