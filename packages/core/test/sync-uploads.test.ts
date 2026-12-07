// A memory on its way to a team server has left engrams.yaml. That is not a loss, and it is not a forget for the others.
import { afterEach, beforeEach, expect, it } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import yaml from 'js-yaml'
import { _resetRemoteHostBreaker, Plur } from '../src/index.js'
import { isolateGitConfig } from './helpers/git-isolation.js'
import { storeRows } from './queued-rows.js'
import { recordingStubServer, type RecordingStubServer } from './recording-stub-server.js'

isolateGitConfig({ defaultBranch: 'main' })
let base: string, stub: RecordingStubServer, url: string
const open = new Set<Plur>()
const at = (...p: string[]) => join(base, ...p)
const git = (...args: string[]) => execFileSync('git', args, { cwd: base, encoding: 'utf8', stdio: 'pipe' })
const rowsIn = (text: string) => (yaml.load(text) as { engrams: any[] }).engrams
const read = (d: string) => rowsIn(readFileSync(at(d, 'engrams.yaml'), 'utf8'))
const onRemote = () => rowsIn(git('-C', 'remote.git', 'show', 'main:engrams.yaml'))
const plurAt = (d: string, remote_type: string) => {
  writeFileSync(at(d, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, sync: { remote_type }, stores: [{ url, token: 'k', scope: 'group:test', shared: true }] }))
  const plur = new Plur({ path: at(d), autoDiscover: false })
  open.add(plur)
  return plur
}
/** Two machines with the same `n` memories, in a scope that has a server. */
async function two(n: number, type: string, scope = 'group:test') {
  git('init', '-q', '--bare', '-b', 'main', 'remote.git'); git('init', '-q', '-b', 'main', 'a')
  const a = plurAt('a', type)
  for (let i = 0; i < n; i++) await a.learn(`Fact number ${i} about topic ${i * 7919}`, { scope: 'global' })
  writeFileSync(at('a', 'engrams.yaml'), yaml.dump({ engrams: read('a').map(r => ({ ...r, scope, visibility: 'public' })) }, { lineWidth: 120, noRefs: true, quotingType: '"' }))
  a.close()
  const a2 = plurAt('a', type)
  await a2.sync(at('remote.git'))
  git('clone', '-q', 'remote.git', 'b')
  return { a: a2, b: plurAt('b', type) }
}
const down = () => { stub.appendErrorResponse = { status: 503, body: 'down' } }
const up = () => { stub.appendErrorResponse = null }

beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'plur-sync-uploads-')))
  stub = recordingStubServer('k'); stub.honourIdempotency = true
  url = (await stub.start()).url
})
afterEach(async () => { for (const p of open) p.close(); open.clear(); await stub.stop(); rmSync(base, { recursive: true, force: true }) })

it.each([2, 12])('%i of 14 uploaded memories: the others keep their copy until the server has them', async n => {
  const { a, b } = await two(14, 'personal')
  const ids = read('a').slice(0, n).map(r => r.id)
  a.capture(`about ${ids[0]}`); await a.sync(); await b.sync()
  down()
  expect((await a.uploadLocal(ids)).results.every(r => r.outcome === 'queued')).toBe(true)
  for (let i = 0; i < 2; i++) { await a.sync(); await b.sync() }
  expect([read('a').length, onRemote().length, read('b').length]).toEqual([14 - n, 14, 14])
  expect(b.timeline()).toHaveLength(1)
  up()
  // Twelve failures in a row opened the circuit breaker.
  _resetRemoteHostBreaker()
  rmSync(a.remoteHealthStatePath(), { force: true })
  await a.flushOutbox({ force: true })
  expect(stub.engramCount).toBe(n)
  await a.sync(); await b.sync()
  expect([read('a').length, onRemote().length, read('b').length]).toEqual([14 - n, 14 - n, 14 - n])
})

it('a waiting memory that another machine forgets is not sent', async () => {
  const { a, b } = await two(4, 'personal')
  const id = read('a')[0].id
  down(); await a.uploadLocal([id]); await a.sync()
  await b.forget(id, { force: true }); await b.sync(); await a.sync()
  up(); await a.flushOutbox({ force: true })
  expect(stub.engramCount).toBe(0)
  expect(storeRows(at('a')).find(r => r.id === id).status).toBe('retired')
})

it('text another machine changed after the last sync is kept when the old text was delivered', async () => {
  const { a, b } = await two(4, 'personal')
  const id = read('a')[0].id
  await b.updateEngram({ ...(await b.getById(id))!, statement: 'The corrected fact' }); await b.sync()
  await a.uploadLocal([id]); await a.sync()
  expect(read('a').map(r => r.statement)).toContain('The corrected fact')
})

it.each(['upload', 'move'])('shared repository: the %s of a memory takes it out for everyone only when its author does it', async how => {
  const { a, b } = await two(8, 'shared', how === 'move' ? 'group:x' : 'group:test')
  const [theirs, own, forgotten] = read('a').map(r => r.id)
  const go = async (p: Plur, id: string) => {
    if (how === 'upload') expect((await p.uploadLocal([id])).results[0].outcome).toBe('sent')
    else expect((await p.rescope(id, 'group:test')).results[0].status).toBe('rescoped')
    await p.sync()
  }
  const has = (id: string) => [read('a'), onRemote()].map(l => l.some(r => r.id === id && r.status !== 'retired'))
  const active = (d: string, id: string) => read(d).some(r => r.id === id && r.status === 'active')
  await go(b, theirs); await b.compact(); await b.sync(); await a.sync(); await b.sync()
  expect(has(theirs)).toEqual([true, true])
  expect(active('b', theirs)).toBe(false)
  await go(a, own); await b.sync()
  expect(has(own)).toEqual([false, false])
  expect(active('b', own)).toBe(false)
  await b.forget(forgotten, { force: true }); await b.sync(); await a.sync()
  expect(has(forgotten)).toEqual([false, false])
})
