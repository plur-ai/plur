/** `plur folders set <folder> --scope <s> --lock-scope` (#2129), as a command. Temp home only. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { issueFolderNonce } from '@plur-ai/core'
import { runCli } from './helpers/spawn.js'
import { builtCliPath } from './helpers/built-cli.js'

const CLI = builtCliPath(join(__dirname, '..'))
let dir: string, store: string, work: string

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'plur-lock-cli-')))
  store = join(dir, '.plur'); work = join(dir, 'work')
  mkdirSync(join(dir, 'tmp')); mkdirSync(work)
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

function run(args: string[], cwd = dir) {
  const r = runCli('node', [CLI, ...args], {
    encoding: 'utf-8', cwd,
    env: { ...process.env, HOME: dir, USERPROFILE: dir, TMPDIR: join(dir, 'tmp'), PLUR_PATH: store, PLUR_DISABLE_EMBEDDINGS: '1' },
  })
  let out: any = null
  try { out = JSON.parse((r.stdout ?? '').trim()) } catch { /* text */ }
  return { status: r.status, out, text: `${r.stdout ?? ''}${r.stderr ?? ''}` }
}

describe('plur folders set --lock-scope', () => {
  it('needs the owner like every folder setting, and then holds for plur learn there', () => {
    const args = ['folders', 'set', work, '--scope', 'project:app', '--lock-scope', '--json']
    expect(run(args).status).toBe(1)
    const nonce = issueFolderNonce(store, 's', work, { scope: 'project:app', lockScope: true })
    const set = run([...args, '--nonce', nonce])
    expect(set.out?.entry).toEqual({ path: work, plur: 'on', scope: 'project:app', lock_scope: true })
    expect(run(['folders', 'list', '--json']).out.folders[0].lock_scope).toBe(true)
    expect(run(['learn', 'The build runs in a container', '--scope', 'global', '--json'], work).out.scope).toBe('project:app')
  }, 60_000)

  it('refuses both flags at once, and the lock together with --off', () => {
    for (const extra of [['--scope', 'project:app', '--lock-scope', '--no-lock-scope'], ['--off', '--lock-scope']]) {
      const r = run(['folders', 'set', work, ...extra])
      expect(r.status).toBe(1)
      expect(r.text).toContain('--lock-scope')
    }
  }, 60_000)
})
