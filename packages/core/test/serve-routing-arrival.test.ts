/** Team-server rows pass the serving rule on arrival, whether cached or live. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Plur } from '../src/index.js'
import { salvageRemoteRow } from '../src/store/remote-store.js'
import { remoteRecall } from '../src/remote-recall.js'

const SCOPE = 'group:inn/staff'
const base = (over: Record<string, unknown> = {}) => ({
  id: 'ENG-2026-01-01-001', scope: SCOPE, status: 'active', statement: 'the bell rings at noon', ...over,
})

describe('a team row with a broken gating field is dropped, not stripped into a servable one', () => {
  const cases: Array<[string, Record<string, unknown>, boolean]> = [
    ['commitment of an unknown value', { commitment: 'pending' }, false],
    ['commitment of the wrong type', { commitment: 7 }, false],
    ['relations that are not an object', { relations: 'ENG-1' }, false],
    ['a replacement link that is not a list', { relations: { superseded_by: 'ENG-1' } }, false],
    ['a replacement list holding something else', { relations: { superseded_by: ['ENG-1', null] } }, false],
    ['no commitment and no links', {}, true],
    ['explicit nulls', { commitment: null, relations: null }, true],
    ['a null replacement list', { relations: { superseded_by: null, related: ['ENG-2'] } }, true],
    ['a malformed ordinary link', { relations: { related: [null, 'ENG-2'] } }, true],
    ['a temporal block that cannot be read', { temporal: 'soon' }, true],
  ]
  for (const [name, over, kept] of cases) {
    it(`${name}: ${kept ? 'kept' : 'dropped'}`, () => expect(salvageRemoteRow(base(over)) !== null).toBe(kept))
  }
})

describe('live team rows', () => {
  // The server's health state goes here, not into the home folder of whoever runs the tests.
  let state: string
  beforeEach(() => { state = mkdtempSync(join(tmpdir(), 'plur-live-rows-')) })
  afterEach(() => { vi.unstubAllGlobals(); rmSync(state, { recursive: true, force: true }) })
  const live = async (rows: unknown[]) => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ engrams: rows, results: rows }), { status: 200, headers: { 'content-type': 'application/json' } }))
    return (await remoteRecall([{ url: 'http://127.0.0.1:9', token: 't', scopes: [SCOPE], entries: [{ scope: SCOPE }] }], 'bell', { timeoutMs: 1000, statePath: join(state, 'remote-health.json') })).engrams
  }

  it('a flat validity window is read as one', async () => {
    const [e] = await live([base({ valid_from: '2019-01-01', valid_until: '2020-01-01' })])
    expect(e.temporal).toMatchObject({ valid_from: '2019-01-01', valid_until: '2020-01-01' })
  })

  describe('through recall', () => {
    let dir: string
    let plur: Plur
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'plur-route-arrival-'))
      writeFileSync(join(dir, 'config.yaml'), `embeddings:\n  enabled: false\nindex: false\nstores:\n  - url: http://127.0.0.1:9\n    token: t\n    scope: ${SCOPE}\n`)
      plur = new Plur({ path: dir, autoDiscover: false })
    })
    afterEach(() => rmSync(dir, { recursive: true, force: true }))

    it('expired, forgotten and malformed rows are not returned; a good one, and one with an unreadable date, are', async () => {
      const rows = await live([
        base({ id: 'ENG-2026-01-01-001', valid_until: '2020-01-01' }),
        base({ id: 'ENG-2026-01-01-002', status: 'retired' }),
        base({ id: 'ENG-2026-01-01-003', commitment: 'pending' }),
        base({ id: 'ENG-2026-01-01-004' }),
        base({ id: 'ENG-2026-01-01-005', valid_until: 'whenever' }),
      ])
      const served = (plur as unknown as { _filterRemoteRows(r: unknown[]): Array<{ id: string }> })._filterRemoteRows(rows)
      expect(served.map(e => e.id.slice(-3))).toEqual(['004', '005'])
    })
  })
})
