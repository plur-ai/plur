/**
 * The scope an agent names, through a real server: a team scope nobody set up
 * is refused (#2128), and a locked folder decides for itself (#2129).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { Plur } from '@plur-ai/core'
import { createServer } from '../src/server.js'

const TEAM = 'group:acme/eng'
const FAKE = 'group:someone/team'

let base: string, root: string, work: string, prevHome: string | undefined, client: Client, plur: Plur

async function connect(entry: Record<string, unknown>, more: Array<Record<string, unknown>> = [], roots = [work]): Promise<void> {
  writeFileSync(join(root, 'folders.yaml'), JSON.stringify({ version: 1, folders: [{ path: work, plur: 'on', ...entry }, ...more] }))
  plur = new Plur({ path: root })
  const server = await createServer(plur, { profile: 'full', folder: work })
  const [ct, st] = InMemoryTransport.createLinkedPair()
  await server.connect(st)
  client = new Client({ name: 'scope-test', version: '1.0.0' }, { capabilities: { roots: {} } })
  client.setRequestHandler('roots/list', async () => ({ roots: roots.map(r => ({ uri: `file://${r}` })) }))
  await client.connect(ct)
}
const call = async (name: string, args: Record<string, unknown>) => {
  const r = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> }
  const text = r.content[0].text
  let body: any = null
  try { body = JSON.parse(text) } catch { /* an error is plain text */ }
  return { failed: r.isError === true || body?.success === false, text, body }
}
const rows = async () => (await new Plur({ path: root }).list()).filter(e => e.status === 'active')

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'plur-mcp-scope-')))
  root = join(base, '.plur'); work = join(base, 'work')
  mkdirSync(root); mkdirSync(work)
  prevHome = process.env.HOME
  process.env.HOME = base
  writeFileSync(join(root, 'config.yaml'),
    `index: false\nembeddings:\n  enabled: false\nstores:\n  - path: ${join(base, 'team.yaml')}\n    scope: ${TEAM}\n`)
})
afterEach(async () => {
  await client.close().catch(() => {})
  process.env.HOME = prevHome
  rmSync(base, { recursive: true, force: true })
})

describe('a team scope nobody set up', () => {
  beforeEach(() => connect({}))

  it('is refused by every tool that takes a destination, and nothing is saved', async () => {
    const episode = (await call('plur_capture', { summary: 'We moved the build to the new machine' })).body
    for (const [name, args] of [
      ['plur_learn', { statement: 'The build takes four minutes', scope: FAKE }],
      ['plur_ingest', { content: 'We decided to use Postgres for billing', scope: FAKE }],
      ['plur_episodes_promote', { episode_id: episode.id ?? episode.episode_id, scope: FAKE }],
      ['plur_packs_install', { source: work, scope: FAKE }],
    ] as const) {
      const r = await call(name, args)
      expect(r.failed, name).toBe(true)
      expect(r.text, name).toContain(FAKE)
      expect(r.text, name).toContain(TEAM)
    }
    expect(await rows()).toEqual([])
  })

  it('in a batch or at session end, only that item is refused', async () => {
    const batch = await call('plur_learn_batch', { engrams: [
      { statement: 'The first of these two is wrong', scope: FAKE },
      { statement: 'The second of these two is fine', scope: 'project:app' },
    ] })
    expect(batch.body.ids[0]).toBeNull()
    expect(batch.body.failures[0]).toMatchObject({ index: 0 })
    expect(batch.body.failures[0].error).toContain(FAKE)
    const start = await call('plur_session_start', { task: 'test' })
    const end = await call('plur_session_end', { session_id: start.body.session_id, summary: 'done', engram_suggestions: [
      { statement: 'Suggested for a team that is not there', type: 'behavioral', scope: FAKE },
      { statement: 'Suggested for the project itself', type: 'behavioral', scope: 'project:app' },
    ] })
    expect(end.text).toContain(FAKE)
    expect((await rows()).map(e => [e.statement, e.scope]).sort()).toEqual([
      ['Suggested for the project itself', 'project:app'],
      ['The second of these two is fine', 'project:app'],
    ])
  })

  it('cannot become the session default', async () => {
    const start = await call('plur_session_start', { task: 'test', default_scope: FAKE })
    expect(start.failed).toBe(false)
    expect(start.body.default_scope).toBeUndefined()
    expect(start.text).toContain(FAKE)
    const adjusted = await call('plur_session_scope', { op: 'set', scope: FAKE, session_id: start.body.session_id })
    expect(adjusted.failed).toBe(true)
    expect((await call('plur_learn', { statement: 'Saved with no scope at all', session_id: start.body.session_id })).body.scope).toBe('global')
  })

  it('works once it is set up or already used on this machine', async () => {
    expect((await call('plur_learn', { statement: 'Saved to the team store', scope: TEAM })).body.scope).toBe(TEAM)
    await plur.learn('A person started this one', { scope: 'space:mine' })
    expect((await call('plur_learn', { statement: 'The agent adds to it', scope: 'space:mine' })).body.scope).toBe('space:mine')
  })
})

