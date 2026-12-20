/** Where memory is off, undecided or the folder map cannot be read, the tools that still answer write nothing and contact nobody. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'child_process'
import { createServer as httpServer, type Server as HttpServer } from 'http'
import type { AddressInfo } from 'net'
import { lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { pathToFileURL } from 'url'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { Plur } from '@plur-ai/core'
import { ADMIN_UNGATED_TOOLS } from '../src/folder-gate.js'
import { createServer } from '../src/server.js'

const tmp = (): string => { const d = realpathSync(mkdtempSync(join(tmpdir(), 'plur-off-admin-'))); dirs.push(d); return d }
const dirs: string[] = []
let http: HttpServer, url: string
let hits: string[] = []
beforeAll(async () => {
  http = httpServer((req, res) => { hits.push(`${req.method} ${req.url}`); res.setHeader('content-type', 'application/json'); res.end('{"username":"ana","scopes":["group:test"]}') })
  await new Promise<void>(r => http.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
})
afterAll(() => { http.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

/** Every file with its contents and time, so that a rewrite with the same text shows too. */
const files = (root: string): string[] => readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().flatMap(name => {
  const st = lstatSync(join(root, name))
  return st.isFile() ? [`${name} ${st.mtimeMs} ${readFileSync(join(root, name)).toString('base64')}`] : []
})

async function setup(map: (dir: string) => string | null, opts: { discovery?: boolean; roots?: (dir: string) => string[] } = {}) {
  const home = tmp(), dir = tmp(), git = tmp()
  writeFileSync(join(home, 'config.yaml'), `embeddings:\n  enabled: false\nindex: false\nstores:\n  - url: ${url}\n    token: k\n    scope: group:test\n` +
    `  - url: ${url}/ent\n    token: k\n    scopes: [group:ent]\n    enterprise: { org: test }\n`)
  const plur = new Plur({ path: home, autoDiscover: false })
  const e = await plur.learn('The plur doctor probe is a memory about a doctor', { scope: 'global' })
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', git])
  for (const args of [['init', '-q', '-b', 'main'], ['remote', 'add', 'origin', git], ['add', 'engrams.yaml'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x'], ['push', '-q', '-u', 'origin', 'main']]) execFileSync('git', args, { cwd: home, stdio: 'ignore' })
  const text = map(dir)
  if (text !== null) writeFileSync(join(home, 'folders.yaml'), text)
  hits = []
  const started = files(home)
  const server = await createServer(plur, { profile: 'full', folder: dir, discovery: opts.discovery ?? false })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  const client = new Client({ name: 't', version: '1' }, opts.roots ? { capabilities: { roots: {} } } : undefined)
  if (opts.roots) client.setRequestHandler('roots/list', async () => ({ roots: opts.roots!(dir).map(r => ({ uri: r.startsWith('file:') ? r : pathToFileURL(r).href })) }))
  await client.connect(a)
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args })
    return JSON.parse((r.content as Array<{ text: string }>)[0].text)
  }
  return { home, dir, plur, id: e.id, call, started }
}
const entry = (mode: string) => (dir: string) => `version: 1\nfolders:\n  - path: ${JSON.stringify(dir)}\n    plur: ${mode}\n`
const ARGS: Record<string, Record<string, unknown>> = {
  plur_status: { check_updates: true },
  plur_doctor: { retry: true, rerank_eval: true },
  plur_scopes_suggest: { statement: 'the deploy runs on mondays' },
}

describe.each([
  ['an off folder', entry('off'), {}, false],
  ['an undecided folder', () => null, {}, true],
  ['a folder set to ask', entry('ask'), {}, true],
  ['a broken folder map', () => 'version: 1\nfolders:\n  - path: /x\n    plur: offf\n', {}, false],
  ['an unknown workspace', entry('on'), { roots: () => ['file://elsewhere/x'] }, true],
  ['an unknown workspace, started in an off folder', entry('off'), { roots: () => ['file://elsewhere/x'] }, false],
] as const)('%s', (_name, map, opts, doctorChecks) => {
  it(`no tool that answers there writes or contacts anything${doctorChecks ? ', except that doctor checks the team servers' : ''}`, async () => {
    const s = await setup(map, opts)
    vi.spyOn(s.plur, 'embedderStatus').mockReturnValue({ available: true, loaded: false, disabled: false, lastError: null, disabledReason: null } as any)
    const recall = vi.spyOn(s.plur, 'recallSemantic')
    const before = files(s.home)
    for (const name of ADMIN_UNGATED_TOOLS) {
      const r = await s.call(name, ARGS[name])
      expect(r.error, `${name}: ${JSON.stringify(r)}`).toBeUndefined()
      if (name === 'plur_doctor' && doctorChecks) { expect(hits).toContain('GET /api/v1/me'); hits = [] }
      expect({ name, hits, changed: files(s.home).filter(f => !before.includes(f)).map(f => f.split(' ')[0]) }).toEqual({ name, hits: [], changed: [] })
    }
    // A call with missing arguments is not logged there either.
    await s.call('plur_scopes_suggest')
    expect(files(s.home)).toEqual(before)
    expect(recall).not.toHaveBeenCalled()
    const doctor = await s.call('plur_doctor')
    expect(doctor.not_checked).toMatch(/memory is off|no decision|folder map|workspace/)
    if (doctorChecks) expect(doctor.checks.find((c: any) => c.check === `remote store: ${url}`)).toMatchObject({ ok: true })
    else expect(doctor.checks.find((c: any) => c.check === 'team servers')).toMatchObject({ result: 'not-checked', detail: expect.stringContaining(doctor.not_checked) })
    expect(doctor.checks.find((c: any) => c.check === 'engram store')).toMatchObject({ ok: true })
    expect((await s.call('plur_stores_list')).not_checked).toBe(doctor.not_checked)
  }, 60_000)
})

it.each(['plur_stores_add', 'plur_scopes_discover', 'plur_session_scope', 'plur_packs_preview'])('%s answers that memory is off', async name => {
  const s = await setup(entry('off'))
  expect(await s.call(name, { scope: 'group:test', url, token: 'k', op: 'set', source: `${url}/p.tar.gz` })).toMatchObject({ plur: 'off' })
  expect(hits).toEqual([])
})

it.each([['off', entry('off')], ['undecided', () => null]])('a server started in an %s folder does not refresh its scopes', async (_n, map) => {
  const s = await setup(map, { discovery: true })
  await new Promise(r => setTimeout(r, 300))
  expect(hits).toEqual([])
  expect(files(s.home).filter(f => f.startsWith('config.yaml'))).toEqual(s.started.filter(f => f.startsWith('config.yaml')))
})

it('where memory is on, doctor contacts the servers and its self-test leaves the memories as they were', async () => {
  const s = await setup(entry('on'))
  // As with a model: the self-test runs.
  vi.spyOn(s.plur, 'embedderStatus').mockReturnValue({ available: true, loaded: true, disabled: false, lastError: null, disabledReason: null } as any)
  const recall = vi.spyOn(s.plur, 'recallSemantic')
  const store = () => readFileSync(join(s.home, 'engrams.yaml'), 'utf8')
  const before = store()
  expect((await s.call('plur_doctor')).not_checked).toBeUndefined()
  expect(hits.length).toBeGreaterThan(0)
  expect(recall).not.toHaveBeenCalled()
  expect(store()).toBe(before)
}, 60_000)
