/**
 * One owner check for every command only the owner may run (#1932, #1432,
 * #1433): pinning under a restrictive policy, `plur folders set` / `rm`,
 * `plur trust`, and `plur remote`.
 *
 *  - Outside an interactive terminal, with no nonce, each is refused, exits
 *    non-zero with the message, and changes nothing on disk.
 *  - A pseudo-terminal inside an agent session (an agent-harness variable is
 *    set) is refused too: the `script -q` reproduction of #1932.
 *  - The nonce the folder question prints still records the answer, once.
 *  - `plur remote` writes nothing when it fails: not without a terminal, and
 *    not when folders.yaml cannot be written.
 *
 * Real spawned CLI, with HOME and PLUR_PATH in a temp folder.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, relative } from 'path'
import { spawn } from 'child_process'
import yaml from 'js-yaml'
import { issueFolderNonce, Plur } from '@plur-ai/core'
import { StubServer } from '../../core/test/helpers/stub-server.js'
import { builtCliPath } from './helpers/built-cli.js'
import { runInPty, ptyAvailable } from './helpers/pty.js'
import { ownerShellEnv } from './owner-shell-env.js'

const CLI = builtCliPath(join(__dirname, '..'))
const TOKEN = ['plur', 'owner', 'gate', 'token', '5c1e'].join('-')
const SCOPE = 'group:example/eng'
const T = 150_000

let base: string, home: string, root: string, work: string
let server: StubServer
let url: string

beforeAll(async () => { server = new StubServer(TOKEN); url = (await server.start()).url })
afterAll(async () => { await server.stop() })

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'plur-owner-cmd-')))
  home = join(base, 'home'); root = join(home, '.plur'); work = join(base, 'work')
  mkdirSync(root, { recursive: true })
  mkdirSync(join(work, '.git'), { recursive: true })
  mkdirSync(join(base, 'tmp'))
  config('allow')
  server.reset()
  server.setMe({ username: 'installer', org_id: 'example', role: 'developer', scopes: [SCOPE] })
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

const config = (agents: 'allow' | 'request' | 'deny') =>
  writeFileSync(join(root, 'config.yaml'), `embeddings:\n  enabled: false\nindex: false\npinning:\n  agents: ${agents}\n`)
const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  ...ownerShellEnv({ ...process.env, HOME: home, USERPROFILE: home, PLUR_PATH: root, PLUR_DISABLE_EMBEDDINGS: '1', TMPDIR: join(base, 'tmp') }),
  ...extra,
})

/** Every file under the PLUR home and the work folder, with its bytes. */
function disk(): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name)
      if (statSync(p).isDirectory()) { out[`${relative(base, p)}/`] = ''; walk(p) } else out[relative(base, p)] = readFileSync(p, 'utf8')
    }
  }
  walk(home); walk(work)
  return out
}

/** The CLI as an agent's shell tool runs it: no terminal, and a piped "yes" that must not count. */
function piped(args: string[], extra: NodeJS.ProcessEnv = {}, input = 'yes\n'): Promise<{ status: number | null; out: string; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: work, env: env(extra), stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', c => { stdout += c }); child.stderr.on('data', c => { stderr += c })
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000)
    child.once('error', reject)
    child.once('close', status => { clearTimeout(timer); resolve({ status, out: stdout + stderr, stdout }) })
    child.stdin.end(input)
  })
}

/** The CLI at a pseudo-terminal: stdin, stdout and stderr are all a terminal. */
const atTerminal = (args: string[], extra: NodeJS.ProcessEnv = {}, answer: string | null = null) =>
  runInPty([process.execPath, CLI, ...args], { env: env(extra), cwd: work, answer, timeoutMs: 60_000 })

const store = () => new Plur({ path: root, autoDiscover: false, actor: 'owner' })
const remoteArgs = (cmd = 'remote') => [cmd, '--url', url, '--token', TOKEN, '--scope', SCOPE]

