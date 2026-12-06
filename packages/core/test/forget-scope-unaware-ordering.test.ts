/**
 * #1126 — sequence the namespaced-id forget throw against the scope-unaware
 * targeted-scope path.
 *
 * The targeted-scope path in forget() — called when the user passes
 * `{ scope: "group:test" }` — used getById to check existence. getById
 * swallows both 404s and network errors into a null return, so a store that
 * is temporarily unreachable produces the same null as a genuine 404. For a
 * NAMESPACED id (ENG-GTE-...) whose prefix unambiguously names the target
 * store, that null was turned into "Engram not found in store group:test" —
 * false absence, same as the harm in #831 but arriving by a different route.
 *
 * The unscoped remote walk already handled this correctly: probeById returns
 * 'unknown' for transport failures, and the `isNamespaced` branch then throws
 * "Cannot reach group:test..." with the scope and an escape hatch. The fix
 * (#1127/#1126) brings the targeted-scope path into parity with the walk by
 * replacing the getById existence check with a probeById tri-state probe.
 *
 * These tests pin the ordering: for an unreachable store the NAMESPACED throw
 * must surface, not the scope-unaware "not found in store" that implies the
 * caller's retire already succeeded.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import yaml from 'js-yaml'
import { Plur } from '../src/index.js'

const SCOPE = 'group:test'
// storePrefix('group:test') === 'GTE', so the namespaced form is ENG-GTE-...
const NAMESPACED_ID = 'ENG-GTE-2026-09-01-099'
const SERVER_ID = 'ENG-2026-09-01-099'

function writeConfig(dir: string) {
  writeFileSync(
    join(dir, 'config.yaml'),
    yaml.dump({
      stores: [{ url: 'https://plur.example.com/sse', token: 'tok', scope: SCOPE, readonly: false }],
      index: false,
    }),
  )
}

describe('#1126 — namespaced-id forget(scope:) throw ordering', () => {
  let dir: string
  let fetchMock: ReturnType<typeof vi.fn>
  let originalFetch: typeof globalThis.fetch

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-1126-'))
    originalFetch = globalThis.fetch
    fetchMock = vi.fn()
    globalThis.fetch = fetchMock as any
    writeConfig(dir)
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    rmSync(dir, { recursive: true, force: true })
  })

  it('namespaced throw wins: unreachable store + scope param → "Cannot reach", not "not found in store"', async () => {
    // Before the fix the targeted-scope path used getById, which swallows
    // transport errors, so an unreachable store produced "Engram not found
    // in store group:test" — false absence. probeById returns 'unknown' and
    // the namespaced throw fires instead.
    fetchMock.mockImplementation(async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:443') })

    const plur = new Plur({ path: dir })

    await expect(
      plur.forget(NAMESPACED_ID, undefined, { scope: SCOPE }),
    ).rejects.toThrow(/Cannot reach/)

    await expect(
      plur.forget(NAMESPACED_ID, undefined, { scope: SCOPE }),
    ).rejects.toThrow(new RegExp(SCOPE.replace(':', '\\:')))

    // The scope-unaware false-absence message must NOT surface.
    await expect(
      plur.forget(NAMESPACED_ID, undefined, { scope: SCOPE }),
    ).rejects.not.toThrow(/not found in store/)
  })

  it('scope-unaware path wins for authoritative 404: genuine absence surfaces correctly', async () => {
    // The control: when the server IS reachable and authoritatively says the
    // engram does not exist (404), "not found in store" is correct and must
    // not be suppressed. This pins that the fix does not over-broaden.
    fetchMock.mockImplementation(async (url: string) => ({
      ok: false, status: 404,
      json: async (): Promise<unknown> => null,
      text: async () => '',
    } as Response))

    const plur = new Plur({ path: dir })

    await expect(
      plur.forget(NAMESPACED_ID, undefined, { scope: SCOPE }),
    ).rejects.toThrow(/not found in store/)

    // The unreachable-store message must NOT surface for a genuine 404.
    await expect(
      plur.forget(NAMESPACED_ID, undefined, { scope: SCOPE }),
    ).rejects.not.toThrow(/Cannot reach/)
  })

  it('retire succeeds when the store is reachable and owns the engram', async () => {
    // Happy path: the fix must not break the successful retire — probeById
    // 'owned' hands off to remove(), which deletes the engram.
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      const method = (init as any)?.method ?? 'GET'
      if (method === 'GET' && typeof url === 'string' && url.includes(`/engrams/${encodeURIComponent(SERVER_ID)}`)) {
        return {
          ok: true, status: 200,
          json: async () => ({ id: SERVER_ID, scope: SCOPE, status: 'active', data: { statement: 'test engram' } }),
          text: async () => '',
        } as Response
      }
      if (method === 'DELETE') {
        return {
          ok: true, status: 200,
          json: async () => ({ id: SERVER_ID, status: 'retired' }),
          text: async () => '',
        } as Response
      }
      return { ok: true, status: 200, json: async () => ({ rows: [], total_count: 0 }), text: async () => '' } as Response
    })

    const plur = new Plur({ path: dir })

    await expect(plur.forget(NAMESPACED_ID, undefined, { scope: SCOPE })).resolves.not.toThrow()

    const deletes = fetchMock.mock.calls.filter(
      ([url, init]: [string, any]) => (init as any)?.method === 'DELETE',
    )
    expect(deletes).toHaveLength(1)
    // The DELETE uses the bare server-side id, not the namespaced form.
    expect(deletes[0][0]).toContain(`/engrams/${encodeURIComponent(SERVER_ID)}`)
    expect(deletes[0][0]).not.toContain('GTE')
  })
})
