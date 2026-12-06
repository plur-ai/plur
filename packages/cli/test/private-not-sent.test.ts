/**
 * `plur upload` does not send a memory whose stored visibility is `private`
 * unless `--include-private` is given. Stored private is either the user's
 * own mark or the default an earlier version wrote on every row; the command
 * cannot tell which, says so, and lists those rows apart from the rest.
 *
 * The server records every request body, and each "not sent" check sits next
 * to a plain memory the same run did send.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Plur } from '@plur-ai/core'
import { createServer, type Server } from 'http'
import { spawn } from 'child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import yaml from 'js-yaml'
import { builtCliPath } from './helpers/built-cli.js'

const CLI = builtCliPath(join(__dirname, '..')), TEAM = 'project:example/team/app'
const PLAIN = 'CONTROL-MARKER release checks run before publishing'
const MARKED = 'PRIVATE-MARKER the merger closes in March'
const OLD = 'OLD-ROW-MARKER saved before visibility stopped being defaulted'
let root: string, server: Server, url: string, bodies: string[]
let plainId: string, markedId: string, oldId: string
// Each test starts the CLI one to three times; on a busy machine one start can take seconds.
const SPAWN_TIMEOUT = 60_000

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'plur-upload-private-cli-')))
  writeFileSync(join(root, 'config.yaml'), 'index: false\nembeddings:\n  enabled: false\n')
  const plur = new Plur({ path: root, autoDiscover: false })
  plainId = (await plur.learn(PLAIN, { scope: TEAM })).id
  markedId = (await plur.learn(MARKED, { scope: TEAM, visibility: 'private' })).id
  oldId = (await plur.learn(OLD, { scope: TEAM })).id
  plur.close()
  // The old row, as the previous default left it on disk.
  const file = join(root, 'engrams.yaml')
  const data = yaml.load(readFileSync(file, 'utf8')) as { engrams: any[] }
  data.engrams.find(e => e.id === oldId).visibility = 'private'
  expect(data.engrams.find(e => e.id === plainId).visibility).toBeUndefined()
  expect(data.engrams.find(e => e.id === markedId).visibility).toBe('private')
  writeFileSync(file, yaml.dump(data))

  bodies = []
  server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk
    bodies.push(`${req.method} ${req.url} ${body}`)
    res.setHeader('Content-Type', 'application/json')
    if (req.method === 'POST' && req.url === '/api/v1/engrams') {
      res.statusCode = 201
      res.end(JSON.stringify({ id: `ENG-SERVER-00${bodies.length}` })); return
    }
    res.end(JSON.stringify({ engrams: [] }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  writeFileSync(join(root, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, stores: [{ url, token: 'fixture-key', scopes: [TEAM], enterprise: {} }] }))
})
afterEach(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(root, { recursive: true, force: true }) })

async function cli(args: string[], command = 'upload') {
  const child = spawn(process.execPath, [CLI, command, ...args, '--path', root, '--json'], {
    cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: join(root, '.config'), CODEX_HOME: join(root, '.codex'), PLUR_PATH: root, PLUR_AUTO_DISCOVER: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = '', stderr = ''
  child.stdout.on('data', b => { stdout += b }); child.stderr.on('data', b => { stderr += b })
  const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) })
  return { code, stdout, stderr }
}
const sent = (marker: string) => bodies.filter(b => b.includes(marker))
const stored = (id: string) => (yaml.load(readFileSync(join(root, 'engrams.yaml'), 'utf8')) as { engrams: any[] }).engrams.find(e => e.id === id)

it('--yes sends the plain memory, does not send the private ones, and names them as skipped', async () => {
  const run = await cli(['--yes']); expect(run.code, run.stderr).toBe(0)
  const out = JSON.parse(run.stdout)
  // Control: the server was reachable and the plain memory arrived.
  expect(sent(PLAIN)).toHaveLength(1)
  expect(sent(MARKED)).toEqual([]); expect(sent(OLD)).toEqual([])
  expect(out.proposals.map((x: any) => x.id)).toEqual([plainId])
  expect(out.skipped_private.map((x: any) => x.id).sort()).toEqual([markedId, oldId].sort())
  for (const id of [markedId, oldId]) {
    expect(out.not_sent.find((x: any) => x.id === id).reason).toMatch(/private.*--include-private/)
    expect(stored(id)).toMatchObject({ scope: TEAM, visibility: 'private' })
    expect(stored(id).structured_data?._outbox).toBeUndefined()
  }
  expect(out.counts.sent).toBe(1)
}, SPAWN_TIMEOUT)

it('says in one plain sentence why they are listed apart and how to send them', async () => {
  // A spawned CLI prints JSON when its output is piped, so the text form runs in-process.
  const { run } = await import('../src/commands/upload.js')
  let text = ''
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => { text += chunk; return true }) as never)
  try { await run(['--yes'], { path: root, json: false }) } finally { spy.mockRestore() }
  expect(text).toContain(
    '2 memories are marked private or were saved before this version (PLUR cannot tell which); they are skipped unless --include-private is given.',
  )
  expect(text).toContain(markedId); expect(text).toContain(oldId)
  expect(sent(MARKED)).toEqual([]); expect(sent(OLD)).toEqual([])
  expect(sent(PLAIN)).toHaveLength(1)
}, SPAWN_TIMEOUT)

it('the preview lists them apart and sends nothing', async () => {
  const before = readFileSync(join(root, 'engrams.yaml'))
  const run = await cli([]); expect(run.code, run.stderr).toBe(0)
  const out = JSON.parse(run.stdout)
  expect(out.preview).toBe(true)
  expect(out.proposals.map((x: any) => x.id)).toEqual([plainId])
  expect(out.skipped_private.map((x: any) => x.id).sort()).toEqual([markedId, oldId].sort())
  expect(bodies.filter(b => !b.startsWith('GET '))).toEqual([])
  expect(readFileSync(join(root, 'engrams.yaml'))).toEqual(before)
}, SPAWN_TIMEOUT)

it('--include-private --yes sends them, once each', async () => {
  const run = await cli(['--include-private', '--yes']); expect(run.code, run.stderr).toBe(0)
  const out = JSON.parse(run.stdout)
  expect(sent(PLAIN)).toHaveLength(1); expect(sent(MARKED)).toHaveLength(1); expect(sent(OLD)).toHaveLength(1)
  expect(out.proposals.map((x: any) => x.id).sort()).toEqual([plainId, markedId, oldId].sort())
  expect(out.skipped_private).toEqual([])
  expect(out.counts.sent).toBe(3)
}, SPAWN_TIMEOUT)

it('--only cannot pull a private memory in without --include-private', async () => {
  const run = await cli(['--yes', '--only', markedId]); expect(run.code, run.stderr).toBe(0)
  expect(bodies.filter(b => !b.startsWith('GET '))).toEqual([])
  expect(JSON.parse(run.stdout).not_sent.find((x: any) => x.id === markedId).reason).toMatch(/private.*--include-private/)
  const withFlag = await cli(['--yes', '--include-private', '--only', markedId]); expect(withFlag.code, withFlag.stderr).toBe(0)
  expect(sent(MARKED)).toHaveLength(1); expect(sent(OLD)).toEqual([]); expect(sent(PLAIN)).toEqual([])
}, SPAWN_TIMEOUT)

it('plur outbox --flush holds a queued memory marked private; --include-private sends it', async () => {
  // The old row was also queued for the team store when the earlier version wrote it.
  const file = join(root, 'engrams.yaml')
  const data = yaml.load(readFileSync(file, 'utf8')) as { engrams: any[] }
  const queue = (id: string, key: string) => {
    const row = data.engrams.find(e => e.id === id)
    row.structured_data = { ...(row.structured_data ?? {}), _outbox: {
      target_url: url, target_scope: TEAM, queued_at: new Date().toISOString(),
      last_attempt: '', attempt_count: 0, last_error: '', idempotency_key: key } }
  }
  queue(oldId, '11111111-1111-4111-8111-111111111111')
  queue(plainId, '22222222-2222-4222-8222-222222222222')
  writeFileSync(file, yaml.dump(data))

  const listed = await cli([], 'outbox'); expect(listed.code, listed.stderr).toBe(0)
  const entry = JSON.parse(listed.stdout).entries.find((e: any) => e.id === oldId)
  expect(entry.state).toBe('needs_action')
  expect(entry.reason).toMatch(/marked private, or was saved before this version/)

  const held = await cli(['--flush'], 'outbox'); expect(held.code, held.stderr).toBe(0)
  expect(sent(PLAIN)).toHaveLength(1)
  expect(sent(OLD)).toEqual([])
  expect(JSON.parse(held.stdout).expired_warnings.join('\n')).toContain(`${oldId}: NOT pushed`)
  expect(stored(oldId)).toMatchObject({ visibility: 'private' })

  const released = await cli(['--flush', '--include-private'], 'outbox'); expect(released.code, released.stderr).toBe(0)
  expect(sent(OLD)).toHaveLength(1)
  expect(sent(MARKED)).toEqual([])
}, SPAWN_TIMEOUT)
