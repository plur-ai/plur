/**
 * #1968: `plur doctor` warns about store configurations that look healthy but
 * are not: two entries for one server, an expired or expiring key, a path
 * store whose file is missing, a store whose scope does not match the
 * memories in it, a CLI / MCP version split, and a per-scope remote store
 * that was not verified by a round trip (never a green result for it).
 * Each case runs the built CLI against a temp HOME; a clean config shows none.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'http'
import type { AddressInfo } from 'net'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { spawn } from 'child_process'
import { builtCliPath } from './helpers/built-cli.js'
import { isolatedHomeEnv } from './helpers/isolated-env.js'
import { printText } from '../src/commands/doctor.js'
import { CLI_VERSION } from '../src/version.js'

const CLI = builtCliPath(join(__dirname, '..'))
const DAY = 86_400_000

function jwt(expMs: number | null, extra: Record<string, unknown> = {}): string {
  const payload = { sub: 'member-subject', ...(expMs === null ? {} : { exp: Math.floor(expMs / 1000) }), ...extra }
  return [JSON.stringify({ alg: 'HS256', typ: 'JWT' }), JSON.stringify(payload), 'synthetic-signature']
    .map(s => Buffer.from(s).toString('base64url')).join('.')
}

let home: string, root: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'plur-1968-'))
  root = join(home, '.plur')
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'engrams.yaml'), 'engrams: []\n')
  for (const [file, time] of [['hook-installs.json', '2000-01-01T00:00:00Z'], ['hook-runs.json', '2000-01-02T00:00:00Z']]) {
    writeFileSync(join(root, file), JSON.stringify({ claude: time, codex: time, cursor: time }))
  }
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

/** A Claude Code install whose MCP server is a fake that answers the handshake with `version`. */
function install(version = CLI_VERSION): void {
  const server = join(home, 'answering-server.mjs')
  writeFileSync(server, [
    "import { createInterface } from 'node:readline'",
    "const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')",
    "createInterface({ input: process.stdin }).on('line', (line) => {",
    '  const msg = JSON.parse(line)',
    `  if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'plur', version: ${JSON.stringify(version)} } } })`,
    "  if (msg.method === 'tools/list') send({ id: msg.id, result: { tools: [{ name: 'plur_recall' }] } })",
    '})',
  ].join('\n'))
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({
    hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-inject' }] }] },
  }))
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { plur: { command: process.execPath, args: [server] } } }))
}

function config(stores: unknown[]): void {
  writeFileSync(join(root, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, stores }), { mode: 0o600 })
}

async function doctor(args: string[] = ['--no-handshake']): Promise<{ report: any; stdout: string; status: number | null }> {
  const child = spawn(process.execPath, [CLI, 'doctor', ...args, '--json'], {
    cwd: home, env: { ...isolatedHomeEnv(home), PLUR_PATH: root, PLUR_DISABLE_EMBEDDINGS: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = '', stderr = ''
  child.stdout.on('data', c => { stdout += c }); child.stderr.on('data', c => { stderr += c })
  const timer = setTimeout(() => child.kill(), 40000)
  const status = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve) }).finally(() => clearTimeout(timer))
  expect(stdout, stderr).not.toBe('')
  return { report: JSON.parse(stdout), stdout, status }
}

function text(report: any): string {
  let out = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { out += s; return true }) as never)
  vi.spyOn(process.stderr, 'write').mockImplementation(((s: string) => { out += s; return true }) as never)
  try { printText(report, { quiet: false } as never) } finally { vi.restoreAllMocks() }
  return out
}

const kinds = (report: any, kind: string) => (report.storeProblems ?? []).filter((p: any) => p.kind === kind)

