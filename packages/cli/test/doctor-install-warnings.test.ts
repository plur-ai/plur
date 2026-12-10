/**
 * Doctor tells the truth about the installed hooks and never throws: five
 * shapes it used to call healthy, or answer with a fix that could not work
 * (#1404, #1481, #1501, #1719, #1816). Real spawned CLI in a temp home; the
 * Windows shapes run under the win32 platform stub.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { pathToFileURL } from 'url'
import { tmpdir } from 'os'
import { runCli } from './helpers/spawn.js'
import { builtCliPath } from './helpers/built-cli.js'
import { isolatedHomeEnv } from './helpers/isolated-env.js'
import { CLI_VERSION } from '../src/version.js'

const CLI = builtCliPath(join(__dirname, '..'))
const WIN32 = ['--import', pathToFileURL(join(__dirname, 'helpers', 'win32-platform.mjs')).href]
let root: string, home: string, repo: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'plur-doctor-')))
  home = join(root, 'home'); repo = join(home, 'repo')
  mkdirSync(repo, { recursive: true })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const run = (args: string[], opts: { node?: string[]; cli?: string } = {}) =>
  runCli(process.execPath, [...(opts.node ?? []), opts.cli ?? CLI, ...args], { encoding: 'utf8', input: '', cwd: repo, env: { ...isolatedHomeEnv(home), PLUR_DISABLE_EMBEDDINGS: '1' } })
const INIT = ['init', '--claude', '--no-desktop', '--no-opencode', '--no-codex', '--no-prompt']
const doctor = (opts = {}, args = ['--no-handshake']) => {
  const r = run(['doctor', '--json', ...args], opts)
  return JSON.parse(r.stdout) as { overall: string; installWarnings: Array<{ result: string; check: string; detail: string; fix: string }>; hookTrust: Array<{ tool: string; ok: boolean; fix?: string; detail: string }>; handshake: { ok: boolean; error?: string } }
}
const settings = (dir: string) => join(dir, '.claude', 'settings.json')
const root_ = () => join(home, '.plur')
/** A hook run after the install, so only the finding under test is left. */
const hooksRan = () => writeFileSync(join(root_(), 'hook-runs.json'), JSON.stringify({ claude: new Date().toISOString() }))

describe('plur doctor: installed hooks', { timeout: 120_000 }, () => {
  it('a healthy install has no warning', () => {
    run(INIT); hooksRan()
    expect(doctor()).toMatchObject({ overall: 'unverified', installWarnings: [] })
  })

  it('exec-form hooks whose node binary is gone (#1404)', () => {
    run(INIT); hooksRan()
    const file = settings(home), s = JSON.parse(readFileSync(file, 'utf8'))
    const { entrypoint } = JSON.parse(readFileSync(join(root_(), 'bin', 'plur-hook.meta.json'), 'utf8'))
    s.hooks.Stop = [{ hooks: [{ type: 'command', command: '/old/node-v22/node.exe', args: [entrypoint, 'hook-learn-check'] }] }]
    writeFileSync(file, JSON.stringify(s))
    const r = doctor()
    expect(r.installWarnings).toMatchObject([{ result: 'warn', check: 'exec-hook-paths', fix: 'run `plur init`' }])
    expect(r.installWarnings[0].detail).toContain('/old/node-v22/node.exe')
    expect(r.overall).toBe('fail')
  })

  it('Antigravity hooks that will not run on Windows (#1481)', () => {
    home = join(root, 'Test User'); repo = join(home, 'repo'); mkdirSync(repo, { recursive: true })
    run([...INIT, '--antigravity'], { node: WIN32 }); hooksRan()
    const r = doctor({ node: WIN32 })
    expect(r.installWarnings).toMatchObject([{ result: 'warn', check: 'antigravity-hooks', fix: expect.stringContaining('run `plur init`') }])
    expect(r.overall).toBe('fail')
  })

  it('the same hooks in user and project settings (#1501); the --project split is not a double', () => {
    run([...INIT, '--project']); hooksRan()
    expect(doctor().installWarnings).toEqual([])
    run(INIT)
    mkdirSync(dirname(settings(repo)), { recursive: true })
    cpSync(settings(home), settings(repo))
    const r = doctor()
    expect(r.installWarnings).toMatchObject([{ result: 'warn', check: 'double-hooks', fix: 'run `plur init` in this folder' }])
    run(INIT)
    expect(doctor().installWarnings).toEqual([])
  })

  it('no installation record, or one that did not finish: the fix is plur init (#1719)', () => {
    run(INIT)
    const claude = () => doctor().hookTrust.find(h => h.tool === 'claude')!
    expect(claude()).toMatchObject({ ok: false, fix: 'start a new session in Claude Code' })
    rmSync(join(root_(), 'hook-installs.json'))
    expect(claude()).toMatchObject({ ok: false, fix: 'run `plur init`, then start a new session in Claude Code' })
    writeFileSync(join(root_(), 'hook-installs.json'), '{"claude":"pending"}')
    hooksRan()
    expect(claude()).toMatchObject({ ok: false, detail: 'the last installation did not finish', fix: expect.stringMatching(/^run `plur init`/) })
  })

  it('a version that cannot be pinned is a warning, not a crash (#1816)', () => {
    // The same build with a version that is not release-shaped, and no server beside it.
    const pkg = join(root, 'broken', 'cli'), source = dirname(dirname(CLI))
    cpSync(join(source, 'dist'), join(pkg, 'dist'), { recursive: true })
    cpSync(join(source, 'package.json'), join(pkg, 'package.json'))
    symlinkSync(join(source, 'node_modules'), join(pkg, 'node_modules'), 'junction')
    for (const f of readdirSync(join(pkg, 'dist'), { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.js'))) {
      const path = join(pkg, 'dist', f), text = readFileSync(path, 'utf8')
      if (text.includes(`CLI_VERSION = "${CLI_VERSION}"`)) writeFileSync(path, text.replace(`CLI_VERSION = "${CLI_VERSION}"`, 'CLI_VERSION = "dev"'))
    }
    const r = doctor({ cli: join(pkg, 'dist', 'index.js') }, [])
    expect(r.installWarnings).toMatchObject([{ result: 'warn', check: 'mcp-entry', fix: expect.stringContaining('run `plur init`') }])
    expect(r.handshake).toMatchObject({ ok: false, error: expect.stringContaining('cannot pin') })
  })
})
