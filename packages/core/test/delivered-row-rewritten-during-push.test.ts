/**
 * A waiting team save is on the wire when another writer rewrites its row: the same key, another
 * scope. PLUR's own commands do not leave a row like that (a move or an edit issues a new key), but
 * a hand edit or another program can. What happens to the copy the server has just stored is the
 * same as in 0.25.0:
 *
 *   - flush: the copy stays on the server, and the row stays queued as a correction of it;
 *   - push right after a save: a row still queued for that store is handed off to the server.
 *
 * In neither path is the stored copy retired. A row whose delivery was cancelled (forget, move) or
 * retargeted with a new key is a different state, and its stray copy is still retired.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import yaml from 'js-yaml'
import { Plur } from '../src/index.js'
import { reconcileDeliveredRow } from '../src/outbox-push.js'
import { StubServer } from './helpers/stub-server.js'
import { storeRows, writeStoreRows } from './queued-rows.js'

const TOKEN = 'rewritten-row-token'
const TEAM = 'group:test'
const TEXT = 'Releases need two approvals'

describe('flush: a row rewritten under the same key while its push is on the wire', () => {
  let server: StubServer
  let baseUrl: string
  let root: string
  let dir: string
  let prevHome: string | undefined
  /** The stand-in server keeps counting retirements across tests. */
  let retiredBefore = 0

  beforeAll(async () => { server = new StubServer(TOKEN); baseUrl = (await server.start()).url })
  afterAll(async () => { await server.stop() })
  beforeEach(() => {
    server.reset()
    retiredBefore = server.deleteCalls
    server.setMe({ scopes: [TEAM] })
    server.honourIdempotency = true
    root = mkdtempSync(join(tmpdir(), 'plur-rewritten-row-'))
    prevHome = process.env.HOME
    process.env.HOME = join(root, 'home')
    dir = join(root, 'store')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'config.yaml'), yaml.dump({
      index: false,
      stores: [{ url: baseUrl, token: TOKEN, scope: TEAM, shared: true, readonly: false }],
    }))
  })
  afterEach(() => {
    process.env.HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  })

  const rowOf = (id: string): any => storeRows(dir).find((e: any) => e.id === id)

  it('the copy the server stored stays there, and the row stays queued without a retirement', async () => {
    const plur = new Plur({ path: dir })
    server.appendErrorResponse = { status: 503, body: 'down for the test' }
    const { id } = await plur.learnRouted(TEXT, { scope: TEAM, type: 'behavioral' })
    server.appendErrorResponse = null
    const key = rowOf(id).structured_data._outbox.idempotency_key

    const hold = server.holdNextAppend()
    const flushing = plur.flushOutbox({ force: true })
    await hold.arrived
    // Another writer, not PLUR: the row gets another scope and keeps its key and its target.
    writeStoreRows(dir, storeRows(dir).map((r: any) => (r.id === id ? { ...r, scope: 'global' } : r)))
    hold.release()
    await flushing
    await plur.flushOutbox({ force: true })

    expect(server.appendCountFor(TEXT)).toBe(1)
    expect(server.deleteCalls - retiredBefore, 'the copy the server stored was retired').toBe(0)
    const row = rowOf(id)
    expect(row?.structured_data?._outbox?.idempotency_key).toBe(key)
    expect(row?.structured_data?._retireRemote).toBeUndefined()
  })

  it('control: with no rewrite the save is handed off and nothing is left waiting', async () => {
    const plur = new Plur({ path: dir })
    server.appendErrorResponse = { status: 503, body: 'down for the test' }
    const { id } = await plur.learnRouted(TEXT, { scope: TEAM, type: 'behavioral' })
    server.appendErrorResponse = null
    await plur.flushOutbox({ force: true })
    expect(server.appendCountFor(TEXT)).toBe(1)
    expect(server.deleteCalls - retiredBefore).toBe(0)
    expect(rowOf(id)).toBeUndefined()
  })
})

describe('reconcileDeliveredRow: the decision for a delivered row, per path', () => {
  const URL = 'https://team.example.com'
  const NOW = '2026-12-10T12:00:00.000Z'
  const sent = { url: URL, scope: TEAM, id: 'ENG-2026-12-10-900', key: 'key-1', maybeTheirs: false }
  const admitted = { url: URL, scope: TEAM, key: 'key-1' }
  const row = (over: Record<string, unknown> = {}, write: Record<string, unknown> | null = {}): any => ({
    id: 'ENG-2026-12-10-001', statement: TEXT, scope: TEAM, status: 'active',
    structured_data: write === null ? {} : { _outbox: { target_url: URL, target_scope: TEAM, idempotency_key: 'key-1', queued_at: NOW, ...write } },
    ...over,
  })

  it('flush, untouched row: handed off', () => {
    expect(reconcileDeliveredRow(row(), { sent, admitted, retiredAt: NOW, mode: 'flush' })).toEqual({ action: 'remove' })
  })

  it('flush, same key but another scope on the row: kept as a correction of the stored copy, which is not retired', () => {
    const r = row({ scope: 'global' })
    const outcome = reconcileDeliveredRow(r, { sent, admitted, retiredAt: NOW, mode: 'flush' })
    expect(outcome.action).toBe('keep_mutated')
    expect(r.structured_data._retireRemote).toBeUndefined()
    expect(r.structured_data._outbox.corrects).toEqual({ ids: [sent.id], url: URL })
  })

  it('push right after a save, same key but another scope on the row: handed off while still queued for that store', () => {
    const r = row({ scope: 'global' })
    expect(reconcileDeliveredRow(r, { sent, admitted, retiredAt: NOW, mode: 'immediate' })).toEqual({ action: 'remove' })
    expect(r.structured_data._retireRemote).toBeUndefined()
  })

  it('push right after a save, edited under a newer key: kept as a correction', () => {
    const r = row({}, { idempotency_key: 'key-2' })
    expect(reconcileDeliveredRow(r, { sent, admitted, retiredAt: NOW, mode: 'immediate' }).action).toBe('keep_mutated')
    expect(r.structured_data._outbox.corrects).toEqual({ ids: [sent.id], url: URL })
    expect(r.structured_data._retireRemote).toBeUndefined()
  })

  for (const mode of ['flush', 'immediate'] as const) {
    it(`${mode}, delivery cancelled meanwhile (no longer queued): the row is kept and the stray copy is queued for retirement`, () => {
      const r = row({}, null)
      const outcome = reconcileDeliveredRow(r, { sent, admitted, retiredAt: NOW, mode })
      expect(outcome.action).toBe('keep_mutated')
      expect(r.structured_data._retireRemote).toBeDefined()
    })

    it(`${mode}, retargeted to another scope with a new key: the row is kept and the stray copy is queued for retirement`, () => {
      const r = row({ scope: 'group:leads' }, { target_scope: 'group:leads', idempotency_key: 'key-2' })
      const outcome = reconcileDeliveredRow(r, { sent, admitted, retiredAt: NOW, mode })
      expect(outcome.action).toBe('keep_mutated')
      expect(r.structured_data._retireRemote).toBeDefined()
    })
  }
})