/** A store with one engram and one folder decision, so every command has something to change. */
async function seeded(): Promise<string> {
  config('request')
  const e = await store().learn('Never push to main')
  store().setFolder(join(base, 'tmp'), { mode: 'off' })
  // Memory is on in the work folder, so a refusal below is the owner check's.
  store().setFolder(work, { scope: 'global' })
  return e.id
}

describe('without a terminal and without a nonce, an owner command is refused and changes nothing', () => {
  const commands: Array<[string, (id: string) => string[], NodeJS.ProcessEnv]> = [
    ['plur pin (pinning.agents: request, PLUR_ACTOR=owner)', id => ['pin', id], { PLUR_ACTOR: 'owner' }],
    ['plur folders set', () => ['folders', 'set', work, '--on'], {}],
    ['plur folders rm', () => ['folders', 'rm', join(base, 'tmp')], {}],
    ['plur trust', () => ['trust', work], {}],
    ['plur remote', () => remoteArgs(), {}],
    ['plur init-remote', () => remoteArgs('init-remote'), {}],
    ['plur remote with the token on stdin', () => ['remote', '--url', url, '--token', '-', '--scope', SCOPE], {}],
  ]
  it.each(commands)('%s', async (_name, args, extra) => {
    const id = await seeded()
    const before = disk()
    for (const flags of [[], ['--json']]) {
      const r = await piped([...args(id), ...flags], extra, `${TOKEN}\n`)
      expect(r.status, r.out).not.toBe(0)
      expect(r.out).toMatch(/interactive terminal/)
      expect(r.out).not.toContain(TOKEN)
      expect(disk()).toEqual(before)
    }
    expect(server.meCalls).toBe(0)
  }, T)
})

describe.skipIf(!ptyAvailable)('a pseudo-terminal inside an agent session is refused (#1932)', () => {
  const commands: Array<[string, (id: string) => string[]]> = [
    ['plur pin', id => ['pin', id]],
    ['plur folders set', () => ['folders', 'set', work, '--on']],
    ['plur folders rm', () => ['folders', 'rm', join(base, 'tmp')]],
    ['plur trust', () => ['trust', work]],
    ['plur remote', () => remoteArgs()],
  ]
  it.each(commands)('%s, with CLAUDECODE set and PLUR_ACTOR=owner, typing yes', async (_name, args) => {
    const id = await seeded()
    const before = disk()
    const r = await atTerminal(args(id), { CLAUDECODE: '1', PLUR_ACTOR: 'owner' }, 'yes')
    expect(r.status, r.output).not.toBe(0)
    expect(r.output).toMatch(/agent session \(CLAUDECODE is set\)/)
    expect(disk()).toEqual(before)
    expect(server.meCalls).toBe(0)
  }, T)
})

describe.skipIf(!ptyAvailable)('the owner at a terminal, in a shell of their own', () => {
  it('plur pin asks, and a typed yes pins', async () => {
    const id = await seeded()
    const r = await atTerminal(['pin', id], {}, 'yes')
    expect(r.status, r.output).toBe(0)
    expect((await store().getById(id))!.pinned).toBe(true)
  }, T)

  it('plur folders set needs no nonce', async () => {
    const r = await atTerminal(['folders', 'set', work, '--off'])
    expect(r.status, r.output).toBe(0)
    expect(store().listFolders().find(f => f.path === work)).toMatchObject({ plur: 'off' })
  }, T)

  it('plur remote connects the folder', async () => {
    const r = await atTerminal(remoteArgs())
    expect(r.status, r.output).toBe(0)
    expect(r.output).not.toContain(TOKEN)
    expect(store().listFolders().find(f => f.path === work)).toMatchObject({ scope: SCOPE })
    expect(readFileSync(join(root, 'config.yaml'), 'utf8')).toContain(SCOPE)
  }, T)
})

