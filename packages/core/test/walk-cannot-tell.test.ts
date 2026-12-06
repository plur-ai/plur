/**
 * #907 — a routing walk must not read "could not look" as "not here".
 *
 * Both walks decided store ownership with `getById`, which catches everything
 * and returns null. So a timeout, a 5xx or an auth rejection was
 * indistinguishable from a genuine 404: the walk moved on, and after every
 * store reported "Engram not found" — for an engram the store demonstrably
 * held. `plur_recall` returned it from that same remote while `plur_feedback`
 * denied it existed.
 *
 * That is the exact collapse `existsById` exists to prevent, one layer above
 * where anyone had looked: the guards used it, the walks that actually decide
 * ownership did not.
 *
 * #1127 — the same collapse inside the targeted-scope path of forget().
 *
 * When `scope:` is passed explicitly, forget() bypassed the unscoped walk
 * entirely and called `driver.getById` directly. `getById` catches every
 * error and returns null, so a network failure was indistinguishable from a
 * genuine 404 — the targeted path reported "Engram not found in store X" for
 * an engram the store held but could not answer. The fix mirrors the unscoped
 * walk: use `probeById` when the driver exposes it, and map the `'unknown'`
 * tri-state result to a "cannot reach" error rather than a false absence.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Plur } from '../src/index.js'

const REMOTE = 'https://remote.example.com/sse'
const SCOPE = 'group:acme/team'

describe('an unreachable store is not reported as "not found" (#907)', () => {
  let dir: string
  let plur: Plur
  let originalFetch: typeof globalThis.fetch

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-907-'))
    writeFileSync(join(dir, 'config.yaml'), JSON.stringify({
      stores: [{ url: REMOTE, token: 'tok', scope: SCOPE, shared: true, readonly: false }],
      index: false,
    }))
    originalFetch = globalThis.fetch
    plur = new Plur({ path: dir })
  })
  afterEach(() => { globalThis.fetch = originalFetch; rmSync(dir, { recursive: true, force: true }) })

  it('says the store could not be reached, instead of claiming absence', async () => {
    globalThis.fetch = vi.fn(async () => { throw new Error('ECONNREFUSED') }) as never

    const message = await plur.feedback('ENG-GPL-2026-08-13-025', 'positive').then(
      () => 'resolved', (e: Error) => e.message,
    )

    expect(message, 'a bare "not found" claims a search that did not happen')
      .toMatch(/could not be reached/)
    expect(message).toContain(SCOPE)
  })

  it('still reports a plain "not found" when every store answered', async () => {
    // The control. An authoritative 404 from a reachable store IS absence, and
    // must not be dressed up as uncertainty — that would be the same defect
    // pointing the other way.
    globalThis.fetch = vi.fn(async () => ({
      ok: false, status: 404,
      json: async (): Promise<unknown> => null,
      text: async (): Promise<string> => '',
    } as unknown as Response)) as never

    const message = await plur.feedback('ENG-GPL-2026-08-13-025', 'positive').then(
      () => 'resolved', (e: Error) => e.message,
    )
    expect(message).toMatch(/Engram not found/)
    expect(message, 'a reachable 404 must read as absence, not as uncertainty')
      .not.toMatch(/could not be reached/)
  })
  it('forget records an unreachable store instead of claiming plain absence', async () => {
    // The destructive path. It still CONTINUES the walk — `forget handles
    // remote server error gracefully` (#84) asserts a degraded fleet must not
    // stop a retire, and that availability is worth keeping. What changes is
    // that the terminal message can no longer claim absence it never verified.
    globalThis.fetch = vi.fn(async () => { throw new Error('ECONNREFUSED') }) as never

    const message = await plur.forget('ENG-GPL-2026-08-13-025', 'testing', { force: true }).then(
      () => 'retired', (e: Error) => e.message,
    )
    expect(message, 'the phrase the #84 contract and its test depend on').toContain('Engram not found')
    expect(message, 'a bare "not found" claims a search that did not happen')
      .toMatch(/could not be reached/)
    expect(message).toContain(SCOPE)
  })

  it('forget still reports plain absence when every store answered 404', async () => {
    // The control, on the destructive side: a reachable 404 IS absence and
    // must not be dressed up as uncertainty.
    globalThis.fetch = vi.fn(async () => ({
      ok: false, status: 404,
      json: async (): Promise<unknown> => null,
      text: async (): Promise<string> => '',
    } as unknown as Response)) as never

    const message = await plur.forget('ENG-GPL-2026-08-13-025', 'testing', { force: true }).then(
      () => 'retired', (e: Error) => e.message,
    )
    expect(message).toContain('Engram not found')
    expect(message, 'a reachable 404 must read as absence, not uncertainty')
      .not.toMatch(/could not be reached/)
  })
})

/**
 * #1127 — forget(scope: X) must not report false absence when the targeted
 * store is unreachable.
 *
 * The targeted-scope path in forget() called driver.getById() directly.
 * getById() catches ALL errors and returns null, collapsing "absent (404)"
 * and "unknown (network error)" onto the same value. So any transport failure
 * was reported as `Engram "${id}" not found in store "${scope}"` — the user
 * believed the deletion succeeded, or believed a fact was gone when it was
 * still present on the server. This is the worst failure mode a memory system
 * has: a false absence that destroys trust in recall.
 *
 * Fix: use probeById (tri-state) in the targeted-scope path, the same as
 * the unscoped remote walk already does. 'unknown' → cannot-reach error.
 */