describe('plur doctor store checks (#1968)', () => {
  it('item 1: two entries for one server (with and without /sse) serving the same scope', async () => {
    const server = 'https://memory.example.invalid'
    config([
      { url: server, scope: 'group:example/eng', token: `plur_sk_${'a'.repeat(32)}` },
      { url: `${server}/sse`, scope: 'group:example/eng', token: `plur_sk_${'b'.repeat(32)}` },
    ])
    const { report } = await doctor()
    const found = kinds(report, 'duplicate-server')
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ server, scopes: ['group:example/eng'], entries: 2 })
    const t = text(report)
    expect(t).toMatch(/⚠ +config\.yaml has 2 entries for https:\/\/memory\.example\.invalid/)
    expect(t).toContain('group:example/eng')
    expect(t).toMatch(/Fix: /)

    // One entry per scope on that server: nothing to say.
    config([
      { url: server, scope: 'group:example/eng', token: `plur_sk_${'a'.repeat(32)}` },
      { url: `${server}/sse`, scope: 'group:example/ops', token: `plur_sk_${'a'.repeat(32)}` },
    ])
    expect(kinds((await doctor()).report, 'duplicate-server')).toEqual([])
  }, 60000)

  it('item 2: a key that has expired, and one that expires within 7 days', async () => {
    const now = Date.now()
    config([
      { url: 'https://one.example.invalid', scope: 'group:example/one', token: jwt(now - 2 * DAY) },
      { url: 'https://two.example.invalid', scope: 'group:example/two', token: jwt(now + 3 * DAY) },
    ])
    const { report } = await doctor()
    expect(kinds(report, 'key-expired')).toMatchObject([{ server: 'https://one.example.invalid', scopes: ['group:example/one'] }])
    expect(kinds(report, 'key-expiring')).toMatchObject([{ server: 'https://two.example.invalid', scopes: ['group:example/two'] }])
    const t = text(report)
    expect(t).toMatch(/⚠ +The key for https:\/\/one\.example\.invalid .*expired/)
    expect(t).toMatch(/⚠ +The key for https:\/\/two\.example\.invalid .*expires in/)
    // The command that fixes it, on its own indented line.
    expect(t).toMatch(/^ {6}(\S+ )?plur login https:\/\/one\.example\.invalid/m)

    // A key valid for 30 days, and an opaque key: nothing to say.
    config([
      { url: 'https://one.example.invalid', scope: 'group:example/one', token: jwt(now + 30 * DAY) },
      { url: 'https://two.example.invalid', scope: 'group:example/two', token: `plur_sk_${'c'.repeat(32)}` },
    ])
    const clean = (await doctor()).report
    expect(kinds(clean, 'key-expired')).toEqual([])
    expect(kinds(clean, 'key-expiring')).toEqual([])
  }, 60000)

  it('item 3: a path store whose file does not exist', async () => {
    const missing = join(home, 'gone', 'engrams.yaml')
    config([{ path: missing, scope: 'project:example/app' }])
    const { report } = await doctor()
    expect(kinds(report, 'path-missing')).toMatchObject([{ scope: 'project:example/app', path: missing }])
    expect(text(report)).toMatch(/⚠ +Store "project:example\/app" names a file that does not exist/)

    const present = join(home, 'app-engrams.yaml')
    writeFileSync(present, 'engrams: []\n')
    config([{ path: present, scope: 'project:example/app' }])
    expect(kinds((await doctor()).report, 'path-missing')).toEqual([])

    const broken = join(home, 'broken-engrams.yaml')
    writeFileSync(broken, 'engrams: [unclosed\n')
    config([{ path: broken, scope: 'project:example/broken' }])
    const badReport = (await doctor()).report
    expect(kinds(badReport, 'path-unreadable')).toMatchObject([{ scope: 'project:example/broken', path: broken }])
    expect(text(badReport)).toMatch(/could not be checked because the file is not valid YAML/)
  }, 60000)

  it('item 4: a store whose scope differs from the scopes on its memories', async () => {
    const file = join(home, 'team-engrams.yaml')
    const engram = (id: string, scope: string) => ({ id, statement: `statement ${id}`, scope, type: 'behavioral', status: 'active' })
    writeFileSync(file, JSON.stringify({ engrams: [engram('ENG-2026-01-01-001', 'group:example/old'), engram('ENG-2026-01-01-002', 'global')] }))
    config([{ path: file, scope: 'group:example/new' }])
    const { report } = await doctor()
    const found = kinds(report, 'scope-mismatch')
    expect(found).toMatchObject([{ scope: 'group:example/new', path: file, memoryScopes: ['group:example/old'], skipped: 1 }])
    const t = text(report)
    expect(t).toContain('group:example/old')
    expect(t).toMatch(/recall .*only .*"group:example\/new"/)

    writeFileSync(file, JSON.stringify({ engrams: [engram('ENG-2026-01-01-001', 'group:example/new'), engram('ENG-2026-01-01-003', 'group:example/new/sub')] }))
    expect(kinds((await doctor()).report, 'scope-mismatch')).toEqual([])
  }, 60000)

  it('item 5: the memory server answers with a different version than the CLI', async () => {
    config([])
    install('0.0.0-older')
    const split = await doctor([])
    expect(split.report.handshake.ok, JSON.stringify(split.report.handshake)).toBe(true)
    expect(split.report.versionSplit).toEqual({ cli: CLI_VERSION, mcp: '0.0.0-older' })
    const t = text(split.report)
    expect(t).toMatch(new RegExp(`⚠ +Version split: the memory server is 0\\.0\\.0-older, this CLI is ${CLI_VERSION.replace(/\./g, '\\.')}`))
    expect(t).toMatch(/^ {6}(\S+ )?plur init/m)

    install(CLI_VERSION)
    const same = await doctor([])
    expect(same.report.handshake.ok).toBe(true)
    expect(same.report.versionSplit).toBeNull()
    expect(text(same.report)).not.toContain('Version split')
  }, 90000)

  describe('item 6: a per-scope remote store is ok only after a verified round trip', () => {
    let server: Server, meStatus: number, url: string, covers: string[] | undefined
    const scope = 'group:example/eng'
    const key = `plur_sk_${'k'.repeat(32)}`
    beforeEach(async () => {
      meStatus = 200
      covers = undefined
      server = createServer((req, res) => {
        res.setHeader('content-type', 'application/json')
        if (req.url === '/api/v1/me') {
          res.writeHead(meStatus)
          res.end(meStatus === 200 ? JSON.stringify({ username: 'fixture-user', org_id: 'example', scopes: [scope], scopes_status: 'ok', ...(covers ? { scope_metadata_status: 'ok', scope_metadata: [{ scope, description: 'Engineering', covers }] } : {}) }) : '{"error":"unauthorized"}')
          return
        }
        res.writeHead(404); res.end('{}')
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      install(CLI_VERSION)
    })
    afterEach(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) })

    it('verified: ok', async () => {
      config([{ url, scope, token: key }])
      const { report, status } = await doctor([])
      expect(report.remoteStores).toMatchObject([{ server: url, scopes: [scope], result: 'ok' }])
      expect(report.overall).toBe('ok')
      expect(status).toBe(0)
    }, 60000)

    it('a scope without the covers its server sends fails until it is refreshed (#1173); so does a quarantined memory (#990)', async () => {
      covers = ['deploy']
      config([{ url, scope, token: key }])
      const before = await doctor([])
      expect(before.report).toMatchObject({ scopesMissingCovers: [scope], overall: 'fail' })
      expect(text(before.report)).toContain('plur scopes refresh')
      const refreshed = spawn(process.execPath, [CLI, 'scopes', 'refresh', '--json'], { cwd: home, env: { ...isolatedHomeEnv(home), PLUR_PATH: root, PLUR_DISABLE_EMBEDDINGS: '1' }, stdio: 'ignore' })
      expect(await new Promise(resolve => refreshed.once('close', resolve))).toBe(0)
      expect((await doctor([])).report.overall).toBe('ok')

      writeFileSync(join(root, 'engrams.yaml'), 'engrams:\n  - id: ENG-2026-01-01-001\n    statement: A broken record\n    status: nope\n')
      const held = await doctor([])
      expect(held.report).toMatchObject({ quarantined: { count: 1 }, overall: 'fail' })
      expect(text(held.report)).toMatch(/quarantined: 1 .*ENG-2026-01-01-001/)
    }, 120000)

    it('unreachable: unverified, not ok', async () => {
      const closed = createServer()
      await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', resolve))
      const deadUrl = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`
      await new Promise<void>(resolve => closed.close(() => resolve()))
      config([{ url: deadUrl, scope, token: key }])
      const { report, status } = await doctor([])
      expect(report.remoteStores).toMatchObject([{ server: deadUrl, result: 'could-not-check' }])
      expect(report.overall).toBe('unverified')
      expect(status).toBe(1)
      const t = text(report)
      expect(t).toMatch(/\? .*could not be checked/)
      expect(t).not.toContain('Ready')
    }, 60000)

    it('refused key: fail', async () => {
      meStatus = 401
      config([{ url, scope, token: key }])
      const { report } = await doctor([])
      expect(report.remoteStores).toMatchObject([{ server: url, result: 'fail' }])
      expect(report.overall).toBe('fail')
    }, 60000)

    it('not checked (--no-handshake): unverified', async () => {
      config([{ url, scope, token: key }])
      const { report } = await doctor(['--no-handshake'])
      expect(report.remoteStores).toMatchObject([{ server: url, result: 'not-checked' }])
      expect(report.overall).toBe('unverified')
    }, 60000)
  })

  it('no token, user name or password appears in the JSON or the text', async () => {
    const token = jwt(Date.now() - DAY)
    const token2 = jwt(Date.now() + 2 * DAY, { username: 'member-name' })
    const missing = join(home, 'missing.yaml')
    config([
      { url: 'https://alice:s3cret-pass@one.example.invalid/sse', scope: 'group:example/one', token },
      { url: 'https://alice:s3cret-pass@one.example.invalid', scope: 'group:example/one', token: token2 },
      { url: 'https://bob:hunter2@two.example.invalid?key=query-secret', scope: 'group:example/two', token: token2 },
      { path: missing, scope: 'project:example/app' },
    ])
    const { report, stdout } = await doctor()
    expect(kinds(report, 'duplicate-server')).toHaveLength(1)
    expect(kinds(report, 'key-expired')).toHaveLength(1)
    const t = text(report)
    for (const secret of [token, token2, 'alice', 's3cret-pass', 'bob', 'hunter2', 'query-secret', 'member-name', 'member-subject']) {
      expect(stdout, secret).not.toContain(secret)
      expect(t, secret).not.toContain(secret)
    }
  }, 60000)
})
