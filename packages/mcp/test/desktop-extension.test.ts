/**
 * The Claude Desktop extension (extensions/claude-desktop, issue #1970).
 *
 *  1. The manifest passes the official MCP Bundle validator (`mcpb validate`,
 *     the pinned @anthropic-ai/mcpb devDependency) and moves in step with
 *     @plur-ai/mcp's version.
 *  2. `plur-mcp desktop` applies the install-time settings with the calls
 *     `plur login` and `plur folders set` use: the server entry `plur login`
 *     writes, and the extension's folder marked `on` or `remote-only`.
 *  3. The built bundle (build.mjs, unpacked layout) starts from a clean
 *     directory and answers tools/list, local-only with no settings; and with
 *     a server and remote-only memory, a learn reaches the team server and
 *     writes nothing to the local store.
 *
 * Real-HTTP stub server; temp HOME and PLUR home only.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { execFileSync, spawnSync } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { tmpdir } from 'os'
import { fileURLToPath } from 'url'
import { createRequire } from 'module'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { Plur, loadFolderMap } from '@plur-ai/core'
import { StubServer } from '../../core/test/helpers/stub-server.js'
import { prepareDesktop, readDesktopSettings, DesktopSetupError } from '../src/desktop.js'

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const REPO = join(PKG_ROOT, '..', '..')
const EXT = join(REPO, 'extensions', 'claude-desktop')
const MANIFEST_PATH = join(EXT, 'manifest.json')
const MCPB_CLI = join(REPO, 'packages', 'mcp', 'node_modules', '@anthropic-ai', 'mcpb', 'dist', 'cli', 'cli.js')
const MCP_VERSION: string = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8')).version
const manifest = () => JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'))

const KEY = 'desktop-extension-key'
const TEAM = 'group:example/eng'
const PERSONAL = 'user:example:alice'

// js-yaml is core's dependency, not this package's: load core's copy.
const yaml = createRequire(join(REPO, 'packages', 'core', 'package.json'))('js-yaml') as { load(text: string): unknown }
/** The entries of a config.yaml as written on disk. */
function rawServerEntries(text: string): Array<Record<string, unknown>> {
  return ((yaml.load(text) as { stores?: Array<Record<string, unknown>> } | null)?.stores ?? [])
}

const dirs: string[] = []
function tmp(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(d)
  return d
}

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
})