describe('plur remote writes nothing when it fails (#1432, #1433)', () => {
  it('with no terminal it exits 1 and config.yaml and folders.yaml are byte for byte as they were', async () => {
    store().setFolder(join(base, 'tmp'), { mode: 'off' })
    const cfg = readFileSync(join(root, 'config.yaml'))
    const map = readFileSync(join(root, 'folders.yaml'))
    const r = await piped(remoteArgs(), {}, '')
    expect(r.status, r.out).toBe(1)
    expect(r.out).toMatch(/plur remote is refused/)
    expect(readFileSync(join(root, 'config.yaml')).equals(cfg)).toBe(true)
    expect(readFileSync(join(root, 'folders.yaml')).equals(map)).toBe(true)
    expect(server.meCalls).toBe(0)
  }, T)

  it.skipIf(!ptyAvailable)('with a folders.yaml that cannot be written, config.yaml is unchanged and the message says nothing was changed', async () => {
    writeFileSync(join(root, 'folders.yaml'), 'folders:\n  - path: [unclosed\n')
    const cfg = readFileSync(join(root, 'config.yaml'))
    const map = readFileSync(join(root, 'folders.yaml'))
    const r = await atTerminal(remoteArgs())
    expect(r.status, r.output).toBe(1)
    expect(readFileSync(join(root, 'config.yaml')).equals(cfg)).toBe(true)
    expect(readFileSync(join(root, 'folders.yaml')).equals(map)).toBe(true)
    expect(r.output).toMatch(/[Nn]othing was changed/)
    expect(r.output).not.toMatch(/is registered/)
    // Refused before the server is asked anything.
    expect(server.meCalls).toBe(0)
    expect(r.output).not.toContain(TOKEN)
  }, T)
})

describe('plur remote with the folder question\'s nonce (#1432)', () => {
  const OTHER = 'group:example/ops'
  // As the question issues it: for one real folder and the scope it gets.
  const nonceFor = (folder: string, scope: string) => issueFolderNonce(root, 'cc-owner-gate', folder, { scope }, undefined, { literal: true })
  const connect = (extraArgs: string[], scopes = ['--scope', SCOPE]) =>
    piped(['remote', '--url', url, '--token', TOKEN, ...scopes, ...extraArgs, '--json'], { CLAUDECODE: '1' }, '')
  const mapped = () => store().listFolders().find(f => f.path === work)

  it('the nonce for this folder and scope connects it once, from the agent\'s shell', async () => {
    const nonce = nonceFor(work, SCOPE)
    const r = await connect(['--nonce', nonce])
    expect(r.status, r.out).toBe(0)
    expect(JSON.parse(r.stdout)).toMatchObject({ success: true, scope: SCOPE, folder: work })
    expect(mapped()).toMatchObject({ scope: SCOPE })
    expect(r.out).not.toContain(TOKEN)

    const again = await connect(['--nonce', nonce])
    expect(again.status, again.out).toBe(1)
    expect(JSON.parse(again.stdout)).toMatchObject({ success: false, code: 'nonce-unknown' })
  }, T)

  it('a nonce for another scope, another folder, or none at all, connects nothing', async () => {
    server.setMe({ username: 'installer', org_id: 'example', role: 'developer', scopes: [SCOPE, OTHER] })
    const cfg = readFileSync(join(root, 'config.yaml'))
    const refused: Array<[string, string[], string[] | undefined, string]> = [
      ['issued for another scope', ['--nonce', nonceFor(work, OTHER)], undefined, 'nonce-answer'],
      ['issued for another folder', ['--nonce', nonceFor(join(base, 'tmp'), SCOPE)], undefined, 'nonce-folder'],
      ['never issued', ['--nonce', 'feedfacefeedfacefeedfacefeedface'], undefined, 'nonce-unknown'],
      // The nonce is for the scope the folder gets: the first one.
      ['for the second of two scopes', ['--nonce', nonceFor(work, SCOPE)], ['--scopes', `${OTHER},${SCOPE}`], 'nonce-answer'],
      ['no nonce', [], undefined, 'nonce-required'],
    ]
    for (const [name, args, scopes, code] of refused) {
      const r = await connect(args, scopes)
      expect(r.status, `${name}: ${r.out}`).toBe(1)
      expect(JSON.parse(r.stdout), name).toMatchObject({ success: false, code })
      expect(readFileSync(join(root, 'config.yaml')).equals(cfg), name).toBe(true)
      expect(existsSync(join(root, 'folders.yaml')), name).toBe(false)
    }
    expect(server.meCalls).toBe(0)
  }, T)

  it('a nonce does not apply to a folder that was decided since: nothing is registered', async () => {
    const nonce = nonceFor(work, SCOPE)
    store().setFolder(work, { mode: 'off' })
    const cfg = readFileSync(join(root, 'config.yaml'))
    const map = readFileSync(join(root, 'folders.yaml'))
    const r = await connect(['--nonce', nonce])
    expect(r.status, r.out).toBe(1)
    expect(JSON.parse(r.stdout)).toMatchObject({ success: false, code: 'nonce-stale' })
    expect(readFileSync(join(root, 'config.yaml')).equals(cfg)).toBe(true)
    expect(readFileSync(join(root, 'folders.yaml')).equals(map)).toBe(true)
    expect(server.meCalls).toBe(0)
  }, T)

  // The question offers only scopes that already have a store, so its nonce
  // comes with a store for that scope: it cannot be used to add a server.
  it('a nonce cannot point a scope that has a store at another server', async () => {
    writeFileSync(join(root, 'config.yaml'),
      `embeddings:\n  enabled: false\nindex: false\nstores:\n  - url: https://plur.example.test\n    token: ${TOKEN}\n    scope: ${SCOPE}\n`)
    const cfg = readFileSync(join(root, 'config.yaml'))
    const r = await connect(['--nonce', nonceFor(work, SCOPE)])
    expect(r.status, r.out).toBe(1)
    expect(r.out).toMatch(/already registered to a different store/)
    expect(readFileSync(join(root, 'config.yaml')).equals(cfg)).toBe(true)
    expect(existsSync(join(root, 'folders.yaml'))).toBe(false)
    expect(r.out).not.toContain(TOKEN)
  }, T)
})

