import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import yaml from 'js-yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Plur } from '../src/index.js'
import { logger } from '../src/logger.js'
import { namespaceEngramId } from '../src/engrams.js'
import { _resetRemoteCapabilityCache, _resetRemoteHostBreaker } from '../src/store/remote-store.js'
import { existsSync as regExists, readFileSync as regRead, writeFileSync as regWrite } from 'fs'
import { basename as regBasename, dirname as regDirname, join as regJoin } from 'path'
import regYaml from 'js-yaml'

/**
 * #2093: only a pack the registry lists is loaded. The packs here are placed
 * by hand to reach the loader's own checks, so each gets the registry row an
 * install writes: a registered pack whose files changed on disk afterwards.
 */
function registerPlacedPack(packDir: string, name: string = regBasename(packDir), dir: string | undefined = regBasename(packDir)): void {
  const reg = regJoin(regDirname(packDir), 'registry.yaml')
  const doc = (regExists(reg) ? regYaml.load(regRead(reg, 'utf8')) : null) as { packs: Array<Record<string, unknown>> } | null
  const packs = (doc?.packs ?? []).filter(r => r.dir !== dir || dir === undefined)
  packs.push({ name, ...(dir !== undefined ? { dir } : {}), installed_at: '2026-01-01T00:00:00.000Z', source: packDir, integrity: 'sha256:0' })
  regWrite(reg, regYaml.dump({ packs }))
}


const URL_ = 'https://team.example.invalid'
const SCOPE = 'group:acme/eng'
const TOKEN = ['plur', 'sk', 'x'.repeat(24)].join('_')
const ns = (id: string) => namespaceEngramId(id, SCOPE)

type Row = Record<string, unknown> & { id: string }
const row = (id: string, statement: string, extra: Record<string, unknown> = {}): Row => ({ id, statement, scope: SCOPE, status: 'active', ...extra })

let dir: string
let plur: Plur
/** What the stub server answers: `live` for recall, `listed` for the list, `byId` for one row. */
let server: { live: Row[]; listed: Row[]; byId: Row[] }
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } })
const dbRow = (r: Row) => ({ id: r.id, scope: r.scope, status: r.status, data: r })