describe('forget(scope:) targeted-scope path must not claim absence for an unreachable store (#1127)', () => {
  let dir: string
  let plur: Plur
  let originalFetch: typeof globalThis.fetch

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-1127-'))
    writeFileSync(join(dir, 'config.yaml'), JSON.stringify({
      stores: [{ url: REMOTE, token: 'tok', scope: SCOPE, shared: true, readonly: false }],
      index: false,
    }))
    originalFetch = globalThis.fetch
    plur = new Plur({ path: dir })
  })
  afterEach(() => { globalThis.fetch = originalFetch; rmSync(dir, { recursive: true, force: true }) })

  it('throws "cannot reach" instead of "not found" when the targeted store is unreachable', async () => {
    // A network failure is NOT absence. Without the fix, getById() catches the
    // error and returns null, which the targeted path treats as "not found".
    globalThis.fetch = vi.fn(async () => { throw new Error('ECONNREFUSED') }) as never

    const message = await plur.forget('ENG-GPL-2026-08-13-025', 'testing', {
      scope: SCOPE, force: true,
    }).then(() => 'retired', (e: Error) => e.message)

    expect(message, 'false absence: the user believes the engram was gone or never existed')
      .not.toMatch(/not found in store/)
    expect(message, 'must surface that the store was unreachable, not silently swallow the error')
      .toMatch(/[Cc]annot reach/)
  })

  it('still reports "not found in store" when the targeted store answers 404', async () => {
    // The control: an authoritative 404 from a reachable server IS absence.
    // After the fix this path goes through probeById → 'absent', which must
    // still map to the same "not found in store" error so callers can distinguish
    // "wrong id" from "wrong scope".
    globalThis.fetch = vi.fn(async () => ({
      ok: false, status: 404,
      json: async (): Promise<unknown> => null,
      text: async (): Promise<string> => '',
    } as unknown as Response)) as never

    const message = await plur.forget('ENG-GPL-2026-08-13-025', 'testing', {
      scope: SCOPE, force: true,
    }).then(() => 'retired', (e: Error) => e.message)

    expect(message).toMatch(/not found in store/)
    expect(message, 'a reachable 404 must stay as absence, not uncertainty')
      .not.toMatch(/[Cc]annot reach/)
  })

  it('retires successfully when the targeted store owns the engram', async () => {
    // The happy path: the targeted store answers with the engram, then accepts
    // the DELETE. Must complete without error after the fix.
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'DELETE') {
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' } as Response
      }
      // GET /engrams/:id — return a minimal valid row
      return {
        ok: true, status: 200,
        json: async () => ({
          id: 'ENG-GPL-2026-08-13-025',
          scope: SCOPE,
          status: 'active',
          data: { statement: 'test engram for targeted forget', type: 'behavioral' },
        }),
        text: async () => '',
      } as Response
    }) as never

    await expect(
      plur.forget('ENG-GPL-2026-08-13-025', 'targeted retire', { scope: SCOPE, force: true }),
    ).resolves.toBeUndefined()
  })
})
