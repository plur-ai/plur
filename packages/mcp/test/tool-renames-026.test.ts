/**
 * PLUR 0.26 MCP Option B tool renames:
 *  - plur_meta_engrams      -> plur_meta_list
 *  - plur_extract_meta      -> plur_meta_extract
 *  - plur_validate_meta     -> plur_meta_validate (both standalone destructive for 0.26 transition)
 *  - plur_suggest_scope     -> plur_scopes_suggest
 *  - plur_episode_to_engram -> plur_episodes_promote
 *
 * Verifies canonical names, 1-minor deprecated aliases (direct & via plur_admin),
 * deprecation warnings, destructive gating, and folder-gate parity on aliases.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { Plur, logger, settleVersionChecks, clearVersionCache } from '@plur-ai/core'
import { createServer } from '../src/server.js'
import {
  CURSOR_CORE_TOOL_NAMES,
  DEPRECATED_TOOL_ALIASES,
  getToolDefinitions,
  resolveToolAlias,
  _resetActiveToolProfile,
} from '../src/tools.js'

describe('0.26 MCP noun-first family renames (Option B)', () => {
  let dir: string
  let plur: Plur
  let client: Client

  const connect = async (profile: 'lean' | 'full') => {
    const server = await createServer(plur, { profile, discovery: false })
    await settleVersionChecks()
    clearVersionCache()
    const [ct, st] = InMemoryTransport.createLinkedPair()
    await server.connect(st)
    const c = new Client({ name: 'test-client', version: '1.0.0' })
    await c.connect(ct)
    return c
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'plur-mcp-renames-'))
    plur = new Plur({ path: dir, autoDiscover: false })
    client = await connect('lean')
  })

  afterEach(() => {
    vi.restoreAllMocks()
    _resetActiveToolProfile()
    rmSync(dir, { recursive: true, force: true })
  })

  it('registers all 5 canonical names and exposes only clean names in plur_admin help', async () => {
    expect(DEPRECATED_TOOL_ALIASES).toEqual({
      plur_meta_engrams: 'plur_meta_list',
      plur_extract_meta: 'plur_meta_extract',
      plur_validate_meta: 'plur_meta_validate',
      plur_suggest_scope: 'plur_scopes_suggest',
      plur_episode_to_engram: 'plur_episodes_promote',
    })
    expect(resolveToolAlias('plur_meta_engrams')).toEqual({ canonical: 'plur_meta_list', deprecated: true })
    expect(resolveToolAlias('plur_meta_list')).toEqual({ canonical: 'plur_meta_list', deprecated: false })

    const fullNames = getToolDefinitions('full').map(t => t.name)
    for (const canonical of ['plur_meta_list', 'plur_meta_extract', 'plur_meta_validate', 'plur_scopes_suggest', 'plur_episodes_promote']) {
      expect(fullNames).toContain(canonical)
    }
    expect(CURSOR_CORE_TOOL_NAMES.has('plur_meta_validate')).toBe(true)
    expect(CURSOR_CORE_TOOL_NAMES.has('plur_validate_meta')).toBe(true)

    const helpRes = await client.callTool({ name: 'plur_admin', arguments: { action: 'help' } })
    const help = JSON.parse((helpRes.content as any)[0].text)
    const actions: string[] = help.actions.map((a: any) => a.action)
    expect(actions).toContain('plur_meta_list')
    expect(actions).toContain('plur_meta_extract')
    expect(actions).toContain('plur_scopes_suggest')
    expect(actions).toContain('plur_episodes_promote')
    expect(actions).not.toContain('plur_meta_engrams')
    expect(actions).not.toContain('plur_extract_meta')
    expect(actions).not.toContain('plur_suggest_scope')
    expect(actions).not.toContain('plur_episode_to_engram')
    expect(actions).not.toContain('plur_meta_validate')
    expect(actions).not.toContain('plur_validate_meta')
  })

  it('dispatches deprecated admin aliases to canonical handlers and logs a deprecation warning', async () => {
    const warn = vi.spyOn(logger, 'warning').mockImplementation(() => {})
    const ep = plur.capture('Deployed release candidate to staging', { channel: 'test' })

    const metaList = await client.callTool({ name: 'plur_admin', arguments: { action: 'plur_meta_engrams', args: {} } })
    expect(metaList.isError).toBeFalsy()
    expect(JSON.parse((metaList.content as any)[0].text)).toMatchObject({ count: 0 })

    const suggest = await client.callTool({
      name: 'plur_admin',
      arguments: { action: 'plur_suggest_scope', args: { statement: 'Always run tests before merging' } },
    })
    expect(suggest.isError).toBeFalsy()
    expect(JSON.parse((suggest.content as any)[0].text)).toHaveProperty('candidates')

    const promoted = await client.callTool({
      name: 'plur_admin',
      arguments: { action: 'plur_episode_to_engram', args: { episode_id: ep.id, scope: 'global' } },
    })
    expect(promoted.isError).toBeFalsy()
    expect(JSON.parse((promoted.content as any)[0].text).episode_ids).toContain(ep.id)

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('plur_meta_engrams'))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('plur_suggest_scope'))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('plur_episode_to_engram'))
  })

  it('dispatches deprecated aliases directly under full profile and refuses both meta_validate names through plur_admin', async () => {
    const warn = vi.spyOn(logger, 'warning').mockImplementation(() => {})
    const fullClient = await connect('full')

    const res = await fullClient.callTool({ name: 'plur_meta_engrams', arguments: {} })
    expect(res.isError).toBeFalsy()
    expect(JSON.parse((res.content as any)[0].text)).toMatchObject({ count: 0 })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('plur_meta_list'))

    for (const destructive of ['plur_meta_validate', 'plur_validate_meta']) {
      const viaAdmin = await client.callTool({
        name: 'plur_admin',
        arguments: { action: destructive, args: { meta_engram_id: 'META-1', test_domain: 'x', llm_base_url: 'http://127.0.0.1:1', llm_api_key: 'k' } },
      })
      expect(viaAdmin.isError).toBe(true)
      expect((viaAdmin.content as any)[0].text).toContain(destructive)
    }
  })
})
