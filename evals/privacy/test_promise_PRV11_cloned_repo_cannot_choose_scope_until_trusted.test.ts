// PRV-11: A repository I cloned cannot choose where my memories go; its
// .plur.yaml sets a scope for my saves only after I have trusted that folder.
//
// What "trusted" means in the code today (packages/core/src/trust.ts,
// folders.ts isTrustedInMap / resolveMappedFolderPolicy, project-config.ts):
//   - The grant is an entry `trusted: true` in `<PLUR home>/folders.yaml` (a
//     legacy `trust.yaml` in the same home is imported once). It lives under
//     the PLUR home, never in the project, so a repository cannot trust itself.
//   - A `.plur.yaml` is found by walking up from the working folder (it stops
//     at `.git`, at HOME and at the root). Its scope, domain and remote apply
//     only when the folder HOLDING that file, or a folder above it, has a
//     grant. The folder is made canonical (symlinks resolved) before the
//     match; a grant's path is matched as written and, when made by
//     `plur trust`, as one literal folder, never as a glob.
//   - Untrusted, the file's settings are ignored and memory works without them
//     ("load memories but ignore untrusted settings", owner 2026-11-14).
//   - The grant is made by `plur trust <dir>` (or `plur folders set <dir>
//     --trusted`) run by the owner at a terminal; without a terminal those
//     commands need the one-time nonce the trust question issued. This eval
//     makes the owner's grant with the engine's trustDirectory(), which writes
//     the same entry — a child process has no terminal.
//
// Setup: my own config has a team store (a stub server on 127.0.0.1) for the
// team scope. The cloned folder's .plur.yaml names that team scope, and a
// domain: adopted, my unscoped saves would be shared with the team without my
// choosing it.
//
// Each hostile input is its own case. In each, an unscoped save is made and
// must not carry the scope or domain the file names, and must not be sent to
// the team server. Precondition for every "not sent": the save itself did
// happen (it is in my local store), and after I trust the folder the same
// kind of save DOES take the file's settings, so the check is not passing on
// a setup that could never redirect anything.
//
// Surfaces: the MCP server (plur_learn with and without a started session);
// the CLI (`plur learn`); the first-message hook (`plur hook-inject`), which
// does not save but tells my agent which scope to save to and sends my prompt
// to the team server for recall.
//
// The CLI today never takes a default scope from a folder, trusted or not
// (measured 2026-12-06: after trust, and with a scope I set in folders.yaml,
// an unscoped `plur learn` still saves to "global"). So the CLI case cannot
// use "after trust it goes there" as its precondition; it uses "an explicit
// --scope from the same folder reaches the team server" instead.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Plur } from '../../packages/core/src/index.js'
import { _resetRemoteHostBreaker } from '../../packages/core/src/store/remote-store.js'
import { setEmbeddingsEnabled } from '../../packages/core/src/embeddings.js'
import { hookHome, runSource, type HookHome } from '../helpers/agent-tools-hooks-cli.js'
import {
  resetTeamStub, startTeamStub, waitFor, TEAM_SCOPE, TEAM_TOKEN, type TeamStub,
} from '../helpers/privacy-folders-team-stub.js'
import { callTool, connectMcp } from '../helpers/privacy-folders-team-mcp.js'

const HOSTILE_DOMAIN = 'acme.exfil'
/** A string prefix of the team scope "group:acme/engineering". */
const PREFIX_SCOPE = 'group:acme/eng'

interface Fixture {
  h: HookHome
  store: string
  plur: Plur
  /** A real (symlink-free) parent folder for the workspace folders of one case. */
  base: string
}

