/**
 * The folder decision on the command line. Where memory is off, undecided
 * (for an agent or a script) or cannot be read, a memory command reads,
 * writes and dials nothing, exits 1 and says how to turn memory on.
 * Diagnostics and settings commands keep working.
 *
 * The dial counter is a raw TCP server, so a request of any kind counts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs'
import { execFileSync, spawn } from 'child_process'
import { createServer, type Server } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { AGENT_ENV_MARKERS } from '@plur-ai/core'
import { builtCliPath } from './helpers/built-cli.js'
import { ptyAvailable, runInPty } from './helpers/pty.js'
import { COMMAND_ACCESS, commandIsGated } from '../src/lib/command-access.js'

const CLI = builtCliPath(join(__dirname, '..'))
const LOCAL = 'okapi-local the build uses the slow linker'
const TEAM = 'group:test/eng'

let tcp: Server, port: number, dials = 0
let root: string, home: string, store: string, work: string

beforeAll(async () => {
  tcp = createServer(s => { dials++; s.destroy() })
  await new Promise<void>(res => tcp.listen(0, '127.0.0.1', () => res()))
  port = (tcp.address() as { port: number }).port
})
afterAll(async () => { await new Promise<void>(res => tcp.close(() => res())) })

function env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, PLUR_DISABLE_EMBEDDINGS: '1' }
  for (const k of [...AGENT_ENV_MARKERS, 'PLUR_PATH', 'PLUR_ACTOR', 'PWD']) delete e[k]
  return { ...e, ...extra }
}

interface Ran { status: number | null; stdout: string; stderr: string; json: any }
function run(args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {}): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: opts.cwd ?? work, env: env(opts.env) })
    let stdout = '', stderr = ''
    child.stdout.on('data', d => { stdout += String(d) })
    child.stderr.on('data', d => { stderr += String(d) })
    child.on('error', reject)
    child.on('close', status => {
      let json: any = null
      try { json = JSON.parse(stdout) } catch { /* not JSON */ }
      resolve({ status, stdout, stderr, json })
    })
    child.stdin.end(opts.input ?? '')
  })
}

/** Every file below the PLUR home with its content, so "changed nothing" is exact. */
function snapshot(dir = store): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) { out[`${p}/`] = 'dir'; Object.assign(out, snapshot(p)) }
    else out[p] = readFileSync(p, 'base64')
  }
  return out
}

function map(...entries: string[]): void {
  writeFileSync(join(store, 'folders.yaml'), `version: 1\nfolders:\n${entries.join('')}`)
}
const entry = (path: string, mode: string) => `  - path: ${JSON.stringify(path)}\n    plur: ${mode}\n`

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'plur-off-cli-')))
  home = join(root, 'home'); store = join(home, '.plur'); work = join(root, 'work')
  mkdirSync(store, { recursive: true }); mkdirSync(work)
  writeFileSync(join(store, 'config.yaml'), 'embeddings:\n  enabled: false\n')
  const seeded = await run(['learn', LOCAL, '--scope', 'global'], { cwd: home })
  expect(seeded.status, seeded.stderr).toBe(0)
  writeFileSync(join(store, 'config.yaml'),
    `embeddings:\n  enabled: false\nstores:\n  - url: "http://127.0.0.1:${port}"\n    token: "fixture"\n    scope: "${TEAM}"\n    dial: always\n`)
  dials = 0
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

/** A call for each gated command, shaped so it would do its work if it ran. */
const CALLS: string[][] = [
  ['learn', 'a new rule'], ['recall', 'okapi-local'], ['recall', 'okapi-local', '--scope', TEAM], ['inject', 'okapi-local'],
  ['list'], ['similarity-search', 'okapi-local'], ['forget', '--search', 'okapi'], ['capture', 'a summary'], ['timeline'],
  ['ingest', 'We always use the slow linker.'], ['tensions'], ['receipt'], ['outbox'], ['sync'], ['checkpoint'], ['pins'],
  ['packs', 'export', 'x'], ['provenance', 'okapi'], ['restore'], ['migrate'], ['upload'], ['consolidate'],
]

async function expectRefused(r: Ran, code: string): Promise<void> {
  expect(r.status, r.stdout + r.stderr).toBe(1)
  expect(r.stdout + r.stderr).not.toContain(LOCAL)
  expect(r.json, r.stdout).toMatchObject({ success: false, code })
  expect(r.json.error).toBeTruthy()
  // A client that reads only stderr gets the reason too.
  expect(r.stderr).toContain('PLUR')
}