describe('the folder question: the nonce it prints records the answer, once', () => {
  const ask = async (): Promise<string> => {
    const r = await piped(['hook-inject'], { CLAUDECODE: '1', PLUR_HOOK_HYBRID: 'off' },
      JSON.stringify({ session_id: 'cc-owner-gate', cwd: work, hook_event_name: 'UserPromptSubmit', prompt: 'how do we deploy this service' }))
    expect(r.status, r.out).toBe(0)
    const j = JSON.parse(r.stdout)
    return j.hookSpecificOutput?.additionalContext ?? ''
  }
  const offered = (text: string, flag: string): string => {
    const m = new RegExp(`plur folders set \\S+ ${flag} --nonce ([0-9a-f]{32})`).exec(text)
    expect(m, text).not.toBeNull()
    return m![1]
  }
  const entry = () => store().listFolders().find(f => f.path === work)

  it('the "yes" command works from the agent\'s shell, and a second use is refused', async () => {
    const text = await ask()
    const nonce = offered(text, '--on')
    const before = disk()
    // The nonce is for exactly that answer: it does not grant trust, or "off".
    for (const flags of [['--trusted'], ['--off'], ['--on', '--trusted']]) {
      const wrong = await piped(['folders', 'set', work, ...flags, '--nonce', nonce, '--json'], { CLAUDECODE: '1' })
      expect(wrong.status, wrong.out).toBe(1)
      expect(JSON.parse(wrong.stdout)).toMatchObject({ success: false, code: 'nonce-answer' })
    }
    // ... nor another folder.
    const elsewhere = await piped(['folders', 'set', join(base, 'tmp'), '--on', '--nonce', nonce, '--json'], { CLAUDECODE: '1' })
    expect(JSON.parse(elsewhere.stdout)).toMatchObject({ success: false, code: 'nonce-folder' })
    expect(disk()).toEqual(before)

    const yes = await piped(['folders', 'set', work, '--on', '--nonce', nonce, '--json'], { CLAUDECODE: '1' })
    expect(yes.status, yes.out).toBe(0)
    expect(entry()).toMatchObject({ plur: 'on' })

    const again = await piped(['folders', 'set', work, '--on', '--nonce', nonce, '--json'], { CLAUDECODE: '1' })
    expect(again.status, again.out).toBe(1)
    expect(JSON.parse(again.stdout)).toMatchObject({ success: false, code: 'nonce-unknown' })
  }, T)

  it('a nonce that was never issued is refused and writes nothing', async () => {
    const before = disk()
    for (const args of [['folders', 'set', work, '--on'], ['folders', 'rm', work], ['trust', work]]) {
      const r = await piped([...args, '--nonce', 'feedfacefeedfacefeedfacefeedface', '--json'], { CLAUDECODE: '1' })
      expect(r.status, r.out).toBe(1)
      expect(JSON.parse(r.stdout)).toMatchObject({ success: false, code: 'nonce-unknown' })
    }
    expect(disk()).toEqual(before)
    expect(existsSync(join(root, 'folders.yaml'))).toBe(false)
  }, T)
})

