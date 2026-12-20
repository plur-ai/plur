/**
 * The Claude Desktop extension signs in with only a server address (#1979).
 *
 * With `server_url` set and no key, `plur-mcp desktop` starts the MCP server
 * at once and runs the device sign-in (RFC 8628, the client `plur login`
 * uses) in the background: the browser opens at the server's approve page,
 * every tool call answers with one line (approve at <link>, code <code>)
 * until the sign-in is approved, and the server entry is then saved as
 * `plur login` saves it and the folder bound as with a key. An expired code
 * is replaced on the next tool call.
 *
 * Real-HTTP stub server with the device endpoints the enterprise server has
 * (src/device/api-router.ts); the built server started as Claude Desktop
 * starts it; temp HOME and PLUR home only. The browser is not opened: the
 * PLUR_TEST_URL_OPENER seam records the link instead.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'fs'
import { dirname, join } from 'path'
import { tmpdir } from 'os'
import { fileURLToPath } from 'url'
import { createRequire } from 'module'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { Plur, startDeviceSignIn } from '@plur-ai/core'
import { StubServer } from '../../core/test/helpers/stub-server.js'
import { prepareDesktop } from '../src/desktop.js'

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const REPO = join(PKG_ROOT, '..', '..')
const DIST_ENTRY = join(PKG_ROOT, 'dist', 'index.js')
const CORE_DIST = join(REPO, 'packages', 'core', 'dist', 'index.js')
const distReady = existsSync(DIST_ENTRY) && existsSync(CORE_DIST)

// A PLUR device key, as the server delivers it (plur_sk_ + base64url).
const KEY = 'plur_sk_desktopdevice_0123456789abcdef'
const TEAM = 'group:example/eng'
const PERSONAL = 'user:example:alice'
const CODE = '[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}'
const APPROVE_LINE = new RegExp(`approve at (\\S+), code (${CODE})`)

const yaml = createRequire(join(REPO, 'packages', 'core', 'package.json'))('js-yaml') as { load(text: string): unknown }
const serverEntries = (root: string): Array<Record<string, unknown>> =>
  ((yaml.load(readFileSync(join(root, 'config.yaml'), 'utf8')) as { stores?: Array<Record<string, unknown>> } | null)?.stores ?? [])
    .filter(s => s.url)

const dirs: string[] = []
function tmp(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(d)
  return d
}

const pause = (ms: number) => new Promise(r => setTimeout(r, ms))
async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const until = Date.now() + timeoutMs
  for (;;) {
    if (await cond()) return
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`)
    await pause(100)
  }
}
async function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} took over ${ms} ms`)), ms) })])
  } finally { clearTimeout(timer) }
}
const text = (r: unknown): string => ((r as { content: Array<{ text: string }> }).content[0]).text
const opened = (file: string): string[] => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []

let stub: StubServer
let baseUrl: string
beforeAll(async () => {
  stub = new StubServer(KEY)
  baseUrl = (await stub.start()).url
})
afterAll(async () => {
  await stub.stop()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
beforeEach(() => {
  stub.reset()
  stub.setMe({ username: 'alice', org_id: 'example', role: 'developer', scopes: [PERSONAL, TEAM], scopes_status: 'ok' })
  // The client polls no faster than once a second; keep the test short.
  stub.deviceInterval = 1
})

describe('the shared device sign-in client', () => {
  const scripted = (device: Record<string, unknown>) => (async (url: string | URL) => {
    if (new URL(String(url)).pathname !== '/api/v1/auth/device') throw new Error('unexpected request')
    return new Response(JSON.stringify(device), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  const DEVICE = { device_code: 'dc_test_device_code_01', user_code: 'WDJB-MJHT', verification_uri: 'https://plur.example.com/me/device', interval: 5, expires_in: 600 }

  it('without verification_uri_complete (the server today): the link is the page, with the code alongside', async () => {
    const s = await startDeviceSignIn({ server: 'https://plur.example.com', fetch: scripted(DEVICE) })
    expect(s).toMatchObject({ page: 'https://plur.example.com/me/device', link: 'https://plur.example.com/me/device', userCode: 'WDJB-MJHT' })
  })

  it('uses verification_uri_complete when the server sends one on its own origin', async () => {
    const s = await startDeviceSignIn({ server: 'https://plur.example.com', fetch: scripted({ ...DEVICE, verification_uri_complete: 'https://plur.example.com/me/device?code=WDJB-MJHT' }) })
    expect(s.link).toBe('https://plur.example.com/me/device?code=WDJB-MJHT')
  })

  it('ignores a verification_uri_complete off the server\'s origin, and falls back to the page', async () => {
    const s = await startDeviceSignIn({ server: 'https://plur.example.com', fetch: scripted({ ...DEVICE, verification_uri_complete: 'https://evil.example.net/me/device?code=WDJB-MJHT' }) })
    expect(s.link).toBe('https://plur.example.com/me/device')
  })
})

describe('prepareDesktop with only a server address', () => {
  let home: string
  let root: string
  const before = process.env.HOME
  beforeEach(() => {
    home = tmp('plur-desktop-device-home-')
    root = join(home, '.plur')
    process.env.HOME = home
  })
  afterEach(() => { process.env.HOME = before })

  it('asks for a device sign-in and writes no server entry and no folder decision', async () => {
    const r = await prepareDesktop({ PLUR_PATH: root, PLUR_DESKTOP_SERVER: baseUrl, PLUR_DESKTOP_REMOTE_ONLY: 'true' })
    expect(r.signIn).toEqual({ origin: baseUrl })
    expect(existsSync(join(root, 'config.yaml')) ? serverEntries(root) : []).toEqual([])
    expect(existsSync(join(root, 'folders.yaml'))).toBe(false)
    expect(stub.deviceRequests).toEqual([])
  })

  it('once signed in to that server, a start needs no sign-in and changes nothing', async () => {
    await prepareDesktop({ PLUR_PATH: root, PLUR_DESKTOP_SERVER: baseUrl, PLUR_DESKTOP_KEY: KEY, PLUR_DESKTOP_REMOTE_ONLY: 'true' })
    const cfg = readFileSync(join(root, 'config.yaml'), 'utf8')
    const r = await prepareDesktop({ PLUR_PATH: root, PLUR_DESKTOP_SERVER: baseUrl, PLUR_DESKTOP_REMOTE_ONLY: 'true' })
    expect(r.signIn).toBeUndefined()
    expect(r.notes).toEqual([])
    expect(readFileSync(join(root, 'config.yaml'), 'utf8')).toBe(cfg)
    expect(new Plur({ path: root }).resolveFolderPolicy(r.folder)).toMatchObject({ mode: 'remote-only', scope: TEAM })
  })
})

describe.skipIf(!distReady)('plur-mcp desktop with only a server address', () => {
  const live: Client[] = []
  afterEach(async () => {
    for (const c of live.splice(0)) await c.close().catch(() => {})
  })

  /** Start the built server as Claude Desktop starts the extension: node <entry> desktop, the settings as env. */
  async function start(settings: Record<string, string>, home: string, openedFile: string): Promise<Client> {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST_ENTRY, 'desktop'],
      cwd: tmp('plur-desktop-device-cwd-'),
      stderr: 'ignore',
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        HOME: home, USERPROFILE: home, PLUR_TOOL_PROFILE: 'full', PLUR_INSTRUCTIONS: 'neutral', PLUR_DISABLE_EMBEDDINGS: '1',
        PLUR_TEST_URL_OPENER: openedFile,
        ...settings,
      },
    })
    const client = new Client({ name: 'claude-desktop-device-test', version: '1.0.0' })
    await client.connect(transport)
    live.push(client)
    return client
  }

  it('answers tools/list at once; a tool call before approval returns the approve link; after approval a team save lands on the stub and the key file is 0600', async () => {
    const home = tmp('plur-desktop-device-home-')
    const root = join(home, '.plur')
    const openedFile = join(tmp('plur-desktop-device-open-'), 'opened.txt')
    const c = await within(start({ PLUR_DESKTOP_SERVER: baseUrl, PLUR_DESKTOP_REMOTE_ONLY: 'true' }, home, openedFile), 10_000, 'start')

    // The server answers while nobody has approved anything.
    const { tools } = await within(c.listTools(), 5_000, 'tools/list')
    expect(tools.map(t => t.name)).toEqual(expect.arrayContaining(['plur_learn', 'plur_recall', 'plur_status']))
    expect(stub.deviceRequests.some(r => r.state !== 'pending')).toBe(false)

    // A tool call before approval: one line with the approve link and code; nothing saved anywhere.
    const before = await c.callTool({ name: 'plur_learn', arguments: { statement: 'device codeword BEFOREHERON' } }, { timeout: 30_000 })
    const line = text(before)
    expect(line).not.toContain('\n')
    const m = line.match(APPROVE_LINE)
    expect(m, line).not.toBeNull()
    expect(m![1]).toBe(`${baseUrl}/me/device`)
    expect(m![2]).toBe(stub.deviceRequests.at(-1)!.userCode)
    expect(stub.deviceRequests).toHaveLength(1)
    expect(stub.deviceRequests[0].clientId).toBeTruthy()
    expect(stub.appendStatements).toEqual([])
    const local = join(root, 'engrams.yaml')
    expect(existsSync(local) ? readFileSync(local, 'utf8') : '').not.toContain('BEFOREHERON')
    // The browser was asked to open the approve page.
    await waitFor(() => opened(openedFile).length > 0, 10_000, 'the browser to be opened')
    expect(opened(openedFile)).toEqual([`${baseUrl}/me/device`])

    // Approve, as the user does on the server's page.
    expect(stub.approveDevice(m![2], 'alice')).toBe(true)
    await waitFor(async () => !APPROVE_LINE.test(text(await c.callTool({ name: 'plur_status', arguments: {} }, { timeout: 30_000 }))), 30_000, 'the sign-in to finish')
    expect(stub.deviceTokenAnswers).toContain('ok')

    // The server entry plur login writes, in an owner-only file, and the folder bound remote-only.
    const entries = serverEntries(root)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ url: baseUrl, scope: PERSONAL })
    expect(entries[0].token === KEY).toBe(true)
    if (process.platform !== 'win32') expect(statSync(join(root, 'config.yaml')).mode & 0o777).toBe(0o600)
    expect(new Plur({ path: root }).resolveFolderPolicy(join(root, 'claude-desktop'))).toMatchObject({ mode: 'remote-only', scope: TEAM })

    // A save now reaches the team server and writes nothing locally.
    const raw = await c.callTool({ name: 'plur_learn', arguments: { statement: 'device codeword AFTEROTTER' } }, { timeout: 30_000 })
    expect(JSON.parse(text(raw)).scope).toBe(TEAM)
    expect(stub.appendStatements).toContain('device codeword AFTEROTTER')
    expect(existsSync(local) ? readFileSync(local, 'utf8') : '').not.toContain('AFTEROTTER')
  }, 90_000)

  it('opens the browser at verification_uri_complete when the server sends it, and the tool reply carries it', async () => {
    stub.deviceVerificationUriComplete = true
    const home = tmp('plur-desktop-device-home-')
    const openedFile = join(tmp('plur-desktop-device-open-'), 'opened.txt')
    const c = await start({ PLUR_DESKTOP_SERVER: baseUrl }, home, openedFile)
    const m = text(await c.callTool({ name: 'plur_recall', arguments: { query: 'anything' } }, { timeout: 30_000 })).match(APPROVE_LINE)
    expect(m).not.toBeNull()
    const code = stub.deviceRequests.at(-1)!.userCode
    expect(m![1]).toBe(`${baseUrl}/me/device?code=${code}`)
    await waitFor(() => opened(openedFile).length > 0, 10_000, 'the browser to be opened')
    expect(opened(openedFile)).toEqual([`${baseUrl}/me/device?code=${code}`])
  }, 60_000)

  it('an expired code is replaced on the next tool call, not before', async () => {
    stub.deviceTtlSeconds = 2
    const home = tmp('plur-desktop-device-home-')
    const openedFile = join(tmp('plur-desktop-device-open-'), 'opened.txt')
    const c = await start({ PLUR_DESKTOP_SERVER: baseUrl }, home, openedFile)
    const first = text(await c.callTool({ name: 'plur_status', arguments: {} }, { timeout: 30_000 })).match(APPROVE_LINE)
    expect(first).not.toBeNull()
    // While the code is alive, every call answers with the same code.
    const again = text(await c.callTool({ name: 'plur_status', arguments: {} }, { timeout: 30_000 })).match(APPROVE_LINE)
    expect(again![2]).toBe(first![2])

    // The code expires; no new one is requested on its own.
    await pause(3_500)
    expect(stub.deviceRequests).toHaveLength(1)

    // The next call requests a new code and answers with it.
    const next = text(await c.callTool({ name: 'plur_status', arguments: {} }, { timeout: 30_000 })).match(APPROVE_LINE)
    expect(next).not.toBeNull()
    expect(stub.deviceRequests).toHaveLength(2)
    expect(next![2]).toBe(stub.deviceRequests[1].userCode)
    expect(next![2]).not.toBe(first![2])
    await waitFor(() => opened(openedFile).length === 2, 10_000, 'the browser to be opened for the new code')
  }, 60_000)

  it('a sign-in denied in the browser is final: the next tool call says so, asks for no new code and opens no browser', async () => {
    const home = tmp('plur-desktop-device-home-')
    const openedFile = join(tmp('plur-desktop-device-open-'), 'opened.txt')
    const c = await start({ PLUR_DESKTOP_SERVER: baseUrl }, home, openedFile)
    const first = text(await c.callTool({ name: 'plur_status', arguments: {} }, { timeout: 30_000 })).match(APPROVE_LINE)
    expect(first).not.toBeNull()
    expect(stub.denyDevice(first![2])).toBe(true)
    // The extension's next poll receives access_denied.
    await waitFor(() => stub.deviceRequests[0].outcome === 'access_denied', 15_000, 'the denial to reach the extension')
    for (let i = 0; i < 2; i++) {
      const reply = text(await c.callTool({ name: 'plur_status', arguments: {} }, { timeout: 30_000 }))
      expect(reply).toMatch(/denied in the browser/i)
      expect(reply).toMatch(/restart/i)
      expect(reply).not.toMatch(APPROVE_LINE)
    }
    expect(stub.deviceRequests).toHaveLength(1)
    expect(opened(openedFile)).toHaveLength(1)
  }, 60_000)
})