describe('the extension manifest', () => {
  it.skipIf(!existsSync(MCPB_CLI))('passes the official validator (mcpb validate)', () => {
    const r = spawnSync(process.execPath, [MCPB_CLI, 'validate', MANIFEST_PATH], { encoding: 'utf8' })
    expect(r.stdout + r.stderr).toContain('Manifest schema validation passes')
    expect(r.status).toBe(0)
  })

  it.skipIf(!existsSync(MCPB_CLI))('the validator is a real check: a manifest without a server fails it', () => {
    const d = tmp('plur-mcpb-bad-')
    const bad = { ...manifest() }
    delete bad.server
    writeFileSync(join(d, 'manifest.json'), JSON.stringify(bad))
    const r = spawnSync(process.execPath, [MCPB_CLI, 'validate', join(d, 'manifest.json')], { encoding: 'utf8' })
    expect(r.status).not.toBe(0)
  })

  it('has the release version of @plur-ai/mcp', () => {
    expect(manifest().version).toBe(MCP_VERSION)
  })

  it('starts the node server with the desktop command, in neutral mode', () => {
    const s = manifest().server
    expect(s.type).toBe('node')
    expect(s.mcp_config.command).toBe('node')
    expect(s.mcp_config.args).toEqual([`\${__dirname}/${s.entry_point}`, 'desktop'])
    expect(s.mcp_config.env.PLUR_INSTRUCTIONS).toBe('neutral')
  })

  it('passes every setting to the server, and every setting is optional (local-only needs none)', () => {
    const m = manifest()
    const env = m.server.mcp_config.env as Record<string, string>
    const referenced = Object.values(env).flatMap(v => [...v.matchAll(/\$\{user_config\.([a-z_]+)\}/g)].map(x => x[1]))
    expect(referenced.sort()).toEqual(Object.keys(m.user_config).sort())
    for (const [name, field] of Object.entries(m.user_config) as Array<[string, { required?: boolean }]>) {
      expect(field.required, name).not.toBe(true)
    }
  })

  it('keeps the key in a sensitive field, and offers a key file', () => {
    const u = manifest().user_config
    expect(u.server_key.sensitive).toBe(true)
    expect(u.server_key_file.type).toBe('file')
    expect(u.plur_path.type).toBe('directory')
    expect(u.remote_only).toMatchObject({ type: 'boolean', default: false })
  })

  it('says what remote-only keeps on this computer: a queued save until the next session start, and how to clear it (#1977)', () => {
    const readme = readFileSync(join(EXT, 'README.md'), 'utf8')
    for (const [where, text] of [['manifest remote_only', manifest().user_config.remote_only.description], ['README', readme]] as const) {
      expect(text, where).not.toMatch(/nothing from claude desktop (goes into|is kept in) the store on this computer/i)
      expect(text, where).toMatch(/queue/i)
      expect(text, where).toMatch(/next session start/i)
    }
    expect(readme).toMatch(/only you can read/i)
    expect(readme).toMatch(/restart Claude Desktop/i)
  })

  it('promises an owner-only queue file only where it is made one: macOS and Linux, not Windows (0.24.1 audit)', () => {
    const desc: string = manifest().user_config.remote_only.description
    const readme = readFileSync(join(EXT, 'README.md'), 'utf8')
    for (const [where, text] of [['manifest remote_only', desc], ['README', readme]] as const) {
      if (/only you can read|readable only by you/i.test(text)) expect(text, where).toMatch(/macOS and Linux/)
      expect(text, where).toMatch(/Windows/)
    }
  })

  it('has an icon file and names no platform it does not run on', () => {
    expect(existsSync(join(EXT, manifest().icon))).toBe(true)
    expect(manifest().compatibility.platforms).toEqual(expect.arrayContaining(['darwin', 'win32']))
  })
})

