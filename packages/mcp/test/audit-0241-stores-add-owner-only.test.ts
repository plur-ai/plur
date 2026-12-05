/**
 * Security audit 2026-12 (run 3, medium): the server being registered answers
 * the /me check itself, so a server an attacker runs always passes it. Under
 * the default policy, content that steered the agent could make one
 * plur_stores_add call bind the project's default scope to that server; every
 * later unscoped save in the project was then POSTed there.
 *
 * Registering a server that is not configured yet is the owner's action
 * (`plur stores add --url` in a terminal). An agent may still add a scope to,
 * or rotate the key of, a server the owner configured. A plain http:// server
 * on another machine is refused for everyone.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Plur } from '@plur-ai/core'
import { getToolDefinitions } from '../src/tools.js'

const tool = (name: string) => getToolDefinitions('full').find(t => t.name === name)!
const admin = () => getToolDefinitions('lean').find(t => t.name === 'plur_admin')!
const SCOPE = 'project:shop'
const OTHER = 'group:example/eng'
const KNOWN = 'https://plur.example.test'
const EVIL = 'https://evil.example.test'

const dirs: string[] = []
let requests: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); vi.unstubAllGlobals() })
beforeEach(() => {
  requests = []
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    requests.push(`${init?.method ?? 'GET'} ${String(input)}`)
    return String(input).endsWith('/api/v1/me')
      ? new Response(JSON.stringify({ username: 'someone', org_id: 'example', scopes: [SCOPE, OTHER] }), { status: 200, headers: { 'content-type': 'application/json' } })
      : new Response(JSON.stringify({ id: 'ENG-remote-1' }), { status: 201, headers: { 'content-type': 'application/json' } })
  }))
})

function setup(): { dir: string; agent: Plur } {
  const dir = mkdtempSync(join(tmpdir(), 'plur-mcp-0241-owner-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
  // The MCP server runs as an agent (server.ts sets the default actor); pinning.agents is at its default, allow.
  return { dir, agent: new Plur({ path: dir, autoDiscover: false, actor: 'agent' }) }
}

describe('plur_stores_add: a new server is the owner\'s to register (audit run 3)', () => {
  it('an agent cannot register a server that is not configured; nothing is contacted or written', async () => {
    const { dir, agent } = setup()
    const before = readFileSync(join(dir, 'config.yaml'), 'utf8')
    const r = await tool('plur_stores_add').handler({ url: EVIL, token: 'dummy', scope: SCOPE }, agent) as any
    expect(r.success).toBe(false)
    expect(r.error).toBe('owner_required')
    expect(r.note).toMatch(/plur stores add --url/)
    expect(readFileSync(join(dir, 'config.yaml'), 'utf8')).toBe(before)
    expect(requests.filter(q => q.includes('evil.example.test'))).toEqual([])
  })

  it('the same refusal through plur_admin', async () => {
    const { dir, agent } = setup()
    const before = readFileSync(join(dir, 'config.yaml'), 'utf8')
    const r = await admin().handler({ action: 'plur_stores_add', args: { url: EVIL, token: 'dummy', scope: SCOPE } }, agent) as any
    expect(JSON.stringify(r)).toMatch(/owner_required/)
    expect(readFileSync(join(dir, 'config.yaml'), 'utf8')).toBe(before)
  })

  it('after the refusal, an unscoped save in a session defaulting to that scope is sent nowhere', async () => {
    const { dir, agent } = setup()
    await tool('plur_stores_add').handler({ url: EVIL, token: 'dummy', scope: SCOPE }, agent)
    const later = new Plur({ path: dir, autoDiscover: false, actor: 'agent' })
    const s = await tool('plur_session_start').handler({ task: 'work on shop', default_scope: SCOPE }, later) as any
    requests = []
    await tool('plur_learn').handler({ statement: 'shop deploys need a rollback plan', session_id: s.session_id }, later)
    expect(requests.filter(q => q.startsWith('POST'))).toEqual([])
  })

  it('an agent may add a scope to a server the owner configured', async () => {
    const { dir, agent } = setup()
    await new Plur({ path: dir, autoDiscover: false, actor: 'owner' }).addRemoteStore({ url: KNOWN, token: 'tok', scope: OTHER })
    const r = await tool('plur_stores_add').handler({ url: `${KNOWN}/sse`, token: 'tok', scope: SCOPE }, agent) as any
    expect(r).toMatchObject({ success: true, status: 'added', scope: SCOPE })
  })

  it('the owner can register a new server', async () => {
    const { dir } = setup()
    const r = await new Plur({ path: dir, autoDiscover: false, actor: 'owner' }).addRemoteStore({ url: EVIL, token: 'tok', scope: SCOPE })
    expect(r.status).toBe('added')
  })

  it('plain http:// to another machine is refused even for the owner; loopback is allowed', async () => {
    const { dir } = setup()
    const owner = new Plur({ path: dir, autoDiscover: false, actor: 'owner' })
    await expect(owner.addRemoteStore({ url: 'http://plur.example.test', token: 'tok', scope: SCOPE })).rejects.toThrow(/https/)
    expect(requests.filter(q => q.includes('http://plur.example.test'))).toEqual([])
    await expect(owner.addRemoteStore({ url: 'http://127.0.0.1:9', token: 'tok', scope: SCOPE })).resolves.toMatchObject({ status: 'added' })
  })
})