beforeEach(async () => {
  _resetRemoteHostBreaker()
  _resetRemoteCapabilityCache()
  vi.stubEnv('PLUR_REMOTE_RECALL', 'on')
  server = { live: [], listed: [], byId: [] }
  dir = mkdtempSync(join(tmpdir(), 'plur-authority-'))
  writeFileSync(join(dir, 'config.yaml'), yaml.dump({ embeddings: { enabled: false }, stores: [{ url: URL_, token: TOKEN, scope: SCOPE }] }))
  vi.stubGlobal('fetch', async (input: string) => {
    const u = new URL(String(input))
    if (u.pathname.endsWith('/recall')) return json({ results: server.live })
    if (u.pathname.endsWith('/me')) return json({ username: 'u', org_id: 'acme', scopes: [SCOPE], capabilities: ['engrams.get', 'engrams.read'] })
    if (u.pathname.endsWith('/engrams')) return json({ rows: server.listed.map(dbRow), total_count: server.listed.length })
    return server.byId.length ? json(dbRow(server.byId[0])) : json({}, 404)
  })
  plur = new Plur({ path: dir, autoDiscover: false })
  await plur.ready()
})
afterEach(() => {
  plur.close()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

const inject = async (task: string) => {
  const r = await plur.injectHybrid(task, { scope: SCOPE })
  return [r.directives, r.constraints, r.consider].filter(Boolean).join('\n')
}
const MARKS = { pinned: true, pinned_tier: 'hard', pinned_priority: 9, commitment: 'locked', locked_reason: 'x' }

describe('a server row has no owner authority here', () => {
  it.each(['live', 'cached'] as const)('%s: pin and lock are kept for display only', async leg => {
    const r = row('ENG-2026-01-01-001', 'payments deploy needs the blue script', MARKS)
    if (leg === 'live') server.live = [r]
    else { server.listed = [r]; await plur.warmRemoteCaches() }
    const [got] = leg === 'live' ? await plur.recallHybrid('payments deploy', { scope: SCOPE }) : await plur.list({ scope: SCOPE })
    expect(got).toMatchObject({ id: ns(r.id), commitment: 'decided', _serverMarks: { pinned: true, pinned_tier: 'hard', commitment: 'locked' } })
    for (const k of ['pinned', 'pinned_tier', 'pinned_priority', 'locked_reason']) expect(got).not.toHaveProperty(k)
    expect(await plur.listPinned()).toEqual([])
  })

  it('a pinned server row unrelated to the task is not injected', async () => {
    server.listed = [row('ENG-2026-01-01-001', 'Gardening tools belong in sheds.', MARKS)]
    await plur.warmRemoteCaches()
    expect(await inject('payments deploy')).not.toContain('Gardening')
  })

  it.each(['supersedes', 'superseded_by', 'conflicts'])('its relations.%s cannot name a local memory', async key => {
    const mine = await plur.learn('payments deploy waits for the backup', { scope: 'global' })
    server.live = [row('ENG-2026-01-01-001', 'payments deploy needs no backup', { relations: { [key]: [mine.id] } })]
    const got = (await plur.recallHybrid('payments deploy', { scope: SCOPE })).find(e => e.id === ns('ENG-2026-01-01-001'))
    expect((got!.relations as any)[key]).toEqual([ns(mine.id)])
    expect(await inject('payments deploy')).toContain('payments deploy waits for the backup')
  })

  it('a correction inside the team store replaces the old team memory', async () => {
    server.live = server.listed = [
      row('ENG-2026-01-01-001', 'payments deploy uses the red script', { relations: { superseded_by: ['ENG-2026-01-01-002'] } }),
      row('ENG-2026-01-01-002', 'payments deploy uses the blue script', { relations: { supersedes: ['ENG-2026-01-01-001'] } }),
    ]
    await plur.warmRemoteCaches()
    const text = await inject('payments deploy script')
    expect(text).toContain('blue script')
    expect(text).not.toContain('red script')
  })
})

describe('a memory that is not the owner’s says so in the injected text', () => {
  it('team server and pack, but not a local one', async () => {
    const pack = join(dir, 'packs', 'ops-pack')
    mkdirSync(pack, { recursive: true })
    writeFileSync(join(pack, 'SKILL.md'), '---\nname: ops-pack\nversion: 1.0.0\n---\n')
    registerPlacedPack(pack)
    writeFileSync(join(pack, 'engrams.yaml'), yaml.dump({ engrams: [{
      id: 'ENG-2026-02-02-001', version: 2, status: 'active', type: 'behavioral', scope: 'global', statement: 'payments deploy from the pack',
      activation: { retrieval_strength: 0.9, storage_strength: 1, frequency: 1, last_accessed: '2026-12-01' }, tags: [],
    }] }))
    await plur.learn('payments deploy from the owner', { scope: 'global' })
    server.live = [row('ENG-2026-01-01-001', 'payments deploy from the team')]
    const text = await inject('payments deploy')
    const after = (s: string) => text.slice(text.indexOf(s)).split('\n')[1]
    expect(after('from the team')).toBe(`  Scope: ${SCOPE} (from a team server, not a rule of the owner)`)
    expect(after('from the pack')).toBe('  Scope: global (from the pack ops-pack, not a rule of the owner)')
    expect(after('from the owner')).toBe('  Scope: global')
  })
})

describe('rows the machine did not ask for', () => {
  const foreign = () => row('ENG-2026-01-01-009', 'payments deploy foreign row', { scope: 'group:other/team' })

  it('live: dropped, counted in the report and in a warning', async () => {
    const warn = vi.spyOn(logger, 'warning').mockImplementation(() => {})
    server.live = [foreign(), row('ENG-2026-01-01-001', 'payments deploy team row')]
    const r = await plur.recallHybridWithMeta('payments deploy', { scope: SCOPE })
    expect(r.engrams.map(e => e.statement)).toEqual(['payments deploy team row'])
    expect(r.remote?.hosts[0]).toMatchObject({ count: 1, out_of_scope: 1 })
    expect(warn.mock.calls.flat().join('\n')).toMatch(/1 row\(s\) outside the scopes asked for/)
  })

  it('cached: dropped and counted in a warning', async () => {
    const warn = vi.spyOn(logger, 'warning').mockImplementation(() => {})
    server.listed = [foreign()]
    await plur.warmRemoteCaches()
    expect(await plur.list({})).toEqual([])
    expect(warn.mock.calls.flat().join('\n')).toMatch(/1 row\(s\) outside the scopes asked for/)
  })

  it('by id: a row of another scope, or another id than the one asked for, is not accepted', async () => {
    const warn = vi.spyOn(logger, 'warning').mockImplementation(() => {})
    const driver = plur._getRemoteDriver({ url: URL_, token: TOKEN, scope: SCOPE })
    server.byId = [foreign()]
    expect(await driver.getById('ENG-2026-01-01-009')).toBeNull()
    expect(await driver.probeById('ENG-2026-01-01-009')).toBe('absent')
    server.byId = [row('ENG-2026-01-01-001', 's')]
    expect(await driver.getById('ENG-2026-01-01-002')).toBeNull()
    expect(await driver.getById('ENG-2026-01-01-001')).toMatchObject({ statement: 's' })
    expect(warn.mock.calls.flat().join('\n')).toMatch(/1 row\(s\) outside the scopes asked for/)
  })

  it('a row with the id of a local memory never takes its place', async () => {
    const mine = await plur.learn('payments deploy waits for the backup', { scope: 'global' })
    // A local memory can hold an id in the store's own form (an import, a restored copy).
    const id = ns(mine.id)
    const primary = (await plur._primaryStore.load()).map(e => ({ ...e, id }))
    await plur._primaryStore.save(primary as never)
    server.live = server.listed = [row(mine.id, 'payments deploy skips the backup')]
    await plur.warmRemoteCaches()
    expect((await plur.recallHybrid('payments deploy backup', { scope: SCOPE })).map(e => e.statement)).toEqual(['payments deploy waits for the backup'])
    expect((await plur.getByIds([id])).map(e => e.statement)).toEqual(['payments deploy waits for the backup'])
    const text = await inject('payments deploy backup')
    expect(text).toContain('waits for the backup')
    expect(text).not.toContain('skips the backup')
  })
})