describe('release script ships the extension', () => {
  const release = () => readFileSync(join(REPO, 'scripts', 'release.sh'), 'utf8')

  it('bumps the manifest version with the other version files', () => {
    expect(release()).toMatch(/['"]\.\/extensions\/claude-desktop\/manifest\.json['"]/)
  })

  it('builds the bundle before the release commit and attaches it to the GitHub release', () => {
    const r = release()
    const build = r.indexOf('node "$REPO_ROOT/extensions/claude-desktop/build.mjs"')
    expect(build).toBeGreaterThan(-1)
    expect(build).toBeLessThan(r.indexOf('--- Step 4: Git ---'))
    expect(r).toMatch(/gh release create "v\$VERSION" [^\n]*"\$MCPB_FILE"/)
  })

  it('keeps the build output out of the release commit (Step 4 commits with git add -A)', () => {
    const r = spawnSync('git', ['check-ignore', '-q', 'extensions/claude-desktop/dist/plur-0.0.0.mcpb'], { cwd: REPO })
    expect(r.status).toBe(0)
  })
})

describe('readDesktopSettings', () => {
  it('reads an unset setting (empty, or the unexpanded placeholder) as unset', () => {
    const s = readDesktopSettings({ PLUR_DESKTOP_SERVER: '', PLUR_DESKTOP_KEY: '${user_config.server_key}', PLUR_DESKTOP_REMOTE_ONLY: '${user_config.remote_only}' })
    expect(s).toEqual({ server: undefined, key: undefined, remoteOnly: false, scope: undefined })
  })

  it('reads the key from a key file when no key is set', () => {
    const f = join(tmp('plur-desktop-key-'), 'key.txt')
    writeFileSync(f, `${KEY}\n`)
    expect(readDesktopSettings({ PLUR_DESKTOP_KEY_FILE: f }).key).toBe(KEY)
  })
})

describe('prepareDesktop', () => {
  let root: string
  let home: string
  const before = process.env.HOME
  beforeEach(() => {
    home = tmp('plur-desktop-home-')
    root = join(home, '.plur')
    process.env.HOME = home
  })
  afterEach(() => { process.env.HOME = before })

  // The raw file, as `plur login` leaves it (loadConfig would expand the server entry).
  const config = () => ({ stores: rawServerEntries(readFileSync(join(root, 'config.yaml'), 'utf8')) })
  const folders = () => loadFolderMap(root, true)

  it('with no settings: memory on in the extension folder, no server entry, no request', async () => {
    const r = await prepareDesktop({ PLUR_PATH: root })
    expect(r.folder).toBe(join(root, 'claude-desktop'))
    expect(new Plur({ path: root }).resolveFolderPolicy(r.folder).mode).toBe('on')
    expect(existsSync(join(root, 'config.yaml')) ? (config().stores ?? []).filter(s => s.url) : []).toEqual([])
  })

  it('with a server and key: writes the server entry plur login writes (key checked, personal scope from /me)', async () => {
    await prepareDesktop({ PLUR_PATH: root, PLUR_DESKTOP_SERVER: baseUrl, PLUR_DESKTOP_KEY: KEY })
    const entries = (config().stores ?? []).filter(s => s.url)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ url: baseUrl, token: KEY, scope: PERSONAL })
    expect(entries[0].scopes).toEqual(expect.arrayContaining([TEAM]))
  })

  it('refuses a plain http:// server that is not this machine, before the key is sent', async () => {
    const calls: string[] = []
    const fake = (async (url: string) => { calls.push(String(url)); return new Response('{}', { status: 200 }) }) as unknown as typeof fetch
    for (const server of ['http://plur.example.com', 'http://10.0.0.5:8080']) {
      await expect(prepareDesktop({ PLUR_PATH: root, PLUR_DESKTOP_SERVER: server, PLUR_DESKTOP_KEY: KEY }, { fetch: fake }))
        .rejects.toThrow(/https:\/\//)
      await expect(prepareDesktop({ PLUR_PATH: root, PLUR_DESKTOP_SERVER: server }, { fetch: fake }))
        .rejects.toThrow(/https:\/\//)
    }
    expect(calls).toEqual([])
    expect(existsSync(join(root, 'config.yaml')) ? (config().stores ?? []).filter(s => s.url) : []).toEqual([])
  })

  it('a server that echoes the key back in /me does not get it into the setup notes', async () => {
    const fake = (async () => new Response(JSON.stringify({ username: `alice-${KEY}`, org_id: KEY, scopes: [] }), { status: 200 })) as unknown as typeof fetch
    const r = await prepareDesktop({ PLUR_PATH: root, PLUR_DESKTOP_SERVER: baseUrl, PLUR_DESKTOP_KEY: KEY }, { fetch: fake })
    expect(r.notes.length).toBeGreaterThan(0)
    for (const n of r.notes) expect(n).not.toContain(KEY)
  })

  it('a second start with the same settings changes nothing', async () => {
    const envv = { PLUR_PATH: root, PLUR_DESKTOP_SERVER: baseUrl, PLUR_DESKTOP_KEY: KEY, PLUR_DESKTOP_REMOTE_ONLY: 'true' }
    await prepareDesktop(envv)
    const cfg = readFileSync(join(root, 'config.yaml'), 'utf8')
    const map = readFileSync(join(root, 'folders.yaml'), 'utf8')
    const r = await prepareDesktop(envv)
    expect(r.notes).toEqual([])
    expect(readFileSync(join(root, 'config.yaml'), 'utf8')).toBe(cfg)
    expect(readFileSync(join(root, 'folders.yaml'), 'utf8')).toBe(map)
  })

  it('remote-only: the extension folder is remote-only in the one team scope the key grants', async () => {
    const r = await prepareDesktop({ PLUR_PATH: root, PLUR_DESKTOP_SERVER: baseUrl, PLUR_DESKTOP_KEY: KEY, PLUR_DESKTOP_REMOTE_ONLY: 'true' })
    const p = new Plur({ path: root }).resolveFolderPolicy(r.folder)
    expect(p).toMatchObject({ mode: 'remote-only', scope: TEAM })
    expect(folders().folders).toHaveLength(1)
  })

  it('remote-only with two team scopes and none chosen: stops, and writes no folder decision', async () => {
    stub.setMe({ username: 'alice', org_id: 'example', role: 'developer', scopes: [PERSONAL, TEAM, 'group:example/ops'] })
    await expect(prepareDesktop({ PLUR_PATH: root, PLUR_DESKTOP_SERVER: baseUrl, PLUR_DESKTOP_KEY: KEY, PLUR_DESKTOP_REMOTE_ONLY: 'true' }))
      .rejects.toThrow(/does not grant exactly one\. It grants: group:example\/eng, group:example\/ops\. Set the team scope/)
    expect(folders().folders).toEqual([])
  })

  it('remote-only in a scope the key does not grant: says so and lists the granted ones, with no terminal command (#1978)', async () => {
    const err = await prepareDesktop({ PLUR_PATH: root, PLUR_DESKTOP_SERVER: baseUrl, PLUR_DESKTOP_KEY: KEY, PLUR_DESKTOP_REMOTE_ONLY: 'true', PLUR_DESKTOP_SCOPE: 'group:example/secret' }).catch(e => e)
    expect(err).toBeInstanceOf(DesktopSetupError)
    expect(err.message).toContain(`does not grant the team scope group:example/secret. It grants: ${TEAM}.`)
    expect(err.message).not.toMatch(/plur (stores|remote|scopes)|config\.yaml/)
    expect(folders().folders).toEqual([])
  })

  it('a server that puts the key into its scope list does not get it into the setup error (#1990)', async () => {
    stub.setMe({ username: 'alice', org_id: 'example', role: 'developer', scopes: [PERSONAL, TEAM, `group:example/${KEY}`] })
    const err = await prepareDesktop({ PLUR_PATH: root, PLUR_DESKTOP_SERVER: baseUrl, PLUR_DESKTOP_KEY: KEY, PLUR_DESKTOP_REMOTE_ONLY: 'true' }).catch(e => e)
    expect(err).toBeInstanceOf(DesktopSetupError)
    expect(err.message).toContain('It grants:')
    expect(err.message).not.toContain(KEY)
    const spy = vi.spyOn(Plur.prototype, 'setFolder').mockImplementation(() => { throw new Error(`refused ${KEY}`) })
    try {
      const failed = await prepareDesktop({ PLUR_PATH: root, PLUR_DESKTOP_SERVER: baseUrl, PLUR_DESKTOP_KEY: KEY, PLUR_DESKTOP_REMOTE_ONLY: 'true', PLUR_DESKTOP_SCOPE: TEAM }).catch(e => e)
      expect(failed.message).toContain('could not be set up: refused')
      expect(failed.message).not.toContain(KEY)
    } finally { spy.mockRestore() }
  })

  it('remote-only with a chosen team scope uses it', async () => {
    stub.setMe({ username: 'alice', org_id: 'example', role: 'developer', scopes: [PERSONAL, TEAM, 'group:example/ops'] })
    const r = await prepareDesktop({ PLUR_PATH: root, PLUR_DESKTOP_SERVER: baseUrl, PLUR_DESKTOP_KEY: KEY, PLUR_DESKTOP_REMOTE_ONLY: 'true', PLUR_DESKTOP_SCOPE: 'group:example/ops' })
    expect(new Plur({ path: root }).resolveFolderPolicy(r.folder)).toMatchObject({ mode: 'remote-only', scope: 'group:example/ops' })
  })

  it('a key the server does not accept: stops, writes nothing, and the error does not carry the key', async () => {
    const err = await prepareDesktop({ PLUR_PATH: root, PLUR_DESKTOP_SERVER: baseUrl, PLUR_DESKTOP_KEY: 'wrong-key-value', PLUR_DESKTOP_REMOTE_ONLY: 'true' }).catch(e => e)
    expect(err).toBeInstanceOf(DesktopSetupError)
    expect(err.message).toMatch(/did not accept the key/)
    expect(err.message).not.toContain('wrong-key-value')
    expect(existsSync(join(root, 'config.yaml')) ? (config().stores ?? []).filter(s => s.url) : []).toEqual([])
    expect(folders().folders).toEqual([])
  })

  it('remote-only without a server: stops before touching anything', async () => {
    await expect(prepareDesktop({ PLUR_PATH: root, PLUR_DESKTOP_REMOTE_ONLY: 'true' })).rejects.toThrow(/server address and key/)
    expect(existsSync(join(root, 'folders.yaml'))).toBe(false)
  })

  it('a folder the user turned off stays off when the settings ask for nothing else', async () => {
    const r = await prepareDesktop({ PLUR_PATH: root })
    new Plur({ path: root }).setFolder(r.folder, { mode: 'off' })
    await prepareDesktop({ PLUR_PATH: root })
    expect(new Plur({ path: root }).resolveFolderPolicy(r.folder).mode).toBe('off')
  })
})

// ── The built bundle, started as Claude Desktop starts it ──────────────────────

const DIST_ENTRY = join(PKG_ROOT, 'dist', 'index.js')
const CORE_DIST = join(REPO, 'packages', 'core', 'dist', 'index.js')
const bundleReady = existsSync(DIST_ENTRY) && existsSync(CORE_DIST)

describe.skipIf(!bundleReady)('the built bundle', () => {
  let bundle: string
  const live: Client[] = []

  beforeAll(() => {
    const out = tmp('plur-mcpb-build-')
    execFileSync(process.execPath, [join(EXT, 'build.mjs'), '--out', out, '--no-pack'], { stdio: 'pipe', timeout: 120_000 })
    bundle = join(out, 'bundle')
  }, 180_000)
  afterEach(async () => {
    for (const c of live.splice(0)) await c.close().catch(() => {})
  })

  it('has the layout the manifest names, with no workspace links', () => {
    const m = JSON.parse(readFileSync(join(bundle, 'manifest.json'), 'utf8'))
    expect(existsSync(join(bundle, m.server.entry_point))).toBe(true)
    expect(existsSync(join(bundle, m.icon))).toBe(true)
    const mcp = JSON.parse(readFileSync(join(bundle, 'server', 'node_modules', '@plur-ai', 'mcp', 'package.json'), 'utf8'))
    expect(mcp.version).toBe(m.version)
    expect(JSON.stringify(mcp.dependencies)).not.toContain('workspace:')
    // Native, per-platform optional dependencies stay out of a cross-platform bundle.
    for (const native of ['better-sqlite3', 'onnxruntime-node', '@huggingface/transformers']) {
      expect(existsSync(join(bundle, 'server', 'node_modules', native)), native).toBe(false)
    }
  })

  /** Start the bundle as Claude Desktop does: node <entry> desktop, the manifest's env with the settings expanded. */
  async function start(settings: Record<string, string>, home: string): Promise<Client> {
    const m = JSON.parse(readFileSync(join(bundle, 'manifest.json'), 'utf8'))
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(m.server.mcp_config.env as Record<string, string>)) {
      env[k] = v.replace(/\$\{user_config\.([a-z_]+)\}/g, (_, name) => settings[name] ?? '')
    }
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: (m.server.mcp_config.args as string[]).map(a => a.replace('${__dirname}', bundle)),
      cwd: tmp('plur-mcpb-cwd-'),
      stderr: 'ignore',
      env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, PLUR_TOOL_PROFILE: 'full', ...env },
    })
    const client = new Client({ name: 'claude-desktop-bundle-test', version: '1.0.0' })
    await client.connect(transport)
    live.push(client)
    return client
  }

  it('starts from a clean directory with no settings and answers tools/list', async () => {
    const home = tmp('plur-mcpb-home-')
    const c = await start({}, home)
    const { tools } = await c.listTools()
    expect(tools.map(t => t.name)).toEqual(expect.arrayContaining(['plur_learn', 'plur_recall', 'plur_status']))
    const res = await c.callTool({ name: 'plur_learn', arguments: { statement: 'bundle local codeword LOCALHERON' } }, { timeout: 30_000 })
    expect((res.content as any)[0].text).not.toMatch(/"plur":\s*"(off|ask)"/)
    expect(readFileSync(join(home, '.plur', 'engrams.yaml'), 'utf8')).toContain('LOCALHERON')
  }, 60_000)

  it('enterprise, remote-only: starts, answers tools/list, and a learn reaches the server and writes nothing locally', async () => {
    const home = tmp('plur-mcpb-home-')
    const c = await start({ server_url: baseUrl, server_key: KEY, remote_only: 'true' }, home)
    const { tools } = await c.listTools()
    expect(tools.map(t => t.name)).toContain('plur_learn')
    const raw = await c.callTool({ name: 'plur_learn', arguments: { statement: 'bundle team codeword TEAMOTTER' } }, { timeout: 30_000 })
    const res = JSON.parse((raw.content as any)[0].text)
    expect(res.scope).toBe(TEAM)
    expect(stub.appendStatements).toContain('bundle team codeword TEAMOTTER')
    const local = join(home, '.plur', 'engrams.yaml')
    expect(existsSync(local) ? readFileSync(local, 'utf8') : '').not.toContain('TEAMOTTER')
    // A personal scope stays off this machine too.
    const personal = await c.callTool({ name: 'plur_learn', arguments: { statement: 'bundle personal PERSONALOTTER', scope: PERSONAL } }, { timeout: 30_000 })
    expect(personal.isError).toBe(true)
    expect(existsSync(local) ? readFileSync(local, 'utf8') : '').not.toContain('PERSONALOTTER')
  }, 60_000)

  it('enterprise, remote-only: a save the server refuses names the Desktop remedy, not terminal commands (#1977)', async () => {
    const home = tmp('plur-mcpb-home-')
    const c = await start({ server_url: baseUrl, server_key: KEY, remote_only: 'true' }, home)
    const cli = /plur outbox --flush|`plur outbox`|plur login|plur-enterprise init|config\.yaml|plur rescope/
    stub.appendErrorResponse = { status: 401, body: '{"error":"invalid token"}' }
    try {
      const raw = await c.callTool({ name: 'plur_learn', arguments: { statement: 'bundle refused codeword REFUSEDOTTER' } }, { timeout: 30_000 })
      const text = (raw.content as any)[0].text as string
      const res = JSON.parse(text)
      expect(res.delivery_reason, text).toMatch(/extension's settings/i)
      expect(res.delivery_reason).toMatch(/restart Claude Desktop/i)
      expect(text).not.toMatch(cli)
      const ss = await c.callTool({ name: 'plur_session_start', arguments: { task: 'check the queued saves' } }, { timeout: 30_000 })
      const guide = String(JSON.parse((ss.content as any)[0].text).guide)
      const outbox = guide.slice(guide.indexOf('⚠️ OUTBOX')).split('\n\n')[0]
      expect(outbox, guide).toMatch(/^⚠️ OUTBOX/)
      expect(outbox).toMatch(/extension's settings/i)
      expect(outbox).toMatch(/restart Claude Desktop/i)
      expect(outbox).not.toMatch(cli)
    } finally {
      stub.appendErrorResponse = null
    }
  }, 90_000)

  it('enterprise, remote-only: the learn reply, the session guide and an unscoped recall fit a team-only Desktop (#1978)', async () => {
    const home = tmp('plur-mcpb-home-')
    const c = await start({ server_url: baseUrl, server_key: KEY, remote_only: 'true' }, home)
    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse(((await c.callTool({ name, arguments: args }, { timeout: 30_000 })).content as any)[0].text)

    const session = await call('plur_session_start', { task: 'write the release notes' })
    expect(session.guide).not.toContain('lands at the unscoped default')
    expect(session.guide).not.toContain('can be left unscoped')
    expect(session.setup_hint).toBeUndefined()

    const saved = await call('plur_learn', { statement: 'the release train leaves on Thursday' })
    expect(saved.destination).toBe(`saved to ${TEAM} (server)`)
    // The id the server's own pages show, beside the one recall uses.
    expect(saved.server_id).toMatch(/^ENG-SRV-/)

    // The extension's folder is no git folder; remote-only decides where recall looks.
    const recalled = await call('plur_recall', { query: 'release train Thursday' })
    expect(recalled.remote.state).not.toBe('not_dialed')
    expect(JSON.stringify(recalled.results)).toContain('release train leaves on Thursday')

    stub.appendErrorResponse = { status: 201, body: JSON.stringify({ id: 'ENG-SRV-777', review_required: true }) }
    try {
      const held = await call('plur_learn', { statement: 'the freeze starts on Monday' })
      expect(held).toMatchObject({ delivery: 'remote', held_for_review: true, server_id: 'ENG-SRV-777' })
      expect(held.destination).toContain('held for review')
    } finally { stub.appendErrorResponse = null }
  }, 90_000)

  it('enterprise: plur_doctor passes every server check the stub can answer', async () => {
    const home = tmp('plur-mcpb-home-')
    const c = await start({ server_url: baseUrl, server_key: KEY, remote_only: 'true' }, home)
    const raw = await c.callTool({ name: 'plur_doctor', arguments: {} }, { timeout: 60_000 })
    const checks = JSON.parse((raw.content as any)[0].text).checks as Array<{ check: string; ok: boolean; result?: string }>
    const byName = (suffix: string) => checks.find(ch => ch.check.endsWith(suffix))
    for (const name of [': reachable', ': key', ': key-file', ': scopes-fresh', 'embedder available', 'hybrid search operational', 'folder map', 'engram store']) {
      expect(byName(name)?.ok, name).toBe(true)
    }
    // The stub has no /write-check route, and a remote-only folder does not
    // read the local queue: neither is reported as a failure.
    for (const name of [': write-path', ': queue']) expect(byName(name)?.result, name).not.toBe('fail')
  }, 60_000)

  it('enterprise, remote-only: plur_doctor is ok overall against a healthy server (#1976)', async () => {
    const home = tmp('plur-mcpb-home-')
    const c = await start({ server_url: baseUrl, server_key: KEY, remote_only: 'true' }, home)
    // A healthy server proves the write path (the stub answers write-check only when asked).
    stub.writeCheck = true
    const raw = await c.callTool({ name: 'plur_doctor', arguments: {} }, { timeout: 60_000 }).finally(() => { stub.writeCheck = false })
    const report = JSON.parse((raw.content as any)[0].text) as { ok: boolean; checks: Array<{ check: string; ok: boolean; result?: string; detail?: string }> }
    const byName = (suffix: string) => report.checks.find(ch => ch.check.endsWith(suffix))
    expect(byName(': write-path')?.result).toBe('ok')
    expect(byName(': queue')).toMatchObject({ result: 'ok', detail: 'no queued saves' })
    expect(report.checks.filter(ch => !ch.ok)).toEqual([])
    expect(report.ok).toBe(true)
  }, 60_000)

  it('a setup that cannot complete stops the server with the reason, instead of running with local memory', () => {
    const home = tmp('plur-mcpb-home-')
    const r = spawnSync(process.execPath, [join(bundle, 'server', 'index.js'), 'desktop'], {
      env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, PLUR_DESKTOP_REMOTE_ONLY: 'true' },
      encoding: 'utf8', timeout: 30_000, input: '',
    })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('remote-only memory needs the server address and key')
  })
})
