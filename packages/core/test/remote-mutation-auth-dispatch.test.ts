/**
 * Targeted security and caching regression tests for unified remote mutation dispatch:
 *   1. Explicit-scope `feedback()` enforces `_rowInStore` and `_mayChangeRemoteRow`.
 *   2. Explicit-scope `setPinned()` enforces `_rowInStore` and `_mayChangeRemoteRow`.
 *   3. Namespaced IDs using a writable parent's prefix cannot bypass a same-host
 *      readonly child store on `forget`, `feedback`, `setPinned`, or `updateEngram`.
 *   4. Each remote store entry invokes `driver.getById(serverId)` at most once per
 *      mutation even when multiple guards (readonly, lock, pin-prior, privacy) apply.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { namespaceEngramId, Plur } from '../src/index.js'
import type { Engram } from '../src/schemas/engram.js'

const ID = 'ENG-2026-10-01-042'
let dir: string
let plur: Plur
let calls: string[]
const realFetch = globalThis.fetch

interface HostFixture {
  rows: Record<string, { scope: string; pinned?: boolean; locked_reason?: string; statement?: string; visibility?: string }>
}

let hosts: Record<string, HostFixture>

const open = (stores: object[]) => {
  writeFileSync(join(dir, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, stores }))
  plur = new Plur({ path: dir, autoDiscover: false })
}

const store = (host: string, scope: string, readonly = false) => ({
  url: `https://${host}.example.com/sse`,
  token: 'tok',
  scope,
  shared: true,
  readonly,
})

const mutatingCalls = () => calls.filter(c => !c.startsWith('GET '))

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'plur-remote-auth-dispatch-'))
  calls = []
  hosts = {}
  globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    const method = init?.method ?? 'GET'
    const hostKey = url.hostname.split('.')[0]
    const host = hosts[hostKey]
    calls.push(`${method} ${hostKey}${url.pathname}`)
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    const match = /\/engrams\/([^/]+)/.exec(url.pathname)
    if (!match) {
      if (url.pathname.endsWith('/me')) return json({ username: 'u', scopes: [], capabilities: ['feedback.source'] })
      return json({ engrams: [], rows: [], total: 0 })
    }
    const rowId = decodeURIComponent(match[1])
    const row = host?.rows[rowId]
    if (!row) return json({ error: 'not found' }, 404)
    const statement = row.statement ?? 'Deploys run on Friday'
    const engramBody = {
      id: rowId,
      scope: row.scope,
      status: 'active',
      data: {
        id: rowId,
        statement,
        scope: row.scope,
        status: 'active',
        type: 'behavioral',
        ...(row.pinned ? { pinned: true } : {}),
        ...(row.locked_reason ? { locked_reason: row.locked_reason } : {}),
        ...(row.visibility ? { visibility: row.visibility } : {}),
      },
    }
    if (method === 'PATCH') {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
      return json({ engram: { ...engramBody, data: { ...engramBody.data, ...body } } })
    }
    return json(engramBody)
  }) as never
})

afterEach(() => {
  plur?.close()
  globalThis.fetch = realFetch
  rmSync(dir, { recursive: true, force: true })
})

describe('explicit-scope feedback enforces row-scope and readonly boundaries', () => {
  it('refuses rating a row belonging to a different store on the same server', async () => {
    hosts = { srv: { rows: { [ID]: { scope: 'group:theirs' } } } }
    open([store('srv', 'group:mine'), store('srv', 'group:theirs', true)])

    await expect(plur.feedback(ID, 'positive', { store: 'group:mine' }))
      .rejects.toThrow(/not found in store "group:mine"/)
    expect(mutatingCalls()).toEqual([])
  })

  it('refuses rating a row belonging to a readonly child store via the writable parent scope', async () => {
    hosts = { srv: { rows: { [ID]: { scope: 'group:acme/ops' } } } }
    open([store('srv', 'group:acme'), store('srv', 'group:acme/ops', true)])

    await expect(plur.feedback(ID, 'positive', { store: 'group:acme' }))
      .rejects.toThrow(/readonly store/)
    expect(mutatingCalls()).toEqual([])
  })

  it('rates a row genuinely owned by the named writable store', async () => {
    hosts = { srv: { rows: { [ID]: { scope: 'group:acme' } } } }
    open([store('srv', 'group:acme'), store('srv', 'group:acme/ops', true)])

    await plur.feedback(ID, 'positive', { store: 'group:acme' })
    expect(mutatingCalls()).toEqual([`POST srv/api/v1/engrams/${ID}/feedback`])
  })
})

describe('explicit-scope setPinned enforces row-scope and readonly boundaries', () => {
  it('does not patch a row belonging to a different store on the same server', async () => {
    hosts = { srv: { rows: { [ID]: { scope: 'group:theirs' } } } }
    open([store('srv', 'group:mine'), store('srv', 'group:theirs')])

    const res = await plur.setPinned(ID, true, { scope: 'group:mine' })
    expect(res).toBeNull()
    expect(mutatingCalls()).toEqual([])
  })

  it('refuses pinning a row belonging to a readonly child store via the writable parent scope', async () => {
    hosts = { srv: { rows: { [ID]: { scope: 'group:acme/ops' } } } }
    open([store('srv', 'group:acme'), store('srv', 'group:acme/ops', true)])

    await expect(plur.setPinned(ID, true, { scope: 'group:acme' }))
      .rejects.toThrow(/readonly store/)
    expect(mutatingCalls()).toEqual([])
  })

  it('pins a row genuinely owned by the named writable store', async () => {
    hosts = { srv: { rows: { [ID]: { scope: 'group:acme' } } } }
    open([store('srv', 'group:acme'), store('srv', 'group:acme/ops', true)])

    const res = await plur.setPinned(ID, true, { scope: 'group:acme' })
    expect(res?.pinned).toBe(true)
    expect(mutatingCalls()).toEqual([`PATCH srv/api/v1/engrams/${ID}`])
  })
})

describe('caller-supplied writable namespace prefix cannot bypass a same-host readonly child store', () => {
  const forgedParentId = namespaceEngramId(ID, 'group:acme')
  const makeRow = (id: string, scope: string): Engram => ({
    id,
    statement: 'Deploys run on Friday',
    scope,
    status: 'active',
    type: 'behavioral',
  } as unknown as Engram)

  const parent = store('srv', 'group:acme')
  const child = store('srv', 'group:acme/ops', true)

  for (const [order, stores] of [['parent first', [parent, child]], ['child first', [child, parent]]] as const) {
    it.each([
      ['forget (namespaced parent prefix)', () => plur.forget(forgedParentId, { force: true })],
      ['forget (explicit parent scope)', () => plur.forget(ID, { store: 'group:acme', force: true })],
      ['feedback (namespaced parent prefix)', () => plur.feedback(forgedParentId, 'positive')],
      ['setPinned (namespaced parent prefix)', () => plur.setPinned(forgedParentId, true)],
      ['updateEngram (namespaced parent prefix)', () => plur.updateEngram(makeRow(forgedParentId, 'group:acme'))],
    ])(`%s refuses a readonly child row (${order})`, async (_, act) => {
      hosts = { srv: { rows: { [ID]: { scope: 'group:acme/ops' } } } }
      open([...stores])

      await expect(act()).rejects.toThrow(/readonly store/)
      expect(mutatingCalls()).toEqual([])
    })

    it.each([
      ['forget (namespaced parent prefix)', () => plur.forget(forgedParentId, { force: true })],
      ['feedback (namespaced parent prefix)', () => plur.feedback(forgedParentId, 'positive')],
      ['setPinned (namespaced parent prefix)', () => plur.setPinned(forgedParentId, true)],
      ['updateEngram (namespaced parent prefix)', () => plur.updateEngram(makeRow(forgedParentId, 'group:acme'))],
    ])(`%s allows a row genuinely in the writable parent (${order})`, async (_, act) => {
      hosts = { srv: { rows: { [ID]: { scope: 'group:acme' } } } }
      open([...stores])

      await act()
      expect(mutatingCalls()).toHaveLength(1)
    })
  }
})

describe('single cached driver.getById(serverId) per remote entry during mutations', () => {
  it('calls driver.getById at most once across readonly, prior-pin, lock, and privacy checks', async () => {
    hosts = { srv: { rows: { [ID]: { scope: 'group:acme', pinned: false, statement: 'Deploys run on Friday' } } } }
    open([store('srv', 'group:acme'), store('srv', 'group:acme/ops', true)])

    const getCounts = () => calls.filter(c => c === `GET srv/api/v1/engrams/${ID}`).length

    // setPinned (explicit scope + pinned:true + same-host readonly store): 1 GET total
    calls = []
    await plur.setPinned(ID, true, { scope: 'group:acme' })
    expect(getCounts()).toBe(1)

    // feedback (explicit scope + same-host readonly store): 1 GET total
    calls = []
    await plur.feedback(ID, 'positive', { store: 'group:acme' })
    expect(getCounts()).toBe(1)

    // forget (explicit scope + same-host readonly store): 1 GET total
    calls = []
    await plur.forget(ID, { store: 'group:acme', force: true })
    expect(getCounts()).toBe(1)

    // updateEngram (same-host readonly store + retiring + private/staysHere): 1 GET total
    calls = []
    const ok = await plur.updateEngram({
      id: namespaceEngramId(ID, 'group:acme'),
      statement: 'Deploys run on Friday',
      scope: 'group:acme',
      status: 'retired',
      visibility: 'private',
      type: 'behavioral',
    } as unknown as Engram)
    expect(ok).toBe(true)
    expect(getCounts()).toBe(1)
  })
})

describe('a readonly store for a parent area does not freeze the writable store of a child area', () => {
  // The store whose area is closest to the row decides. 0.25.0 allowed every change below
  // when the id carried the store prefix or the store was named.
  const childId = namespaceEngramId(ID, 'group:acme/eng')
  const makeRow = (id: string, scope: string): Engram => ({
    id,
    statement: 'Deploys run on Monday',
    scope,
    status: 'active',
    type: 'behavioral',
  } as unknown as Engram)

  const parent = store('srv', 'group:acme', true)
  const child = store('srv', 'group:acme/eng')

  for (const [order, stores] of [['parent first', [parent, child]], ['child first', [child, parent]]] as const) {
    it.each([
      ['forget (store named)', () => plur.forget(ID, { store: 'group:acme/eng', force: true })],
      ['forget (id with the store prefix)', () => plur.forget(childId, { force: true })],
      ['feedback (store named)', () => plur.feedback(ID, 'positive', { store: 'group:acme/eng' })],
      ['feedback (id with the store prefix)', () => plur.feedback(childId, 'positive')],
      ['setPinned (scope named)', () => plur.setPinned(ID, true, { scope: 'group:acme/eng' })],
      ['setPinned (id with the store prefix)', () => plur.setPinned(childId, true)],
      ['updateEngram (id with the store prefix)', () => plur.updateEngram(makeRow(childId, 'group:acme/eng'))],
    ])(`%s changes a row of the writable child (${order})`, async (_, act) => {
      hosts = { srv: { rows: { [ID]: { scope: 'group:acme/eng' } } } }
      open([...stores])

      await act()
      expect(mutatingCalls()).toHaveLength(1)
    })

    it.each([
      ['the readonly parent itself', 'group:acme'],
      ['a sibling area with no store of its own', 'group:acme/ops'],
    ])(`sends nothing for a row of %s (${order})`, async (_, rowScope) => {
      hosts = { srv: { rows: { [ID]: { scope: rowScope } } } }
      open([...stores])

      for (const act of [
        () => plur.forget(ID, { force: true }),
        () => plur.forget(childId, { force: true }),
        () => plur.feedback(ID, 'positive'),
        () => plur.feedback(childId, 'positive'),
        () => plur.setPinned(ID, true),
        () => plur.setPinned(childId, true),
        () => plur.updateEngram(makeRow(childId, rowScope)),
      ]) {
        await act().catch(() => undefined)
      }
      expect(mutatingCalls()).toEqual([])
    })
  }

  it('a readonly store nested inside the writable child still wins for its own rows', async () => {
    hosts = { srv: { rows: { [ID]: { scope: 'group:acme/eng/sealed' } } } }
    open([parent, child, store('srv', 'group:acme/eng/sealed', true)])

    await expect(plur.feedback(ID, 'positive', { store: 'group:acme/eng' })).rejects.toThrow(/readonly store/)
    await expect(plur.forget(childId, { force: true })).rejects.toThrow(/readonly store/)
    expect(mutatingCalls()).toEqual([])
  })

  it('two stores for the same area, one readonly: readonly wins', async () => {
    hosts = { srv: { rows: { [ID]: { scope: 'group:acme/eng' } } } }
    open([child, store('srv', 'group:acme/eng', true)])

    await expect(plur.feedback(ID, 'positive', { store: 'group:acme/eng' })).rejects.toThrow(/readonly store/)
    expect(mutatingCalls()).toEqual([])
  })
})