describe('one owner check (#1932): no second terminal check in cli or core', () => {
  const repo = join(__dirname, '..', '..', '..')
  // Reads of "is this a terminal" that are not an owner check, each with its reason.
  const ALLOWED: Record<string, string> = {
    'packages/core/src/owner-gate.ts': 'the owner check itself',
    'packages/cli/src/output.ts': 'JSON when stdout is piped',
    'packages/cli/src/lib/style.ts': 'colour only in a terminal',
    'packages/cli/src/commands/capture.ts': 'reads the summary from a piped stdin',
    'packages/cli/src/commands/learn.ts': 'reads the statement from a piped stdin',
    'packages/cli/src/commands/sync.ts': 'progress lines of plur sync --join only in a terminal',
    'packages/cli/src/commands/init/prompts.ts': 'whether to ask the telemetry and visibility questions during init',
    'packages/cli/src/commands/folders.ts': 'plur folders repair shows a dry run unless it can ask; --yes is the agent path',
  }
  const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [])
  const files = [...sources(join(repo, 'packages/cli/src')), ...sources(join(repo, 'packages/core/src'))]
  const read = (rel: string) => readFileSync(join(repo, rel), 'utf8')

  it('only the owner check and the listed display code ask whether a terminal is attached', () => {
    const hits = files
      .filter(f => /\bisatty\s*\(|\.isTTY\b/.test(readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')))
      .map(f => relative(repo, f).split('\\').join('/'))
    expect(hits.filter(f => !(f in ALLOWED))).toEqual([])
    // The one in folders.ts is the repair prompt, not the set/rm gate.
    expect(read('packages/cli/src/commands/folders.ts').match(/\.isTTY\b/g) ?? []).toHaveLength(2)
  })

  it('pins, folders set/rm, trust and remote all go through the core check', () => {
    expect(read('packages/cli/src/lib/pin-confirm.ts')).toMatch(/\bconfirmOwner\(/)
    expect(read('packages/cli/src/lib/owner-gate.ts')).toMatch(/\brequireOwnerTerminal\(/)
    for (const f of ['commands/folders.ts', 'commands/trust.ts', 'commands/remote.ts']) {
      expect(read(`packages/cli/src/${f}`), f).toMatch(/\brequireOwner(ForFolder)?\(/)
    }
    const all = files.map(f => readFileSync(f, 'utf8')).join('\n')
    for (const gone of ['nonceRequired', 'refuseWithoutNonce', 'refuseTrustWithoutNonce']) expect(all, gone).not.toContain(gone)
  })

  it('the folder map on disk is what the commands wrote', () => {
    store().setFolder(work, { mode: 'on' })
    expect((yaml.load(readFileSync(join(root, 'folders.yaml'), 'utf8')) as { folders: unknown[] }).folders).toHaveLength(1)
  })
})
