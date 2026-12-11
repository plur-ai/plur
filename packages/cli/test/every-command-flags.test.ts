// Every command refuses a flag it does not know, and a flag left without its value.
import { describe, expect, it } from 'vitest'
import { spawnSync } from 'child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { builtCliPath } from './helpers/built-cli.js'
import { flagsOf } from '../src/known-flags.js'

const CLI = builtCliPath(join(__dirname, '..'))
const src = join(__dirname, '..', 'src')
const index = readFileSync(join(src, 'index.ts'), 'utf8')
const COMMANDS = [...index.slice(index.indexOf('const COMMANDS')).matchAll(/^ {2}'?([\w-]+)'?: '\.\/commands\/([\w-]+)\.js'/gm)].map(m => ({ name: m[1], file: m[2] }))
const user = COMMANDS.filter(c => !c.name.startsWith('hook-'))

const run = (...args: string[]) => {
  const dir = mkdtempSync(join(tmpdir(), 'plur-flags-'))
  try {
    const r = spawnSync('node', [CLI, ...args, '--path', join(dir, '.plur')], { cwd: dir, encoding: 'utf8', timeout: 30_000, input: '{}', env: { ...process.env, HOME: dir, USERPROFILE: dir } })
    return { status: r.status, text: r.stdout + r.stderr, wrote: readdirSync(dir) }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

it('finds the commands', () => { expect(user.length).toBeGreaterThan(50) })

describe.each(user)('plur $name', ({ name, file }) => {
  it('refuses an unknown flag, names it and the help, and does nothing', () => {
    const r = run(name, '--bogus')
    expect(r.status, r.text).toBe(1)
    expect(r.text).toContain('--bogus')
    expect(r.text).toContain(`plur ${name} --help`)
    expect(r.wrote).toEqual([])
  }, 60_000)

  it('declares FLAG_SPEC and every flag its source reads', async () => {
    const mod = await import(`../src/commands/${file}.ts`)
    expect(mod.FLAG_SPEC, `${name} must export FLAG_SPEC`).toBeDefined()
    const code = readFileSync(join(src, 'commands', `${file}.ts`), 'utf8').split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
    // `a === '--x'`, args.includes('--x'), indexOf('--x') and helpers given args.
    const reads = [...code.matchAll(/(?:=== |(?:includes|indexOf|lastIndexOf)\(|args, )'(--[a-z][a-z-]*)'/g)].map(m => m[1])
    const known = [...flagsOf(name, mod).flags, '--help', '--use-env-proxy', '--fast', '--json']
    expect(reads.filter(f => !known.includes(f))).toEqual([])
  })
})

it.each([
  ['receipt', '--days'], ['ingest', 'text', '--scope'], ['capture', 'text', '--agent', '--session', 's'], ['stores', 'add', '--url'],
  ['tensions', '--max-pairs'], ['timeline', '--limit', '--json'], ['checkpoint', '--session'], ['keys', 'init', '--identity'], ['init', '--scope', '--domain', 'x'],
])('%s %s: a flag without its value is refused', (...args) => {
  const r = run(...args)
  const flag = args.find(a => a.startsWith('--'))!
  expect(r.status, r.text).toBe(1)
  expect(r.text).toContain(`${flag} needs a value`)
  expect(r.text).toContain(`plur ${args[0]} --help`)
  expect(r.wrote).toEqual([])
})

it('a token may begin with a dash', () => {
  expect(run('stores', 'add', '--url', 'http://127.0.0.1:9', '--scope', 'group:x', '--token', '-aBc').text).not.toContain('needs a value')
})

it('a hook ignores a flag it does not know', () => {
  expect(run('hook-session-remind', '--bogus').status).toBe(0)
}, 60_000)

it('forget --force before the id is a flag, not the text to search for', () => {
  const { text } = run('forget', '--force', 'ENG-2026-01-01-001')
  expect(text).toContain('Engram not found: ENG-2026-01-01-001')
})
