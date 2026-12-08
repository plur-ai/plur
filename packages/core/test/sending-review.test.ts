/**
 * A move record that cannot be read is not replaced by an empty one. Another
 * port is another server. A statement changed in the file goes out under a new key.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'
import { editMoves, endMove, forgetMove, holdsMove, readMoves } from '../src/move-record.js'
import { sameServerCorrected } from '../src/outbox-write.js'
import { storeRows, writeStoreRows } from './queued-rows.js'
import { recordingStubServer, type RecordingStubServer } from './recording-stub-server.js'

const TEAM = 'group:test'
let root: string, stub: RecordingStubServer, plur: Plur
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'plur-review-'))
  stub = recordingStubServer('k'); stub.honourIdempotency = true
  const { url } = await stub.start()
  writeFileSync(join(root, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, stores: [{ url, token: 'k', scope: TEAM, shared: true }] }))
  plur = new Plur({ path: root, autoDiscover: false })
})
afterEach(async () => { plur.close(); await stub.stop(); rmSync(root, { recursive: true, force: true }) })

describe('a move record that cannot be read', () => {
  const file = () => join(root, 'outbox.yaml.moves')
  const good = JSON.stringify({ 'ENG-1': [{ url: 'http://127.0.0.1:1', scope: TEAM, key: 'key-1', text: 't', content: 'c', from: 'global' }] })
  const kinds = [['no permission', good], ['cut short', good.slice(0, 40)], ['not a record', '{"ENG-1":[null]}']]
    .filter(([k]) => k !== 'no permission' || (process.platform !== 'win32' && process.getuid?.() !== 0))

  it.each(kinds)('%s: no edit replaces it, and a move sends nothing', async (kind, text) => {
    const s = await plur.learn('A fact to move', { scope: 'global' })
    writeFileSync(file(), text)
    if (kind === 'no permission') chmodSync(file(), 0)
    expect(readMoves(root)).toEqual({})
    expect(holdsMove(root, 'ENG-1', 'key-1')).toBe(true)     // not known to be gone
    expect(() => editMoves(root, m => { m['ENG-2'] = [] })).toThrow(/outbox\.yaml\.moves/)
    forgetMove(root, 'ENG-1', ['key-1']); endMove(root, 'ENG-1', 'key-1')
    await expect(plur.rescope(s.id, TEAM)).rejects.toThrow(/nothing was sent/i)
    expect(stub.appendCalls).toBe(0)
    expect(await plur.forget(s.id)).toBeDefined()            // other work goes on
    if (kind === 'no permission') chmodSync(file(), 0o600)
    expect(readFileSync(file(), 'utf8')).toBe(text)
  })
})

it.each([
  ['http://host/path', 'https://host/path', true],
  ['http://host:8000/path', 'https://host:8000/path', true],
  ['http://host:8000/path', 'https://host:9000/path', false],
  ['http://host:8000', 'https://host', false],
  ['http://host/a?t=1', 'https://host/a?t=2', false],
  ['https://host', 'http://host', false],
])('%s corrected to %s is the same server: %s', (before, now, same) => expect(sameServerCorrected(before, now)).toBe(same))

it('a statement changed in the file after a send that landed unheard goes out under a new key', async () => {
  stub.appendDelayMs = 400
  const s = await plur.learnRouted('First version', { scope: TEAM }, { remoteTimeoutMs: 100 })
  await new Promise(r => setTimeout(r, 600)); stub.appendDelayMs = 0
  writeStoreRows(root, storeRows(root).map(r => r.id === s.id ? { ...r, statement: 'Second version' } : r))
  const p = new Plur({ path: root, autoDiscover: false })
  await p.flushOutbox({ force: true })
  p.close()
  const sent = stub.requestLog.filter(r => r.method === 'POST' && r.path.endsWith('/engrams')).map(r => JSON.parse(r.body))
  expect(sent.map(b => b.statement)).toEqual(['First version', 'Second version'])
  expect(sent[1].idempotency_key).not.toBe(sent[0].idempotency_key)
  expect(sent[1].supersedes).toEqual(['ENG-SRV-001'])
})