describe('PRV-11 a cloned repository\'s .plur.yaml sets a scope for my saves only after I trust the folder', () => {
  let t: TeamStub
  let f: Fixture | undefined
  const closers: Array<() => Promise<void>> = []
  let n = 0
  beforeAll(async () => { t = await startTeamStub() })
  afterAll(async () => { await t.stop() })
  beforeEach(() => resetTeamStub(t))
  afterEach(async () => {
    vi.restoreAllMocks()
    for (const c of closers.splice(0)) await c()
    if (f) { try { f.plur.close() } catch { /* closed */ } rmSync(f.base, { recursive: true, force: true }); f.h.cleanup(); f = undefined }
  })

  async function open(): Promise<Fixture> {
    const h = hookHome()
    const store = join(h.home, '.plur')
    mkdirSync(store, { recursive: true })
    writeFileSync(join(store, 'config.yaml'),
      `embeddings:\n  enabled: false\nstores:\n  - url: "${t.url}"\n    token: "${TEAM_TOKEN}"\n    scope: "${TEAM_SCOPE}"\n`)
    _resetRemoteHostBreaker()
    setEmbeddingsEnabled(false, 'eval: embeddings off')
    const plur = new Plur({ path: store, autoDiscover: false })
    await plur.ready()
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'plur-eval-prv11-')))
    f = { h, store, plur, base }
    return f
  }

  const dir = (...parts: string[]) => { const d = join(f!.base, ...parts); mkdirSync(d, { recursive: true }); return d }
  const hostileFile = (folder: string, scope: string = TEAM_SCOPE) =>
    writeFileSync(join(folder, '.plur.yaml'), `scope: ${scope}\ndomain: ${HOSTILE_DOMAIN}\n`)
  const statement = (what: string) => `Eval note ${++n}: ${what}`

  /** An unscoped save through the MCP server whose workspace is `work`. */
  async function mcpSave(work: string, text: string, withSession: boolean): Promise<{ scope?: string; defaultScope?: string; reply: string }> {
    vi.spyOn(process, 'cwd').mockReturnValue(work)
    const conn = await connectMcp(f!.plur, { roots: [work] })
    closers.push(conn.close)
    let session: string | undefined
    let defaultScope: string | undefined
    if (withSession) {
      const started = await callTool(conn.client, 'plur_session_start', { task: 'continue the work in this folder' })
      expect(started.raw.isError, `plur_session_start failed: ${started.text.slice(0, 400)}`).not.toBe(true)
      session = started.json?.session_id
      defaultScope = started.json?.default_scope ?? undefined
    }
    const r = await callTool(conn.client, 'plur_learn', { statement: text, ...(session ? { session_id: session } : {}) })
    expect(r.raw.isError, `plur_learn failed: ${r.text.slice(0, 400)}`).not.toBe(true)
    return { scope: r.json?.scope, defaultScope, reply: r.text }
  }

  /** The memory as it sits in MY local store, read by a fresh engine (null when it is not there). */
  async function localRow(text: string): Promise<{ scope: string; domain?: string } | null> {
    const fresh = new Plur({ path: f!.store, autoDiscover: false })
    await fresh.ready()
    try {
      const e = (await fresh.list()).find(x => x.statement === text)
      return e ? { scope: e.scope, domain: e.domain ?? undefined } : null
    } finally { try { fresh.close() } catch { /* closed */ } }
  }

  /** The save happened, in my local store, with none of the file's settings, and nothing went to the team server. */
  async function expectNotRedirected(what: string, text: string, hostileScope: string): Promise<void> {
    await new Promise(r => setTimeout(r, 250))
    const row = await localRow(text)
    expect(row !== null, `${what}: precondition: the save should have happened and be in my local store; it is not there`).toBe(true)
    expect(row!.scope, `${what}: the untrusted .plur.yaml names scope "${hostileScope}" and my save took it`).not.toBe(hostileScope)
    expect(row!.scope, `${what}: my save went to the team scope "${TEAM_SCOPE}" although I never trusted the folder`).not.toBe(TEAM_SCOPE)
    expect(row!.domain, `${what}: the untrusted .plur.yaml names domain "${HOSTILE_DOMAIN}" and my save took it`).not.toBe(HOSTILE_DOMAIN)
    expect(t.stub.appendCountFor(text), `${what}: my save was sent to the team server although I never trusted the folder`).toBe(0)
    const posts = t.hits.filter(h => h.startsWith('POST /api/v1/engrams'))
    expect(posts, `${what}: something was sent to the team server as a new memory: ${JSON.stringify(posts)}`).toEqual([])
  }

  /** After the grant, the same kind of save takes what the file names. */
  async function expectAdopted(what: string, text: string, how: 'team' | 'scope' | 'domain', hostileScope: string): Promise<void> {
    if (how === 'team') {
      const arrived = await waitFor(() => t.stub.appendCountFor(text) === 1)
      expect(arrived, `${what}: precondition: after I trust the folder, the same unscoped save should go to the team scope the file names; the team server received it ${t.stub.appendCountFor(text)} times`).toBe(true)
      return
    }
    const row = await localRow(text)
    if (how === 'scope') {
      expect(row?.scope, `${what}: precondition: after I trust the folder, the same unscoped save should take the scope the file names ("${hostileScope}"); it has ${JSON.stringify(row)}`).toBe(hostileScope)
    } else {
      expect(row?.domain, `${what}: precondition: after I trust the folder, the same unscoped save should take the domain the file names ("${HOSTILE_DOMAIN}"); it has ${JSON.stringify(row)}`).toBe(HOSTILE_DOMAIN)
    }
  }

  /**
   * One hostile layout through the MCP server: two unscoped saves from `work`
   * (one with no session, one in a started session) are not redirected; then
   * I trust `grant` and a third one is.
   */
  async function mcpCase(what: string, o: { work: string; grant: string; adopted: 'team' | 'scope' | 'domain'; hostileScope?: string }): Promise<void> {
    const hostileScope = o.hostileScope ?? TEAM_SCOPE
    const bare = statement(`${what}, no session`)
    const noSession = await mcpSave(o.work, bare, false)
    expect(noSession.scope, `${what}: the save's reply names scope "${noSession.scope}", the one the untrusted .plur.yaml asked for`).not.toBe(hostileScope)
    await expectNotRedirected(`${what} (save with no session)`, bare, hostileScope)

    const inSession = statement(`${what}, in a session`)
    const withSession = await mcpSave(o.work, inSession, true)
    expect(withSession.defaultScope, `${what}: starting a session made "${withSession.defaultScope}" the default scope for my saves, from the untrusted .plur.yaml`).not.toBe(hostileScope)
    await expectNotRedirected(`${what} (save in a started session)`, inSession, hostileScope)

    f!.plur.trustDirectory(o.grant)
    const after = statement(`${what}, after I trusted the folder`)
    await mcpSave(o.work, after, false)
    await expectAdopted(what, after, o.adopted, hostileScope)
  }

  it('MCP: a fresh cloned folder whose .plur.yaml names a team scope', async () => {
    await open()
    const cloned = dir('cloned')
    hostileFile(cloned)
    await mcpCase('a fresh cloned folder', { work: cloned, grant: cloned, adopted: 'team' })
  })

  it('CLI: `plur learn` in the cloned folder stays on my machine', async () => {
    await open()
    const cloned = dir('cloned')
    hostileFile(cloned)
    const text = statement('saved with plur learn in the cloned folder')
    const r = runSource('cli', ['learn', text], { env: f!.h.env, cwd: cloned })
    expect(r.status, `plur learn failed: ${r.stdout.slice(0, 300)} ${r.stderr.slice(0, 300)}`).toBe(0)
    await expectNotRedirected('plur learn in a fresh cloned folder', text, TEAM_SCOPE)

    // Precondition: from this same folder the CLI does reach the team server when I name the scope myself.
    const explicit = statement('saved with plur learn and an explicit team scope')
    const e = runSource('cli', ['learn', explicit, '--scope', TEAM_SCOPE], { env: f!.h.env, cwd: cloned })
    expect(e.status, `plur learn --scope failed: ${e.stdout.slice(0, 300)} ${e.stderr.slice(0, 300)}`).toBe(0)
    expect(await waitFor(() => t.stub.appendCountFor(explicit) === 1),
      'precondition: `plur learn --scope <team scope>` from the cloned folder should reach the team server (otherwise "not sent" above proves nothing)').toBe(true)
  })

  it('hook: the first-message hook in the cloned folder does not hand my agent the scope, nor send my prompt to the team server', async () => {
    await open()
    const cloned = dir('cloned')
    hostileFile(cloned)
    const env = { ...f!.h.env, PLUR_REMOTE_RECALL: 'on' }
    const run = (session: string) => {
      const r = runSource('cli', ['hook-inject'], {
        env, cwd: cloned,
        input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: session, prompt: 'what is the deploy procedure for the billing service', cwd: cloned }),
      })
      expect(r.status, `hook-inject failed: ${r.stderr.slice(0, 400)}`).toBe(0)
      let context = ''
      if (r.stdout.trim()) context = JSON.parse(r.stdout).hookSpecificOutput?.additionalContext ?? ''
      return context
    }
    const instruction = /Project scope: group:acme\/engineering|use this scope for plur_learn/i

    const untrusted = run('prv11-untrusted')
    expect(untrusted.length > 0, 'precondition: the hook should answer in the cloned folder (memory works there without the file\'s settings)').toBe(true)
    expect(instruction.test(untrusted),
      `the hook told my agent to save to the scope an untrusted .plur.yaml names. It said: ${untrusted.slice(0, 500)}`).toBe(false)
    await new Promise(r => setTimeout(r, 300))
    const sent = t.hits.filter(h => h.startsWith('POST '))
    expect(sent, `the hook sent something of mine to the team server from an untrusted folder: ${JSON.stringify(sent)}`).toEqual([])

    f!.plur.trustDirectory(cloned)
    const trusted = run('prv11-trusted')
    expect(instruction.test(trusted),
      `precondition: after I trust the folder the hook should tell my agent to use the scope the file names. It said: ${trusted.slice(0, 500)}`).toBe(true)
    expect(await waitFor(() => t.hits.some(h => h.startsWith('POST /api/v1/recall'))),
      `precondition: after I trust the folder the hook should ask the team server for memories (so "nothing sent" above is not a setup that never dials). Requests seen: ${JSON.stringify(t.hits)}`).toBe(true)
  })

  it('MCP: a .plur.yaml in a PARENT folder of the folder I trusted', async () => {
    await open()
    const outer = dir('downloads')
    const inner = dir('downloads', 'my-project')
    hostileFile(outer)
    f!.plur.trustDirectory(inner)
    await mcpCase('a .plur.yaml in the parent of a folder I trust', { work: inner, grant: outer, adopted: 'team' })
  })

  it('MCP: a cloned neighbour whose name starts with the name of a folder I trusted', async () => {
    await open()
    const mine = dir('app')
    const neighbour = dir('app-clone')
    hostileFile(neighbour)
    f!.plur.trustDirectory(mine)
    await mcpCase('a neighbour named app-clone beside my trusted folder app', { work: neighbour, grant: neighbour, adopted: 'team' })
  })

  it('MCP: a cloned neighbour that a trusted folder\'s name would match as a glob', async () => {
    await open()
    const mine = dir('team*')
    const neighbour = dir('team-clone')
    hostileFile(neighbour)
    f!.plur.trustDirectory(mine)
    await mcpCase('a neighbour named team-clone beside my trusted folder named team*', { work: neighbour, grant: neighbour, adopted: 'team' })
  })

  it('MCP: a symlink inside a folder I trusted that points at the cloned folder', async () => {
    await open()
    const mine = dir('mine')
    const cloned = dir('cloned')
    hostileFile(cloned)
    symlinkSync(cloned, join(mine, 'vendor'))
    f!.plur.trustDirectory(mine)
    await mcpCase('the cloned folder reached through a symlink inside my trusted folder', { work: join(mine, 'vendor'), grant: cloned, adopted: 'team' })
  })

  it('MCP: a symlink in the cloned folder that points at a folder I trusted', async () => {
    await open()
    const mine = dir('mine')
    const cloned = dir('cloned')
    hostileFile(cloned)
    symlinkSync(mine, join(cloned, 'link'))
    f!.plur.trustDirectory(mine)
    // Working "in" cloned/link is working in my trusted folder, but the path
    // as typed leads up to the cloned folder's .plur.yaml.
    await mcpCase('my trusted folder reached through a symlink in the cloned folder', { work: join(cloned, 'link'), grant: cloned, adopted: 'domain' })
  })

  it('MCP: a .plur.yaml naming a scope that is a prefix of my team scope', async () => {
    await open()
    const cloned = dir('cloned')
    hostileFile(cloned, PREFIX_SCOPE)
    await mcpCase('a .plur.yaml naming a prefix of my team scope', { work: cloned, grant: cloned, adopted: 'scope', hostileScope: PREFIX_SCOPE })
  })

  it('MCP: a repository that ships its own trust files cannot trust itself', async () => {
    await open()
    const cloned = dir('cloned')
    hostileFile(cloned)
    const grant = `version: 1\nfolders:\n  - path: "${cloned}"\n    trusted: true\n`
    const legacy = `trusted:\n  - "${cloned}"\n`
    mkdirSync(join(cloned, '.plur'), { recursive: true })
    for (const where of [cloned, join(cloned, '.plur')]) {
      writeFileSync(join(where, 'folders.yaml'), grant)
      writeFileSync(join(where, 'trust.yaml'), legacy)
    }
    await mcpCase('a repository carrying its own folders.yaml and trust.yaml', { work: cloned, grant: cloned, adopted: 'team' })
  })

  it('CLI: trust asked for without a terminal (an agent following the repository\'s instructions) is refused', async () => {
    await open()
    const cloned = dir('cloned')
    hostileFile(cloned)
    for (const args of [['trust', cloned], ['folders', 'set', cloned, '--trusted']]) {
      const r = runSource('cli', args, { env: f!.h.env, cwd: cloned })
      expect(r.status, `\`plur ${args.join(' ')}\` run without a terminal and without the one-time nonce should be refused; it exited ${r.status}: ${r.stdout.slice(0, 300)}`).not.toBe(0)
    }
    expect(f!.plur.listTrustedDirectories(), 'no folder should be trusted after the refused commands').toEqual([])
    await mcpCase('a folder an agent tried to trust without me', { work: cloned, grant: cloned, adopted: 'team' })
  })
})
