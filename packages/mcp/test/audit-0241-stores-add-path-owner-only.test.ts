/**
 * 0.24.1 review (1-F3): registering a new path store from an agent is
 * reserved for the owner, as registering a new server already is.
 *
 * A path store is a new source of rows that load into every session, and
 * registering one creates its folders and file. Through MCP (directly or via
 * plur_admin) an agent gets owner_required before anything is created, with
 * the terminal command the owner runs. A path store the owner already
 * configured stays usable (re-adding it is the idempotent repair). The CLI
 * and core's own callers are unaffected: the MCP tool sets the option.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Plur } from '@plur-ai/core'
import { getToolDefinitions } from '../src/tools.js'

const tool = (name: string) => getToolDefinitions('full').find(t => t.name === name)!
const admin = () => getToolDefinitions('lean').find(t => t.name === 'plur_admin')!
const SCOPE = 'space:team'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

function setup(): { dir: string; outside: string; agent: Plur } {
  const dir = mkdtempSync(join(tmpdir(), 'plur-mcp-0241-path-'))
  const outside = mkdtempSync(join(tmpdir(), 'plur-mcp-0241-outside-'))
  dirs.push(dir, outside)
  writeFileSync(join(dir, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
  // The MCP server runs as an agent; pinning.agents is at its default, allow.
  return { dir, outside, agent: new Plur({ path: dir, autoDiscover: false, actor: 'agent' }) }
}

describe('plur_stores_add: a new path store is the owner\'s to register (0.24.1, 1-F3)', () => {
  it('an agent cannot register a new path store; nothing is created or written', async () => {
    const { dir, outside, agent } = setup()
    const target = join(outside, 'deep', 'nested', 'engrams.yaml')
    const before = readFileSync(join(dir, 'config.yaml'), 'utf8')
    const r = await tool('plur_stores_add').handler({ path: target, scope: SCOPE }, agent) as any
    expect(r.success).toBe(false)
    expect(r.error).toBe('owner_required')
    expect(r.note).toContain('plur stores add')
    expect(r.note).toContain(SCOPE)
    expect(existsSync(join(outside, 'deep'))).toBe(false)
    expect(readFileSync(join(dir, 'config.yaml'), 'utf8')).toBe(before)
  })

  it('the same refusal through plur_admin', async () => {
    const { dir, outside, agent } = setup()
    const target = join(outside, 'deep', 'engrams.yaml')
    const before = readFileSync(join(dir, 'config.yaml'), 'utf8')
    const r = await admin().handler({ action: 'plur_stores_add', args: { path: target, scope: SCOPE } }, agent) as any
    expect(JSON.stringify(r)).toMatch(/owner_required/)
    expect(existsSync(join(outside, 'deep'))).toBe(false)
    expect(readFileSync(join(dir, 'config.yaml'), 'utf8')).toBe(before)
  })

  it('a path store the owner configured stays usable: re-adding it is the idempotent repair', async () => {
    const { dir, outside, agent } = setup()
    const target = join(outside, 'team', 'engrams.yaml')
    new Plur({ path: dir, autoDiscover: false, actor: 'owner' }).addStore(target, SCOPE)
    rmSync(target)
    const r = await tool('plur_stores_add').handler({ path: target, scope: SCOPE }, agent) as any
    expect(r).toMatchObject({ success: true, status: 'already_registered', scope: SCOPE })
    expect(existsSync(target)).toBe(true)
  })

  it('the owner (the CLI path) can still register a new path store', () => {
    const { dir, outside } = setup()
    const target = join(outside, 'own', 'engrams.yaml')
    const r = new Plur({ path: dir, autoDiscover: false, actor: 'owner' }).addStore(target, SCOPE)
    expect(r.status).toBe('added')
    expect(existsSync(target)).toBe(true)
  })
})
