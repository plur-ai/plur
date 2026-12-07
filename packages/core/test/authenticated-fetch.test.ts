import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Plur } from '../src/index.js'
import { RemoteStore, _resetRemoteCapabilityCache, _resetRemoteHostBreaker, remoteHostDownRemainingMs } from '../src/store/remote-store.js'
import { authenticatedFetch } from '../src/store/authenticated-fetch.js'
import { requestDeviceCode } from '../src/device-sign-in.js'
import { remoteRecall } from '../src/remote-recall.js'

const HTTP = 'http://team.example.invalid:8443'
const HTTPS = 'https://team.example.invalid'
const SCOPE = 'group:acme/eng'
const TOKEN = ['plur', 'sk', 'x'.repeat(24)].join('_')
const row = { id: 'ENG-2026-01-01-001', statement: 's', scope: SCOPE, status: 'active', type: 'behavioral' } as any

/** Every RemoteStore method that makes a request. A new method must be listed here or in LOCAL. */
const REQUESTS: Record<string, (s: RemoteStore) => Promise<unknown>> = {
  writeCheck: s => s.writeCheck([SCOPE]),
  me: s => s.me(),
  load: s => s.load(),
  append: s => s.append(row),
  appendAndGetServerId: s => s.appendAndGetServerId(row),
  getById: s => s.getById(row.id),
  existsById: s => s.existsById(row.id),
  probeById: s => s.probeById(row.id),
  removeIdempotent: s => s.removeIdempotent(row.id),
  remove: s => s.remove(row.id),
  feedback: s => s.feedback(row.id, 'positive'),
  hasCapability: s => s.hasCapability('x'),
  count: s => s.count(),
  patch: s => s.patch(row.id, { pinned: true } as any),
  findWrites: s => s.findWrites([{ key: 'k', text: 't' }]),
}
const LOCAL = ['constructor', 'endpointUrl', 'assertToken', 'apiBase', 'ttlMs', 'fetchBounded', 'readBody', 'reshape', 'rowFor', 'headers', 'save', 'capabilityKey', 'knownCapability', 'close']

