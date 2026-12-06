// `plur restore --yes` asks before a forgotten memory returns or a failed check is overridden (promise DUR-7).
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { createHash } from 'crypto'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '@plur-ai/core'
import { runCli } from './helpers/spawn.js'
import { builtCliPath } from './helpers/built-cli.js'
import { isolatedHomeEnv } from './helpers/isolated-env.js'
import { runInPty } from './helpers/pty.js'
import { ownerShellEnv, ptyAvailable } from './owner-shell-env.js'

const CLI = builtCliPath(join(__dirname, '..'))
const FACT = 'The old office is in Maribor'
let home: string, root: string, id: string
const store = () => join(root, 'engrams.yaml')
const snapshot = () => join(root, 'backups', 'engrams-2026-01-01.yaml')
const env = () => ({ ...isolatedHomeEnv(home), PLUR_DISABLE_EMBEDDINGS: '1' })
const restore = (args: string[], cwd = home) => {
  const r = runCli(process.execPath, [CLI, 'restore', '--date', '2026-01-01', ...args], { encoding: 'utf-8', cwd, env: env(), input: '' })
  return { status: r.status, out: `${r.stdout}${r.stderr}` }
}
const active = async () => (await new Plur({ path: root, autoDiscover: false, readonly: true }).list()).map(e => e.id)

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'plur-dur7-')))
  root = join(home, '.plur')
  mkdirSync(join(root, 'backups'), { recursive: true })
  writeFileSync(join(root, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
  const plur = new Plur({ path: root, autoDiscover: false, actor: 'owner' })
  id = (await plur.learn(FACT, { scope: 'global' })).id
  const bytes = readFileSync(store())
  writeFileSync(snapshot(), bytes)
  writeFileSync(`${snapshot()}.sha256`, `${createHash('sha256').update(bytes).digest('hex')}  engrams-2026-01-01.yaml\n1 engrams\n`)
  await plur.forget(id, 'moved', { force: true })
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

describe('a memory forgotten since the snapshot', () => {
  it('without a terminal the restore stops and names it, without its text', () => {
    const before = readFileSync(store(), 'utf8')
    for (const args of [['--yes'], ['--yes', '--bring-back-forgotten']]) {
      const r = restore(args)
      expect(r.status, r.out).toBe(1)
      expect(r.out).toContain(id)
      expect(r.out).toContain('--keep-forgotten')
    }
    expect(readFileSync(store(), 'utf8')).toBe(before)
    expect(restore([]).out).not.toContain(FACT)
  }, 60_000)

  it('--keep-forgotten restores and leaves it forgotten', async () => {
    const r = restore(['--yes', '--keep-forgotten'])
    expect(r.status, r.out).toBe(0)
    expect(await active()).not.toContain(id)
  }, 60_000)

  it.skipIf(!ptyAvailable)('at a terminal the owner decides', async () => {
    const run = (answer: string) => runInPty([process.execPath, CLI, 'restore', '--date', '2026-01-01', '--yes'], { env: ownerShellEnv(env()), cwd: home, prompt: 'leaves them forgotten:', answer })
    const no = await run('no')
    expect(no.status, no.output).toBe(0)
    expect(no.output).toContain(FACT)
    expect(await active()).not.toContain(id)
    expect((await run('yes')).status).toBe(0)
    expect(await active()).toContain(id)
  }, 90_000)
})

it('--force does not restore a tampered snapshot without the owner at a terminal', () => {
  writeFileSync(snapshot(), readFileSync(snapshot(), 'utf8').replace('Maribor', 'Ljubljana'))
  const before = readFileSync(store(), 'utf8')
  for (const args of [['--yes', '--keep-forgotten'], ['--yes', '--keep-forgotten', '--force']]) {
    const r = restore(args)
    expect(r.status, r.out).toBe(1)
  }
  expect(restore(['--yes', '--keep-forgotten', '--force']).out).toContain('interactive terminal')
  expect(readFileSync(store(), 'utf8')).toBe(before)
}, 90_000)

it('does nothing in a folder where memory is off', () => {
  const work = join(home, 'work')
  mkdirSync(work)
  writeFileSync(join(root, 'folders.yaml'), `version: 1\nfolders:\n  - path: ${work}\n    plur: off\n`)
  for (const args of [['--list'], [], ['--yes', '--keep-forgotten']]) {
    const r = restore(args, work)
    expect(r.status, r.out).toBe(1)
    expect(r.out).toContain('Memory is off in this folder')
    expect(r.out).not.toContain(FACT)
  }
}, 60_000)