it('a scope the folder names itself is accepted, with no store and no memories yet', async () => {
  await connect({ scope: 'space:fresh' })
  expect((await call('plur_learn', { statement: 'The first note here', scope: 'space:fresh' })).body.scope).toBe('space:fresh')
})

describe('a locked folder', () => {
  it('saves to its own scope and says so, for one save, a batch and the session end', async () => {
    await connect({ scope: 'project:app', lock_scope: true })
    const one = await call('plur_learn', { statement: 'The agent named another scope', scope: 'global' })
    expect(one.body).toMatchObject({ scope: 'project:app', scope_locked: { requested: 'global', scope: 'project:app' } })
    expect((await call('plur_learn', { statement: 'The agent invented a team', scope: FAKE })).body.scope).toBe('project:app')
    expect((await call('plur_learn', { statement: 'The agent named no scope' })).body).not.toHaveProperty('scope_locked')
    const batch = await call('plur_learn_batch', { engrams: [{ statement: 'One of a batch of one', scope: 'user:me' }] })
    expect(batch.body.results[0]).toMatchObject({ scope: 'project:app', scope_locked: { requested: 'user:me' } })
    const start = await call('plur_session_start', { task: 'test', default_scope: 'global' })
    expect(start.body.guide).toContain('locked')
    const end = await call('plur_session_end', { session_id: start.body.session_id, summary: 'done',
      engram_suggestions: [{ statement: 'Suggested when the session closed', type: 'behavioral', scope: 'global' }] })
    expect(end.text).toContain('scope_locked')
    expect(new Set((await rows()).map(e => e.scope))).toEqual(new Set(['project:app']))
  })

  it('refuses another session scope, and a move out', async () => {
    await connect({ scope: 'project:app', lock_scope: true })
    const start = await call('plur_session_start', { task: 'test' })
    expect((await call('plur_session_scope', { op: 'set', scope: 'global', session_id: start.body.session_id })).failed).toBe(true)
    const saved = await call('plur_learn', { statement: 'Stays where it is' })
    expect((await call('plur_rescope', { id: saved.body.id, target_scope: 'global' })).failed).toBe(true)
    expect((await rows())[0].scope).toBe('project:app')
  })

  it('in a window with several folders, holds only when all of them have the same lock', async () => {
    const second = join(base, 'second')
    mkdirSync(second)
    await connect({ scope: 'project:app', lock_scope: true }, [{ path: second, scope: 'project:app', lock_scope: true }], [work, second])
    expect((await call('plur_learn', { statement: 'Both folders are locked', scope: 'global' })).body.scope).toBe('project:app')
    await client.close()
    await connect({ scope: 'project:app', lock_scope: true }, [{ path: second, scope: 'project:two' }], [work, second])
    expect((await call('plur_learn', { statement: 'Only one folder is locked', scope: 'project:two' })).body.scope).toBe('project:two')
  })

  it('a save that names a subfolder follows that subfolder', async () => {
    const free = join(work, 'free')
    mkdirSync(free)
    await connect({ scope: 'project:app', lock_scope: true }, [{ path: free, scope: 'project:free' }])
    expect((await call('plur_learn', { statement: 'About the free subfolder', folder: free, scope: 'global' })).body.scope).toBe('global')
    expect((await call('plur_learn', { statement: 'About the locked parent', scope: 'global' })).body.scope).toBe('project:app')
  })

  it('locked to a team, refuses a personal scope: one save, and one item of a batch', async () => {
    await connect({ scope: TEAM, lock_scope: true })
    const r = await call('plur_learn', { statement: 'Only for me', scope: 'global' })
    expect(r.failed).toBe(true)
    expect(r.text).toContain(TEAM)
    const batch = await call('plur_learn_batch', { engrams: [
      { statement: 'This one is only for me', scope: 'user:me' }, { statement: 'This one is for the team' },
    ] })
    expect(batch.body.failures).toHaveLength(1)
    expect(batch.body.results[0].scope).toBe(TEAM)
    expect(new Set((await rows()).map(e => e.scope))).toEqual(new Set([TEAM]))
  })
})
