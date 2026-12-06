/**
 * `plur-mcp init` runs `plur init` (#1194). The defects its own copy of the
 * installer had are regression cases here: hooks an older `plur-mcp init` left
 * are brought up to date (#1332, #1485), the bundled pack is not reinstalled on
 * every run (#1618), and a user's own hooks stay.
 *
 * Real spawned `plur-mcp init` against a temp HOME.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { spawnSync } from 'child_process'

const MCP = join(__dirname, '..', 'dist', 'index.js')
let home: string
const settings = () => join(home, '.claude', 'settings.json')
const env = () => ({
  ...process.env, HOME: home, USERPROFILE: home, TMPDIR: join(home, 'tmp'), XDG_CONFIG_HOME: join(home, '.config'), CODEX_HOME: join(home, '.codex'),
  PLUR_PATH: join(home, '.plur'), PLUR_DISABLE_EMBEDDINGS: '1', PLUR_TELEMETRY: '', PLUR_BACKEND: '', OPENCODE_CONFIG_DIR: '',
})
function run(script: string, args: string[]): string {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf-8', cwd: home, timeout: 120_000, input: '', env: env() })
  expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0)
  return r.stdout
}
const hooks = () => JSON.parse(readFileSync(settings(), 'utf8')).hooks as Record<string, Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>>

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'plur-mcp-init-')))
  mkdirSync(join(home, 'tmp')); mkdirSync(join(home, '.claude'))
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

describe('plur-mcp init is plur init', { timeout: 300_000 }, () => {
  it('writes what plur init writes, passes its flags on, and sets up Claude Code when asked for nothing else', () => {
    rmSync(join(home, '.claude'), { recursive: true })
    const out = run(MCP, ['init', '--no-prompt'])
    expect(out).toContain('PLUR installed for Claude Code.')
    const viaMcp = readFileSync(settings(), 'utf8')
    run(join(__dirname, '..', '..', 'cli', 'dist', 'index.js'), ['init', '--no-prompt'])
    expect(readFileSync(settings(), 'utf8')).toBe(viaMcp)
  })

  it('hooks an older plur-mcp init left are upgraded, each once, and the user\'s own hooks stay', () => {
    const shim = join(home, '.plur', 'bin', 'plur-hook')
    const mine = { type: 'command', command: '/opt/mine --flag' }
    const doctor = { hooks: [{ type: 'command', command: 'npx @plur-ai/cli doctor' }] }
    const ask = { matcher: 'auto', hooks: [{ type: 'prompt', prompt: 'be nice' }, { type: 'agent', agent: 'x' }] }
    writeFileSync(settings(), JSON.stringify({ theme: 'dark', hooks: {
      UserPromptSubmit: [{ hooks: [mine, { type: 'command', command: `${shim} hook-inject`, timeout: 15 }] }],
      SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: `${shim} hook-inject --rehydrate`, timeout: 90, async: true }] }],
      PostCompact: [doctor, ask],
    } }))
    run(MCP, ['init'])
    const h = hooks()
    const injects = (event: string, tail: string) => h[event].flatMap(e => e.hooks.filter(x => String(x.command).endsWith(tail)).map(x => ({ matcher: e.matcher, timeout: x.timeout, async: x.async })))
    expect(injects('UserPromptSubmit', ' hook-inject')).toEqual([{ matcher: undefined, timeout: 20, async: undefined }])
    expect(injects('SessionStart', '--rehydrate')).toEqual([{ matcher: 'compact', timeout: 20, async: undefined }])
    expect(h.UserPromptSubmit[0]).toEqual({ hooks: [mine] })
    expect(h.PostCompact).toEqual([doctor, ask])
    expect(JSON.parse(readFileSync(settings(), 'utf8')).theme).toBe('dark')
  })

  it('the bundled pack is installed once, and left alone after that', () => {
    expect(run(MCP, ['init'])).toContain('Packs: installed effective-memory')
    const pack = join(home, '.plur', 'packs', 'effective-memory')
    const before = readdirSync(pack).map(f => statSync(join(pack, f)).mtimeMs)
    expect(run(MCP, ['init'])).toContain('already up-to-date')
    expect(readdirSync(pack).map(f => statSync(join(pack, f)).mtimeMs)).toEqual(before)
  })
})

describe('the published typings (#1819)', () => {
  it('name no package that is not published', () => {
    const packages = join(__dirname, '..', '..')
    const isPrivate = (name: string) => { try { return JSON.parse(readFileSync(join(packages, name, 'package.json'), 'utf8')).private === true } catch { return false } }
    const hidden = readdirSync(packages).filter(isPrivate).map(n => JSON.parse(readFileSync(join(packages, n, 'package.json'), 'utf8')).name).filter(n => n !== '@plur-ai/plur')
    expect(hidden).toContain('@plur-ai/gateway')
    for (const name of readdirSync(packages).filter(n => !isPrivate(n))) {
      let files: string[] = []
      try { files = readdirSync(join(packages, name, 'dist'), { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.d.ts')) } catch { continue }
      for (const f of files) {
        const text = readFileSync(join(packages, name, 'dist', f), 'utf8')
        for (const p of hidden) expect(text.includes(`'${p}`), `${name}/dist/${f} imports ${p}`).toBe(false)
      }
    }
  })
})