describe('every command is classified', () => {
  it('gated, admin or hook: none is left out, none is left over', () => {
    const src = readFileSync(join(__dirname, '..', 'src', 'index.ts'), 'utf8')
    const block = /const COMMANDS: Record<string, string> = \{([\s\S]*?)\n\}/.exec(src)![1]
    const names = [...block.matchAll(/^\s+'?([a-z_][a-z-]*)'?: '\.\/commands\//gm)].map(m => m[1])
    expect(names.length).toBeGreaterThan(60)
    expect(Object.keys(COMMAND_ACCESS).sort()).toEqual(names.sort())
  })
  it('a command missing from the table is gated', () => {
    expect(commandIsGated('not-a-command', [])).toBe(true)
    expect(commandIsGated('constructor', [])).toBe(true)
  })
  it('the read-only pack commands stay available, the others do not', () => {
    expect(commandIsGated('packs', [])).toBe(false)
    expect(commandIsGated('packs', ['list'])).toBe(false)
    expect(commandIsGated('packs', ['export', 'list'])).toBe(true)
    expect(commandIsGated('migrate', ['status'])).toBe(false)
    expect(commandIsGated('migrate', [])).toBe(true)
  })
})

describe('memory is off here', { timeout: 180_000 }, () => {
  it('every memory command refuses, changes nothing and dials nothing', async () => {
    map(entry(work, 'off'))
    const before = snapshot()
    for (const args of CALLS) {
      const r = await run([...args, '--json'])
      await expectRefused(r, 'folder-off')
      expect(r.json.commands).toEqual([`plur folders set ${work} --on`])
    }
    expect(snapshot()).toEqual(before)
    expect(dials).toBe(0)
  })

  it('settings and diagnostics keep working', async () => {
    map(entry(work, 'off'))
    for (const args of [['folders', 'list'], ['status'], ['stores', 'list'], ['verify'], ['packs', 'list'], ['extensions', 'list']]) {
      const r = await run([...args, '--json'])
      expect(r.stdout + r.stderr, args.join(' ')).not.toContain('folder-off')
      expect(r.status, `${args.join(' ')}: ${r.stderr}`).not.toBe(1)
    }
  })

  it('a subfolder, a link and a logical path into the folder are off too', async () => {
    const sub = join(work, 'a', 'b'); mkdirSync(sub, { recursive: true })
    const link = join(root, 'link'); symlinkSync(work, link)
    map(entry(work, 'off'))
    await expectRefused(await run(['recall', 'okapi-local'], { cwd: sub }), 'folder-off')
    await expectRefused(await run(['recall', 'okapi-local'], { cwd: link, env: { PWD: link } }), 'folder-off')
    // The entry names the link's side; the shell's $PWD is the only place that spelling exists.
    const inside = join(work, 'out'); const real = join(root, 'real'); mkdirSync(real); symlinkSync(real, inside)
    await expectRefused(await run(['recall', 'okapi-local'], { cwd: inside, env: { PWD: inside } }), 'folder-off')
  })

  it('$PWD can only make the answer stricter', async () => {
    const on = join(root, 'on'); mkdirSync(on)
    map(entry(work, 'off'), entry(on, 'on'))
    await expectRefused(await run(['recall', 'okapi-local'], { env: { PWD: on } }), 'folder-off')
  })

  it('naming another store does not get around it', async () => {
    const other = join(root, 'other'); mkdirSync(other)
    writeFileSync(join(other, 'folders.yaml'), `version: 1\nfolders:\n${entry(work, 'on')}`)
    map(entry(work, 'off'))
    await expectRefused(await run(['recall', 'okapi-local', '--path', other]), 'folder-off')
    await expectRefused(await run(['recall', 'okapi-local'], { env: { PLUR_PATH: other } }), 'folder-off')
  })

  it('a logical path into an off folder registers no store', async () => {
    const real = join(root, 'real'); const link = join(work, 'link')
    mkdirSync(join(real, '.plur'), { recursive: true }); symlinkSync(real, link)
    writeFileSync(join(real, '.plur', 'engrams.yaml'), 'engrams: []\n')
    map(`  - path: ${JSON.stringify(work + '/*')}\n    plur: off\n`, entry(real, 'on'))
    const before = snapshot()
    await run(['stores', 'list'], { cwd: link, env: { PWD: link, PLUR_TEST_DISCOVER_IN_TMP: '1' } })
    expect(snapshot()[join(store, 'config.yaml')]).toBe(before[join(store, 'config.yaml')])
  })

  it.skipIf(!ptyAvailable)('the owner at a terminal is refused as well, in plain text', async () => {
    map(entry(work, 'off'))
    const r = await runInPty([process.execPath, CLI, 'recall', 'okapi-local'], { env: env(), cwd: work })
    expect(r.status).toBe(1)
    expect(r.output).not.toContain(LOCAL)
    expect(r.output).toContain(`plur folders set ${work} --on`)
  })
})

describe('nobody decided about this folder', { timeout: 180_000 }, () => {
  it('without a terminal every memory command refuses with the question, and changes nothing', async () => {
    const before = snapshot()
    for (const args of CALLS.slice(0, 8)) {
      const r = await run([...args, '--json'])
      await expectRefused(r, 'folder-undecided')
      expect(r.json.error).toContain('no decision for this folder yet')
      expect(r.json.error).toContain('ask the user once whether to use PLUR memory in this folder')
      expect(r.json.error).toContain(`plur folders set ${work} --on`)
      expect(r.json.error).toContain(`plur folders set ${work} --off`)
    }
    expect(snapshot()).toEqual(before)
    expect(existsSync(join(store, 'folder-nonces'))).toBe(false)
    expect(dials).toBe(0)
  })

  it('an untrusted .plur.yaml loads memory as a plain folder does: its scope filters nothing and no server is dialled', async () => {
    map(entry(work, 'on'))
    const plain = await run(['recall', 'okapi-local', '--fast', '--json'])
    dials = 0
    rmSync(join(store, 'folders.yaml'))
    for (const text of [`scope: ${TEAM}\n`, 'scope: project:other\n', `remote_url: http://127.0.0.1:${port}\nremote_token: x\n`]) {
      writeFileSync(join(work, '.plur.yaml'), text)
      const r = await run(['recall', 'okapi-local', '--fast', '--json'])
      expect(r.json.results.map((e: any) => e.id)).toEqual(plain.json.results.map((e: any) => e.id))
      for (const args of [['inject', 'okapi-local'], ['list'], ['similarity-search', 'okapi-local'], ['recall', 'okapi-local', '--scope', 'global']]) await run(args)
    }
    expect(dials).toBe(0)
  })

  it('PLUR_ACTOR=owner is no answer', async () => {
    await expectRefused(await run(['recall', 'okapi-local'], { env: { PLUR_ACTOR: 'owner' } }), 'folder-undecided')
  })

  it.skipIf(!ptyAvailable)('the owner at a terminal works as before; a terminal inside an agent session does not', async () => {
    const argv = [process.execPath, CLI, 'recall', 'okapi-local', '--fast']
    const owner = await runInPty(argv, { env: env(), cwd: work })
    expect(owner.output).toContain(LOCAL)
    const agent = await runInPty(argv, { env: env({ CLAUDECODE: '1' }), cwd: work })
    expect(agent.status).toBe(1)
    expect(agent.output).not.toContain(LOCAL)
  })

  it('the home folder is not asked about, and a folder turned on works', async () => {
    expect((await run(['recall', 'okapi-local', '--fast'], { cwd: home })).stdout).toContain(LOCAL)
    map(entry(work, 'on'))
    expect((await run(['recall', 'okapi-local', '--fast'])).stdout).toContain(LOCAL)
  })

  it('a store outside the home folder can be maintained from inside it, unless it is off', async () => {
    const other = join(root, 'other-store'); mkdirSync(other)
    expect((await run(['migrate', '--path', other], { cwd: other })).status).toBe(0)
    map(entry(other, 'off'))
    await expectRefused(await run(['migrate', '--path', other], { cwd: other }), 'folder-off')
  })

  it('a git worktree of a decided repository is a folder of its own', async () => {
    const git = (...a: string[]) => execFileSync('git', ['-C', work, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { stdio: 'ignore' })
    git('init', '-q'); git('commit', '-q', '--allow-empty', '-m', 'x'); git('worktree', 'add', '-q', join(root, 'wt'))
    map(entry(work, 'on'))
    await expectRefused(await run(['recall', 'okapi-local'], { cwd: join(root, 'wt') }), 'folder-undecided')
  })
})

describe('the folder map cannot be read', { timeout: 180_000 }, () => {
  it('every memory command refuses, naming the line and the repair command, in every folder', async () => {
    writeFileSync(join(store, 'folders.yaml'), `version: 1\nfolders:\n  - path: ${JSON.stringify(work)}\n    plur: offf\n`)
    const before = snapshot()
    for (const [args, cwd] of [...CALLS.slice(0, 8).map(a => [a, work] as const), [['learn', 'x'], home] as const]) {
      const r = await run([...args, '--json'], { cwd })
      await expectRefused(r, 'folder-map-unreadable')
      expect(r.json.error).toContain('line 4')
      expect(r.json.error).toContain('plur folders repair')
      expect(r.json.line).toBe(4)
    }
    expect(snapshot()).toEqual(before)
    expect(dials).toBe(0)
  })
})

describe('plur import', { timeout: 60_000 }, () => {
  it('--file is the input: the default store is written, and its map decides; without it nothing is read', async () => {
    const file = join(root, 'in.json'); writeFileSync(file, JSON.stringify([{ statement: 'An imported rule about okapis' }]))
    const args = ['import', '--from', 'generic', '--file', file]
    expect((await run(['import', '--from', 'generic', '--path', file])).stderr).toContain('--file')
    await expectRefused(await run(args), 'folder-undecided')
    map(entry(work, 'on'))
    const r = await run(args)
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(readFileSync(join(store, 'engrams.yaml'), 'utf8')).toContain('An imported rule about okapis')
  })
})

describe('editor hooks where memory is not on', { timeout: 180_000 }, () => {
  const sid = 'gate-hooks'
  const payload = (cwd: string) => ({
    session_id: sid, conversation_id: sid, conversationId: sid, cwd, workspace_roots: [cwd], workspacePaths: [cwd], invocationNum: 0,
    prompt: 'No, always use the okapi-local linker from now on', tool_name: 'Bash', tool_input: { command: 'git reset --hard' },
    last_assistant_message: '---\n\u{1F9E0} I learned:\n- the okapi linker is slow on Tuesdays\n---',
  })
  const HOOKS = Object.entries(COMMAND_ACCESS).filter(([, a]) => a === 'hook').map(([name]) => name)
  const states: Array<[string, () => void]> = [
    ['off', () => map(entry(work, 'off'))],
    ['undecided', () => {}],
    ['broken map', () => writeFileSync(join(store, 'folders.yaml'), 'version: 1\nfolders:\n  - path: /x\n    plur: offf\n')],
  ]
  it.each(states)('%s: no hook prints, saves or captures memory, or dials', async (state, setup) => {
    setup()
    const TMPDIR = join(root, 'tmp'); mkdirSync(TMPDIR)
    // A checkpoint of this session: session end must not turn it into a timeline entry.
    mkdirSync(join(store, 'sessions'))
    writeFileSync(join(store, 'sessions', `${sid}.checkpoint.json`), JSON.stringify({ session_id: sid, cwd: work, stop_count: 3, started_at: '2026-12-01T00:00:00Z', last_checkpoint: '2026-12-01T01:00:00Z' }))
    // The question's one-time codes, the hook-run stamps and session files are not memory.
    const memory = () => Object.fromEntries(Object.entries(snapshot()).filter(([p]) => /engrams|episodes|history|observations|checkpoint|outbox|config\.yaml/.test(p)))
    const before = memory()
    let shown = ''
    for (const hook of HOOKS) {
      for (const extra of hook === 'hook-observe' ? [[], ['--post']] : [[]]) {
        const r = await run([hook, ...extra], { env: { TMPDIR, PLUR_HOOK_HYBRID: 'off' }, input: JSON.stringify(payload(work)) })
        expect(r.status, `${hook}: ${r.stderr}`).toBe(0)
        if (hook !== 'hook-observe') {
          expect(r.stdout, hook).not.toContain('slow linker')
          expect(r.stdout, hook).not.toContain('plur_learn')
        }
        if (state === 'broken map' && /^hook-(inject|codex-inject|cursor-session-start|agy-pre-invocation)$/.test(hook)) {
          // One session id for every editor here, and the notice is said once per session.
          shown += r.stdout
        }
      }
    }
    expect(memory()).toEqual(before)
    expect(dials).toBe(0)
    if (state === 'broken map') expect(shown).toMatch(/line 4[\s\S]*plur folders repair|plur folders repair[\s\S]*line 4/)
  })

  it.each(['hook-inject', 'hook-codex-inject', 'hook-cursor-session-start', 'hook-agy-pre-invocation'])('%s says the map is broken, with the line and the repair command', async hook => {
    states[2][1]()
    const TMPDIR = join(root, 'tmp'); mkdirSync(TMPDIR)
    for (const [i, p] of [payload(work), ...(hook.includes('agy') ? [{ ...payload(work), workspacePaths: [] }] : [])].entries()) {
      const id = `broken-${i}`
      const r = await run([hook], { env: { TMPDIR, PLUR_HOOK_HYBRID: 'off' }, input: JSON.stringify({ ...p, session_id: id, conversation_id: id, conversationId: id, hook_event_name: 'UserPromptSubmit' }) })
      expect(r.stdout).toContain('line 4')
      expect(r.stdout).toContain('plur folders repair')
      expect(r.stdout).not.toContain('slow linker')
    }
  })

  it('a session that moved: a checkpoint from an off folder is not captured from an on folder', async () => {
    const on = join(root, 'on'); mkdirSync(on); mkdirSync(join(store, 'sessions'))
    map(entry(work, 'off'), entry(on, 'on'))
    const cp = join(store, 'sessions', `${sid}.checkpoint.json`)
    writeFileSync(cp, JSON.stringify({ session_id: sid, cwd: work, stop_count: 3 }))
    await run(['hook-session-end'], { cwd: on, input: JSON.stringify({ session_id: sid, cwd: on }) })
    expect(existsSync(cp)).toBe(true)
    expect(existsSync(join(store, 'episodes.yaml'))).toBe(false)
  })
})
