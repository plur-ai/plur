/** `plur rescope` to a team server, the real command: what is edited, forgotten or richer than the server's copy is not lost or sent. */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { spawn } from 'child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '@plur-ai/core'
import { StubServer } from '../../core/test/helpers/stub-server.js'
import { builtCliPath } from './helpers/built-cli.js'
import { isolatedHomeEnv } from './helpers/isolated-env.js'

const CLI = builtCliPath(join(__dirname, '..')), TEAM = 'group:test'
let home: string, root: string, stub: StubServer, plur: Plur
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'plur-cli-move-')); root = join(home, '.plur')
  stub = new StubServer('k')
  const { url } = await stub.start()
  plur = new Plur({ path: root, autoDiscover: false })
  writeFileSync(join(root, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, stores: [{ url, token: 'k', scope: TEAM, shared: true }] }))
})
afterEach(async () => { plur.close(); await stub.stop(); rmSync(home, { recursive: true, force: true }) })
const move = async (...args: string[]) => {
  const child = spawn(process.execPath, [CLI, 'rescope', ...args, '--to', TEAM, '--json'], { cwd: home, env: { ...isolatedHomeEnv(home), PLUR_PATH: root }, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = ''
  child.stdout.on('data', d => { out += d }); child.stderr.on('data', d => { err += d })
  const code = await new Promise(resolve => child.once('close', resolve))
  return { code, results: (out ? JSON.parse(out) : { err }).results as Array<{ status: string; error?: string }> }
}
const row = (id: string) => plur.rowForChange(id)

it('an edit made while the request is under way stays', async () => {
  const s = await plur.learn('A fact to move', { scope: 'global' })
  stub.appendHook = async () => { await plur.updateEngram({ ...(await row(s.id))!, statement: 'A fact, corrected' }) }
  const r = await move(s.id)
  expect(r.code).toBe(1)
  expect(r.results[0].error).toMatch(/edited/)
  expect(await row(s.id)).toMatchObject({ status: 'active', statement: 'A fact, corrected' })
}, 60_000)

it('one forgotten before its turn is not sent', async () => {
  const a = await plur.learn('The first fact', { scope: 'global' }), b = await plur.learn('The second fact', { scope: 'global' })
  stub.appendHook = async () => { if ((await row(b.id))?.status === 'active') await plur.forget(b.id, 'wrong', { force: true }) }
  const r = await move(a.id, b.id)
  expect(r.results.map(x => x.status)).toEqual(['rescoped', 'error'])
  expect(stub.appendStatements).toEqual(['The first fact'])
}, 60_000)

it('a rationale or a body the server\'s copy would not have keeps the memory here', async () => {
  const s = await plur.learn('Deploy on Tuesday', { scope: 'global', rationale: 'the only copy of mine' })
  const b = await plur.learn('Roll back first', { scope: 'global', structured_data: { body: 'When: a deploy fails.' } })
  stub.seedEngram({ id: 'ENG-SRV-800', scope: TEAM, status: 'active', data: { statement: 'Deploy on Tuesday' } })
  const inner = stub as unknown as { handleRequest(q: any, r: any): void }
  const handle = inner.handleRequest.bind(stub)
  inner.handleRequest = (q, r) => q.method === 'POST' ? void (r.writeHead(200), r.end(JSON.stringify({ id: 'ENG-SRV-800', deduplicated: true }))) : handle(q, r)
  const r = await move(s.id, b.id)
  expect(r.results.map(x => x.error)).toEqual([expect.stringMatching(/rationale/), expect.stringMatching(/body/)])
  for (const id of [s.id, b.id]) expect((await row(id))?.status).toBe('active')
}, 60_000)
