/**
 * `plur forget` (and rescope) of a locked memory: refused where there is no
 * owner at a terminal, asked and then done where there is. Real spawned CLI.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { spawnSync } from 'child_process'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '@plur-ai/core'
import { builtCliPath } from './helpers/built-cli.js'
import { ownerShellEnv, ptyAvailable, runAtTerminal } from './owner-shell-env.js'

const CLI = builtCliPath(join(__dirname, '..'))
const T = 150_000

describe('plur forget of a locked memory', () => {
  let base: string, root: string, id: string, env: NodeJS.ProcessEnv
  beforeEach(async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'plur-cli-locked-')))
    root = join(base, '.plur')
    mkdirSync(root)
    writeFileSync(join(root, 'config.yaml'), 'index: false\nembeddings:\n  enabled: false\n')
    id = (await new Plur({ path: root }).learn('Never push to main', { scope: 'project:app', commitment: 'locked' })).id
    env = ownerShellEnv({ ...process.env, HOME: base, USERPROFILE: base, PLUR_PATH: root, PLUR_DISABLE_EMBEDDINGS: '1' })
  })
  afterEach(() => rmSync(base, { recursive: true, force: true }))
  const row = () => new Plur({ path: root }).rowForChange(id)

  it('is refused without a terminal, and says which command to run', async () => {
    for (const args of [['forget', id], ['forget', id, '--force'], ['forget', 'push main', '--search'], ['rescope', id, '--to', 'global']]) {
      const r = spawnSync(process.execPath, [CLI, ...args], { env, cwd: base, encoding: 'utf8', input: 'yes\n', timeout: 60_000 })
      expect(r.status, args.join(' ') + r.stdout + r.stderr).toBe(1)
      expect(r.stdout + r.stderr).toMatch(new RegExp(`locked[\\s\\S]*plur ${args[0]} ${id}`))
    }
    expect(await row()).toMatchObject({ status: 'active', scope: 'project:app' })
  }, T)

  it.skipIf(!ptyAvailable)('at a terminal it asks: "no" keeps the memory, "yes" moves or forgets it', async () => {
    const at = (args: string[], answer: string) => runAtTerminal([process.execPath, CLI, ...args], { env, cwd: base, answer })
    const no = await at(['forget', id], 'no')
    expect(no.status, no.output).toBe(1)
    expect((await row())?.status).toBe('active')
    const moved = await at(['rescope', id, '--to', 'global'], 'yes')
    expect(moved.status, moved.output).toBe(0)
    expect((await row())?.scope).toBe('global')
    const yes = await at(['forget', id], 'yes')
    expect(yes.status, yes.output).toBe(0)
    expect((await row())?.status).toBe('retired')
  }, T)
})