const dirs: string[] = []
const home = (url: string): string => {
  const dir = mkdtempSync(join(tmpdir(), 'plur-authfetch-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'config.yaml'), `embeddings:\n  enabled: false\nstores:\n  - url: "${url}"\n    token: "${TOKEN}"\n    scope: "${SCOPE}"\n`)
  return dir
}
let calls: Array<{ url: string; redirect?: string }>
let answer: () => Response
beforeEach(() => {
  _resetRemoteHostBreaker()
  _resetRemoteCapabilityCache()
  calls = []
  answer = () => new Response('{}', { status: 200 })
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => { calls.push({ url: String(url), redirect: init?.redirect }); return answer() })
})
afterEach(() => {
  vi.unstubAllGlobals()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('a team key is not sent over plain http to another machine', () => {
  it('covers every method of RemoteStore', () => {
    const own = Object.getOwnPropertyNames(RemoteStore.prototype)
    expect(own.filter(n => !(n in REQUESTS) && !LOCAL.includes(n))).toEqual([])
  })

  it.each(Object.keys(REQUESTS))('RemoteStore.%s sends nothing', async name => {
    const err = await REQUESTS[name](new RemoteStore(HTTP, TOKEN, SCOPE)).then(() => null, e => e as Error)
    expect(calls).toEqual([])
    if (err) {
      expect(err.message).toContain(`the team store ${HTTP} uses plain http`)
      expect(err.message).toContain('https://')
      expect(err.message).not.toContain(TOKEN)
    }
    expect(remoteHostDownRemainingMs(HTTP)).toBe(0)
  })

  it('recall and the device sign-in send nothing', async () => {
    const dir = home(HTTP)
    const r = await remoteRecall([{ url: HTTP, token: TOKEN, scopes: [SCOPE], entries: [{ scope: SCOPE }] }], 'q', { statePath: join(dir, 'h.json'), env: {} })
    expect(r.outcomes[0]).toMatchObject({ state: 'misconfigured', detail: expect.stringContaining('uses plain http') })
    await expect(requestDeviceCode(HTTP)).rejects.toThrow('uses plain http')
    expect(calls).toEqual([])
  })

  it('loopback http still works', async () => {
    for (const u of ['http://127.0.0.1:9/x', 'http://localhost:9/x', 'http://[::1]:9/x']) await authenticatedFetch(u, {})
    expect(calls).toHaveLength(3)
  })

  it('keeps the store entry and the queued save, and reports both as needing action', async () => {
    const dir = home(HTTP)
    const plur = new Plur({ path: dir, autoDiscover: false })
    await plur.learnRouted('deploy with the blue script', { scope: SCOPE })
    await plur.flushOutbox({ force: true })
    expect(calls).toEqual([])
    const [queued] = await plur.listOutbox()
    expect(queued).toMatchObject({ target_scope: SCOPE, state: 'needs_action' })
    expect(queued.reason).toContain(`the team store ${HTTP} uses plain http`)
    expect(queued.next_step).toContain('config.yaml')
    expect(readFileSync(join(dir, 'config.yaml'), 'utf8')).toContain(HTTP)
    const [health] = await plur.checkRemoteHealth()
    expect(health).toMatchObject({ ok: false, misconfigured: true, reason: expect.stringContaining('uses plain http') })
    plur.close()
  })
})

describe('a redirect is reported, not followed', () => {
  beforeEach(() => { answer = () => new Response(null, { status: 307, headers: { location: 'https://elsewhere.example.invalid/steal?x=1' } }) })

  it.each(Object.keys(REQUESTS))('RemoteStore.%s asks fetch not to follow', async name => {
    const err = await REQUESTS[name](new RemoteStore(HTTPS, TOKEN, SCOPE)).then(() => null, e => e as Error)
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.every(c => c.redirect === 'manual' && c.url.startsWith(HTTPS))).toBe(true)
    if (err) expect(err.message).toContain('redirects to https://elsewhere.example.invalid;')
    expect(remoteHostDownRemainingMs(HTTPS)).toBe(0)
  })

  it('recall names the new origin', async () => {
    const r = await remoteRecall([{ url: HTTPS, token: TOKEN, scopes: [SCOPE], entries: [{ scope: SCOPE }] }], 'q', { statePath: join(home(HTTPS), 'h.json'), env: {} })
    expect(r.outcomes[0]).toMatchObject({ state: 'misconfigured', detail: expect.stringContaining('https://elsewhere.example.invalid') })
  })
})

describe('a key HTTP cannot carry', () => {
  it('is not quoted by recall or by a load', async () => {
    const bad = `${TOKEN} x`
    const said: string[] = []
    const spies = [vi.spyOn(console, 'error'), vi.spyOn(process.stderr, 'write')].map(s => s.mockImplementation(((m: unknown) => { said.push(String(m)); return true }) as never))
    const r = await remoteRecall([{ url: HTTPS, token: bad, scopes: [SCOPE], entries: [{ scope: SCOPE }] }], 'q', { statePath: join(home(HTTPS), 'h.json'), env: {} })
    await new RemoteStore(HTTPS, bad, SCOPE).load()
    for (const s of spies) s.mockRestore()
    expect(JSON.stringify(r.outcomes) + said.join('')).not.toContain(TOKEN)
  })
})

describe('no request with a key bypasses authenticatedFetch', () => {
  // Keys of other services, not of a team server.
  const OTHER_SERVICES = ['packages/core/src/embedders/openai.ts', 'packages/gateway/src/llm.ts']
  const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)))
  const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? sources(join(dir, e.name)) : /\.(ts|mts|js|mjs)$/.test(e.name) ? [join(dir, e.name)] : [])
  const files = readdirSync(join(root, 'packages')).flatMap(p => { try { return sources(join(root, 'packages', p, 'src')) } catch { return [] } })

  it('in any package source', () => {
    const offenders: string[] = []
    for (const file of files) {
      const name = relative(root, file).replace(/\\/g, '/')
      if (OTHER_SERVICES.includes(name) || name.endsWith('/authenticated-fetch.ts')) continue
      const code = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '')
      const carriesKey = /authorization['"]?\s*[:\]]/i.test(code) || /Bearer \$\{/.test(code) || /\/api\/v1\//.test(code)
      const rawFetch = /(?<![\w.])(?:fetch|fetchImpl|f|fetchFn)\(\s*(?:`|'|"|url|u\b|endpoint)|globalThis\.fetch\(|https?\.request\(/.test(code)
      if (carriesKey && rawFetch) offenders.push(name)
    }
    expect(offenders).toEqual([])
  })
})
